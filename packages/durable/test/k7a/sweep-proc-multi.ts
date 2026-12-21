// One OS process that runs retention (`sweepRuns`, default options) on a real store and is SIGKILLed at an exact
// write of the sweep. Counted at the DRIVER, so the test does not depend on how the engine groups its writes:
//   STORE=pg     every INSERT/UPDATE/DELETE/COMMIT sent through `pg.Client.prototype.query`
//   STORE=sqlite every INSERT/UPDATE/DELETE run through a prepared statement, and every COMMIT executed
// env: STORE, URL (postgres url or sqlite file), NOW (ms), CRASH (`<n>:before|after`; absent = run to the end),
//      ACTION (`upgrade` runs the upgrade's steps up to and including `legacy-tombstones` on a 0.18 database, instead of the sweep).
// Output: `STMT <n> <first 90 chars>` per counted write, then `DONE <purged count>`.
import { createRequire } from 'node:module';
import { PostgresStorage } from '../../src/postgres-storage.js';
import { SqliteStorage } from '../../src/sqlite-storage.js';
import { sweepRuns, toJournal } from '../../src/index.js';

const env = process.env;
const req = createRequire(import.meta.url);
const storage: any = env.STORE === 'sqlite' ? new SqliteStorage(env.URL!) : new PostgresStorage({ connectionString: env.URL! });
const journal = toJournal(storage.runs);
if (env.ACTION !== 'upgrade') await journal.listRuns(); // schema and connections are up before counting starts (a 0.18 database is refused by any read until its upgrade)

const crash = /^(\d+):(before|after)$/.exec(env.CRASH ?? '');
let n = 0;
let counting = false;
const MUTATES = /^\s*(?:WITH\b[\s\S]*?\)\s*)?(?:INSERT|UPDATE|DELETE|TRUNCATE|REPLACE)\b|^\s*COMMIT\b/i;
const kill = () => process.kill(process.pid, 'SIGKILL');
const counted = (text: string): { target: boolean; before(): void; after(): void } | undefined => {
  if (!counting || !MUTATES.test(text)) return undefined;
  const my = ++n;
  console.log(`STMT ${my} ${text.replace(/\s+/g, ' ').slice(0, 90)}`);
  const target = !!crash && Number(crash[1]) === my;
  return { target, before: () => { if (target && crash![2] === 'before') kill(); }, after: () => { if (target && crash![2] === 'after') kill(); } };
};

if (env.STORE === 'sqlite') {
  const { DatabaseSync } = req('node:sqlite');
  const db = new DatabaseSync(':memory:');
  const stmt = Object.getPrototypeOf(db.prepare('select 1'));
  const run = stmt.run;
  stmt.run = function (this: { sourceSQL?: string }, ...a: unknown[]) {
    const c = counted(this.sourceSQL ?? '');
    c?.before();
    const out = run.apply(this, a);
    c?.after();
    return out;
  };
  const exec = DatabaseSync.prototype.exec;
  DatabaseSync.prototype.exec = function (this: unknown, sql: string) {
    const c = counted(sql);
    c?.before();
    const out = exec.call(this, sql);
    c?.after();
    return out;
  };
} else {
  const pg = req(createRequire(import.meta.url).resolve('pg'));
  const original = pg.Client.prototype.query;
  pg.Client.prototype.query = function (this: unknown, ...args: unknown[]) {
    const first = args[0];
    const c = counted(typeof first === 'string' ? first : (first as { text?: string })?.text ?? '');
    if (!c) return original.apply(this, args);
    c.before();
    const last = args[args.length - 1];
    if (typeof last === 'function') {
      args[args.length - 1] = (...cb: unknown[]) => { c.after(); return (last as (...a: unknown[]) => unknown)(...cb); };
      return original.apply(this, args);
    }
    const out = original.apply(this, args);
    return out && typeof out.then === 'function' ? out.then((r: unknown) => { c.after(); return r; }) : out;
  };
}

counting = true;
try {
if (env.ACTION === 'upgrade') {
  // The upgrade steps that carry 0.18's tombstones (`legacy-tombstones` and the steps before it), killed at an exact write.
  await storage.upgrade({ only: ['legacy-rename', 'legacy-debt-notes', 'legacy-counters', 'legacy-tombstones'] });
  counting = false;
  console.log('DONE upgrade');
} else {
  const res = await sweepRuns(journal as never, { olderThanMs: 3_600_000, now: Number(env.NOW) } as never);
  counting = false;
  console.log(`DONE ${res.purged.length}`);
}
} finally {
  counting = false;
  // Close what this process opened, however the work ended (a refused or failed step must not leave its pool for the rig's budget).
  await storage.close().catch(() => undefined);
}
