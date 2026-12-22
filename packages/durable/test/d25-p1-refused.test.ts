// d25 P1 (KARARLAR-26 madde 1, identity/KARAR-3): `return refused(...)` — the tool author says "nothing
// was done in this call". The engine takes that as the answer to THAT call only and frees the work key and
// the ownership. Nothing else is read as a refusal: `{ ok:false }` / `{ error }` stay done (negative control).
//
// Spec by behaviour. The one name fixed by the decision file is the `refused` helper exported from the
// package index (`@gnldev/durable`). Tests do not depend on the toolCallId format.
import { describe, it, expect, afterEach } from 'vitest';
import { tool, stepCountIs } from 'ai';
import { z } from 'zod';
import * as durable from '../src/index.js';
import { InMemoryJournal } from '../src/journal.js';
import { runDurable } from '../src/run.js';
import { withIdempotency } from '../src/idempotent-tools.js';
import { compensateRun } from '../src/compensation.js';
import { identityOf, userIdOf, toolContextFor, runIdentity, user } from '../src/run-identity.js';
import { createMockModel, countToolResults, toolCallResult, finalTextResult } from './mock.js';

/** The helper under test. Missing => every test that uses it fails with this message (red before the fix). */
let helperMissing = false;
const refused = <T,>(v: T): T => {
  const f = (durable as any).refused;
  if (typeof f !== 'function') { helperMissing = true; throw new Error('@gnldev/durable does not export refused()'); }
  return f(v);
};
// A body that throws because the helper is missing must not make a test pass by accident (a thrown body is a
// "failed" call): any use of the missing helper fails the test here.
afterEach(() => { if (helperMissing) { helperMissing = false; throw new Error('refused() is not exported from @gnldev/durable'); } });
const as = (who: string, toolCallId: string, runId = `r-${who}`) => ({ toolCallId, messages: [], gnl: toolContextFor(runIdentity(user(who), runId)) });
const callsOnce = (name: string, args: unknown, id: string) => createMockModel(async ({ prompt }: any) => {
  const lastUser = prompt.map((m: any) => m.role).lastIndexOf('user');
  return countToolResults(prompt.slice(lastUser)) === 0 ? toolCallResult(name, id, args) : finalTextResult('done');
});

const payTool = (state: { paid: number; calls: number; granted: Set<string> }, window: 'cross-run' | 'thread' | 'run' = 'cross-run') => Object.assign(tool({
  description: 'pay', inputSchema: z.object({ claimNo: z.string() }),
  execute: async (_i, o) => {
    state.calls++;
    const who = userIdOf(identityOf(o))!;
    if (!state.granted.has(who)) return refused({ error: 'only the adjuster may pay' });
    state.paid++; return { paid: true };
  },
}), { sideEffect: true, idempotencyWindow: window, idempotencyKey: (i: any) => i.claimNo });

describe('P1 refused(): the work stays free (cross-run window)', () => {
  it('a refused call by an unauthorized user does not lock the claim for the adjuster', async () => {
    const state = { paid: 0, calls: 0, granted: new Set(['eksper']) };
    const t = withIdempotency({ pay: payTool(state) }, { journal: new InMemoryJournal() });
    expect(await t.pay.execute!({ claimNo: 'HSR-9' }, as('ali', 'x1') as never)).toMatchObject({ error: expect.any(String) });
    expect(await t.pay.execute!({ claimNo: 'HSR-9' }, as('eksper', 'x2') as never)).toEqual({ paid: true });
    expect(state.paid).toBe(1);
  });

  it('the same user, granted later, gets a real run (not his old refusal)', async () => {
    const state = { paid: 0, calls: 0, granted: new Set<string>() };
    const t = withIdempotency({ pay: payTool(state) }, { journal: new InMemoryJournal() });
    await t.pay.execute!({ claimNo: 'HSR-10' }, as('ali', 'x1') as never);
    state.granted.add('ali');
    expect(await t.pay.execute!({ claimNo: 'HSR-10' }, as('ali', 'x2') as never)).toEqual({ paid: true });
    expect(state.paid).toBe(1);
  });

  it('after the refusal frees the work, it still runs ONCE: three adjusters at once pay once', async () => {
    const state = { paid: 0, calls: 0, granted: new Set(['e1', 'e2', 'e3']) };
    const t = withIdempotency({ pay: payTool(state) }, { journal: new InMemoryJournal() });
    state.granted.delete('ali');
    await t.pay.execute!({ claimNo: 'HSR-11' }, as('ali', 'x0') as never);
    await Promise.allSettled(['e1', 'e2', 'e3'].map((w, i) => t.pay.execute!({ claimNo: 'HSR-11' }, as(w, `y${i}`) as never)));
    expect(state.paid).toBe(1);
  });

  it('a later REAL success still locks the work: after pay, another adjuster is not paid again', async () => {
    const state = { paid: 0, calls: 0, granted: new Set(['e1', 'e2']) };
    const t = withIdempotency({ pay: payTool(state) }, { journal: new InMemoryJournal() });
    await t.pay.execute!({ claimNo: 'HSR-12' }, as('ali', 'x0') as never);
    await t.pay.execute!({ claimNo: 'HSR-12' }, as('e1', 'x1') as never);
    await Promise.resolve(t.pay.execute!({ claimNo: 'HSR-12' }, as('e2', 'x2') as never)).catch(() => undefined);
    expect(state.paid).toBe(1);
  });

  it('agent path: refused in run A, the same work in run B by another user runs once', async () => {
    const state = { paid: 0, calls: 0, granted: new Set(['eksper']) };
    const pay = durable.gnlTool(payTool(state) as any, { sideEffect: true, idempotencyWindow: 'cross-run', idempotencyKey: (i: any) => i.claimNo } as any);
    const journal = new InMemoryJournal();
    await runDurable({ runId: 'pa', journal, model: callsOnce('pay', { claimNo: 'HSR-20' }, 'k1'), tools: { pay }, prompt: 'x', stopWhen: stepCountIs(4), resourceId: 'ali' });
    const rb: any = await runDurable({ runId: 'pb', journal, model: callsOnce('pay', { claimNo: 'HSR-20' }, 'k2'), tools: { pay }, prompt: 'x', stopWhen: stepCountIs(4), resourceId: 'eksper' });
    expect(state.paid).toBe(1);
    expect(rb.interrupts ?? []).toEqual([]);
  });
});

describe('P1 refused(): replay of the call\'s own answer', () => {
  it('the SAME call asked again (resume after a crash) gets the same refusal, without running the body', async () => {
    // The stand-alone helper keeps no call row (the window's row only), so the call's own answer is read on the agent
    // path: the run crashes after the refused call, and its resume asks the same call again.
    const state = { paid: 0, calls: 0, granted: new Set<string>() };
    const pay = durable.gnlTool(payTool(state) as any, { sideEffect: true, idempotencyWindow: 'cross-run', idempotencyKey: (i: any) => i.claimNo } as any);
    const journal = new InMemoryJournal();
    let crash = true;
    const model = createMockModel(async ({ prompt }: any) => {
      if (countToolResults(prompt) === 0) return toolCallResult('pay', 'same', { claimNo: 'HSR-30' });
      if (crash) { crash = false; throw new Error('process died after the refused call'); }
      return finalTextResult('done');
    });
    await runDurable({ runId: 'r1', journal, model, tools: { pay }, prompt: 'x', stopWhen: stepCountIs(4), resourceId: 'ali' }).catch(() => undefined);
    expect(state.calls, 'the body ran once and refused').toBe(1);
    const again: any = await runDurable({ runId: 'r1', journal, model, tools: { pay }, prompt: 'x', stopWhen: stepCountIs(4), resourceId: 'ali' });
    expect(again.text).toBe('done');
    expect(state.calls, 'the resume got the call\'s own refusal back, the body did not run again').toBe(1);
    expect(state.paid).toBe(0);
  });
});
