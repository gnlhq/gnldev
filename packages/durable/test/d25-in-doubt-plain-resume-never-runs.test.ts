// A call left IN DOUBT is never run by a plain resume (d25 doubt1 follow-up; re-expressed under K-1/R12).
//
// A side-effect refund whose approved first attempt THREW after the request may have left. Its outcome is
// unknown: the run waits on the outcome question (OutcomeUnknownError, outcome_unknown) and the call is listed in
// pendingWork().inDoubt — it is NOT an approval question any more. Only a person's declareInDoubtDone /
// declareInDoubtNotDone answers it. A resume that carries NO answer (or an approval, which is none) is not an
// answer: the side effect must not run a second time.
//
// Written against ids as the system gives them (read from the interrupts), so it runs on any base.
import { describe, it, expect, beforeAll, vi } from 'vitest';
import { z } from 'zod';
import { InMemoryStorage, InMemoryJournal, createGnl, runDurable, STAFF, OutcomeUnknownError, pendingWork, declareInDoubtNotDone } from '../src/index.js';
import { createMockModel, toolCallResult, finalTextResult, countToolResults } from './mock.js';

beforeAll(() => { vi.spyOn(console, 'warn').mockImplementation(() => {}); });

type Call = { name: string; id: string; input: object };
const script = (calls: Call[]) => createMockModel(async ({ prompt }: any) => {
  const next = calls[countToolResults(prompt)];
  return next ? toolCallResult(next.name, next.id, next.input) : finalTextResult('done');
});

const outcome = (p: Promise<unknown>) => p.then((v) => ({ ok: true as const, v }), (e: any) => ({ ok: false as const, e }));

describe('an in-doubt call is not released by a plain resume', () => {
  it('the approved first attempt throws; the outcome question is open; resuming with no answer (or an approval) runs nothing', async () => {
    let effects = 0;
    let attempts = 0;
    const refund = {
      description: 'refund', inputSchema: z.object({ order: z.number() }).passthrough(),
      sideEffect: true, idempotency: 'args', maxRetries: 5,
      execute: async () => { attempts++; effects++; if (attempts === 1) throw new Error('provider 502 after the request left'); return { refunded: true }; },
    };
    const storage = new InMemoryStorage();
    const gnl = createGnl({ storage, agents: { a: {
      model: script([{ name: 'refund', id: 'call_0', input: { order: 42 } }, { name: 'refund', id: 'call_1', input: { order: 42 } }]),
      tools: { refund }, guard: async () => ({ action: 'require-approval' as const, reason: 'a human decides' }),
    } } } as any);
    const first: any = await gnl.run('a', { runId: 'doubt-plain', prompt: 'go', caller: STAFF } as any);
    const id = first.interrupts[0].toolCallId;
    const second = await outcome(gnl.run('a', { runId: 'doubt-plain', prompt: 'go', caller: STAFF, approvals: { [id]: true } } as any));
    expect(effects, 'precondition: the approved first attempt ran (and failed)').toBe(1);
    expect(second.ok === false && second.e, 'precondition: the failed side effect is the outcome question').toBeInstanceOf(OutcomeUnknownError);
    const listed = () => pendingWork(storage.runs).then((w) => w.inDoubt.filter((c) => c.runId === 'doubt-plain').map((c) => c.toolCallId));
    expect(await listed(), 'precondition: the call is listed in doubt').toEqual([id]);
    for (const approvals of [undefined, { [id]: true }]) { // no answer; then an approval, which answers nothing
      const again = await outcome(gnl.run('a', { runId: 'doubt-plain', prompt: 'go', caller: STAFF, ...(approvals ? { approvals } : {}) } as any));
      expect(again.ok === false && again.e).toBeInstanceOf(OutcomeUnknownError);
      expect(effects, 'a resume ran the side effect again (nobody answered the outcome question)').toBe(1);
      expect(await listed()).toEqual([id]);
    }
    // The deliberate re-run: a person says it did not run.
    const call = (await pendingWork(storage.runs)).inDoubt.find((c) => c.runId === 'doubt-plain')!;
    expect(await declareInDoubtNotDone(storage.runs, call, { by: 'operator' })).toBe(true);
    await gnl.run('a', { runId: 'doubt-plain', prompt: 'go', caller: STAFF } as any);
    expect(effects, '"it did not run" runs the call once more, and only once').toBe(2);
  });

  // The same rule without the registry door: nothing parks the run, so every call evaluates it afresh.
  it('runDurable: the same — a resume with no answer runs nothing', async () => {
    let effects = 0;
    const tools = { refund: {
      description: 'refund', inputSchema: z.object({ order: z.number() }).passthrough(), sideEffect: true, idempotency: 'args', maxRetries: 5,
      execute: async () => { effects++; if (effects === 1) throw new Error('provider 502 after the request left'); return { refunded: true }; },
    } };
    const journal = new InMemoryJournal();
    const base: any = {
      journal, runId: 'doubt-plain-rd', prompt: 'go', caller: STAFF, tools,
      model: script([{ name: 'refund', id: 'call_0', input: { order: 42 } }, { name: 'refund', id: 'call_1', input: { order: 42 } }]),
      guard: async () => ({ action: 'require-approval' as const, reason: 'a human decides' }),
    };
    const first: any = await runDurable(base);
    const second = await outcome(runDurable({ ...base, approvals: { [first.interrupts[0].toolCallId]: true } }));
    expect(effects, 'precondition: the approved first attempt ran (and failed)').toBe(1);
    expect(second.ok === false && second.e, 'precondition: the failed side effect is the outcome question').toBeInstanceOf(OutcomeUnknownError);
    const third = await outcome(runDurable(base)); // no answer
    expect(third.ok === false && third.e).toBeInstanceOf(OutcomeUnknownError);
    expect(effects, 'a plain resume ran the side effect again (nobody answered the outcome question)').toBe(1);
  });
});
