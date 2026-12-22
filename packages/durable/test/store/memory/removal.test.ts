// "purge a thread" and THE THREAD MOVE (plan A11; design §7 THE WINDOW'S ROW AT A REMOVAL, rows 2.1–2.5, 8.1, 8.2;
// §8.1 W31, W31m; §9g.5 cell M) on every store: one case per table row against today's column (1), THE TOMBSTONE
// RULE for a thread purge (an `erased` tombstone for EVERY run it removes, in flight or not: BL16, PL118f), and the
// held refusal today's code does not have (ruling D2: also with "in flight allowed"). Only what today's 0.18 suite
// cannot catch on the new store (the owner's decision of 29 Nov 2026).
import { expect } from 'vitest';
import { ThreadRunsInFlightError } from '../../../src/errors.js';
import { ThreadRunsHeldError } from '../../../src/store/memory/errors.js';
import { ANN, hash, took, wcall, xreq, xrun, xthr } from '../tool-calls/window-fixture.js';
import type { WindowKey } from '../../../src/store/tool-calls/window-types.js';
import type { Store } from '../../../src/store/port.js';
import { setFlag, tombOf } from '../cancel/fixture.js';
import { NO_THREAD_ROWS, countRows, eachLeg, openMemory, runOn, setRunState, threadClaim, threadRows, threadWith, type MemoryStore } from './fixture.js';

const O = 'org-w';
const row = (s: Store, k: WindowKey) => s.toolCalls.readWindow({ orgId: O, key: k });

/** A windowed call of `runId` that took `key` and, unless `open`, ended it `succeeded`. */
async function windowed(s: Store, runId: string, e: number, t: string, key: WindowKey, open = false): Promise<void> {
  const c = wcall(runId, e, t);
  // THE POINTER (gate 4, T-PTR): the run's own row names THE ROW before the claim, so cell M reads THE ROW through it.
  await s.toolCalls.pointWindow({ orgId: O, call: c, key });
  const st = await took(s, c, key, { orgId: O });
  if (!open) await s.toolCalls.endWindow({ orgId: O, call: c, key, owner: ANN, stamp: st, ending: { state: 'succeeded', result: { ok: t }, argsHash: key.digest } });
}
const done = (s: Store, ...ids: string[]) => Promise.all(ids.map((id) => setRunState(s, O, id, { outcome: 'completed' })));
const sub = (s: Store, id: string, parent: string, root: string, thread: string) => runOn(s, O, id, thread, 'ann', { startedBy: 'sub_agent', parentRunId: parent, requestRootId: root, familyRootId: root });

eachLeg('memory: purge a thread, the thread move', (leg, it) => {
  const fresh = async (): Promise<MemoryStore> => openMemory(await leg.fresh());

  it('row 2.1: a run of the thread in flight REFUSES the purge (today\'s ThreadRunsInFlightError), nothing deleted; cell M reads a running ROW through the pointer of a run that is not completed', async () => {
    const f = await fresh(); const s = f.store;
    await threadWith(s, O, 't', 2);
    await expect(f.memory.purgeThread({ orgId: O, threadId: 't' })).rejects.toBeInstanceOf(ThreadRunsInFlightError);
    // A failed run (not `running`) whose windowed call holds THE ROW `running`: in flight through its pointer row.
    await done(s, 'run-t');
    const e = await runOn(s, O, 'f1', 't');
    await windowed(s, 'f1', e, 'w1', xthr('t', hash(1)), true);
    await setRunState(s, O, 'f1', { outcome: 'failed' });
    const err = await f.memory.purgeThread({ orgId: O, threadId: 't' }).catch((x: unknown) => x);
    expect(err).toBeInstanceOf(ThreadRunsInFlightError);
    expect((err as ThreadRunsInFlightError).runIds).toEqual(['f1']);
    expect((await threadRows(s, O, 't')).messages).toBe(2);
    expect(await countRows(s, 'runs', { org_id: O, thread_id: 't' })).toBe(2);
    // A COMPLETED run's claims are not read (today `runsInFlight`): the same ROW under a completed run does not refuse.
    await done(s, 'f1');
    const out = await f.memory.purgeThread({ orgId: O, threadId: 't' });
    expect(out.runs).toEqual(['f1', 'run-t']);
    expect(await threadRows(s, O, 't')).toEqual(NO_THREAD_ROWS);
    await s.close();
  }, 60_000);

  it('row 2.2: the request rooted at a run of the thread (SCOPE GONE): its ROWS deleted, `running` included, by the run batch (W30)', async () => {
    const f = await fresh(); const s = f.store;
    const e = await runOn(s, O, 'p', 't');
    const ec = await sub(s, 'p.c', 'p', 'p', 't');
    await windowed(s, 'p', e, 'w1', xreq('p', hash(1)), true);
    await windowed(s, 'p.c', ec, 'w2', xreq('p', hash(2)));
    await f.memory.purgeThread({ orgId: O, threadId: 't', allowInFlight: true });
    expect(await row(s, xreq('p', hash(1)))).toBeUndefined();
    expect(await row(s, xreq('p', hash(2)))).toBeUndefined();
    await s.close();
  }, 60_000);

  it('row 2.3: a request rooted elsewhere: the ROW the removed sub-agent EXECUTED deleted (W29), one it did not left', async () => {
    const f = await fresh(); const s = f.store;
    const eq = await runOn(s, O, 'q', 'other');
    const ec = await sub(s, 'q.c', 'q', 'q', 't');
    await windowed(s, 'q.c', ec, 'w2', xreq('q', hash(2)));
    await windowed(s, 'q', eq, 'w3', xreq('q', hash(3)));
    await done(s, 'q', 'q.c');
    const out = await f.memory.purgeThread({ orgId: O, threadId: 't' });
    expect(out.runs).toEqual(['q.c']);
    expect(await row(s, xreq('q', hash(2)))).toBeUndefined();
    expect(await row(s, xreq('q', hash(3)))).toMatchObject({ state: 'succeeded' });
    expect(await countRows(s, 'runs', { org_id: O, run_id: 'q' })).toBe(1);
    await s.close();
  }, 60_000);

  it('row 2.4: the purged thread\'s window (SCOPE GONE): every ROW deleted, `running` with "in flight allowed", with the side and mark rows (`dup`, `sem`) and every table of the thread, threads last (W31)', async () => {
    const f = await fresh(); const s = f.store;
    const e = await runOn(s, O, 'r', 't');
    await windowed(s, 'r', e, 'w1', xthr('t', hash(1)));
    await windowed(s, 'r', e, 'w2', xthr('t', hash(2)), true);
    await threadClaim(s, O, 't', 'dup');
    await threadClaim(s, O, 't', 'sem');
    await f.memory.updateWorkingMemory({ orgId: O, scope: { kind: 'thread', id: 't' }, merge: () => ({ a: 1 }) });
    await f.memory.commitObservation({ orgId: O, threadId: 't', n: 0, fromSeq: 1, toSeq: 1, text: 'o', sourceSeqs: [1], vectorPending: true }).catch(() => undefined);
    await f.memory.writeObservationVector({ orgId: O, threadId: 't', level: 0, seq: 0, embedding: [1, 0] }).catch(() => undefined);
    expect((await threadRows(s, O, 't')).call_claims).toBe(4);
    await f.memory.purgeThread({ orgId: O, threadId: 't', allowInFlight: true, batchSize: 1 });
    expect(await row(s, xthr('t', hash(1)))).toBeUndefined();
    expect(await row(s, xthr('t', hash(2)))).toBeUndefined();
    expect(await threadRows(s, O, 't')).toEqual(NO_THREAD_ROWS);
    expect(await countRows(s, 'tool_call_late_reports', { org_id: O, scope_kind: 'thread', scope_id: 't' })).toBe(0);
    await s.close();
  }, 60_000);

  it('row 2.5: another thread\'s ROW and a cross-run ROW, even ones a removed run executed, are left untouched', async () => {
    const f = await fresh(); const s = f.store;
    const e = await runOn(s, O, 'r', 't');
    await windowed(s, 'r', e, 'w4', xthr('t2', hash(4)));
    await windowed(s, 'r', e, 'w5', xrun(hash(5)));
    await done(s, 'r');
    await f.memory.purgeThread({ orgId: O, threadId: 't' });
    expect(await row(s, xthr('t2', hash(4)))).toMatchObject({ state: 'succeeded' });
    expect(await row(s, xrun(hash(5)))).toMatchObject({ state: 'succeeded' });
    await s.close();
  }, 60_000);

  it('row 8.1: THE THREAD MOVE (`purgeThreadState`, W31m): the thread step alone: its window deleted, `running` included, with no in-flight refusal; its runs and messages stay', async () => {
    const f = await fresh(); const s = f.store;
    await threadWith(s, O, 't', 2);
    const e = await runOn(s, O, 'r', 't');
    await windowed(s, 'r', e, 'w1', xthr('t', hash(1)), true);
    await threadClaim(s, O, 't', 'sem');
    expect(await f.memory.purgeThreadState({ orgId: O, threadId: 't' })).toBe(2);
    expect(await row(s, xthr('t', hash(1)))).toBeUndefined();
    expect((await threadRows(s, O, 't')).call_claims).toBe(0);
    expect((await threadRows(s, O, 't')).messages).toBe(2);
    expect(await countRows(s, 'runs', { org_id: O, thread_id: 't' })).toBe(2);
    await s.close();
  }, 60_000);

  it('row 8.2: the move leaves the request and cross-run windows and the new thread id\'s rows', async () => {
    const f = await fresh(); const s = f.store;
    const e = await runOn(s, O, 'r', 't');
    await windowed(s, 'r', e, 'w1', xreq('r', hash(1)));
    await windowed(s, 'r', e, 'w2', xrun(hash(2)));
    await windowed(s, 'r', e, 'w3', xthr('legacy-t', hash(3)));
    await f.memory.purgeThreadState({ orgId: O, threadId: 't' });
    expect(await row(s, xreq('r', hash(1)))).toMatchObject({ state: 'succeeded' });
    expect(await row(s, xrun(hash(2)))).toMatchObject({ state: 'succeeded' });
    expect(await row(s, xthr('legacy-t', hash(3)))).toMatchObject({ state: 'succeeded' });
    await s.close();
  }, 60_000);

  it('THE TOMBSTONE RULE (BL16): an `erased` tombstone for every run the purge removes, in flight or not; none is admitted again', async () => {
    const f = await fresh(); const s = f.store;
    await runOn(s, O, 'a', 't');
    await runOn(s, O, 'b', 't');
    await done(s, 'b');
    const out = await f.memory.purgeThread({ orgId: O, threadId: 't', allowInFlight: true });
    expect([...out.runs].sort()).toEqual(['a', 'b']);
    expect(await tombOf(s, O, 'a')).toBe('erased');
    expect(await tombOf(s, O, 'b')).toBe('erased');
    await expect(runOn(s, O, 'a', 't')).rejects.toThrow();
    await s.close();
  }, 60_000);

  it('a held run (a job\'s, a fire\'s, a batch item\'s) REFUSES the purge, also with "in flight allowed" (D2); nothing deleted', async () => {
    const f = await fresh(); const s = f.store;
    await threadWith(s, O, 't', 1);
    await setFlag(s, O, 'run-t', 'held_by_owner', true);
    await expect(f.memory.purgeThread({ orgId: O, threadId: 't', allowInFlight: true })).rejects.toBeInstanceOf(ThreadRunsHeldError);
    expect((await threadRows(s, O, 't')).threads).toBe(1);
    expect(await f.memory.getThread({ orgId: O, threadId: 't' })).toBeDefined();
    await s.close();
  }, 60_000);
});
