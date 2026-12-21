#!/usr/bin/env node
// Writes the K-7a R4 fixture `r4-shapes` (k7a-kararlar.md "Round R4", R-D2) with the published 0.18.0: the values a key ending in
// `:swept` can hold on a 0.18 store, written by 0.18 itself — not only the tombstone `{ at }` of a swept run, but
//   - `{ at, workKeyHash, workScope }` (a run that declared a workKey, swept),
//   - a value WITHOUT `at`: the per-run metrics row `__metrics__run:<id>:swept` that 0.18 writes for a run of an organization
//     whose id ends in `:swept` (run `a:swept` of organization `z9`), next to its `__metrics__done:<id>:swept` marker `{ at }`.
// 0.18's gate reads any key `<id>:swept` as a tombstone, so the upgrade converts all of them (it mirrors the gate); what the second
// run must do with them is nothing. Notes: notes-r4-<backend>.json (every `:swept` key and its value as 0.18 left it).
//
//   GNL_018_ROOT=/path/to/0.18.0 node generate/0.18.0-r4.mjs                       # SQLite
//   GNL_PG_URL=… GNL_PG_DUMP='docker exec -i <container> pg_dump' node generate/0.18.0-r4.mjs --backend postgres
// The SQLite file is reproducible byte for byte; the Postgres dump is not (the metrics rows' `finalizedAt` follows the real clock there).
// A child process of this file (R4_CHILD=1) is the 0.18.0 side, with the clock fixed (deterministic.mjs).
import { mkdirSync, rmSync, copyFileSync, writeFileSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { execSync, spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { install018, loader018 } from './load-0.18.0.mjs';
import { stores, fixtureFile } from './k7a-r3-stores.mjs';
import * as R from './k7a-r3.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const NAME = 'r4-shapes';
/** [organization, run id, extra runDurable options]. */
const WORLD = [
  ['', 'p1', {}], ['', 'p2:cfg', {}], ['acme', 'p3', {}],
  ['', 'wk-resource', { workKey: 'invoice-r4-1', workScope: { kind: 'resource', value: 'u1' } }],
  ['', 'wk-org', { workKey: 'invoice-r4-2', workScope: { kind: 'org', value: 'z9' } }],
  ['', 'ms:swept', {}], ['z9', 'a:swept', {}], ['z9', 'k', {}], ['z9', 'k:swept', {}],
];
const ORGS = ['acme', 'z9'];

if (process.env.R4_CHILD === '1') {
  const env = process.env;
  if (globalThis.Date.name === 'FixedDate') (await import('./deterministic.mjs')).setClock(R.T_0180);
  const { load, require } = loader018(env.GNL_018_ROOT);
  const d = await load('durable');
  const stop = require('ai').stepCountIs(4);
  console.warn = () => {};
  const lib = await load('durable', { sqlite: 'sqlite-storage.js', pg: 'postgres-storage.js' }[env.STORE]);
  const storage = env.STORE === 'sqlite' ? new lib.SqliteStorage(env.URL) : new lib.PostgresStorage({ connectionString: env.URL });
  const root = d.toJournal(storage.runs);
  await root.listKeys('__warm__');
  const out = (x) => console.log('RESULT ' + JSON.stringify(x));
  try {
    if (env.ACTION === 'world') {
      const { call } = R.rig(d, stop);
      const notBorn = [];
      for (const [s, id, extra] of WORLD) { const r = await call(root, s, id, 'go', extra); if (r.outcome !== 'ran') notBorn.push(`${R.tag(s, id)}=${r.outcome}`); }
      const now = Date.now() + 3_600_000;
      await d.sweepRuns(root, { olderThanMs: 1, now, tombstones: true });
      for (const o of ORGS) await d.sweepRuns(d.withOrg(root, o), { olderThanMs: 1, now, tombstones: true });
      out({ notBorn });
    } else {
      const keys = (await root.listKeys('')).filter((k) => k.endsWith(':swept')).sort();
      const values = {};
      for (const k of keys) values[k] = await root.get(k);
      out({ values });
    }
  } finally { await storage.close?.(); }
  process.exit(0);
}

const argv = process.argv.slice(2);
const backend = argv[argv.indexOf('--backend') + 1] === 'postgres' ? 'postgres' : 'sqlite';
const kind = backend === 'postgres' ? 'pg' : 'sqlite';
const outDir = resolve(join(here, '..', 'fixtures', R.VERSION));
mkdirSync(outDir, { recursive: true });
const root = process.env.GNL_018_ROOT ? resolve(process.env.GNL_018_ROOT) : install018();
const { require: req } = loader018(root);
const st = stores({ req, pgUrl: process.env.GNL_PG_URL, prefix: 'gnl_fixture_018r4' });

function child(store, action) {
  const pre = ['--import', pathToFileURL(join(here, 'deterministic.mjs')).href];
  const r = spawnSync(process.execPath, ['--no-warnings', ...pre, fileURLToPath(import.meta.url)], {
    encoding: 'utf8', maxBuffer: 64 << 20, env: { ...process.env, R4_CHILD: '1', GNL_018_ROOT: root, ACTION: action, ...store.env },
  });
  const line = r.stdout.split('\n').find((l) => l.startsWith('RESULT '));
  if (!line) throw new Error(`0.18.0 ${action}: ${r.stdout}${r.stderr}`.slice(-2000));
  return JSON.parse(line.slice(7));
}
try {
  const s = await st.fresh(kind);
  const w = child(s, 'world');
  if (w.notBorn.length) throw new Error(`not born: ${w.notBorn.join(', ')}`);
  const target = join(outDir, fixtureFile(kind, NAME));
  if (kind === 'sqlite') {
    const db = new DatabaseSync(s.env.URL); db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); db.close();
    for (const x of ['-wal', '-shm']) rmSync(s.env.URL + x, { force: true });
    copyFileSync(s.env.URL, target);
  } else {
    const u = new URL(s.env.URL);
    const sql = execSync(`${process.env.GNL_PG_DUMP ?? 'pg_dump'} --no-owner --no-privileges --no-comments --inserts --rows-per-insert=1 -U ${u.username || 'postgres'} ${s.db}`, { encoding: 'utf8', maxBuffer: 256 << 20 });
    const kept = sql.split('\n').filter((l) => !/^(--|SET |SELECT pg_catalog\.set_config|\\restrict|\\unrestrict)/.test(l)).join('\n').replace(/\n{3,}/g, '\n\n');
    writeFileSync(target, `-- Written by packages/upgrade-tests/generate/0.18.0-r4.mjs --backend postgres. Do not edit.\nSET check_function_bodies = false;\n${kept.trim()}\n`);
  }
  const f = await st.restore(kind, target);
  const { values } = child(f, 'keys');
  writeFileSync(join(outDir, `notes-r4-${backend}.json`), `${JSON.stringify({ writtenBy: 'packages/upgrade-tests/generate/0.18.0-r4.mjs', version: R.VERSION, clockStart: new Date(R.T_0180).toISOString(), values }, null, 1)}\n`);
  console.log(fixtureFile(kind, NAME), Object.keys(values).length, 'keys ending in :swept');
} finally { await st.dropAll(); }
process.exit(0);
