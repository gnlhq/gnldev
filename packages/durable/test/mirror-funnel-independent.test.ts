// The shadow record, from the four angles a happy-path test does not reach.
//
// A cross-run tool's authoritative record lives at a run-independent key (`xrun:args-…`). The mirror
// under `${runId}:tool:${toolCallId}` exists for two reasons only — the run needs a timeline, and the
// operator needs something to click — so its correctness properties are:
//
//   1. it AGREES with the authoritative record (a stale copy is worse than no copy: time-travel stops
//      matching on the key once resolvedIds are present, so a disagreeing mirror offers a human an
//      approval for a charge that already went through);
//   2. it is written from EVERY read-and-return point, including the two that used to return early —
//      "this id is already in the list" and the suspend branch's "only when the id differs";
//   3. it is REFRESHED, so a run that consumed a record which has since moved on does not keep
//      advertising the old status;
//   4. it does not exist at all for `withIdempotency`, which has no run and no approvals channel.
//
// Written independently of the author's own cross-run-mirror-faults.test.ts / mirror-limit-accounting.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { z } from 'zod';
import { InMemoryJournal } from '../src/journal.js';
import { runDurable } from '../src/run.js';
import { withIdempotency } from '../src/idempotent-tools.js';
import { mintCallId } from '../src/call-identity.js';
import { gnlTool } from '../src/types.js';
import { argsHash } from '../src/hash.js';
import { scopeOf } from '../src/store-scope.js';
import { hookCalls } from './fixtures/hook-writes.js';
import { crossRunWindow, windowOnStore, windowScopesOnStore } from './store-window-rows.js';
import { createMockModel, countToolResults, toolCallResult, finalTextResult } from './mock.js';

/**
 * Fails the FIRST N writes of the store operation `op` (by default the window call's pointer, `pointWindow`; the
 * run's copy of a window record is written in the same transaction as the window row, so there is no separate mirror
 * write to lose), then behaves normally. `skip` lets that many attempts through first. Counts every attempt.
 */
async function flakyMirror(failFirst = 1, op = 'toolCalls.pointWindow', skip = 0) {
  const journal = new InMemoryJournal();
  const seen = { attempts: 0 };
  let left = failFirst;
  await hookCalls(journal, (call, next) => {
    if (call.name === op) {
      seen.attempts++;
      if (seen.attempts > skip && left > 0) { left--; throw new Error('ECONNRESET: journal write failed'); }
    }
    return next();
  }, { scopeOf });
  return Object.defineProperty(journal, 'attempts', { get: () => seen.attempts }) as InMemoryJournal & { attempts: number };
}
/** What the model was handed as the tool's result, per model step that followed a call. */
const told: string[] = [];
type Flaky = InMemoryJournal & { attempts: number };

const model = (toolCallId: string) =>
  createMockModel(async ({ prompt }: never) => {
    if (countToolResults(prompt as never) === 0) return toolCallResult('charge', toolCallId, { orderId: 'o-1' });
    told.push(JSON.stringify((prompt as unknown as Array<{ role: string; content: unknown }>).filter((m) => m.role === 'tool')));
    return finalTextResult('done');
  });

const chargeTool = (onExec: () => void) => gnlTool({
  description: 'charge',
  inputSchema: z.object({ orderId: z.string() }),
  idempotency: 'args',
  idempotencyWindow: 'cross-run',
  execute: async () => { onExec(); return { charged: 100 }; },
} as never);

const needsApproval = async () => ({ action: 'require-approval' as const, reason: 'big amount' });

const WINDOW = crossRunWindow('charge', argsHash({ orderId: 'o-1' }));

/** The run's calls on the store, by their provider id (`call.toolCallId`) as the engine minted it. */
const callsOf = async (journal: InMemoryJournal, runId: string) => {
  const sc = await scopeOf(journal, 'test');
  return (await sc.store.toolCalls.listRunCalls({ ...sc.at, runId } as never)) as any[];
};

/** The one authoritative record for this corpus: the cross-run window's row, in the shape the journal key held. */
async function authoritative(journal: InMemoryJournal): Promise<{ key: typeof WINDOW; value: any }> {
  const row = await windowOnStore(journal, WINDOW);
  expect(row, 'no cross-run record was written — the fixture is wrong').toBeTruthy();
  const ids = new Map<string, string>();
  for (const runId of ['runA', 'runB']) for (const c of await callsOf(journal, runId)) ids.set(c.callId, c.toolCallId);
  return { key: WINDOW, value: { status: row!.state, output: row!.result, suspendToolCallId: row!.suspendCallId === null ? undefined : (ids.get(row!.suspendCallId) ?? row!.suspendCallId), resolvedToolCallIds: (row!.resolvedCallIds ?? []).map((i) => ids.get(i) ?? i) } };
}

/** The GNL id of a run's single tool call (model step 0, first provider id) — what the store row and the resolved list carry. */
const gid = (providerId: string, runId: string): string => mintCallId(providerId, runId, 0, 0);

/** The run's own copy (its pointer row) of the window call: its state, its resolved list, and the window it points at. */
const mirror = async (journal: InMemoryJournal, runId: string, toolCallId: string): Promise<any> => {
  const rows = await callsOf(journal, runId);
  const row = rows.find((c) => c.toolCallId === toolCallId);
  if (!row) return undefined;
  const ids = new Map<string, string>(rows.map((c) => [c.callId, c.toolCallId]));
  return { status: row.state, mirrorOf: row.source, resolvedToolCallIds: (row.resolvedCallIds ?? []).map((i: string) => ids.get(i) ?? i) };
};

afterEach(() => { vi.restoreAllMocks(); told.length = 0; });

describe('the mirror and the authoritative record', () => {
  // The measured failure: the updated resolvedToolCallIds went to the authoritative key while the
  // STALE local copy was mirrored, leaving `["call-A","call-B"]` against a mirror holding
  // `["call-A"]`. Asserting the mirror merely EXISTS would not have seen it.
  it('carry the same resolvedToolCallIds after a second run consumes the record', async () => {
    const journal = new InMemoryJournal();
    const charge = chargeTool(() => {});
    await runDurable({ runId: 'runA', journal, model: model('call-A'), tools: { charge }, prompt: 'go' } as never);
    await runDurable({ runId: 'runB', journal, model: model('call-B'), tools: { charge }, prompt: 'go' } as never);

    const auth = await authoritative(journal);
    const shadowB = await mirror(journal, 'runB', gid('call-B', 'runB'));

    expect(auth.value.resolvedToolCallIds, 'the authoritative record did not record both calls')
      .toEqual([gid('call-A', 'runA'), gid('call-B', 'runB')]);
    expect(shadowB, 'the deduping run got no history at all').toBeTruthy();
    expect(shadowB.resolvedToolCallIds, 'the mirror disagrees with the record it is a copy of — a human is offered an approval for a charge that already went through')
      .toEqual(auth.value.resolvedToolCallIds);
  });

  // `mirrorOf` is what keeps the shadow out of compensateRun's worklist and out of the limits seed.
  it('the mirror names the authoritative key it copies', async () => {
    const journal = new InMemoryJournal();
    const charge = chargeTool(() => {});
    await runDurable({ runId: 'runA', journal, model: model('call-A'), tools: { charge }, prompt: 'go' } as never);

    const auth = await authoritative(journal);
    const shadow = await mirror(journal, 'runA', gid('call-A', 'runA'));
    expect(shadow?.mirrorOf, 'an unmarked shadow is indistinguishable from a real tool record').toEqual(auth.key);
  });
});

describe('a window write lost to a transient failure', () => {
  // The run's copy of a window record is written in the SAME transaction as the window row (the pointer guards erasure,
  // so a failing pointer throws), so "the record is there, its copy is lost" cannot occur. What a transient failure
  // leaves is nothing: the failure surfaces, and the next attempt of the run writes the record and its copy whole.
  it('surfaces, leaves nothing, and is written whole by the NEXT attempt of the same run', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const journal: Flaky = await flakyMirror(1);
    let executed = 0;
    const charge = chargeTool(() => { executed++; });

    await runDurable({ runId: 'runA', journal, model: model('call-A'), tools: { charge }, prompt: 'go' } as never);
    expect(journal.attempts, 'the write was never attempted — this test proves nothing').toBe(1);
    expect(told.join(' '), 'the failure did not surface').toMatch(/ECONNRESET/);
    expect(executed, 'the effect ran although its record could not be written').toBe(0);
    expect(await mirror(journal, 'runA', gid('call-A', 'runA')), 'the injected failure did not take effect').toBeUndefined();
    expect(await windowScopesOnStore(journal), 'a window row was left without its call').toEqual([]);

    // The same run, replayed.
    await runDurable({ runId: 'runA', journal, model: model('call-A'), tools: { charge }, prompt: 'go' } as never);

    expect(executed, 'the replay did not run the effect once').toBe(1);
    expect((await mirror(journal, 'runA', gid('call-A', 'runA')))?.status, 'the run has no timeline entry and the operator has nothing to click')
      .toBe('succeeded');
    expect((await authoritative(journal)).value.status).toBe('succeeded');
    await runDurable({ runId: 'runA', journal, model: model('call-A'), tools: { charge }, prompt: 'go' } as never);
    expect(executed, 'a further replay re-executed the side effect').toBe(1);
  });

  // A suspended record whose stored sentinel already carries THIS run's id: the question's write is the window row's own
  // (`decideWindow`), its copy in the same transaction.
  it('is written whole by a later attempt even when the question\'s first write failed', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const journal: Flaky = await flakyMirror(1, 'toolCalls.decideWindow');
    const charge = chargeTool(() => {});

    // Suspends. The write of the question is the one that fails.
    await runDurable({ runId: 'runA', journal, model: model('call-A'), tools: { charge }, guard: needsApproval, prompt: 'go' } as never);
    expect(journal.attempts, 'the write was never attempted — this test proves nothing').toBe(1);
    expect(told.join(' '), 'the failure did not surface').toMatch(/ECONNRESET/);
    expect(await mirror(journal, 'runA', gid('call-A', 'runA')), 'the injected failure did not take effect').toBeUndefined();
    expect(await windowScopesOnStore(journal), 'a window row was left without its call').toEqual([]);

    // Replay, still unapproved.
    await runDurable({ runId: 'runA', journal, model: model('call-A'), tools: { charge }, guard: needsApproval, prompt: 'go' } as never);

    const auth = await authoritative(journal);
    expect(auth.value.status, 'the replay did not suspend').toBe('suspended');
    expect(auth.value.suspendToolCallId, 'the sentinel does not carry runA\'s own id')
      .toBe(gid('call-A', 'runA'));
    const shadow = await mirror(journal, 'runA', gid('call-A', 'runA'));
    expect(shadow, 'this run stays invisible to the approvals inbox').toBeTruthy();
    expect(shadow.status).toBe('suspended');
  });
});

describe('a run that consumed a record which has since moved on', () => {
  // The permanent phantom approval, end to end. runA suspends; runB suspends on the same claim; the
  // operator approves in runB and the charge runs; runA replays. If runA's shadow is not refreshed it
  // stays `suspended` forever — listRuns reports a COMPLETED run as suspended, Studio's approvals
  // inbox keeps offering a charge that already went through, and retention cannot sweep the run.
  it('has its shadow refreshed to the record\'s current status', async () => {
    const journal = new InMemoryJournal();
    let executed = 0;
    const charge = chargeTool(() => { executed++; });
    const opts = { journal, tools: { charge }, guard: needsApproval, prompt: 'go' };

    await runDurable({ runId: 'runA', model: model('call-A'), ...opts } as never);
    const b1 = await runDurable({ runId: 'runB', model: model('call-B'), ...opts } as never);
    expect(b1.interrupts?.[0]?.toolCallId, 'run B was not offered its own id').toBe(gid('call-B', 'runB'));

    // The operator approves in run B. The charge runs; the authoritative record becomes succeeded.
    await runDurable({ runId: 'runB', model: model('call-B'), approvals: { [gid('call-B', 'runB')]: true }, ...opts } as never);
    expect(executed, 'the approval did not run the tool').toBe(1);
    expect((await authoritative(journal)).value.status).toBe('succeeded');

    // Run A replays and completes. Its shadow must not still say `suspended`.
    await runDurable({ runId: 'runA', model: model('call-A'), ...opts } as never);

    const shadowA = await mirror(journal, 'runA', gid('call-A', 'runA'));
    expect(shadowA.status, 'run A advertises an approval for a charge that already went through')
      .toBe('succeeded');
    const runs = await journal.listRuns();
    expect(runs.find((r) => r.runId === 'runA')?.status, 'a completed run reports itself as suspended, and retention will not sweep it')
      .not.toBe('suspended');
  });
});

describe('a failing write on the DEDUPING run', () => {
  // The consume of a record is written in one transaction with the run's copy of it. A failing consume surfaces to the
  // caller, and nothing of it is left: the deduping run is NOT recorded as having consumed it, the side effect does not
  // run again, and the authoritative record is not damaged.
  it('surfaces, does not re-execute the side effect, and does not damage the authoritative record', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const journal: Flaky = await flakyMirror(Number.MAX_SAFE_INTEGER, 'toolCalls.consumeWindow'); // every consume write fails
    let executed = 0;
    const charge = chargeTool(() => { executed++; });

    await runDurable({ runId: 'runA', journal, model: model('call-A'), tools: { charge }, prompt: 'go' } as never);
    expect(executed, 'the first run did not charge').toBe(1);
    await runDurable({ runId: 'runB', journal, model: model('call-B'), tools: { charge }, prompt: 'go' } as never);

    expect(journal.attempts, 'the consume was never attempted — this test proves nothing').toBeGreaterThan(0);
    expect(told.join(' '), 'the failure did not surface to the deduping run').toMatch(/ECONNRESET/);
    expect(executed, 'the deduping run re-charged').toBe(1);
    const auth = await authoritative(journal);
    expect(auth.value.status, 'a failed write damaged the record that decides whether the side effect happened').toBe('succeeded');
    expect(auth.value.resolvedToolCallIds, 'a consume that failed was recorded as done').toEqual([gid('call-A', 'runA')]);
    expect(await mirror(journal, 'runB', gid('call-B', 'runB')), 'a copy was left for a consume that never landed').toBeUndefined();
  });
});

describe('withIdempotency', () => {
  const idemTool = (onExec: () => void) => ({
    description: 'charge',
    inputSchema: z.object({ orderId: z.string() }),
    execute: async () => { onExec(); return { charged: 100 }; },
  });

  // No approvals channel means no run: the ctx is a journal and a placeholder runId shared by every
  // call in the process. Measured before the guard: one business key called 1000 times took the
  // journal from 2 rows to 1001, and listRuns reported a single run 'ambient' with 1000 tool calls.
  it('writes no shadow, so its journal does not grow with the number of deduped calls', async () => {
    const journal = new InMemoryJournal();
    let executed = 0;
    const tools = withIdempotency({ charge: idemTool(() => { executed++; }) } as never, { journal } as never) as any;

    await tools.charge.execute({ orderId: 'o-1' }, { toolCallId: 'c-1' });
    const afterFirst = (await windowScopesOnStore(journal)).length;
    for (let i = 2; i <= 25; i++) await tools.charge.execute({ orderId: 'o-1' }, { toolCallId: `c-${i}` });

    expect(executed, 'the dedup itself is broken — this test would prove nothing').toBe(1);
    expect((await windowScopesOnStore(journal)).length, 'the hot path of this API writes a row per call, and nothing ever sweeps them')
      .toBe(afterFirst);
    expect(await callsOf(journal, 'ambient'), 'a shadow was written for a caller that has no run')
      .toEqual([]);
  });

  it('invents no run — listRuns stays empty', async () => {
    const journal = new InMemoryJournal();
    const tools = withIdempotency({ charge: idemTool(() => {}) } as never, { journal } as never) as any;
    for (let i = 1; i <= 5; i++) await tools.charge.execute({ orderId: 'o-1' }, { toolCallId: `c-${i}` });

    expect(await journal.listRuns(), 'a placeholder runId surfaced as a real run with tool calls').toEqual([]);
  });

  // An explicit runId is still not a run: it scopes dedup in the 'run' window and nothing else.
  it('writes no shadow even when the caller supplies a runId', async () => {
    const journal = new InMemoryJournal();
    const tools = withIdempotency({ charge: idemTool(() => {}) } as never, { journal, runId: 'r9' } as never) as any;
    await tools.charge.execute({ orderId: 'o-1' }, { toolCallId: 'c-1' });
    await tools.charge.execute({ orderId: 'o-1' }, { toolCallId: 'c-2' });

    expect(await callsOf(journal, 'r9')).toEqual([]);
  });
});
