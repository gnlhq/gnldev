// A call whose run was taken over by another (its hold replaced on the row), or whose signal aborted / right was revoked, at EVERY store call
// between a claim and a body (the retry's backoff, before the fallback, between claim and body): no body starts after it (paid once), and
// the lost call changes neither the attempt counter nor the fallback marker (what the step row says at the hit is what it says at the end).
import { describe, it, expect, vi, beforeAll } from 'vitest';
import { workflow, step, retry, StepDidNotRunError } from '@gnldev/workflow';
import { createGnl, toJournal } from '../src/index.js';
import { scopeOf } from '../src/store-scope.js';
import { STORES } from './cancel-test-stores.js';

beforeAll(() => { vi.spyOn(console, 'warn').mockImplementation(() => undefined); });

const OPS: Array<[string, number[]]> = [['enterStep', [1, 2, 3, 4, 5]], ['claimStep', [1, 2]], ['countAttempt', [1, 2]], ['markFallback', [1]]];
const CASES = (['marked', 'plain'] as const).flatMap((kind) => (['taken', 'signal', 'revoke'] as const).flatMap((what) =>
  OPS.flatMap(([op, ks]) => ks.flatMap((k) => (['before', 'after'] as const).map((when) => [kind, what, op, k, when] as const)))));

describe.each(STORES)('a lost call does nothing between a claim and a body — %s', (_name, make) => {
  it.each(CASES)('%s step, %s: %s #%i %s', async (kind, what, op, k, when) => {
    const storage = await make(); const journal = toJournal(storage.runs as never) as never;
    const s: any = await scopeOf(journal, 'x'); const w = s.store.workflow;
    const was: Record<string, (...a: unknown[]) => Promise<any>> = {};
    const ac = new AbortController();
    let calls = 0; let late = 0; let bodies = 0; let hit = false; let atHit: string | undefined;
    const row = async () => { const r = await was.enterStep!.call(w, { ...s.at, runId: 'r', stepKey: 'wf:pay' }); return JSON.stringify([r.step?.attempts, r.step?.fallbackStepKey ?? null]); };
    for (const n of ['enterStep', 'claimStep', 'countAttempt', 'markFallback', 'readCall', 'leaveRun', 'takeRun']) was[n] = w[n];
    const act = async () => {
      hit = true;
      if (what === 'signal') return ac.abort();
      if (what === 'revoke') return ac.abort(Object.assign(new Error('revoked'), { name: 'ExecutionRevokedError', runId: 'r' }));
      const h = await was.readCall!.call(w, { ...s.at, runId: 'r' });
      await was.leaveRun!.call(w, { ...s.at, runId: 'r', holdId: h.holdId });
      await was.takeRun!.call(w, { ...s.at, runId: 'r', holdId: 'other', processId: 'p2' });
    };
    for (const n of ['enterStep', 'claimStep', 'countAttempt', 'markFallback']) {
      w[n] = async (...a: unknown[]) => {
        const h = n === op && ++calls === k;
        if (h && when === 'before') { await act(); atHit = await row(); }
        const r = await was[n]!.apply(w, a);
        if (h && when === 'after') { await act(); atHit = await row(); }
        return r;
      };
    }
    const mark = kind === 'marked' ? { sideEffect: true, claimTtlMs: 60_000 } : undefined;
    const pay = step('pay', async () => { bodies++; if (hit) late++; throw new StepDidNotRunError('no'); }, mark as never);
    const flow = workflow().then(retry(pay, { attempts: 2, backoffMs: 1, fallback: step('sms', async () => { if (hit) late++; return 1; }, mark as never) }));
    const answer = await (createGnl({ journal, workflows: { flow } } as never) as any).runWorkflow('flow', {}, { runId: 'r', signal: ac.signal }).then((r: any) => r.output ?? 'ended', (e: Error) => e.name);
    if (!hit) return; // the run did not make that call that many times (the matrix is a superset of the points of this shape)
    // A takeover that lands right AFTER the last read before a body cannot be seen by that body (the read had answered "yours"): that one body may start,
    // and it is the only one (nobody else ran). Every other point: no body after the loss. A signal or a revoked right is seen at every point.
    const lastRead = what === 'taken' && op === 'enterStep' && when === 'after';
    expect(late, 'no body starts after the call was lost').toBeLessThanOrEqual(lastRead ? 1 : 0);
    // A signal that lands BEFORE a store call does not undo that call (the engine had decided to make it): the freeze is the takeover's.
    if (what === 'taken' || when === 'after') expect(await row(), 'the lost call changed neither the attempt counter nor the fallback marker').toBe(atHit);
    if (what === 'taken' && !lastRead) expect(answer, 'a call whose run was taken over is told busy').toBe('RunBusyError');
  });
});
