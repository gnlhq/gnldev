// An erased writer takes back ONLY what was erased — siblings of audit R2-3 on the other two window families and on
// the two rows that DO go whole. A late report is what the store's `endWindow` / `endCall` keep for an attempt that
// finished after it lost the call; the erasure fence is the store's `erased` tombstone of the run (written here through
// eraseRunOnStore).
import { describe, it, expect } from 'vitest';
import { STORES, unique } from './audit-r2/stores.js';
import { readCallOutcome } from '../src/call-outcome.js';
import { eraseRunOnStore, storeIsRunRecorded } from '../src/store-run-view.js';
import { purgeThread } from '../src/index.js';
import { scopeOf } from '../src/store-scope.js';
import { seedRun } from './store-seed.js';
import { requestWindow, threadWindow, crossRunWindow, windowOnStore } from './store-window-rows.js';
import { wcall, ageWindow, hash } from './store/tool-calls/window-fixture.js';
import { ageClaim } from './store/tool-calls/fixture.js';
import type { WindowKey } from '../src/store/tool-calls/window-types.js';

const TTL = 60_000;
const owner = { kind: 'system' as const, subjectId: null, orgId: null };
const text = (v: unknown) => JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? String(x) : x));

/**
 * The window `key` taken by each run of `runs` in turn: every later one takes it over from the one before (that one went quiet).
 * Returns what each run needs to END its call: its call, its stamp.
 */
async function takenInTurn(journal: object, key: WindowKey, runs: string[]) {
  const s = await scopeOf(journal, 'takenInTurn');
  const held: Array<{ runId: string; call: ReturnType<typeof wcall>; stamp: any }> = [];
  for (const [i, runId] of runs.entries()) {
    const epoch = await seedRun(journal, runId);
    const call = wcall(runId, epoch, 't1', { toolName: key.toolName, argsHash: key.digest as never });
    let over: { rev: bigint; takeover: boolean; attempts: number } | undefined;
    if (i > 0) {
      await ageWindow(s.store, s.at.orgId ?? '', key.toolName, 2 * TTL);
      over = { rev: (await windowOnStore(journal, key))!.rev, takeover: true, attempts: i };
    }
    const taken: any = await s.store.toolCalls.takeWindow({ ...s.at, call, key, owner, holdId: `h-${runId}`, claimTtlMs: TTL, ...(over ? { over } : {}) } as never);
    if (taken.outcome !== 'taken') throw new Error(`the window was not taken by ${runId}: ${text(taken)}`);
    held.push({ runId, call, stamp: taken.stamp });
  }
  const end = (h: (typeof held)[number], ending: unknown) => s.store.toolCalls.endWindow({ ...s.at, call: h.call, key, owner, stamp: h.stamp, ending } as never) as Promise<any>;
  const reports = async () => (await s.store.toolCalls.readWindowLateReports({ ...s.at, key } as never)).map((r: any) => ({ result: r.result, runId: r.runId, outcome: r.outcome }));
  return { held, end, reports };
}

describe.each(STORES)('late reports an erased writer takes back — %s', (_n, make) => {
  it("a request-window record: run b's report survives run a's erased write (xreq)", async () => {
    const journal = (await make()).runs as any;
    const u = unique();
    const key = requestWindow(`req${u}`, 'charge', hash(7));
    const { held, end, reports } = await takenInTurn(journal, key, [`a${u}`, `b${u}`, `c${u}`]);
    const [a, b, c] = held as [(typeof held)[number], (typeof held)[number], (typeof held)[number]];
    expect(await end(c, { state: 'succeeded', result: 'by-c', argsHash: key.digest }), 'setup: the last taker settles the call').toMatchObject({ outcome: 'written' });
    expect(await end(b, { state: 'succeeded', result: 'by-b', argsHash: key.digest })).toMatchObject({ outcome: 'late', reportId: expect.any(String) });
    expect((await reports()).map((r: any) => r.result), "setup: run b's report is kept").toEqual(['by-b']);
    await eraseRunOnStore(journal, a.runId);
    expect(await end(a, { state: 'succeeded', result: 'by-a', argsHash: key.digest }), "the erased writer's report is taken back").toEqual({ outcome: 'late', reportId: null, counted: false });
    expect((await reports()).map((r: any) => r.result)).toEqual(['by-b']);
  });

  it('a cross-run window record: the erased writer leaves no report of its own, and the others stay (xrun)', async () => {
    const journal = (await make()).runs as any;
    const u = unique();
    const key = crossRunWindow('charge', hash(7));
    const { held, end, reports } = await takenInTurn(journal, key, [`a${u}`, `b${u}`, `c${u}`, `d${u}`]);
    const [a, b, c, d] = held as [(typeof held)[number], (typeof held)[number], (typeof held)[number], (typeof held)[number]];
    expect(d.runId, 'setup: the last taker holds the call live; the others finished after they lost it').toBe(`d${u}`);
    expect(await end(b, { state: 'succeeded', result: 'by-b', argsHash: key.digest })).toMatchObject({ outcome: 'late', reportId: expect.any(String) });
    expect(await end(c, { state: 'succeeded', result: 'by-c', argsHash: key.digest })).toMatchObject({ outcome: 'late', reportId: expect.any(String) });
    await eraseRunOnStore(journal, a.runId);
    expect(await end(a, { state: 'succeeded', result: 'by-a', argsHash: key.digest })).toEqual({ outcome: 'late', reportId: null, counted: false });
    expect((await reports()).map((r: any) => r.result)).toEqual(['by-b', 'by-c']);
    expect((await readCallOutcome(journal, `xrun:args-charge-${key.digest}`)).effect).toEqual({ state: 'happened', output: 'by-b', by: 'late-report' });
  });

  it("the erased run's OWN row goes whole: nothing of the run stays under its id", async () => {
    const journal = (await make()).runs as any;
    const s = await scopeOf(journal, 'own row');
    const u = unique();
    const runId = `a${u}`;
    const epoch = await seedRun(journal, runId);
    const call = { callId: `c-${runId}-call-1`, toolCallId: 'call-1', toolName: 'charge', callAddress: `${runId}:tool:call-1`, argsHash: hash(7), sideEffect: true, idempotencyKey: `${runId}:call-1` };
    const take = async (n: number, over?: { state: string; claimEpoch: number }) => {
      const taken: any = await s.store.toolCalls.takeClaim({ ...s.at, runId, attemptEpoch: epoch, call, claimTtlMs: TTL, holdId: `h-${call.callId}-${n}`, ...(over ? { over } : {}) } as never);
      if (taken.outcome !== 'taken') throw new Error(`the claim was not taken: ${text(taken)}`);
      return taken.holder;
    };
    const first = await take(1);
    await ageClaim(s.store, s.at.orgId ?? '', call.callId, 2 * TTL);
    const seen: any = await s.store.toolCalls.readCall({ ...s.at, callId: call.callId } as never);
    await take(2, { state: seen.state, claimEpoch: seen.claimEpoch });
    expect(await storeIsRunRecorded(journal, runId), 'setup: the run and its call are on the store').toBe(true);
    expect(await s.store.toolCalls.readCall({ ...s.at, callId: call.callId } as never), 'setup: the call row exists').toBeDefined();
    await eraseRunOnStore(journal, runId);
    const ended: any = await s.store.toolCalls.endCall({ ...s.at, runId, holder: first, ending: { state: 'succeeded', result: 'late' } } as never);
    expect(ended, 'the erased run is gone: nothing is kept for it').toEqual({ outcome: 'no-run' });
    expect(await s.store.toolCalls.readCall({ ...s.at, callId: call.callId } as never), 'the call row went with the run').toBeUndefined();
    expect(await s.store.toolCalls.readLateReports({ ...s.at, callId: call.callId } as never)).toEqual([]);
    expect(await s.store.toolCalls.listRunCalls({ ...s.at, runId } as never)).toEqual([]);
  });

  it("a record the deletion took: the row goes whole (every report on it reported on what was deleted)", async () => {
    const journal = (await make()).runs as any;
    const u = unique();
    const key = threadWindow(`T${u}`, 'charge', hash(7));
    const { held, end, reports } = await takenInTurn(journal, key, [`b${u}`]);
    expect(await windowOnStore(journal, key), 'setup: the thread window row exists').toBeDefined();
    await purgeThread(journal, `T${u}`, { allowInFlight: true }); // the thread's deletion takes its window records
    expect(await windowOnStore(journal, key), 'the deletion took the record').toBeUndefined();
    const ended = await end(held[0]!, { state: 'succeeded', result: 'late', argsHash: key.digest });
    expect(ended, 'the attempt finds no record to report on').toEqual({ outcome: 'lost' });
    expect(await reports()).toEqual([]);
    expect(await windowOnStore(journal, key), 'the late write does not bring the record back').toBeUndefined();
  });
});
