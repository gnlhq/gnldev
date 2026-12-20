// H7 — CRASH WINDOW: the "the tool ran but the process died before the result could be written to the journal" scenario.
// There is no such thing, physically, as an atomic dual-write to two systems (journal + outside world); this window CANNOT
// be closed, only managed SAFELY. This file locks down the H7 contract for that window, which was untested until now:
//   - Unmarked (default = side-effecting) tool: on stale 'running' reclaim it is NOT AUTOMATICALLY
//     RE-RUN → OutcomeUnknownError, the outcome question (double-charging is impossible; the cost is a human decision).
//   - approvals[toolCallId]=true does NOT answer it (an approval says the call may run, not what it did);
//     a person's "it did not run" (declareInDoubtNotDone) does → runs exactly 1 more time.
//   - a tool marked idempotent: true: frictionless reclaim (retrying is declared harmless).
import { describe, it, expect, vi } from 'vitest';
import { InMemoryJournal, runKeys, durableTool, pendingWork, OutcomeUnknownError, declareInDoubtNotDone } from '../src/index.js';
import { seedRun, seedRunningCall, seedModelStep, readToolEntry } from './store-seed.js';
import { scopeOf } from '../src/store-scope.js';
import { ageClaim } from './store/tool-calls/fixture.js';
import { anotherProcess } from './own-journal.js';
import { hookCalls } from './fixtures/hook-writes.js';
import { AsyncLocalStorage } from 'node:async_hooks';

const STALE_MS = 60_000; // above CLAIM_TTL_MS (30s) — definitely stale

/** Set up the crash window exactly: the side effect HAS RUN (counter is 1) but the call's claim is still `running`, unrenewed. */
const stepped = new WeakMap<object, Set<string>>();
/** The run is one whose model step 0 is recorded (the call is that step's: a real run is never at a tool call with no step before it). */
async function steppedRun(journal: InMemoryJournal, runId: string): Promise<number> {
  const known = stepped.get(journal) ?? new Set<string>();
  stepped.set(journal, known);
  if (known.has(runId)) return seedRun(journal, runId);
  known.add(runId);
  return seedModelStep(journal, runId, { content: [], finishReason: 'tool-calls' }, { end: 'open' });
}
async function crashWindow(journal: InMemoryJournal, runId: string, toolCallId: string, ageMs = STALE_MS) {
  await seedRunningCall(journal, runId, await steppedRun(journal, runId), toolCallId, { toolName: 'chargeCard', claimTtlMs: 30_000, ageMs });
}

/** A call whose first attempt ended `failed` (a timeout that may have gone through server-side), through the store. */
async function failedCall(journal: InMemoryJournal, runId: string, toolCallId: string) {
  const s = await scopeOf(journal, 'crash-window');
  const epoch = await seedRun(journal, runId);
  const call = { callId: `c-${runId}-${toolCallId}`, toolCallId, toolName: 'chargeCard', callAddress: `${runId}:tool:${toolCallId}`, argsHash: '0000000000000007', sideEffect: true };
  const taken = await s.store.toolCalls.takeClaim({ ...s.at, runId, attemptEpoch: epoch, call, claimTtlMs: 30_000, holdId: `h-${call.callId}` } as never);
  if (taken.outcome !== 'taken') throw new Error(`the claim was not taken: ${JSON.stringify(taken)}`);
  await s.store.toolCalls.endCall({ ...s.at, runId, holder: taken.holder, ending: { state: 'failed', error: 'ETIMEDOUT' } } as never);
}

describe('H7 crash window (stale running) — safe default', () => {
  it('unmarked tool: reclaim is BLOCKED, the body does NOT run again (double charge impossible)', async () => {
    const journal = new InMemoryJournal();
    let charges = 1; // the card was charged once BEFORE the crash (the essence of the window)
    await crashWindow(journal, 'r1', 'call-1');

    const dt = durableTool(
      { execute: async () => { charges++; return { charged: 20 }; } },
      { journal, runId: 'r1' },
      'chargeCard',
    );
    await expect(dt.execute!({ amount: 20 }, { toolCallId: 'call-1' })).rejects.toThrow(
      OutcomeUnknownError,
    );
    await expect(dt.execute!({ amount: 20 }, { toolCallId: 'call-1' })).rejects.toThrow(/MAY already have happened/);
    expect(charges).toBe(1); // ✅ the card was NOT charged a second time — the promise itself
  });

  it('an approval does not answer the outcome question; a person\'s "it did not run" → deliberate re-run, exactly once', async () => {
    const journal = new InMemoryJournal();
    let charges = 1;
    await crashWindow(journal, 'r2', 'call-1');

    const dt = durableTool(
      { execute: async () => { charges++; return { charged: 20 }; } },
      { journal, runId: 'r2', approvals: { 'call-1': true } },
      'chargeCard',
    );
    await expect(dt.execute!({ amount: 20 }, { toolCallId: 'call-1' })).rejects.toThrow(OutcomeUnknownError);
    expect(charges).toBe(1);
    const key = runKeys.tool('r2', 'call-1');
    // The person answers the call as `pendingWork` lists it (the record the listing read from the store).
    const listed = (await pendingWork(journal)).inDoubt.find((c) => c.runId === 'r2' && c.key === key);
    expect(listed, 'the call is listed in doubt').toBeDefined();
    expect(await declareInDoubtNotDone(journal, listed!, { by: 'operator' })).toBe(true);
    expect(await dt.execute!({ amount: 20 }, { toolCallId: 'call-1' })).toEqual({ charged: 20 });
    expect(charges).toBe(2); // by human decision, and ONLY once
    // Now recorded as 'succeeded' → the third call replays (no side effect):
    expect(await dt.execute!({ amount: 20 }, { toolCallId: 'call-1' })).toEqual({ charged: 20 });
    expect(charges).toBe(2);
  });

  it('a tool marked idempotent: true: frictionless reclaim (no approval needed)', async () => {
    const journal = new InMemoryJournal();
    let calls = 1;
    await crashWindow(journal, 'r3', 'call-1');

    const dt = durableTool(
      { idempotent: true, execute: async () => { calls++; return 'search-result'; } },
      { journal, runId: 'r3' },
      'search',
    );
    expect(await dt.execute!({ q: 'x' }, { toolCallId: 'call-1' })).toBe('search-result');
    expect(calls).toBe(2); // ran again freely because it was declared harmless
  });

  it('the FRESH running (not a crash, a concurrent executor) distinction is preserved: RunBusyError', async () => {
    const journal = new InMemoryJournal();
    await crashWindow(journal, 'r4', 'call-1', 1_000); // a claim renewed a second ago: its holder is alive
    const dt = durableTool(
      { execute: async () => 'x' },
      { journal, runId: 'r4' },
    );
    await expect(dt.execute!({}, { toolCallId: 'call-1' })).rejects.toThrow(/another executor/);
  });

  it('end-to-end window simulation: the succeeded write is SWALLOWED by the crash → resume stays on the safe side', async () => {
    // Simulated crash: the process dies right as 'succeeded' is about to be written — from that moment on NO write
    // can happen (in a real death, the catch block writing 'failed' is impossible too). The side effect
    // has run, the ledger is still 'running'. The subsequent resume must BLOCK the unmarked tool.
    const inner = new InMemoryJournal();
    await steppedRun(inner, 'r5');
    let dying = false;
    let callId = '';
    const resumed = new AsyncLocalStorage<true>(); // the next process: what it does is not the dead one's retry loop
    // The same store with every guarantee; the process dies at the write that would record 'succeeded', whichever
    // write that is (the call's ending on the store or a journal write), and after that NO write gets through.
    await hookCalls(inner, (call, next) => {
      if (call.name === 'toolCalls.takeClaim') {
        callId = String((call.input as any)?.call?.callId);
        // The holder that dies with its process: nobody can answer for it afterwards, so the claim's age decides (as for a crashed worker's).
        delete (call.args[0] as any).processId;
      }
      if (call.name === 'toolCalls.endCall' && (call.input as any)?.ending?.state === 'succeeded') dying = true;
      if (dying && call.write && !resumed.getStore()) throw new Error('CRASH: process died');
      return next();
    }, { scopeOf });
    const journal: any = inner;
    let charges = 0;
    const mk = (j: any) => durableTool(
      { execute: async () => { charges++; return { charged: 20 }; } },
      { journal: j, runId: 'r5' },
      'chargeCard',
    );
    // First run: the body runs (charge=1), the succeeded write is swallowed by the "crash". A process that
    // lives on keeps writing it (durable-tool settleSuccess); this one is dead, so every write it makes fails.
    const err = await mk(journal).execute!({ amount: 20 }, { toolCallId: 'call-1' }).then(() => undefined, (e: any) => e);
    expect(err?.name).toBe('LivenessUnavailableError');
    expect(String(err?.cause?.message)).toContain('CRASH');
    expect(charges).toBe(1);
    expect((await readToolEntry(inner, 'r5', runKeys.tool('r5', 'call-1')))?.status).toBe('running'); // proof of the window

    // Stale it out + resume ("new process", on the store itself): the H7 gate is active — NO double charge.
    await ageClaim((await scopeOf(inner, 'crash-window')).store, '', callId, 3_600_000); // an hour: past any claim life
    await resumed.run(true, async () => {
      // The resume is another process: the dead one's claim is read by its age, not vouched for by this process's liveness.
      const e2: any = await mk(anotherProcess(inner)).execute!({ amount: 20 }, { toolCallId: 'call-1' }).then(() => undefined, (e: any) => e); expect(e2, String(e2?.message ?? 'no error')).toBeInstanceOf(OutcomeUnknownError);
    });
    expect(charges).toBe(1); // ✅ total charges across the window: EXACTLY 1
  });
});

describe('H9 — the recover hook: ask the provider for the truth, exactly-once AUTOMATIC', () => {
  it('stale running + recover says "it happened" → NO retry, the result is recovered, the run continues without approval', async () => {
    const journal = new InMemoryJournal();
    let charges = 1; // was charged before the crash
    await crashWindow(journal, 'h9a', 'call-1');

    const dt = durableTool(
      {
        execute: async () => { charges++; return { charged: 20 }; },
        // Stripe pattern: query by idempotencyKey — the transaction was found.
        recover: async (_i: any, { idempotencyKey }: any) => {
          expect(idempotencyKey).toBe('h9a:call-1');
          return { done: true as const, output: { charged: 20, recovered: true } };
        },
      },
      { journal, runId: 'h9a' },
      'chargeCard',
    );
    const out = await dt.execute!({ amount: 20 }, { toolCallId: 'call-1' });
    expect(out).toEqual({ charged: 20, recovered: true });
    expect(charges).toBe(1); // ✅ no retry, no approval — exactly-once automatic
    // The record turned into succeeded → the next call is a pure replay:
    expect(await dt.execute!({ amount: 20 }, { toolCallId: 'call-1' })).toEqual({ charged: 20, recovered: true });
    expect(charges).toBe(1);
  });

  it('stale running + recover says "it never happened" → safely AUTOMATICALLY re-run (exactly 1)', async () => {
    const journal = new InMemoryJournal();
    let charges = 0; // in reality: it died before ever reaching execute
    await crashWindow(journal, 'h9b', 'call-1');

    const dt = durableTool(
      {
        execute: async () => { charges++; return { charged: 20 }; },
        recover: async () => ({ done: false as const }),
      },
      { journal, runId: 'h9b' },
      'chargeCard',
    );
    expect(await dt.execute!({ amount: 20 }, { toolCallId: 'call-1' })).toEqual({ charged: 20 });
    expect(charges).toBe(1); // the provider said 'it didn\'t happen' → auto re-run, still exactly 1
  });

  it('if recover THROWS (provider unreachable) → safe last resort: the outcome question, NO retry', async () => {
    const journal = new InMemoryJournal();
    let charges = 1;
    await crashWindow(journal, 'h9c', 'call-1');

    const dt = durableTool(
      {
        execute: async () => { charges++; return { charged: 20 }; },
        recover: async () => { throw new Error('provider 503'); },
      },
      { journal, runId: 'h9c' },
      'chargeCard',
    );
    await expect(dt.execute!({ amount: 20 }, { toolCallId: 'call-1' })).rejects.toThrow(OutcomeUnknownError);
    expect(charges).toBe(1); // the ambiguity could not be resolved → stop (no silent double charge)
  });

  it('ambiguous FAILED (a timeout may have actually gone through server-side) + recover says "it happened" → recovery instead of retry', async () => {
    const journal = new InMemoryJournal();
    let calls = 1; // the first attempt wrote 'failed' due to timeout, but it WENT THROUGH server-side
    await failedCall(journal, 'h9d', 'call-1');

    const dt = durableTool(
      {
        execute: async () => { calls++; return { charged: 20 }; },
        recover: async () => ({ done: true as const, output: { charged: 20, via: 'lookup' } }),
      },
      { journal, runId: 'h9d' },
      'chargeCard',
    );
    expect(await dt.execute!({ amount: 20 }, { toolCallId: 'call-1' })).toEqual({ charged: 20, via: 'lookup' });
    expect(calls).toBe(1); // the truth behind the timeout was found — NO double charge
  });
});

describe("H10 — footnotes turned into code: strict tool policy", () => {
  it("toolPolicy 'strict': an undeclared tool is caught by name at the START of the run; declared ones pass", async () => {
    const { durableTools } = await import('../src/durable-tool.js');
    const ctx = { journal: new InMemoryJournal(), runId: 'p1', toolPolicy: 'strict' as const };

    // Undeclared chargeCard → at wiring time, not mid-run:
    expect(() =>
      durableTools({ chargeCard: { execute: async () => 1 }, ara: { idempotent: true, execute: async () => 2 } }, ctx),
    ).toThrow(/\[chargeCard\]/);

    // Any one of the three legitimate declarations is sufficient:
    expect(() =>
      durableTools(
        {
          payment: { recover: async () => ({ done: false as const }), execute: async () => 1 },
          posta: { sideEffect: true, execute: async () => 2 },
          ara: { idempotent: true, execute: async () => 3 },
        },
        ctx,
      ),
    ).not.toThrow();

    // Without a policy given, old behavior identically (undeclared is free):
    expect(() =>
      durableTools({ chargeCard: { execute: async () => 1 } }, { journal: new InMemoryJournal(), runId: 'p2' }),
    ).not.toThrow();
  });
});

// ── a failed probe must not disarm recover() for the rest of the run ─────────────────────────────
// When recover() throws, the call falls back to the approval gate — correct, and it warns. What was
// wrong is the SCOPE of that fallback: the code wrote `tool = { ...tool, recover: undefined }`, and
// `tool` is durableTool's parameter, i.e. one closure shared by every invocation of the returned
// tool. So a single transient failure — a timeout, one 503 from the provider's API — silently
// removed recover() for every LATER in-doubt call in the run. Each of those then skipped the
// provider check it was written for and went to manual approval instead, with nothing explaining
// why. The comment at that line already said "on this attempt"; the scope did not match it.
describe('recover() failure is scoped to the call that failed', () => {
  it('a transient probe failure does not disarm recover() for the next in-doubt call', async () => {
    const journal = new InMemoryJournal();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    let probes = 0;
    let charges = 0;

    const dt = durableTool(
      {
        sideEffect: true,
        execute: async () => { charges++; return { charged: 20 }; },
        recover: async () => {
          probes++;
          // The provider is unreachable on the FIRST probe only — the shape of a timeout or a 503.
          if (probes === 1) throw new Error('provider unreachable');
          return { done: true as const, output: { charged: 20, recovered: true } };
        },
      },
      { journal, runId: 'rc' },
      'chargeCard',
    );

    // Call 1: in doubt, probe throws → falls back to the outcome question. Expected.
    await crashWindow(journal, 'rc', 'call-1');
    await expect(dt.execute!({ amount: 20 }, { toolCallId: 'call-1' })).rejects.toThrow(OutcomeUnknownError);
    expect(probes, 'the first call did reach the provider').toBe(1);

    // Call 2: a DIFFERENT call, also in doubt. It must get its own chance to ask the provider.
    await crashWindow(journal, 'rc', 'call-2');
    const out = await dt.execute!({ amount: 20 }, { toolCallId: 'call-2' });
    expect(probes, 'recover() was still armed for the second call').toBe(2);
    expect(out).toEqual({ charged: 20, recovered: true });
    expect(charges, 'and it recovered rather than re-charging').toBe(0);
  });

  it('within ONE call a thrown probe is not retried', async () => {
    // The behaviour the original line was reaching for, and which still holds.
    const journal = new InMemoryJournal();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    let probes = 0;
    await crashWindow(journal, 'rc2', 'call-1');
    const dt = durableTool(
      {
        sideEffect: true,
        execute: async () => ({ charged: 20 }),
        recover: async () => { probes++; throw new Error('provider unreachable'); },
      },
      { journal, runId: 'rc2' },
      'chargeCard',
    );
    await expect(dt.execute!({ amount: 20 }, { toolCallId: 'call-1' })).rejects.toThrow(OutcomeUnknownError);
    expect(probes, 'probed once, not in a loop').toBe(1);
  });
});
