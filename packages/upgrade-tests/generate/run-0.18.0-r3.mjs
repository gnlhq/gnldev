// ONE process of the published 0.18.0 (GNL_018_ROOT, see load-0.18.0.mjs) on a real store, for K-7a R3: the generator
// (0.18.0-r3.mjs) writes and asks its fixtures with it, and test/mixed-0.18.0 asks a store the current code upgraded.
// A child process, so the two versions never share a module cache.
//   env STORE sqlite|pg|mysql|mongo, URL (file / connection string), DB (MongoDB database), ACTION:
//     world | probe (SET=world|half, IDS=JSON tags to narrow) | keys | sched-world | sched-run (POLLS) | sched-b (POLLS)
//     cost-template | half-births | half-sweep (CRASH=<n>:before|after: SIGKILL at that write, counted at the driver)
// Prints `STMT <n> …` per counted write (half-sweep) and one line `RESULT <json>`.
import { loader018 } from './load-0.18.0.mjs';
import * as R from './k7a-r3.mjs';

const env = process.env;
// Under the generator (deterministic.mjs imported first) the clock starts on the day 0.18.0 was released.
if (globalThis.Date.name === 'FixedDate') (await import('./deterministic.mjs')).setClock(R.T_0180);
const { load, require } = loader018(env.GNL_018_ROOT);
const d = await load('durable');
const { stepCountIs } = require('ai');
const stop = stepCountIs(4);
console.warn = () => {};

// A write counter at the driver, armed only for half-sweep (any grouping of the sweep's writes is a point).
const crash = /^(\d+):(before|after)$/.exec(env.CRASH ?? '');
let n = 0; let counting = false;
const MUTATES = /^\s*(?:WITH\b[\s\S]*?\)\s*)?(?:INSERT|UPDATE|DELETE|TRUNCATE|REPLACE)\b|^\s*COMMIT\b/i;
const counted = (text) => {
  if (!counting || !MUTATES.test(text)) return undefined;
  const my = ++n; console.log(`STMT ${my} ${text.replace(/\s+/g, ' ').slice(0, 80)}`);
  const hit = !!crash && Number(crash[1]) === my;
  return { before: () => { if (hit && crash[2] === 'before') process.kill(process.pid, 'SIGKILL'); }, after: () => { if (hit && crash[2] === 'after') process.kill(process.pid, 'SIGKILL'); } };
};
if (env.ACTION === 'half-sweep') {
  if (env.STORE === 'sqlite') {
    const { DatabaseSync, StatementSync } = await import('node:sqlite');
    const run = StatementSync.prototype.run;
    StatementSync.prototype.run = function (...a) { const c = counted(this.sourceSQL ?? ''); c?.before(); const o = run.apply(this, a); c?.after(); return o; };
    const exec = DatabaseSync.prototype.exec;
    DatabaseSync.prototype.exec = function (sql) { const c = counted(sql); c?.before(); const o = exec.call(this, sql); c?.after(); return o; };
  } else {
    const pg = require('pg');
    const q = pg.Client.prototype.query;
    pg.Client.prototype.query = function (...args) {
      const c = counted(typeof args[0] === 'string' ? args[0] : args[0]?.text ?? '');
      if (!c) return q.apply(this, args);
      c.before();
      const last = args[args.length - 1];
      if (typeof last === 'function') { args[args.length - 1] = (...cb) => { c.after(); return last(...cb); }; return q.apply(this, args); }
      const out = q.apply(this, args);
      return out && typeof out.then === 'function' ? out.then((r) => { c.after(); return r; }) : out;
    };
  }
}

const storageFile = { sqlite: 'sqlite-storage.js', pg: 'postgres-storage.js', mysql: 'mysql-storage.js', mongo: 'mongo-storage.js' }[env.STORE];
const lib = await load('durable', storageFile);
const storage = env.STORE === 'sqlite' ? new lib.SqliteStorage(env.URL)
  : env.STORE === 'pg' ? new lib.PostgresStorage({ connectionString: env.URL })
  : env.STORE === 'mysql' ? new lib.MysqlStorage({ connectionString: env.URL })
  : new lib.MongoStorage({ connectionString: env.URL, database: env.DB });
const root = d.toJournal(storage.runs);
await root.listKeys('__warm__');
const out = (x) => console.log('RESULT ' + JSON.stringify(x));

try {
  const a = env.ACTION;
  if (a === 'world') out(await R.writeWorld(d, stop, root));
  else if (a === 'probe') {
    let probes = env.SET === 'half' ? R.HALF_PROBES : R.PROBES;
    if (env.IDS) { const only = JSON.parse(env.IDS); probes = probes.filter(([s, id]) => only.includes(R.tag(s, id))); }
    out(await R.probe(d, stop, root, probes, { tombstonePolicy: 'reject' }));
  } else if (a === 'keys') out(await root.listKeys(''));
  else if (a.startsWith('sched-')) {
    const S = await load('scheduler');
    if (a === 'sched-world') out(await R.schedWorld(d, S, stop, root));
    else if (a === 'sched-run') out(await R.schedContinue(d, S, stop, root, Number(env.POLLS ?? 10)));
    else out(await R.schedScriptB(d, S, stop, root, { v018: true, polls: Number(env.POLLS ?? 8) }));
  } else if (a === 'cost-template') out(await R.writeCostTemplate(d, stop, root));
  else if (a === 'half-births') { const { call } = R.rig(d, stop); for (const id of R.HALF) await call(root, '', id); out({ born: R.HALF }); }
  else if (a === 'half-sweep') {
    counting = true;
    const r = await d.sweepRuns(root, { olderThanMs: 1, now: Date.now() + 3_600_000, tombstones: true });
    counting = false;
    out({ purged: r.purged, writes: n });
  } else throw new Error(`unknown ACTION ${a}`);
} finally {
  counting = false;
  await storage.close?.();
}
process.exit(0);
