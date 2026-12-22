// Taking over a stale claim has to be single-owner, and it was not.
//
// The FRESH claim uses `claim()` (putIfAbsent) and is genuinely atomic. Taking over a stale one —
// after a crash, or a failed attempt, or an approved retry — wrote unconditionally, so two workers
// reaching it in the same moment both "took" it and both ran the side effect. The comment above that
// write said "single-owner reclaim"; it wasn't.
//
// The trigger is not exotic. It is exactly what SideEffectRetryBlockedError tells you to do —
// approve, or declare idempotent, or supply recover() — plus two workers on one runId, which is an
// at-least-once queue or two "resume" clicks.
//
// Two things this fix depends on, both of which broke a first attempt:
//   - putIfMatch compares the SERIALISED expected value, so it must be given the raw journal.get()
//     result; an upgradeFormat'ed copy never matches and the CAS always loses.
//   - The loser must not `continue` on a stale read, or the loop re-enters the same branch forever.
//     That livelock hung the cross-process suite for half an hour before it was spotted.
import { describe, it, expect } from 'vitest';
import { durableTool } from '../src/durable-tool.js';
import { InMemoryStorage, RunBusyError, runKeys, pendingWork, declareInDoubtNotDone } from '../src/index.js';
import { seedModelStep, seedRunningCall } from './store-seed.js';
import type { DurableCtx } from '../src/journal.js';

const KEY = 'call-1';

/**
 * A claim old enough to be stale: the signature of a worker that died mid-tool. `answered`: a person
 * already said its effect did not happen (declareInDoubtNotDone) — what lets a side-effecting call be
 * taken over and run again; an approval does not.
 */
async function staleClaim(journal: any, runId: string, answered = false) {
  // The run is one whose model step 0 is recorded (a real run is never at a tool call with no step before it); the call's
  // claim is taken through the store and left unrenewed 120 s: a worker that died mid-tool.
  const epoch = await seedModelStep(journal, runId, { content: [], finishReason: 'tool-calls' }, { end: 'open' });
  await seedRunningCall(journal, runId, epoch, KEY, { toolName: 'chargeCard', claimTtlMs: 30_000, ageMs: 120_000 });
  if (answered) {
    const listed = (await pendingWork(journal)).inDoubt.find((c) => c.runId === runId && c.key === runKeys.tool(runId, KEY));
    expect(listed, 'the stale call is listed in doubt').toBeDefined();
    expect(await declareInDoubtNotDone(journal, listed!, { by: 'operator' })).toBe(true);
  }
}

function countingTool() {
  let executions = 0;
  let concurrent = 0;
  let maxConcurrent = 0;
  const tool = {
    sideEffect: true,
    execute: async () => {
      executions++;
      concurrent++;
      maxConcurrent = Math.max(maxConcurrent, concurrent);
      await new Promise((r) => setTimeout(r, 30)); // hold it open so a twin would overlap
      concurrent--;
      return { chargeId: `ch_${executions}` };
    },
  };
  return { tool, executions: () => executions, maxConcurrent: () => maxConcurrent };
}

describe('two workers reaching the same stale claim', () => {
  it('with a person\'s "it did not run" — the remedy the outcome question asks for — only one executes', async () => {
    const runId = 'stale-approved';
    const journal = new InMemoryStorage().runs;
    await staleClaim(journal, runId, true);

    const { tool, executions, maxConcurrent } = countingTool();
    // Two independent contexts on one journal: two processes resuming the same run.
    const worker = () => {
      const ctx: DurableCtx = { journal, runId, approvals: { [KEY]: true } } as DurableCtx;
      return durableTool(tool as any, ctx, 'chargeCard').execute!({ amount: 20 }, { toolCallId: KEY });
    };

    const results = await Promise.allSettled([worker(), worker()]);

    expect(executions()).toBe(1);
    expect(maxConcurrent()).toBe(1);
    // One of them got through; the other was told someone else owns it.
    const rejected = results.filter((r) => r.status === 'rejected');
    for (const r of rejected) expect((r as PromiseRejectedResult).reason).toBeInstanceOf(RunBusyError);
  });

  it('with idempotent: true — the other documented remedy — still only one execution', async () => {
    const runId = 'stale-idempotent';
    const journal = new InMemoryStorage().runs;
    await staleClaim(journal, runId);

    const { tool, executions } = countingTool();
    Object.assign(tool, { idempotent: true, sideEffect: false });
    const worker = () => {
      const ctx: DurableCtx = { journal, runId } as DurableCtx;
      return durableTool(tool as any, ctx, 'chargeCard').execute!({ amount: 20 }, { toolCallId: KEY });
    };

    await Promise.allSettled([worker(), worker()]);
    expect(executions()).toBe(1);
  });

  it('a single worker still takes over cleanly — the CAS does not block the normal case', async () => {
    const runId = 'stale-single';
    const journal = new InMemoryStorage().runs;
    await staleClaim(journal, runId, true);

    const { tool, executions } = countingTool();
    const ctx: DurableCtx = { journal, runId, approvals: { [KEY]: true } } as DurableCtx;
    const out: any = await durableTool(tool as any, ctx, 'chargeCard').execute!({ amount: 20 }, { toolCallId: KEY });

    expect(executions()).toBe(1);
    expect(out.chargeId).toBe('ch_1');
  });
});
