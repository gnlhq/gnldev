// ONE process of the current code that runs `gnl upgrade --only legacy-tombstones` (with the steps before it) on a store and is SIGKILLed before or after its
// n-th write, counted at the driver (every INSERT/UPDATE/DELETE/COMMIT: node:sqlite prepared statements and exec, pg Client.query),
// so the cell does not depend on how the step groups its writes. Spawned by k7a-r3-the-upgrade-survives-sigkill.test.ts.
//   env STORE sqlite|pg, URL, CRASH `<n>:before|after` (absent: run to the end), PLAIN=1 (a plain `storage.upgrade()`, every due step,
//   instead of the step by name). Prints `STMT <n> …` per write, then `DONE`.
import { createRequire } from 'node:module';
import * as d from '@gnldev/durable';
import { SqliteStorage } from '@gnldev/durable/sqlite';
import { PostgresStorage } from '@gnldev/durable/postgres';

const env = process.env;
const fromDurable = createRequire(createRequire(import.meta.url).resolve('@gnldev/durable'));
const crash = /^(\d+):(before|after)$/.exec(env.CRASH ?? '');
let n = 0; let counting = false;
const MUTATES = /^\s*(?:WITH\b[\s\S]*?\)\s*)?(?:INSERT|UPDATE|DELETE|TRUNCATE|REPLACE)\b|^\s*COMMIT\b/i;
const counted = (text) => {
  if (!counting || !MUTATES.test(text)) return undefined;
  const my = ++n; console.log(`STMT ${my} ${text.replace(/\s+/g, ' ').slice(0, 80)}`);
  const hit = !!crash && Number(crash[1]) === my;
  return { before: () => { if (hit && crash[2] === 'before') process.kill(process.pid, 'SIGKILL'); }, after: () => { if (hit && crash[2] === 'after') process.kill(process.pid, 'SIGKILL'); } };
};
if (env.STORE === 'sqlite') {
  const { DatabaseSync, StatementSync } = await import('node:sqlite');
  const run = StatementSync.prototype.run;
  StatementSync.prototype.run = function (...a) { const c = counted(this.sourceSQL ?? ''); c?.before(); const o = run.apply(this, a); c?.after(); return o; };
  const exec = DatabaseSync.prototype.exec;
  DatabaseSync.prototype.exec = function (sql) { const c = counted(sql); c?.before(); const o = exec.call(this, sql); c?.after(); return o; };
} else {
  const pg = fromDurable('pg');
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
const storage = env.STORE === 'sqlite' ? new SqliteStorage(env.URL) : new PostgresStorage({ connectionString: env.URL });
// A store not upgraded yet is refused by every read (there is no key read left to warm it with): the upgrade's own connection is the first.
try {
  counting = true;
  await storage.upgrade(env.PLAIN === '1' ? undefined : { only: ['legacy-rename', 'legacy-debt-notes', 'legacy-counters', 'legacy-tombstones'] });
  counting = false;
  console.log('DONE');
} finally {
  counting = false;
  await storage.close().catch(() => undefined);
}
process.exit(0);
