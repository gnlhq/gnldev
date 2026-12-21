// Ruling X5 (K-1, round 6, from the fourth verification D5): after a kill, the run's event stream holds exactly ONE
// `tool-attempt` per recorded attempt, numbered 1..N in order (no duplicate, no gap), and N is the call's record's
// `attempts` - the continuation reconciles the stream with the record before the next attempt (Q6.2: "every attempt is
// visible"; "the developer can say it tried 3 times").
//
// Today (RED where the event of a recorded attempt was never written): the event is written after the record, apart
// and unawaited, so a kill between the record and the event loses the event for good; the verifier measured [2,3] after
// a kill following attempt 1's record, [1,3] following attempt 2's, and no success event after the success record.
//
// Real things, because the claim is about a process dying: real OS processes (fixtures/a-tool-attempt-event-per-
// recorded-attempt-worker.ts, exact pid), real Postgres (GNL_PG_URL), the executor path (createGnl: the run's event log
// is written there; events exist only on that path today, which K-1 does not widen). The kill is deterministic: the
// process kills itself (SIGKILL) right after the journal write of the attempt's record resolved, or at the start of
// the next body (counted by a DB counter).
//
// PROPOSED SURFACE: none (the event `tool-attempt` and `attempts` on the record are the accepted Q6 surface).
import { describe, it, expect, afterEach } from 'vitest';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PG_BASE, freshDb, runProcess, type Db } from './outcome-unknown/harness.js';

const WORKER = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'a-tool-attempt-event-per-recorded-attempt-worker.ts');
const dbs: Db[] = [];
afterEach(() => { dbs.splice(0).forEach((d) => d.drop()); });
let seq = 0;
const rid = (tag: string) => `x5-${tag}-${process.pid}-${seq++}`;

interface Cfg { runId: string; fails: number; killMode: 'none' | 'after-record' | 'after-success-record' | 'body-start'; killN: number }
function turn(db: Db, c: Cfg) {
  const result = join(db.dir, `x5-${seq++}.json`);
  return runProcess(WORKER, { db: db.url, result, ...c }, result);
}

const cells: Array<{ name: string; fails: number; killMode: Cfg['killMode']; killN: number; errors?: boolean }> = [
  { name: 'killed right after attempt 1\'s failed record, the call ends in success on attempt 3', fails: 2, killMode: 'after-record', killN: 1 },
  { name: 'killed right after attempt 2\'s failed record, the call ends in success on attempt 3', fails: 2, killMode: 'after-record', killN: 2 },
  { name: 'killed right after attempt 1\'s failed record, every attempt fails (the call ends at the ceiling)', fails: -1, killMode: 'after-record', killN: 1 },
  { name: 'killed right after attempt 2\'s failed record, every attempt fails (the call ends at the ceiling)', fails: -1, killMode: 'after-record', killN: 2 },
  { name: 'killed right after the SUCCEEDED record of attempt 3', fails: 2, killMode: 'after-success-record', killN: 3 },
  // The attempt a kill interrupted counts against maxRetries (V4), so it is a recorded attempt (a running record with
  // attempts: 2) and the stream must show it: QUESTION to the architect, see the report. (A kill at the start of body 3
  // leaves nothing to continue: three attempts started, the outcome is asked - not this ruling's matter.)
  { name: 'killed at the start of body 2 (attempt 1 is recorded; the interrupted attempt 2 counts), the call ends in success on attempt 3', fails: 2, killMode: 'body-start', killN: 2, errors: false },
  { name: 'control · no kill: three attempts, three events', fails: 2, killMode: 'none', killN: 0 },
];

describe.skipIf(!PG_BASE)('X5 · after a kill and a takeover the event stream holds one tool-attempt per recorded attempt, 1..N in order, N == the record\'s attempts (createGnl, real processes, real Postgres)', () => {
  for (const c of cells) {
    it(c.name, { timeout: 120_000 }, async () => {
      const db = freshDb(); dbs.push(db);
      const runId = rid(c.killMode);
      const first = await turn(db, { runId, fails: c.fails, killMode: c.killMode, killN: c.killN });
      if (c.killMode !== 'none') expect(first.signal, `setup: the first process killed itself at the boundary: ${JSON.stringify(first.result)} ${first.stderr.slice(-300)}`).toBe('SIGKILL');
      const last = c.killMode === 'none' ? first : await turn(db, { runId, fails: c.fails, killMode: c.killMode, killN: c.killN });
      const res = last.result;
      expect(res?.ok, `the takeover completes the run: ${JSON.stringify(res)} ${last.stderr.slice(-300)}`).toBe(true);
      expect(res.record, `the call has a final record: ${JSON.stringify(res)}`).toBeTruthy();
      const n: number = res.record.attempts;
      expect(n, `the record states how many attempts were made (and the ceiling is 3): ${JSON.stringify(res.record)}`).toBe(3);
      const numbers = (res.attempts as Array<{ attempt: number }>).map((a) => a.attempt);
      expect(numbers, `the event stream holds exactly one tool-attempt per recorded attempt, 1..${n} in order (events: ${JSON.stringify(res.attempts)})`).toEqual(Array.from({ length: n }, (_, i) => i + 1));
      expect(new Set((res.attempts as Array<{ toolCallId: string }>).map((a) => a.toolCallId)).size, 'all about the same call').toBe(1);
      if (c.errors === false) return;
      const errors = (res.attempts as Array<{ error: string | null }>).map((a) => a.error !== null);
      const failedLast = c.fails < 0;
      expect(errors, `attempts 1 and 2 carry their error${failedLast ? ', and so does the last' : '; the last, which succeeded, carries none'}: ${JSON.stringify(res.attempts)}`).toEqual([true, true, failedLast]);
    });
  }
});
