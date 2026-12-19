// The PUBLISHED 0.18.0 `@gnldev/durable`, loaded from outside the workspace, for the tests that need a store as 0.18 wrote it
// (its key-value journal and its own tables, which today's code no longer writes). Today's `SqliteStorage` makes only the
// new store, so a 0.18 world cannot be written through it: the world is written by 0.18's own classes, then upgraded or
// opened by today's code. Same source as the upgrade-tests package (`generate/load-0.18.0.mjs`): `GNL_018_ROOT` names a
// directory that already holds the install; without it one is made, once per machine, in the temp directory (npm's cache
// serves it offline when 0.18.0 was fetched before).
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

/** The packages a 0.18 world is written with: one install, so every one of them shares the one 0.18 `@gnldev/durable`. */
const PACKAGES = ['durable', 'queue', 'scheduler', 'events', 'memory', 'evals', 'processors', 'rag', 'workflow'];
const PACKAGE = (root: string) => join(root, 'node_modules', '@gnldev', 'durable', 'package.json');
const ready = (root: string): boolean => {
  try { return JSON.parse(readFileSync(PACKAGE(root), 'utf8')).version === '0.18.0'; } catch { return false; }
};

/** The directory holding the 0.18.0 install (`node_modules/@gnldev/durable`), made when it is not there. */
export function legacy018Root(): string {
  const root = process.env.GNL_018_ROOT ?? join(tmpdir(), 'gnl-018-root-v1');
  if (ready(root)) return root;
  if (process.env.GNL_018_ROOT) throw new Error(`GNL_018_ROOT (${root}) does not hold @gnldev/durable 0.18.0`);
  // One worker installs under a `mkdir` lock; the others wait for it (a lock older than 10 minutes is a dead worker's and is taken over).
  const lock = `${root}.lock`;
  const sleep = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  for (const started = Date.now(); !ready(root);) {
    let mine = false;
    try { mkdirSync(lock); mine = true; } catch {
      try { if (Date.now() - statSync(lock).mtimeMs > 600_000) rmSync(lock, { recursive: true, force: true }); } catch { /* gone */ }
    }
    if (mine) {
      try {
        if (ready(root)) break;
        const dir = `${root}.${process.pid}`;
        rmSync(dir, { recursive: true, force: true });
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'gnl-018-install', private: true, type: 'module' }));
        // Network when the npm cache has no 0.18.0 (a fresh container); the cache when it has.
        execFileSync('npm', ['install', '--prefer-offline', '--no-audit', '--no-fund', '--loglevel=error', ...PACKAGES.map((p) => `@gnldev/${p}@0.18.0`), 'ai@^7', 'zod@^3.25.76', 'pg@^8'], { cwd: dir, stdio: 'pipe', timeout: 480_000 });
        if (!ready(dir)) throw new Error(`the install in ${dir} is not @gnldev/durable 0.18.0`);
        rmSync(root, { recursive: true, force: true });
        renameSync(dir, root);
      } finally { rmSync(lock, { recursive: true, force: true }); }
    } else {
      if (Date.now() - started > 540_000) throw new Error(`waited too long for the 0.18.0 install under ${root}`);
      sleep(500);
    }
  }
  return root;
}

export interface Legacy018 {
  /** 0.18's `SqliteStorage` (it writes the 0.18 tables and key-value journal). */
  SqliteStorage: new (path: string, opts?: Record<string, unknown>) => any;
  /** 0.18's `toJournal`, `withOrg` and the rest of its index. */
  durable: Record<string, any>;
  toJournal(source: unknown): any;
  withOrg(journal: any, orgId: string): any;
  /** Another published 0.18.0 package of the same install (`load('queue')` is its index, `load('durable', 'sqlite-storage.js')` a file of its dist). */
  load(pkg: string, file?: string): Promise<Record<string, any>>;
}

let loaded: Promise<Legacy018> | undefined;
/** 0.18.0's own classes, loaded once per process. */
export function legacy018(): Promise<Legacy018> {
  loaded ??= (async () => {
    const root = legacy018Root();
    const load = (pkg: string, file = 'index.js') => import(pathToFileURL(join(root, 'node_modules', '@gnldev', pkg, 'dist', file)).href) as Promise<Record<string, any>>;
    const durable = await load('durable');
    const { SqliteStorage } = (await load('durable', 'sqlite-storage.js')) as { SqliteStorage: Legacy018['SqliteStorage'] };
    return { SqliteStorage, durable, toJournal: durable.toJournal, withOrg: durable.withOrg, load };
  })();
  return loaded;
}
