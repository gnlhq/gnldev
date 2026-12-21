#!/usr/bin/env node
// Writes the K-7a R3 fixtures (k7a-kararlar.md "Round R3", R-C1..R-C10) with the published 0.18.0, once, and records what 0.18.0
// answered while writing them (notes-r3-<backend>.json). ../test/from-0.18.0 opens them with the current code and compares.
//
//   node generate/0.18.0-r3.mjs                                  # SQLite; 0.18.0 installed from npm into a temp dir
//   GNL_018_ROOT=/path/to/0.18.0 node generate/0.18.0-r3.mjs     # an install from load-0.18.0.mjs
//   GNL_PG_URL=… GNL_PG_DUMP='docker exec -i <container> pg_dump' node generate/0.18.0-r3.mjs --backend postgres
//   GNL_MYSQL_URL=… GNL_MYSQL_DUMP='docker exec -i <container> mysqldump' node generate/0.18.0-r3.mjs --backend mysql
//   GNL_MONGO_URL='mongodb://…/?authSource=admin&directConnection=true' node generate/0.18.0-r3.mjs --backend mongo
//
// Fixtures (fixtures/0.18.0): `r3-world` (all four backends): the third verification's 34 swept ids and more, neighbours born
// after the sweep (k7a-r3.mjs). SQLite and Postgres also: `r3-half` — 0.18's own sweep SIGKILLed at the first write after which a
// run is half-swept (R-C9); `r3-sched` — a trigger next to neighbour schedules (R-C4 C4a); `r3-cost` — the rows the cost test
// replicates (R-C3). Notes: per id what 0.18 answered with its own gate (`tombstonePolicy: 'reject'`, asked on a store loaded
// from the fixture just written), the fires 0.18's scheduler runs, the kill point.
// Each 0.18 action is a child process (run-0.18.0-r3.mjs) with the clock, Math.random and randomUUID fixed (deterministic.mjs).
import { existsSync, mkdirSync, readdirSync, rmSync, copyFileSync, writeFileSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { execSync, spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { install018, loader018 } from './load-0.18.0.mjs';
import { stores, fixtureFile } from './k7a-r3-stores.mjs';
import * as R from './k7a-r3.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const flag = (n) => { const i = argv.indexOf(n); return i === -1 ? undefined : argv[i + 1]; };
const backend = flag('--backend') ?? 'sqlite';
const kind = { sqlite: 'sqlite', postgres: 'pg', mysql: 'mysql', mongo: 'mongo' }[backend];
if (!kind) throw new Error(`unknown --backend ${backend} (sqlite | postgres | mysql | mongo)`);
const outDir = resolve(flag('--out') ?? join(here, '..', 'fixtures', R.VERSION));
mkdirSync(outDir, { recursive: true });
const root = process.env.GNL_018_ROOT ? resolve(process.env.GNL_018_ROOT) : install018();
const { require: req } = loader018(root);
const st = stores({ req, pgUrl: process.env.GNL_PG_URL, mysqlUrl: process.env.GNL_MYSQL_URL, mongoUrl: process.env.GNL_MONGO_URL, prefix: 'gnl_fixture_018' });

function child(store, action, extra = {}) {
  // deterministic-bson.mjs is 0.16.0's (it patches GNL_016_ROOT's driver): the MongoDB fixture is not byte-for-byte reproducible.
  const pre = ['deterministic.mjs'].flatMap((f) => ['--import', pathToFileURL(join(here, f)).href]);
  const r = spawnSync(process.execPath, ['--no-warnings', ...pre, join(here, 'run-0.18.0-r3.mjs')], {
    encoding: 'utf8', maxBuffer: 64 << 20, env: { ...process.env, GNL_018_ROOT: root, ACTION: action, ...store.env, ...extra },
  });
  const out = `${r.stdout}${r.stderr}`;
  const line = r.stdout.split('\n').find((l) => l.startsWith('RESULT '));
  return { result: line ? JSON.parse(line.slice(7)) : undefined, signal: r.signal, status: r.status, out, writes: (r.stdout.match(/^STMT /gm) ?? []).length };
}
const must = (r, what) => { if (r.result === undefined) throw new Error(`0.18.0 ${what}: ${r.out.slice(-2000)}`); return r.result; };

/** SQLite: what the WAL holds goes into the file, so a copy of the file alone is the whole store. */
function checkpoint(file) {
  const db = new DatabaseSync(file); db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); db.close();
  for (const x of ['-wal', '-shm']) rmSync(file + x, { force: true });
}

async function dump(store, name) {
  const target = join(outDir, fixtureFile(kind, name));
  const by = `-- Written by packages/upgrade-tests/generate/0.18.0-r3.mjs --backend ${backend}. Do not edit.\n`;
  if (kind === 'sqlite') { checkpoint(store.env.URL); copyFileSync(store.env.URL, target); return; }
  if (kind === 'pg') {
    const u = new URL(store.env.URL);
    const sql = execSync(`${process.env.GNL_PG_DUMP ?? 'pg_dump'} --no-owner --no-privileges --no-comments --inserts --rows-per-insert=1 -U ${u.username || 'postgres'} ${store.db}`, { encoding: 'utf8', maxBuffer: 256 << 20 });
    const kept = sql.split('\n').filter((l) => !/^(--|SET |SELECT pg_catalog\.set_config|\\restrict|\\unrestrict)/.test(l)).join('\n').replace(/\n{3,}/g, '\n\n');
    // 0.18's schema has a SQL function whose body names a table created later in the dump: bodies are checked at the end.
    writeFileSync(target, `${by}SET check_function_bodies = false;\n${kept.trim()}\n`); return;
  }
  if (kind === 'mysql') {
    const u = new URL(process.env.GNL_MYSQL_URL); const pw = decodeURIComponent(u.password);
    const sql = execSync(`${process.env.GNL_MYSQL_DUMP ?? 'mysqldump'} --compact --skip-extended-insert --skip-dump-date --no-tablespaces --skip-comments -u${decodeURIComponent(u.username) || 'root'}${pw ? ` -p${pw}` : ''} ${store.db}`, { encoding: 'utf8', maxBuffer: 256 << 20, stdio: ['ignore', 'pipe', 'ignore'] });
    writeFileSync(target, `${by}${sql.split('\n').filter((l) => !/^\/\*!/.test(l)).join('\n').replace(/\n{3,}/g, '\n\n').trim()}\n`); return;
  }
  const { MongoClient, BSON } = req('mongodb');
  const c = new MongoClient(process.env.GNL_MONGO_URL);
  try {
    await c.connect(); const d = c.db(store.db); const canon = (v) => BSON.EJSON.stringify(v, { relaxed: false }); const lines = [];
    for (const coll of (await d.listCollections({}, { nameOnly: true }).toArray()).map((x) => x.name).filter((n) => n !== 'gnl_liveness_users').sort()) {
      const indexes = (await d.collection(coll).listIndexes().toArray()).map(({ v, ns, ...spec }) => spec).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      lines.push(`{"collection":${JSON.stringify(coll)},"indexes":${canon(indexes)}}`);
      for (const [, doc] of (await d.collection(coll).find({}).toArray()).map((x) => [canon(x._id), canon(x)]).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))) lines.push(doc);
    }
    writeFileSync(target, `${lines.join('\n')}\n`);
  } finally { await c.close(); }
}
const restored = (name) => st.restore(kind, join(outDir, fixtureFile(kind, name)));
const sweptOf = (keys) => keys.filter((k) => k.endsWith(':swept')).sort();

const notes = {};
try {
  // ── r3-world (R-C1, R-C2) ──
  {
    const s = await st.fresh(kind);
    const w = must(child(s, 'world'), 'world');
    await dump(s, 'r3-world');
    const f = await restored('r3-world');
    const keys = must(child(f, 'keys'), 'keys');
    notes.world = { notBorn: w.notBorn, keys: keys.length, sweptKeys: sweptOf(keys), answers: must(child(f, 'probe', { SET: 'world' }), 'probe') };
  }
  if (kind === 'sqlite' || kind === 'pg') {
    // ── r3-half (R-C9): 0.18's sweep stopped by SIGKILL at the first write after which a run is half-swept ──
    {
      const pre = await st.fresh(kind);
      must(child(pre, 'half-births'), 'half-births');
      if (kind === 'sqlite') checkpoint(pre.env.URL);
      const dry = await st.copy(pre);
      const writes = must(child(dry, 'half-sweep'), 'half-sweep').writes;
      await dry.drop();
      let found;
      const scanned = [];
      for (let k = 1; k <= writes && !found; k++) {
        for (const when of ['before', 'after']) {
          const c = await st.copy(pre);
          const r = child(c, 'half-sweep', { CRASH: `${k}:${when}` });
          const keys = must(child(c, 'keys'), 'keys');
          const half = R.halfSwept(keys, R.HALF);
          scanned.push(`${k}:${when}${r.signal === 'SIGKILL' ? '' : `(${r.signal ?? r.status})`}=${half.join(',') || '-'}`);
          if (half.length) {
            found = { crashAt: `${k}:${when}`, killed: r.signal === 'SIGKILL', writes, halfIds: half, keys: keys.filter((x) => R.HALF.some((id) => x.startsWith(`${id}:`))).sort() };
            await dump(c, 'r3-half');
            break;
          }
          await c.drop();
        }
      }
      if (!found) throw new Error(`no write of 0.18's sweep leaves a run half-swept: ${scanned.join(' ')}`);
      const f = await restored('r3-half');
      notes.half = { ...found, scanned, answers: must(child(f, 'probe', { SET: 'half' }), 'probe half') };
    }
    // ── r3-sched (R-C4 C4a) and the C4b script ──
    {
      const s = await st.fresh(kind);
      const w = must(child(s, 'sched-world'), 'sched-world');
      await dump(s, 'r3-sched');
      const f = await restored('r3-sched');
      const keys = must(child(f, 'keys'), 'keys');
      notes.sched = { build: w.build, sweptKeys: sweptOf(keys), ...must(child(f, 'sched-run', { POLLS: '10' }), 'sched-run') };
      notes.schedB = must(child(await st.fresh(kind), 'sched-b', { POLLS: '8' }), 'sched-b');
    }
    // ── r3-cost (R-C3) ──
    {
      const s = await st.fresh(kind);
      notes.cost = must(child(s, 'cost-template'), 'cost-template');
      await dump(s, 'r3-cost');
    }
  }
} finally {
  await st.dropAll();
}
for (const f of readdirSync(outDir)) if (f.endsWith('.gnl-procs')) rmSync(join(outDir, f), { recursive: true, force: true });
writeFileSync(join(outDir, `notes-r3-${backend}.json`), `${JSON.stringify({ writtenBy: 'packages/upgrade-tests/generate/0.18.0-r3.mjs', version: R.VERSION, clockStart: new Date(R.T_0180).toISOString(), notes }, null, 1)}\n`);
for (const f of readdirSync(outDir).filter((x) => x.includes('r3'))) console.log(f);
process.exit(0);
