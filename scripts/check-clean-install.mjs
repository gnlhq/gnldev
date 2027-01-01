#!/usr/bin/env node
// What a user gets is the packed tarball installed into a project that has none of the optional drivers. The monorepo has
// every driver installed, so an import that needs `mongodb` at load time (0.20.0 shipped one) passes every other gate.
// This packs every publishable package, installs the tarballs into a fresh project outside the repo, and then:
//   1. checks that no optional peer (mongodb, pg, mysql2, libsql, ...) got installed, because if one is there the check proves nothing;
//   2. imports every entry of every package's `exports` in its own `node` process;
//   3. runs each `bin` with `--help` where the bin's source handles that flag (a bin without it would start a server).
// Temp directories are removed on every exit path. Needs the registry (npm installs the packages' own dependencies) and a built dist.
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const started = Date.now();
const IMPORT_MS = 30_000;
const MUST_BE_OPTIONAL = ['mongodb', 'pg', 'mysql2', 'libsql'];
// An entry that legitimately needs its optional driver at import time goes here as 'pkg entry': 'exact reason'. Empty on purpose.
const ALLOW = {
  '@gnldev/client ./react': 'the React bindings; importing them means the app has React, which is an optional peer only because the root entry does not use it',
};

const tmp = mkdtempSync(join(tmpdir(), 'gnl-clean-install-'));
const cleanup = () => { try { rmSync(tmp, { recursive: true, force: true }); } catch { /* best effort */ } };
process.on('exit', cleanup);
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => process.exit(130));

const failures = [];
const skipped = [];
const firstLine = (s) => { const ls = String(s ?? '').split('\n'); return ls.find((l) => /^\s*(\w*Error|Error \[\w+\])\b.*:|Cannot find/.test(l)) ?? ls.find((l) => l.trim()) ?? ''; };
const fail = (pkg, entry, why) => failures.push({ pkg, entry, why });

try {
  // Publishable packages.
  const pkgs = readdirSync(join(root, 'packages')).map((d) => join(root, 'packages', d))
    .filter((d) => existsSync(join(d, 'package.json')))
    .map((dir) => ({ dir, json: JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) }))
    .filter((p) => !p.json.private);
  if (pkgs.length === 0) throw new Error('no publishable package found');

  // 1. Pack (pnpm pack resolves `workspace:` ranges) from the dist already built.
  const packDir = join(tmp, 'tarballs');
  mkdirSync(packDir);
  for (const p of pkgs) {
    if (!existsSync(join(p.dir, 'dist')) && (p.json.exports || p.json.bin || p.json.main)) throw new Error(`${p.json.name}: no dist; run \`pnpm -r build\` first`);
    execFileSync('pnpm', ['pack', '--pack-destination', packDir], { cwd: p.dir, stdio: ['ignore', 'pipe', 'pipe'] });
  }
  const tarballs = readdirSync(packDir).filter((f) => f.endsWith('.tgz'));
  if (tarballs.length !== pkgs.length) throw new Error(`packed ${tarballs.length} tarballs for ${pkgs.length} packages`);

  // 2. Install them together into a fresh project. `overrides` pin the names to the tarballs so a range that the
  // local version does not satisfy cannot be served from the registry behind our back.
  const proj = join(tmp, 'project');
  mkdirSync(proj);
  const names = pkgs.map((p) => p.json.name);
  const tarOf = (name) => tarballs.find((t) => t.startsWith(`${name.replace('@', '').replace('/', '-')}-`) && /^\d/.test(t.slice(name.replace('@', '').replace('/', '-').length + 1)));
  const deps = Object.fromEntries(names.map((n) => [n, `file:${join(packDir, tarOf(n) ?? 'missing.tgz')}`]));
  writeFileSync(join(proj, 'package.json'), JSON.stringify({ name: 'clean-install-probe', version: '0.0.0', private: true, type: 'module', dependencies: deps, overrides: Object.fromEntries(names.map((n) => [n, `$${n}`])) }, null, 2));
  const inst = spawnSync('npm', ['install', '--no-audit', '--no-fund', '--ignore-scripts', '--loglevel=error'], { cwd: proj, encoding: 'utf8', timeout: 600_000 });
  if (inst.status !== 0) throw new Error(`npm install failed: ${firstLine(inst.stderr || inst.stdout)}`);

  // 3. No optional peer (other than @gnldev packages) may be installed.
  const required = new Set();
  const optional = new Set();
  for (const { json } of pkgs) {
    for (const k of Object.keys(json.dependencies ?? {})) required.add(k);
    for (const k of Object.keys(json.peerDependencies ?? {})) {
      if (json.peerDependenciesMeta?.[k]?.optional) optional.add(k); else required.add(k);
    }
  }
  const optionalOnly = [...optional].filter((k) => !k.startsWith('@gnldev/') && !required.has(k));
  for (const k of MUST_BE_OPTIONAL) if (!optionalOnly.includes(k)) fail('(all)', k, `expected \`${k}\` to be an optional peer of some package and required by none`);
  for (const k of optionalOnly) if (existsSync(join(proj, 'node_modules', k, 'package.json'))) fail('(all)', k, `optional peer \`${k}\` is installed, so this check proves nothing for it`);
  const shared = [...optional].filter((k) => !k.startsWith('@gnldev/') && required.has(k));
  if (shared.length) console.log(`note: ${shared.join(', ')} is an optional peer of one package but required by another, so it may be installed.`);
  if (failures.length) throw new Error('the project is not clean; the import results below would prove nothing');

  // 4. One `node` process per exports entry.
  const run = (args, timeout) => spawnSync(process.execPath, args, { cwd: proj, encoding: 'utf8', timeout, killSignal: 'SIGKILL' });
  let imported = 0;
  let dataEntries = 0;
  for (const { json } of pkgs) {
    const ex = json.exports;
    if (!ex && !json.main) {
      if (!json.bin) skipped.push(`${json.name}: no exports or main (ships only static files)`);
      else skipped.push(`${json.name}: no importable entry, only a bin`);
    } else {
      const map = ex ?? { '.': json.main };
      for (const [key, target] of Object.entries(map)) {
        const id = `${json.name}${key.slice(1)}`;
        if (key.includes('*')) { skipped.push(`${id}: pattern entry`); continue; }
        const conds = typeof target === 'string' ? { default: target } : target;
        const file = conds.import ?? conds.default ?? conds.node ?? conds.require;
        if (typeof file !== 'string') { skipped.push(`${id}: types-only entry`); continue; }
        if (/\.(json|css)$/.test(key) || /\.(json|css)$/.test(file)) { dataEntries++; continue; }
        if (ALLOW[`${json.name} ${key}`]) { skipped.push(`${id}: allowed (${ALLOW[`${json.name} ${key}`]})`); continue; }
        const r = run(['--input-type=module', '-e', `import(${JSON.stringify(id)}).then(() => process.exit(0), (e) => { console.error(e && e.stack ? e.stack : String(e)); process.exit(1); })`], IMPORT_MS);
        imported++;
        if (r.error || r.status !== 0) fail(json.name, key, r.error ? `timed out or failed to start: ${r.error.message}` : firstLine(r.stderr));
      }
    }
    // bins: run `--help` only where the bin's source handles it.
    for (const [bin, rel] of Object.entries(json.bin ?? {})) {
      const path = join(proj, 'node_modules', json.name, rel);
      const src = readFileSync(path, 'utf8');
      if (!/--help/.test(src)) { skipped.push(`bin ${bin} (${json.name}): source has no --help handling, running it would start its work`); continue; }
      const r = run([path, '--help'], IMPORT_MS);
      imported++;
      if (r.error || r.status !== 0) fail(json.name, `bin ${bin}`, r.error ? `timed out or failed to start: ${r.error.message}` : firstLine(r.stderr));
    }
  }

  console.log(`check-clean-install: ${pkgs.length} packages packed and installed without ${optionalOnly.join(', ')}; ${imported} entries and bins run.`);
  if (dataEntries) console.log(`skipped: ${dataEntries} data entries (./package.json).`);
  if (skipped.length) console.log(`skipped (${skipped.length}):\n  ${skipped.join('\n  ')}`);
} catch (e) {
  fail('(setup)', '-', e?.message ?? e);
}

for (const f of failures) console.error(`FAIL ${f.pkg}  ${f.entry}  ${String(f.why).trim().split('\n')[0]}`);
console.log(`check-clean-install: ${failures.length} failure(s) in ${((Date.now() - started) / 1000).toFixed(1)} s.`);
process.exit(failures.length ? 1 : 0);
