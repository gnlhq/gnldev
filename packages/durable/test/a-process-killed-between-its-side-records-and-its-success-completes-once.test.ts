// Ruling R29 (K-1, round 4), retargeted by AA2 (round 7): a process killed between a call's dedup side records and
// its SUCCESS record.
//
// MOVED (S2.2): a call-mode call's success is ONE store operation, `toolCalls.endCall` with a `succeeded` ending, which
// lands the side rows the call claimed in flight (before its body) in the same transaction as its success, so the torn
// "side records done, success missing" state no longer exists. The kill is the nearest real moment: after the body
// returned, the side rows in flight, right before that endCall. Every state is read from the store.
//
// Write order (Y10; durable-tool.ts writeToolTerminal -> settleWithSideRecords): the side records first — the
// cross-channel id (xid), the semantic record, the first-success duplicate marker (thread window) — and the call's
// `succeeded` record LAST, by compare-and-set. The old kill point of this test (after the success, before the side
// records) no longer exists on this path. The window that exists: a `sideEffect: true` tool declared for all three
// layers (the config recover-settled-dedup-worker.ts uses) whose process dies after its side records landed and before
// its success record does — side records that name a call whose record is still open.
//
// Fixture (fixtures/kill-between-side-records-and-success-worker.ts): wraps the journal the engine writes through;
// after the body returned, the write of the call's success record SIGKILLs this process (exact pid) before that write
// is made. The effect is a row in a table with NO unique constraint. The tool's recover() is HONEST: it reads that table.
//
// Pinned:
//   1. control: the same flow with no kill leaves complete side records and one effect (GREEN).
//   2. after the kill the side records are written and the call is still open; the next read of the killed run
//      (resumeRun) asks recover() first, recover() says done, so the body does not run: the run completes exactly
//      once — one effect row — and the side records afterwards are the set a normal success leaves (compared with the
//      control), none in flight.
//   3. a duplicate of the call from ANOTHER run of the thread, issued right after the kill and BEFORE the owning run is
//      read again, does not execute: the effect rows stay 1.
//
// PROPOSED SURFACE: none beyond today's API.
import { describe, it, expect, afterEach } from 'vitest';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFileSync, existsSync } from 'node:fs';
import { helperPool } from '../../../test/support/pg-admin.js';
import { PG_BASE, freshDb, sleep, runProcess, type Db, type Exit } from './outcome-unknown/harness.js';
import { PostgresStorage } from '../src/postgres-storage.js';
import { sideRowsSnapshot, callStatesOnStore } from './store-side-rows.js';

const WORKER = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'kill-between-side-records-and-success-worker.ts');
const EFFECTS = 'side_records_kill_effects';
const THREAD = 'T-sidekill';
const dbs: Db[] = [];
afterEach(() => { dbs.splice(0).forEach((d) => d.drop()); });

interface Write { op: string; key: string; side: boolean; success: boolean }
let seq = 0;
function turn(db: Db, o: { runId: string; start: boolean; kill: boolean }): Promise<Exit & { trace: Write[] }> {
  const result = join(db.dir, `r29c-${seq++}.json`);
  const trace = join(db.dir, `r29c-${seq++}.trace`);
  return runProcess(WORKER, { db: db.url, runId: o.runId, threadId: THREAD, resourceId: 'ayse', start: o.start, killAtSuccess: o.kill, trace, recoverLog: join(db.dir, 'recover.log'), result }, result)
    .then((e) => ({ ...e, trace: existsSync(trace) ? readFileSync(trace, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as Write) : [] }));
}
const recoverAsked = (db: Db, runId: string): number => {
  const f = join(db.dir, 'recover.log');
  return existsSync(f) ? readFileSync(f, 'utf8').split('\n').filter((l) => l === runId).length : 0;
};
async function effectRows(db: Db): Promise<number> {
  const pool = helperPool(db.url);
  try { await pool.query(`CREATE TABLE IF NOT EXISTS ${EFFECTS} (id bigserial PRIMARY KEY, run_id text, pid int NOT NULL)`); return Number((await pool.query(`SELECT count(*)::int AS n FROM ${EFFECTS}`)).rows[0].n); } finally { await pool.end(); }
}
async function withStore<T>(db: Db, f: (journal: unknown) => Promise<T>): Promise<T> {
  const storage: any = new PostgresStorage({ connectionString: db.url });
  storage.pool?.on?.('error', () => {});
  try { return await f(storage.runs); } finally { await storage.close?.().catch(() => {}); }
}
/** Every side row on the store, as its form: a completed record, an in-flight claim, or a released one (ids/times are not compared). */
async function sideRecords(db: Db): Promise<Record<string, unknown>> {
  const rows = await withStore(db, (j) => sideRowsSnapshot(j));
  return Object.fromEntries(Object.entries(rows).map(([k, r]) => [k, r.state === 'in_flight' ? 'in-flight' : r.state === 'released' ? 'released' : 'complete']));
}
/** The state of every call row of the run on the store. */
async function callStatus(db: Db, runId: string): Promise<string[]> {
  return Object.values(await withStore(db, (j) => callStatesOnStore(j, runId)));
}

describe.skipIf(!PG_BASE)('R29 · a process killed between its side records and its success record', () => {
  it('control: a run that is not killed leaves the side records and one effect', { timeout: 120_000 }, async () => {
    const db = freshDb(); dbs.push(db);
    const t = await turn(db, { runId: 'k-1', start: true, kill: false });
    expect(t.result?.ok, t.stderr.slice(-400)).toBe(true);
    expect(await effectRows(db)).toBe(1);
    const side = await sideRecords(db);
    console.log(`[r29-kill] control side records: ${JSON.stringify(side)}`);
    console.log(`[r29-kill] control write order after the body: ${t.trace.map((w) => `${w.op} ${w.key}${w.side ? ' [side]' : ''}${w.success ? ' [success]' : ''}`).join(' | ')}`);
    expect(Object.keys(side).length, 'a normal success leaves side records').toBeGreaterThan(0);
    expect(Object.values(side).every((v) => v === 'complete'), 'none of them is an in-flight claim').toBe(true);
    const successAt = t.trace.findIndex((w) => w.success);
    // Y10 on the store: the success lands the side rows in its own transaction (they never trail it).
    expect(t.trace[successAt]?.side, 'Y10: the success write carries the side records').toBe(true);
  });

  it('the next read of the killed run asks recover() and completes it exactly once, with the side records of a normal success', { timeout: 120_000 }, async () => {
    const control = freshDb(); dbs.push(control);
    await turn(control, { runId: 'k-1', start: true, kill: false });
    const expectedSide = await sideRecords(control);

    const db = freshDb(); dbs.push(db);
    const killed = await turn(db, { runId: 'k-1', start: true, kill: true });
    expect(killed.signal, `setup: the process died by SIGKILL on its success write (${killed.stderr.slice(-300)})`).toBe('SIGKILL');
    expect(killed.trace.at(-1)?.success, `setup: the kill was the success write: ${JSON.stringify(killed.trace)}`).toBe(true);
    expect(await effectRows(db), 'setup: the effect landed before the kill').toBe(1);
    expect(await callStatus(db, 'k-1'), 'setup: the call\'s record is still open (its success was not written)').not.toContain('succeeded');
    const afterKill = await sideRecords(db);
    expect(Object.keys(afterKill).length, `setup: side records were written before the kill: ${JSON.stringify(afterKill)}`).toBeGreaterThan(0);
    console.log(`[r29-kill] after the kill: ${JSON.stringify(afterKill)}`);

    const resumed = await turn(db, { runId: 'k-1', start: false, kill: false });
    console.log(`[r29-kill] resume: ${JSON.stringify(resumed.result)} recoverAsked=${recoverAsked(db, 'k-1')} ${resumed.stderr.slice(-200)}`);
    expect(recoverAsked(db, 'k-1'), 'the resume asks recover() (the ladder) before anything else').toBeGreaterThan(0);
    expect(resumed.result?.ok, `the next read of the run completes it (${JSON.stringify(resumed.result)})`).toBe(true);
    expect(resumed.result?.text, 'the run reached its answer').toBe('paid');
    expect(await effectRows(db), 'recover() said done: the effect is not run again').toBe(1);
    expect(await callStatus(db, 'k-1'), 'the call is settled as succeeded').toContain('succeeded');
    const side = await sideRecords(db);
    console.log(`[r29-kill] after the resume: ${JSON.stringify(side)}`);
    expect(side, 'the side records are the set a normal success leaves').toEqual(expectedSide);
  });

  it('a duplicate from another run, issued after the kill and before the owning run is read again, does not execute', { timeout: 120_000 }, async () => {
    const db = freshDb(); dbs.push(db);
    const killed = await turn(db, { runId: 'k-1', start: true, kill: true });
    expect(killed.signal, 'setup: the process died by SIGKILL').toBe('SIGKILL');
    expect(Object.keys(await sideRecords(db)).length, 'setup: side records were written before the kill').toBeGreaterThan(0);
    expect(await effectRows(db), 'setup: the effect landed before the kill').toBe(1);

    const dup = await turn(db, { runId: 'k-2', start: true, kill: false });
    console.log(`[r29-kill] duplicate from k-2: ${JSON.stringify(dup.result)} ${dup.stderr.slice(-200)}`);
    await sleep(500);
    expect(await effectRows(db), 'the duplicate (same thread, same call) did not execute: the first run already did the work').toBe(1);
  });
});
