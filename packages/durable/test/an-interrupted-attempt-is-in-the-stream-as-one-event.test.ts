// Ruling Y4 (K-1 round 6; X5): the event stream has one `tool-attempt` per attempt RECORD. An attempt a kill cut off
// (the process died at the start of its body, so the attempt never wrote an outcome) is in the stream too: ONE
// `tool-attempt` without `error` and with `interrupted: true`, emitted by the continuation BEFORE the next attempt's
// event. Numbers are 1..N without gaps, N is the call's record's `attempts`.
//
// What X5's cells (a-tool-attempt-event-is-written-once-per-recorded-attempt.test.ts) already pin: the numbers 1..3 in
// stream order for a kill at the start of body 2 (they skip the error check for that cell: `errors: false`). Not
// pinned there, pinned here: the interrupted attempt's event has NO `error` and `interrupted: true`, every other event
// has no `interrupted: true`, and the interrupted event sits right before the next attempt's event (its position in the
// stream is its number minus one: the stream is read in order, so "before the next attempt's event" is the order).
//
// Real things: real OS processes (fixtures/an-interrupted-attempt-event-worker.ts, a copy of X5's worker that also
// reports `interrupted`), real Postgres (GNL_PG_URL), the executor path (createGnl). The kill is the process killing
// itself (SIGKILL, exact pid) at the start of body number `killN`, counted by a DB counter.
//
// PROPOSED SURFACE: the event data field `interrupted: true` on `tool-attempt` (Y4: "without `error` and with
// `interrupted: true`").
import { describe, it, expect, afterEach } from 'vitest';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { createDatabaseSync } from '../../../test/support/pg-admin.js';
import { PG_BASE, runProcess, type Exit } from './outcome-unknown/harness.js';

const here = dirname(fileURLToPath(import.meta.url));
const WORKER = join(here, 'fixtures', 'an-interrupted-attempt-event-worker.ts');
const pgPath = createRequire(join(here, '..', 'package.json')).resolve('pg');
interface Env { name: string; url: string; dir: string }
const envs: Env[] = [];
let seq = 0;
afterEach(() => {
  for (const e of envs.splice(0)) {
    rmSync(e.dir, { recursive: true, force: true });
    try { execFileSync(process.execPath, ['-e', 'const pg=require(process.argv[1]);const c=new pg.Client({connectionString:process.env.GNL_PG_URL});c.connect().then(()=>c.query("DROP DATABASE IF EXISTS "+process.argv[2])).then(()=>c.end(),(e)=>{console.error(e.message);process.exit(1)})', pgPath, e.name], { stdio: 'pipe' }); } catch { /* best effort */ }
  }
});
function newEnv(): Env {
  const name = `t6k1_y146c_${process.pid}_${Date.now().toString(36)}_${seq++}`;
  const dir = mkdtempSync(join(tmpdir(), 'gnl-y146c-'));
  const env = { name, url: createDatabaseSync(name), dir };
  envs.push(env);
  return env;
}
const turn = (env: Env, c: { runId: string; fails: number; killN: number }): Promise<Exit> => {
  const result = join(env.dir, `y4-${seq++}.json`);
  return runProcess(WORKER, { db: env.url, result, killMode: 'body-start', ...c }, result);
};

const cells: Array<{ name: string; fails: number; killN: number; errors: boolean[] }> = [
  { name: 'killed at the start of body 2 (attempt 1 failed and is recorded), the call ends in success on attempt 3', fails: 2, killN: 2, errors: [true, false, false] },
  { name: 'killed at the start of body 2, every later attempt fails (the call ends at the ceiling)', fails: -1, killN: 2, errors: [true, false, true] },
  { name: 'killed at the start of body 1 (nothing recorded but the running attempt), the call ends in success on attempt 3', fails: 2, killN: 1, errors: [false, true, false] },
];

describe.skipIf(!PG_BASE)('Y4 · the attempt a kill cut off is one `tool-attempt` without `error`, `interrupted: true`, before the next attempt\'s event (createGnl, real processes, real Postgres)', () => {
  for (const c of cells) {
    it(c.name, { timeout: 120_000 }, async () => {
      const env = newEnv();
      const runId = `y4-${process.pid}-${seq++}`;
      const first = await turn(env, { runId, fails: c.fails, killN: c.killN });
      expect(first.signal, `setup: the first process killed itself at the start of body ${c.killN}: ${JSON.stringify(first.result)} ${first.stderr.slice(-300)}`).toBe('SIGKILL');
      const last = await turn(env, { runId, fails: c.fails, killN: c.killN });
      const res = last.result;
      expect(res?.ok, `the takeover completes the run: ${JSON.stringify(res)} ${last.stderr.slice(-300)}`).toBe(true);
      const ev = res.attempts as Array<{ attempt: number; error: string | null; interrupted: boolean | null; keys: string[] }>;
      console.log(`[y4] ${c.name}: ${JSON.stringify(ev)} record=${JSON.stringify(res.record)}`);
      expect(res.record?.attempts, `setup: the record counts the three attempts: ${JSON.stringify(res.record)}`).toBe(3);
      expect(ev.map((a) => a.attempt), `numbers 1..3 in stream order, no gap, no duplicate: ${JSON.stringify(ev)}`).toEqual([1, 2, 3]);
      const cut = c.killN; // the attempt whose body the kill cut off
      expect(ev[cut - 1]!.error, `the interrupted attempt ${cut} carries no error: ${JSON.stringify(ev)}`).toBeNull();
      expect(ev[cut - 1]!.interrupted, `the interrupted attempt ${cut} is marked \`interrupted: true\` (event data keys: ${JSON.stringify(ev[cut - 1]!.keys)})`).toBe(true);
      expect(ev.filter((a) => a.interrupted === true).map((a) => a.attempt), 'only the cut-off attempt is marked interrupted').toEqual([cut]);
      expect(ev.map((a) => a.error !== null), `which attempts carry an error: ${JSON.stringify(ev)}`).toEqual(c.errors.map((_, i) => (i === cut - 1 ? false : c.errors[i]!)));
    });
  }
});
