// A question asked over a failed or crashed attempt does not make that attempt disappear.
//
// The gates before a call's claim — a guard's require-approval, the taint guard, the duplicate guard — ran
// on a STALE 'running' record (a crash) and on a 'failed' one too, and wrote their decision over it. The
// record that said "attempt N did not report back, its effect may have happened" became a plain question,
// and an approved resume took the question over as a FIRST attempt:
//   - the attempt counter started again from 1, so approved retries never reached `maxRetries`
//     (measured: 4 executions with `maxRetries: 2`);
//   - recover() was never asked, so an effect that had landed ran again (measured: 2 executions, the
//     provider would have answered "done");
//   - an advisory nudge told the model the call "was NOT executed" over an attempt that had run, and the
//     model's repeat ran it again with no human anywhere (measured: 2 executions).
// The confirm and semantic gates already answered a fresh call only ("the ladder owns this state").
//
// K-1/R12 settles it earlier still: an attempt in doubt (a stale 'running' claim, or a side-effecting body
// that threw) goes through the outcome ladder BEFORE any gate — recover(), then `idempotent`, then the outcome
// question (OutcomeUnknownError) that only declareInDoubtDone / declareInDoubtNotDone answer. An approval
// never answers it; a gate never writes its question over the attempt; the attempt counter survives every
// round, so "it did not run" answers still stop at maxRetries. A nudge is not given over it. Postgres runs
// when GNL_PG_URL is set.
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import { durableTool } from '../src/durable-tool.js';
import { InMemoryStorage, RetryLimitExceededError, OutcomeUnknownError, declareInDoubtNotDone, type Storage } from '../src/index.js';
import { SqliteStorage } from '../src/sqlite-storage.js';
import { PostgresStorage } from '../src/postgres-storage.js';
import { markRunTainted } from '../src/taint.js';
import type { DurableCtx, Journal } from '../src/journal.js';
import { scopeOf } from '../src/store-scope.js';
import { releaseHold } from '../src/liveness.js';
import { callRecordOnStore, ageCallRows } from './store-side-rows.js';

beforeAll(() => { vi.spyOn(console, 'warn').mockImplementation(() => {}); });
const ends: Array<() => Promise<unknown>> = [];
afterAll(async () => { for (const e of ends.reverse()) await e(); });

const PG_URL = process.env.GNL_PG_URL;
const STORES: Array<[string, () => Promise<Storage>]> = [
  ['in-memory', async () => new InMemoryStorage()],
  ['sqlite', async () => new SqliteStorage(':memory:')],
];
if (PG_URL) {
  STORES.push(['postgres (real)', async () => {
    const s = new PostgresStorage({ connectionString: PG_URL });
    ends.push(() => s.close());
    return s;
  }]);
}
const unique = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const gate = () => { let open!: () => void; const p = new Promise<void>((r) => { open = r; }); return { p, open }; };
const askApproval = () => ({ action: 'require-approval' as const, reason: 'a human decides' });
const settled = <T>(p: Promise<T>) => p.then((v) => v, (e) => e);

/**
 * The person's "it did not run" for the call's failed attempt (declareInDoubtNotDone). The call is built
 * from its record — these tests drive durableTool directly, so no run record lists it in pendingWork.
 */
async function notDone(storage: Storage, runId: string, asked: OutcomeUnknownError): Promise<boolean> {
  const key = asked.detail.key;
  const toolCallId = key.match(/:tool:(.+)$/)?.[1];
  // A call-mode call is the store's `tool_calls` row (B4 S2.2), no longer the journal key `<run>:tool:<id>`.
  const stored = await callRecordOnStore(storage.runs, runId, toolCallId ?? '');
  return declareInDoubtNotDone(storage.runs, { runId, key, ...(stored ? { toolCallId: stored.toolCallId } : toolCallId ? { toolCallId } : {}), status: 'failed', attempts: stored?.attempts ?? 1, record: stored?.record }, { by: 'operator' });
}

/**
 * The process that dies at the call's first SUCCESS write (`dies`): that write never lands and never returns, and nothing
 * the dead holder does after it reaches the store (its renewals included) — the process is gone (its hold ends here, as a dead process's does for the others). An in-place hook on the
 * store's own ops (the store refuses a wrapped journal by design, PL75d): an op that carries the dead holder's hold hangs.
 */
async function diesAt(storage: Storage, dies: (ending: { state: string }) => boolean, onDeath: () => void = () => {}): Promise<void> {
  const tc: any = ((await scopeOf(storage.runs, 'test')) as any).store.toolCalls;
  let deadHold: string | undefined;
  for (const name of Object.keys(tc)) {
    const op0 = tc[name];
    if (typeof op0 !== 'function') continue;
    tc[name] = async (...args: any[]) => {
      const i = args[0];
      if (deadHold !== undefined && i?.holder?.holdId === deadHold) return new Promise(() => {});
      if (name === 'endCall' && deadHold === undefined && dies(i?.ending ?? {})) { deadHold = i.holder.holdId; releaseHold(deadHold, storage.runs); onDeath(); return new Promise(() => {}); }
      return op0.apply(tc, args);
    };
  }
}

/** The same store, read by a process whose shared clock is `ms` later: the store's own lease stamps move into the past. */
async function later(storage: Storage, ms: number): Promise<Journal> {
  await ageCallRows(storage.runs, ms);
  return storage.runs as Journal;
}

const isSucceededRecord = (ending: { state: string }) => ending.state === 'succeeded';

/** A charge whose provider keeps the effect: recover() answers "done" once it has landed. */
function landingCharge() {
  let executions = 0;
  let landed = false;
  const tool = {
    sideEffect: true,
    recover: async () => (landed ? { done: true as const, output: { chargeId: 'ch_1' } } : { done: false as const }),
    execute: async () => { executions++; landed = true; return { chargeId: `ch_${executions}` }; },
  };
  return { tool, executions: () => executions };
}

describe.each(STORES)('a question over an attempt in doubt — %s', (_name, make) => {
  for (const [shape, ids, limits] of [
    ["'args' mode, the model retrying with new ids", (k: number) => `c${k}`, {}],
    ['the same call resumed', () => 'c1', {}],
  ] as const) {
    it(`a guard's question over a failed attempt keeps its counter: approved retries stop at maxRetries (${shape})`, async () => {
      const storage = await make();
      const runId = `r-k3-retries-${unique()}`;
      let executions = 0;
      const tool = {
        sideEffect: true, maxRetries: 2,
        ...(shape.startsWith("'args'") ? { idempotency: 'args' as const } : {}),
        execute: async () => { executions++; throw new Error('provider 502'); },
      };
      const call = (toolCallId: string, approvals?: Record<string, boolean>) =>
        settled(durableTool(tool as any, { journal: storage.runs, runId, guard: askApproval as never, limits, ...(approvals ? { approvals } : {}) } as unknown as DurableCtx, 'charge')
          .execute!({ amount: 7 }, { toolCallId } as any));

      // Each round: the guard asks, a human approves, the body throws → the outcome question; the person says
      // "it did not run" (declareInDoubtNotDone), and the next round runs the call once more. The attempt
      // counter must survive every question: the third round stops at maxRetries instead of starting from 1.
      let last: unknown;
      for (let k = 1; k <= 4; k++) {
        await call(ids(k)); // the guard asks
        last = await call(ids(k), { [ids(k)]: true }); // a human approves
        if (last instanceof RetryLimitExceededError && !(last instanceof OutcomeUnknownError)) break;
        expect(last, `round ${k}: the thrown body is the outcome question, not a retry`).toBeInstanceOf(OutcomeUnknownError);
        expect(await notDone(storage, runId, last as OutcomeUnknownError), `round ${k}: the person answers "it did not run"`).toBe(true);
      }
      expect(executions).toBe(2);
      expect(last).toBeInstanceOf(RetryLimitExceededError);
    });
  }

  it('a tainted run over a crashed attempt: the ladder asks recover() BEFORE the taint gate — an effect that landed does not run again, and no taint question is asked', async () => {
    const storage = await make();
    const runId = `r-k3-taint-${unique()}`;
    const { tool, executions } = landingCharge();
    const ctx = (journal: Journal, approvals?: Record<string, boolean>) =>
      ({ journal, runId, limits: { taintedSideEffects: 'suspend' }, ...(approvals ? { approvals } : {}) }) as unknown as DurableCtx;

    // The first process charges and dies before the call's record is written.
    const died = gate();
    await diesAt(storage, isSucceededRecord, died.open);
    void durableTool(tool as any, ctx(storage.runs), 'charge').execute!({ amount: 9 }, { toolCallId: 'c1' } as any);
    await died.p;
    expect(executions()).toBe(1);
    // A fetch the same step ran in parallel had marked the run tainted.
    await markRunTainted(storage.runs, runId, { toolCallId: 'fetch-1', toolName: 'fetch', source: 'tool' });

    // Another process resumes after the claim TTL, with no approval. K-1/R12: the outcome ladder comes before
    // every gate — recover() says the provider has the charge, so that is the result; the taint gate never
    // writes a question over the dead attempt (a yes to it would have run the call again).
    const resumed = await later(storage, 120_000);
    const out = await settled(durableTool(tool as any, ctx(resumed), 'charge').execute!({ amount: 9 }, { toolCallId: 'c1' } as any));
    expect((out as { __gnl_suspend?: unknown })?.__gnl_suspend, 'a taint question was written over a crashed attempt').toBeUndefined();
    expect(executions()).toBe(1);
    expect(out).toEqual({ chargeId: 'ch_1' });
  });

  it("an approval given before the first attempt: the resume after its crash still asks recover() first", async () => {
    const storage = await make();
    const runId = `r-k3-guard-${unique()}`;
    const { tool, executions } = landingCharge();
    const ctx = (journal: Journal) =>
      ({ journal, runId, guard: askApproval as never, approvals: { c1: true } }) as unknown as DurableCtx;

    const died = gate();
    await diesAt(storage, isSucceededRecord, died.open);
    void durableTool(tool as any, ctx(storage.runs), 'charge').execute!({ amount: 3 }, { toolCallId: 'c1' } as any);
    await died.p;
    expect(executions()).toBe(1);

    // The approval stands for the call; recover() is asked and the provider has the charge.
    const out = await durableTool(tool as any, ctx(await later(storage, 120_000)), 'charge').execute!({ amount: 3 }, { toolCallId: 'c1' } as any);
    expect(executions()).toBe(1);
    expect(out).toEqual({ chargeId: 'ch_1' });
  });

  it('an advisory nudge is not given over a crashed attempt: the model is not told it did not run', async () => {
    const storage = await make();
    const runId = `r-k3-reflect-${unique()}`;
    let executions = 0;
    const tool = { sideEffect: true, execute: async () => { executions++; return { chargeId: `ch_${executions}` }; } };
    const ctx = (journal: Journal) =>
      ({ journal, runId, limits: { taintedSideEffects: 'reflect', sideEffectDuplicates: 'warn' } }) as unknown as DurableCtx;

    const died = gate();
    await diesAt(storage, isSucceededRecord, died.open);
    void durableTool(tool as any, ctx(storage.runs), 'charge').execute!({ amount: 4 }, { toolCallId: 'c1' } as any);
    await died.p;
    await markRunTainted(storage.runs, runId, { toolCallId: 'fetch-1', toolName: 'fetch', source: 'tool' });

    const resumed = await later(storage, 120_000);
    const r = await settled(durableTool(tool as any, ctx(resumed), 'charge').execute!({ amount: 4 }, { toolCallId: 'c1' } as any));
    // The model reads the tool result. Told the call was NOT executed, it repeats it (a new toolCallId).
    if ((r as { __gnl_reflected?: boolean })?.__gnl_reflected) {
      await settled(durableTool(tool as any, ctx(resumed), 'charge').execute!({ amount: 4 }, { toolCallId: 'c2' } as any));
    }
    expect(executions).toBe(1);
    // The crashed attempt is asked about (the outcome question) before any other gate may answer over it.
    expect(r).toBeInstanceOf(OutcomeUnknownError);
  });
}, 60_000);
