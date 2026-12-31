// A retried side-effect step's claim covers the whole attempt sequence. One that has lived past half its life by the time the next attempt's body is
// about to start (the backoff was long, or the process was frozen) is renewed BEFORE that body, so no other call can adopt it while the body pays.
// A young claim is not renewed first. The age is the fixture (the backoff); what is asserted is the ORDER of the store's calls.
import { describe, it, expect, vi, beforeAll } from 'vitest';
import { workflow, step, retry, StepDidNotRunError } from '@gnldev/workflow';
import { createGnl, toJournal } from '../src/index.js';
import { scopeOf } from '../src/store-scope.js';
import { STORES } from './cancel-test-stores.js';

beforeAll(() => { vi.spyOn(console, 'warn').mockImplementation(() => undefined); });

describe.each(STORES)('a claim past half its life is renewed before the next body — %s', (_name, make) => {
  const order = async (backoffMs: number, claimTtlMs: number) => {
    const storage = await make(); const journal = toJournal(storage.runs as never) as never;
    const w: any = (await scopeOf(journal, 'x')).store.workflow; const seen: string[] = [];
    const real = w.renewStep; w.renewStep = async (...a: unknown[]) => { seen.push('renew'); return real.apply(w, a); };
    let n = 0;
    const pay = step('pay', async () => { seen.push('body'); if (++n === 1) throw new StepDidNotRunError('no'); return 1; }, { sideEffect: true, claimTtlMs });
    const flow = workflow().then(retry(pay, { attempts: 2, backoffMs }));
    const out = await (createGnl({ journal, workflows: { flow } } as never) as any).runWorkflow('flow', {}, { runId: 'r' });
    return { seen, out: out.output };
  };
  it('a claim that waited past half its life is renewed, and only then the second body starts', async () => {
    const { seen, out } = await order(260, 400);
    expect(out).toBe(1);
    const second = seen.lastIndexOf('body');
    expect(seen.slice(seen.indexOf('body') + 1, second), 'renewed between the two bodies').toContain('renew');
  });
  it('a young claim goes to its next body without a renewal first', async () => {
    // An hour: no slow machine makes this claim old, so only the order is under test.
    const { seen } = await order(1, 3_600_000);
    expect(seen.slice(seen.indexOf('body') + 1, seen.lastIndexOf('body'))).not.toContain('renew');
  });
});
