// Ruling R25 (K-1, round 4): a job handler written the 0.18 way decides "the run finished" exactly as it does
// for an approval wait — `if (result.interrupts.length === 0) notify()`. Such a handler must NOT see a run that
// waits on a call's OUTCOME question as finished. The result of the queue's `ctx.run` carries that wait in the
// field the handler already checks (`interrupts`), in addition to the typed `outcomeUnknown` (R15).
//
// Measured before (verifier, `.verify2/C-queue.log`): the handler notified the customer while the payment's
// outcome was unknown (`notify … outcomeUnknown=true`, pay=1) — `ctx.run` hands back `interrupts: []`.
//
// Scenario, in process (the claim is about the shape of the value `ctx.run` resolves to, not about a process
// boundary; the throw path gives the same open question as the crash path, ruling A7): a job's handler runs
// `pay`, a `sideEffect: true` tool whose body lands its effect and then THROWS. Control in the same file: the
// same handler, `pay` declared `confirm: true` (an ordinary approval question) — the handler does not notify.
// Both on the in-memory store and on SQLite (the stores the queue's other in-process tests use).
//
// PROPOSED SURFACE (the smallest shape R25 allows, from the existing type — not a new one):
//  - `result.interrupts` has an entry for the waiting call: `toolName: 'pay'`, `toolCallId` equal to
//    `result.outcomeUnknown.toolCallId`.
//  - That entry says it is an OUTCOME question, not an approval: it carries `outcome: { key }` (the field
//    `Interrupt` already has for a sub-agent's outcome question, packages/durable/src/guard.ts) with the
//    call's record key, equal to `result.outcomeUnknown.key`, and no `needs` ('confirm' / 'approve' would
//    state something false — no approval answers it).
//  - `result.outcomeUnknown` stays (R15).
import { describe, it, expect, vi, beforeAll } from 'vitest';
import { InMemoryStorage, type Storage } from '@gnldev/durable';
import { SqliteStorage } from '@gnldev/durable/sqlite';
import { enqueue, createWorker } from '../src/index.js';
import { listAllJobs } from './fixtures/k5-list-all.js';

beforeAll(() => { vi.spyOn(console, 'warn').mockImplementation(() => {}); });

const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 1, text: 1, reasoning: undefined } };
/** Calls `pay` once, then answers in text. */
const payThenAnswer = (): any => ({
  specificationVersion: 'v3', provider: 'scripted', modelId: 'pay', supportedUrls: {},
  doGenerate: async ({ prompt }: any) => ((prompt ?? []).some((m: any) => m.role === 'tool')
    ? { content: [{ type: 'text', text: 'paid' }], finishReason: { unified: 'stop', raw: 'stop' }, usage, warnings: [] }
    : { content: [{ type: 'tool-call', toolCallId: 'call-pay', toolName: 'pay', input: JSON.stringify({ order: 'A-1' }) }], finishReason: { unified: 'tool-calls', raw: 'tool-calls' }, usage, warnings: [] }),
});

const stores: Array<[string, () => Storage]> = [
  ['in-memory', () => new InMemoryStorage()],
  ['sqlite', () => new SqliteStorage(':memory:') as unknown as Storage],
];

type Wait = 'outcome' | 'approval';

/** One job, driven by a handler written the 0.18 way. Returns what the handler saw and did. */
async function oneJob(storage: Storage, wait: Wait, id: string) {
  const effects = { pay: 0 };
  const notified: unknown[] = [];
  const results: any[] = [];
  const errors: string[] = [];
  const pay: any = {
    description: 'Charges an order.',
    sideEffect: true,
    ...(wait === 'approval' ? { confirm: true } : {}),
    execute: async () => {
      effects.pay++;
      throw new Error('gateway 502 after the charge');
    },
  };
  const worker = createWorker(storage, {
    pay: async (_p: unknown, ctx: any) => {
      const result = await ctx.run({ model: payThenAnswer(), tools: { pay }, prompt: 'pay order A-1', maxSteps: 4 });
      results.push(result);
      // The 0.18 handler: an empty interrupts list means the run finished — tell the customer.
      if (result.interrupts.length === 0) notified.push(result.text);
      return result;
    },
  } as any, { maxAttempts: 3, retryDelayMs: 0, pollMs: 5, onError: (e: unknown) => errors.push(String((e as Error)?.message ?? e)) } as any);
  await enqueue(storage.work!, 'pay', {}, { id } as any);
  await worker.drain();
  const job = (await listAllJobs(storage.work!)).find((j: any) => j.id === id);
  return { effects, notified, results, errors, job };
}

describe.each(stores)("a 0.18-style job handler that checks result.interrupts does not take a run waiting on an outcome question for finished [%s]", (_name, make) => {
  it('control: a run waiting on an approval — interrupts names it, the handler does not notify (green today)', async () => {
    const seen = await oneJob(make(), 'approval', 'r25-approval');
    expect(seen.effects.pay, 'setup: the confirm question stops the call before its body').toBe(0);
    expect(seen.results).toHaveLength(1);
    expect(seen.results[0].interrupts.map((i: any) => i.toolName)).toEqual(['pay']);
    expect(seen.notified, 'the handler took a run waiting on an approval for finished').toEqual([]);
  });

  it('a run waiting on the outcome question of a side-effecting call that threw: the handler does not notify', async () => {
    const control = await oneJob(make(), 'approval', 'r25-approval-c');
    const seen = await oneJob(make(), 'outcome', 'r25-outcome');
    expect(seen.effects.pay, 'setup: the body ran once and threw after its effect').toBe(1);
    expect(seen.results, `setup: the handler got a result from ctx.run (errors: ${JSON.stringify(seen.errors)})`).toHaveLength(1);
    const result = seen.results[0];
    expect(result.outcomeUnknown, 'setup: the run waits on the outcome question (R15 field)').toBeDefined();
    expect(
      seen.notified,
      `a 0.18 handler took a run waiting on the outcome question of 'pay' for finished and notified the customer — ` +
      `ctx.run handed back interrupts=${JSON.stringify(result.interrupts)} while outcomeUnknown=${JSON.stringify(result.outcomeUnknown)}`,
    ).toEqual([]);
    expect(seen.job?.status, 'the job ends its delivery as the approval control\'s job does').toBe(control.job?.status);
  });

  it('the wait in interrupts names the call and says it is an outcome question, not an approval', async () => {
    const seen = await oneJob(make(), 'outcome', 'r25-outcome-shape');
    const result = seen.results[0];
    expect(result?.outcomeUnknown, 'setup: the run waits on the outcome question').toBeDefined();
    const entry = (result.interrupts ?? []).find((i: any) => i.toolName === 'pay');
    expect(entry, `interrupts must name the waiting call 'pay': ${JSON.stringify(result.interrupts)}`).toBeDefined();
    expect(entry.toolCallId, 'the entry names the same call as outcomeUnknown').toBe(result.outcomeUnknown.toolCallId);
    expect(entry.outcome?.key, 'the entry is marked as an outcome question (Interrupt.outcome), with the call\'s record key').toBe(result.outcomeUnknown.key);
    expect(entry.needs, 'an outcome question is not a confirm/approve question: no approval answers it').toBeUndefined();
  });
});
