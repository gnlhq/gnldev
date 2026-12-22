// One OS process that runs retention (`sweepRuns`, no tombstone option, as a default install calls it) on a
// real Postgres, and is SIGKILLed at an exact SQL statement of the sweep. Statements are numbered at the
// driver (`pg.Client.prototype.query`), so the test does not depend on how the engine groups its writes:
// however the sweep is built, every write it sends to the database is a crash point, before and after.
//
// env: PG_URL, NOW (ms; the clock the sweep runs at), CRASH (`<n>:before|after`; absent = run to the end).
// Output: `STMT <n> <first 90 chars>` per counted statement, then `DONE <purged count>`.
import { createRequire } from 'node:module';
import { PostgresStorage } from '../../src/postgres-storage.js';
import { sweepRuns, toJournal } from '../../src/index.js';

const env = process.env;
const pg = createRequire(import.meta.url)('pg');
const storage = new PostgresStorage({ connectionString: env.PG_URL! });
const journal = toJournal(storage.runs);
await journal.listRuns(); // schema and pool are up before counting starts

const crash = /^(\d+):(before|after)$/.exec(env.CRASH ?? '');
let n = 0;
let counting = false;
const textOf = (a: unknown): string => (typeof a === 'string' ? a : (a as { text?: string })?.text ?? '');
// A statement that changes the database: a write, or the COMMIT that makes a transaction's writes real.
const MUTATES = /^\s*(?:WITH\b[\s\S]*?\)\s*)?(?:INSERT|UPDATE|DELETE|TRUNCATE)\b|^\s*COMMIT\b/i;
const original = pg.Client.prototype.query;
pg.Client.prototype.query = function (this: unknown, ...args: unknown[]) {
  const text = textOf(args[0]);
  if (!counting || !MUTATES.test(text)) return original.apply(this, args);
  const my = ++n;
  console.log(`STMT ${my} ${text.replace(/\s+/g, ' ').slice(0, 90)}`);
  const target = crash && Number(crash[1]) === my;
  if (target && crash![2] === 'before') process.kill(process.pid, 'SIGKILL');
  const afterwards = () => { if (target && crash![2] === 'after') process.kill(process.pid, 'SIGKILL'); };
  // A pool's own `query(text, values)` reaches the client in callback form; a transaction's client is awaited.
  const last = args[args.length - 1];
  if (typeof last === 'function') {
    args[args.length - 1] = (...cbArgs: unknown[]) => { afterwards(); return (last as (...a: unknown[]) => unknown)(...cbArgs); };
    return original.apply(this, args);
  }
  const out = original.apply(this, args);
  if (!(out && typeof out.then === 'function')) return out;
  return out.then((r: unknown) => { afterwards(); return r; });
};

counting = true;
const res = await sweepRuns(journal as never, { olderThanMs: 3_600_000, now: Number(env.NOW) } as never);
counting = false;
console.log(`DONE ${res.purged.length}`);
await storage.close();
