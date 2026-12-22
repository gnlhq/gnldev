// Ruling R29 (K-1, round 4): a late result that arrives AFTER a person answered "it did not run".
//
// Scenario: one long-lived app process (fixtures/outcome-unknown-throw-late-gated-app.ts: executor running,
// `timeouts.toolMs` 500 ms). `pay` is side-effecting; its first execution lands its effect and then waits for
// a row the test writes (`release-1`) — so WHEN the body returns is decided by the test, through the store, not
// by a timer. While the run is parked on the outcome question, a person answers "it did not run"
// (`declareInDoubtNotDone`); only then does the test release the body, whose late success lands.
//
// Invariant pinned (the ruling leaves open WHICH story wins, so the test pins only that there is ONE):
//   - the run ends (completed), nobody left waiting;
//   - the call's record is not contradictory: it does not carry the answer "did not run" next to a success
//     that came from the execution that answer was about;
//   - the story the run's model was told is the story the record keeps (the model's final text names the
//     execution whose output the record holds);
//   - the effect rows equal what the record admits: 1 row when the record is the late success of execution 1;
//     2 rows only when the record is the output of execution 2 (the re-execution the answer asked for), and
//     then execution 1's late success did not overwrite it.
// Q2 (architect): the late success wins for its attempt; the answer stays readable as history (checked as PRESENCE only —
// the author's name, a note, and a time near the answer appear in the call's record or the keys beside it; the field
// names are the implementer's; PROPOSED SURFACE: the smallest shape that keeps them). A second cell: the answer
// starts attempt 2 (the old holder judged gone) and the old attempt's late result does not overwrite attempt 2's record.
// A control asserts the same flow WITHOUT the answer: the late success alone completes the run, one effect.
//
// Finding written into the test: while the body's process lives, `pendingWork` lists the call under `running`, not
// `inDoubt` (its holder is alive; a frozen process keeps its liveness too), so the answer is given on the call
// taken from its record in the shape a listing gives. Today the run does not re-run the tool because of the
// answer while the attempt is alive (it meets "being executed by another executor"), and the late success
// replaces the record, answer included: one story, one effect.
//
// AO1 (round 13): the answer is now refused while the store knows the holder's process is alive (Q2, AJ1). So the R29
// cell's setup is corrected, its meaning kept: the holder is NOT known alive when the person answers — its claim is
// made to name no process (the shape a holder writes on a store without process liveness: no `proc`/`hold` stamp), the
// answer is accepted, then the body's late success lands → one story. A second cell asserts the same answer over the
// live holder (its claim as it wrote it) is refused, nothing is written, and the late success completes the run alone.
//
// PROPOSED SURFACE: none beyond today's API.
import { describe, it, expect, afterEach } from 'vitest';
import { join, dirname } from 'node:path';
import { writeFileSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { helperPool } from '../../../test/support/pg-admin.js';
import { PG_BASE, freshDb, effects, observe, sleep, type Db } from './fixtures/outcome-unknown-throw-harness.js';
import { startServer, type Server } from './outcome-unknown/harness.js';
import { PostgresStorage } from '../src/postgres-storage.js';
import { declareInDoubtNotDone } from '../src/index.js';
import { scopeOf } from '../src/store-scope.js';
import { engineOf } from '../src/store/port.js';
import { recordOfRow } from '../src/call-row.js';
import { ageCallRows } from './store-side-rows.js';

const APP = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'outcome-unknown-throw-late-gated-app.ts');
const RUN = 'late-gated-1';
const NOTE = 'r29-answer-note-did-not-run';
const dbs: Db[] = [];
const servers: Server[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) { s.kill(); await s.died; }
  dbs.splice(0).forEach((d) => d.drop());
});

async function until<T>(what: string, f: () => Promise<T | undefined | false>, ms = 30_000): Promise<T> {
  const end = Date.now() + ms;
  while (Date.now() < end) { const v = await f(); if (v) return v as T; await sleep(100); }
  throw new Error(`setup: timed out waiting for ${what}`);
}

/** The database's store through a handle of its own: the call's row and record as the engine reads them. */
async function withStore<T>(db: Db, f: (storage: any, s: Awaited<ReturnType<typeof scopeOf>>) => Promise<T>): Promise<T> {
  const storage: any = new PostgresStorage({ connectionString: db.url });
  storage.pool?.on?.('error', () => {});
  try { return await f(storage, await scopeOf(storage.runs, 'test')); } finally { await storage.close?.().catch(() => {}); }
}
async function story(db: Db) {
  return withStore(db, async (_storage, s) => {
    const rows = (await s.store.toolCalls.listRunCalls({ ...s.at, runId: RUN } as never)).filter((r) => r.toolName === 'pay');
    const row = rows[0];
    const record: any = recordOfRow(row);
    return { row, record, toolKey: row ? `${RUN}:tool:${row.toolCallId}` : undefined };
  });
}
/** The call's row, serialized, with the rows beside it (side rows, the run's tool rows): where a history of the answer could live. */
async function keysAround(db: Db): Promise<string[]> {
  return withStore(db, async (_storage, s) => {
    const out: string[] = (await s.store.toolCalls.listRunCalls({ ...s.at, runId: RUN } as never)).map((r) => `${r.callId} ${JSON.stringify(r, (_k, v) => (typeof v === 'bigint' ? v.toString() : v))}`);
    return out;
  });
}
/** The claim made to name no process (the shape a holder writes on a store without process liveness), its age unchanged; `aged`: its stamps also moved into the past (the store's clock passing), on the call row and its side rows. */
async function nameNoProcess(db: Db, aged = 0): Promise<void> {
  await withStore(db, async (storage, s) => {
    const e = engineOf(s.store);
    if (e.family !== 'sql') throw new Error('setup: a Postgres cell');
    for (const t of ['tool_calls', 'call_claims']) await e.query(`UPDATE ${e.dialect.table(t)} SET ${e.dialect.id('holder_process_id')} = NULL WHERE ${e.dialect.id('org_id')} = $1`, [s.at.orgId ?? '']);
    if (aged > 0) await ageCallRows(storage.runs, aged);
  });
}
async function executions(db: Db): Promise<Array<{ n: number; returned: string | null }>> {
  const pool = helperPool(db.url);
  try { return (await pool.query('SELECT n, returned FROM late_executions ORDER BY n')).rows; } finally { await pool.end(); }
}
async function release(db: Db) {
  const pool = helperPool(db.url);
  try { await pool.query(`INSERT INTO late_gate (name) VALUES ('release-1') ON CONFLICT DO NOTHING`); } finally { await pool.end(); }
}
describe.skipIf(!PG_BASE)('R29 · a late result after "it did not run" is one story', () => {
  it('control: the late success alone completes the run, one effect', { timeout: 120_000 }, async () => {
    const db = freshDb(); dbs.push(db);
    const app = await startServer(APP, db, { toolMs: 500 }); servers.push(app);
    await until('the first execution', async () => (await effects(db)) >= 1);
    await release(db);
    const st = await until('the run to complete', async () => (await observe(db, RUN)).status === 'completed' ? 'completed' : undefined, 20_000);
    expect(st).toBe('completed');
    expect(await effects(db)).toBe(1);
  });

  it('a person answers "it did not run", then the body\'s late success lands: one consistent story', { timeout: 120_000 }, async () => {
    const db = freshDb(); dbs.push(db);
    const app = await startServer(APP, db, { toolMs: 500 }); servers.push(app);
    await until('the first execution', async () => (await effects(db)) >= 1);
    // The call as a listing would hand it to the person. While the body's process lives, `pendingWork` lists the
    // call under `running`, not `inDoubt` (its holder is alive); so the call is taken from its record, in the
    // shape `pendingWork` gives an in-doubt item — the situation is the one where the holder was judged gone
    // (a partition) while its body went on.
    const waiting = await until('the run parked on the outcome question', async () => {
      const s = await story(db);
      return s.record?.status === 'running' && (await observe(db, RUN)).status === 'running' ? s : undefined;
    });
    await sleep(1000);
    // No question is offered while the body is alive: `pendingWork` lists the call as running, never in doubt.
    const alive = (await observe(db, RUN)).pending;
    expect(alive.inDoubt.filter((c) => c.runId === RUN), 'no outcome question while the body is alive').toEqual([]);
    expect(alive.running.some((r) => r.runId === RUN), 'the call is listed as running').toBe(true);
    const storage: any = new PostgresStorage({ connectionString: db.url });
    storage.pool?.on?.('error', () => {});
    let answeredAt = 0;
    try {
      // AO1: the holder is not known alive when the person answers — its claim names no process (a store without
      // process liveness writes it so), its age unchanged.
      await nameNoProcess(db);
      const rec = (await story(db)).record;
      expect(rec.proc, 'setup: the claim names no process (liveness absent for it)').toBeUndefined();
      expect(rec.status, 'setup: the claim is still the running one').toBe('running');
      const toolCallId = String(waiting.toolKey).slice(`${RUN}:tool:`.length);
      const call = { runId: RUN, agent: 'pay', key: waiting.toolKey!, toolCallId, toolName: 'pay', status: 'running' as const, attempts: rec.attempts, record: rec };
      expect(await declareInDoubtNotDone(storage.runs as any, call as any, { by: 'ayse', note: NOTE }), 'setup: the answer "it did not run" was recorded').toBe(true);
      answeredAt = Date.now();
    } finally { await storage.close?.().catch(() => {}); }
    // The answer is in. Only now does the body's late success land.
    await sleep(1500);
    await release(db);
    const status = await until('the run to end', async () => { const s = (await observe(db, RUN)).status; return s === 'completed' || s === 'failed' || s === 'canceled' ? s : undefined; }, 40_000).catch(() => undefined);
    await sleep(1500); // let a late second attempt, if any, finish
    const rows = await effects(db);
    const exe = await executions(db);
    const st = await story(db);
    console.log(`[r29-late] status=${status} effectRows=${rows} executions=${JSON.stringify(exe)}\nrecord=${JSON.stringify(st.record)}`);
    expect(status, 'the run ends').toBe('completed');
    expect(exe.length, 'every row of the effects table is one execution of the body').toBe(rows);
    const rec = st.record;
    expect(rec?.status, 'the call has one settled record').toBe('succeeded');
    const execution = (rec?.output as { execution?: number } | undefined)?.execution;
    expect(execution, "the body's own late report is the truth for its attempt").toBe(1);
    // Q2: the person's answer is never erased: it stays readable as history (who, that it was "not done", when).
    // Presence only: the shape is the implementer's. Read from the call's record and the keys beside it.
    const beside = (await keysAround(db)).join('\n');
    const history = JSON.stringify(rec) + '\n' + beside;
    expect(history.includes('ayse'), "the answer's author is still readable after the late success").toBe(true);
    expect(history.includes(NOTE), "the answer's note is still readable after the late success").toBe(true);
    const times = (history.match(/\b\d{13}\b/g) ?? []).map(Number);
    expect(times.some((t) => Math.abs(t - answeredAt) < 30_000), "the time of the answer is still readable").toBe(true);
    if (execution === 1) expect(rows, 'the late success of execution 1 is the truth: its effect is the only one').toBe(1);
    else expect(rows, `the record holds execution ${execution}'s output: the effects are the executions the record admits`).toBe(execution);
  });
  it('AO1: the same answer over the live holder is refused; nothing is written, and the late success completes the run alone', { timeout: 120_000 }, async () => {
    const db = freshDb(); dbs.push(db);
    const app = await startServer(APP, db, { toolMs: 500 }); servers.push(app);
    await until('the first execution', async () => (await effects(db)) >= 1);
    const waiting = await until('the run parked on the outcome question', async () => {
      const s = await story(db);
      return s.record?.status === 'running' && (await observe(db, RUN)).status === 'running' ? s : undefined;
    });
    await sleep(1000);
    const storage: any = new PostgresStorage({ connectionString: db.url });
    storage.pool?.on?.('error', () => {});
    let answered: unknown;
    try {
      const rec = (await story(db)).record;
      const toolCallId = String(waiting.toolKey).slice(`${RUN}:tool:`.length);
      const call = { runId: RUN, agent: 'pay', key: waiting.toolKey!, toolCallId, toolName: 'pay', status: 'running' as const, attempts: rec.attempts, record: rec };
      answered = await declareInDoubtNotDone(storage.runs as any, call as any, { by: 'ayse', note: NOTE });
    } finally { await storage.close?.().catch(() => {}); }
    const afterAnswer = (await story(db)).record;
    await release(db);
    const status = await until('the run to end', async () => { const s = (await observe(db, RUN)).status; return s === 'completed' || s === 'failed' || s === 'canceled' ? s : undefined; }, 40_000).catch(() => undefined);
    const rec = (await story(db)).record;
    console.log(`[r29-live] answered=${answered} afterAnswer=${JSON.stringify(afterAnswer)} status=${status} effects=${await effects(db)} record=${JSON.stringify(rec)}`);
    expect(answered, 'Q2/AJ1: the store knows the holder is alive — the answer is refused').toBe(false);
    expect(afterAnswer?.declaredNotDone, 'nothing was written').toBeUndefined();
    expect(status, 'the run ends').toBe('completed');
    expect((rec?.output as { execution?: number } | undefined)?.execution, 'the late success of execution 1 settles the call').toBe(1);
    expect(await effects(db), 'one effect').toBe(1);
  });
  it('the answer starts attempt 2; the OLD attempt\'s late result then lands and does not overwrite attempt 2\'s record', { timeout: 120_000 }, async () => {
    const db = freshDb(); dbs.push(db);
    // Attempt 1's process is the one the answer judged gone: it is cut off from the store (every call it makes on the
    // store fails while the file exists; its body still reaches the effects and gate tables, as a provider stays
    // reachable) and the store gives it no process liveness. A woken run is never taken over while its owner process
    // is alive (rule X2), so only a cut-off owner can be replaced by a second process.
    const partition = join(db.dir, 'partition');
    const app = await startServer(APP, db, { toolMs: 500, partition, noLiveness: true }); servers.push(app);
    await until('the first execution', async () => (await effects(db)) >= 1);
    const waiting = await until('the run parked on the outcome question', async () => {
      const s = await story(db);
      return s.record?.status === 'running' && (await observe(db, RUN)).status === 'running' ? s : undefined;
    });
    await sleep(1000);
    const storage: any = new PostgresStorage({ connectionString: db.url });
    storage.pool?.on?.('error', () => {});
    try {
      // The old attempt's process is cut off from the store from here on.
      writeFileSync(partition, '');
      // The old attempt's holder is judged gone (a partition): the claim names no live process and is old. Its body
      // goes on, gated by the test. (While the holder is alive no question is offered and no second attempt starts.)
      // The store's clock passes: the claim's stamps and the duplicate marker's (the same holder keeps it in flight
      // beside the claim) move 10 minutes into the past, and both name no process.
      await nameNoProcess(db, 10 * 60_000);
      const gone = (await story(db)).record;
      expect(gone.proc, 'setup: the claim of attempt 1 names no process').toBeUndefined();
      expect(gone.startedAt, 'setup: the claim of attempt 1 is made stale').toBeLessThan(Date.now() - 5 * 60_000);
      const toolCallId = String(waiting.toolKey).slice(`${RUN}:tool:`.length);
      const call = { runId: RUN, agent: 'pay', key: waiting.toolKey!, toolCallId, toolName: 'pay', status: 'running' as const, attempts: gone.attempts, record: gone };
      expect(await declareInDoubtNotDone(storage.runs as any, call as any, { by: 'ayse', note: NOTE }), 'setup: the answer was recorded').toBe(true);
    } finally { await storage.close?.().catch(() => {}); }
    // The answer starts attempt 2: the run runs the tool again. Attempt 1's body is still waiting at its gate.
    // A call's attempts never overlap (rule X2): while attempt 1's body still runs in the first process, that process
    // sees its own hold live and parks the woken run again. Attempt 2 is started by a SECOND process of the same app
    // (no run of its own at boot) that takes over the woken run.
    const second = await startServer(APP, db, { toolMs: 500, noRun: true }); servers.push(second);
    await until('attempt 2 to run its body and settle the call', async () => {
      const r = (await story(db)).record;
      return (await executions(db)).length >= 2 && r?.status === 'succeeded' && (r.output as any)?.execution === 2 ? r : undefined;
    }, 40_000);
    const before = (await story(db)).record;
    // Only now does the OLD attempt's body report: the store is reachable again for its process, and its late result lands.
    rmSync(partition, { force: true });
    await release(db);
    await until('the old body to return', async () => (await executions(db)).find((e) => e.n === 1)?.returned === 'ok' ? true : undefined);
    await sleep(2000);
    const status = await until('the run to end', async () => { const s = (await observe(db, RUN)).status; return s === 'completed' || s === 'failed' || s === 'canceled' ? s : undefined; }, 40_000).catch(() => undefined);
    const after = (await story(db)).record;
    console.log(`[r29-attempt2] status=${status} executions=${JSON.stringify(await executions(db))} effects=${await effects(db)}\nbefore=${JSON.stringify(before)}\nafter=${JSON.stringify(after)}`);
    expect(await effects(db), 'two bodies ran: attempt 1 and the attempt the answer started').toBe(2);
    expect(after?.status, "attempt 2's record stands").toBe('succeeded');
    expect((after?.output as { execution?: number } | undefined)?.execution, "the old attempt's late result did not overwrite attempt 2's record").toBe(2);
    expect(status, 'the run ends on attempt 2\'s result').toBe('completed');
  });
});
