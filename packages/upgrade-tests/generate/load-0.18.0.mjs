// Installs the published 0.18.0 packages outside the workspace, for the K-7a R3 generator (generate/0.18.0-r3.mjs) and the
// test that runs 0.18.0's own code on a store this version upgraded (test/mixed-0.18.0): GNL_018_ROOT. Same reason as
// load-0.9.0.mjs: never through the lockfile — the workspace's own version is 0.18.0, so pnpm would link an alias to the
// current source and the test would compare the current code with itself.
//
//   node generate/load-0.18.0.mjs <dir>     # npm install of @gnldev/{durable,scheduler,queue}@0.18.0 (+ ai, pg, mysql2, mongodb) into <dir>
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { execSync } from 'node:child_process';
import { createRequire } from 'node:module';

export const PACKAGES_018 = ['durable', 'scheduler', 'queue'];

/** Every package under `root` is 0.18.0, or this throws naming the one that is not. */
export function assert018(root, names = PACKAGES_018) {
  for (const p of names) {
    const v = JSON.parse(readFileSync(join(root, 'node_modules', '@gnldev', p, 'package.json'), 'utf8')).version;
    if (v !== '0.18.0') throw new Error(`@gnldev/${p} under ${root} is ${v}, not 0.18.0`);
  }
}

/** `npm install`s the published 0.18.0 packages into `dir`, or a new temp dir; returns it. */
export function install018(dir) {
  const target = dir ? resolve(dir) : mkdtempSync(join(tmpdir(), 'gnl-018-'));
  mkdirSync(target, { recursive: true });
  writeFileSync(join(target, 'package.json'), JSON.stringify({ name: 'gnl-018-install', private: true, type: 'module' }));
  const specs = [...PACKAGES_018.map((p) => `@gnldev/${p}@0.18.0`), 'ai@^7', 'zod@^3.25.76', 'pg@^8', 'mysql2@^3', 'mongodb@^6'];
  console.error(`installing ${specs.join(' ')} into ${target} …`);
  execSync(`npm install --no-audit --no-fund --loglevel=error ${specs.join(' ')}`, { cwd: target, stdio: 'inherit' });
  assert018(target);
  return target;
}

/** The 0.18.0 code under `root`: `load('durable', 'sqlite-storage.js')`; `require` resolves its drivers and `ai`. */
export function loader018(root) {
  assert018(root);
  return {
    load: (pkg, file = 'index.js') => import(pathToFileURL(join(root, 'node_modules', '@gnldev', pkg, 'dist', file)).href),
    require: createRequire(join(root, 'package.json')),
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  console.log(install018(process.argv[2]));
}
