// `gnl pending` reads a call through the call's one reader (call-outcome.ts `readCallOutcome`): a call
// whose record says it stopped mid-body (or failed after its body), but whose late report says the body
// finished, HAPPENED — the run continues from the report. Listed as in doubt, an operator was asked to
// decide an effect the store already knows, and the upgrade was blocked for it.
// Everything here is the store's: the call's row, its second attempt and the first attempt's late report.
import { describe, it, expect } from 'vitest';
import { InMemoryStorage, toJournal, pendingWork } from '../src/index.js';
import { scopeOf } from '../src/store-scope.js';
import { ageClaim } from './store/tool-calls/fixture.js';
import type { Journal } from '../src/journal.js';
import { seedModelStep } from './store-seed.js';

/** A call whose first attempt lost it to a second one (`status` is the second attempt's record); with `late`, the first one reports its body finished. */
async function seed(j: Journal, runId: string, status: 'running' | 'failed', late: boolean): Promise<void> {
  const s = await scopeOf(j, 'm2-a');
  const epoch = await seedModelStep(j, runId, { content: [{ type: 'tool-call', toolCallId: 'call-1', toolName: 'charge', input: '{}' }] }, { end: 'open' });
  const call = { callId: `c-${runId}-call-1`, toolCallId: 'call-1', toolName: 'charge', callAddress: `${runId}:tool:call-1`, argsHash: '0000000000000007', sideEffect: true, idempotencyKey: `k-${runId}` };
  const first = await s.store.toolCalls.takeClaim({ ...s.at, runId, attemptEpoch: epoch, call, claimTtlMs: 1_000, holdId: `h1-${runId}` } as never);
  if (first.outcome !== 'taken') throw new Error(`the first claim was not taken: ${JSON.stringify(first)}`);
  await ageClaim(s.store, '', call.callId, 60_000);
  const seen = await s.store.toolCalls.readCall({ ...s.at, callId: call.callId } as never);
  const second = await s.store.toolCalls.takeClaim({ ...s.at, runId, attemptEpoch: epoch, call, claimTtlMs: 1_000, holdId: `h2-${runId}`, over: { state: seen!.state, claimEpoch: seen!.claimEpoch } } as never);
  if (second.outcome !== 'taken') throw new Error(`the second claim was not taken: ${JSON.stringify(second)}`);
  if (status === 'failed') await s.store.toolCalls.endCall({ ...s.at, runId, holder: second.holder, ending: { state: 'failed', error: 'ETIMEDOUT' } } as never);
  else await ageClaim(s.store, '', call.callId, 60_000);
  if (late) {
    // The second attempt is live at the moment the first one reports (the store's clock reads it as it was), so the report is kept beside it.
    const kept = await s.store.toolCalls.endCall({ ...s.at, runId, holder: first.holder, ending: { state: 'succeeded', result: { charged: true } }, isLive: () => true } as never);
    // Over a running row it is kept as a late report; over a failed one (neither an answer nor live) the store writes the success over it. Either way the store knows the effect happened.
    expect(kept.outcome, 'setup: the first attempt\'s report landed').toBe(status === 'running' ? 'late' : 'written-over');
  }
}

describe('a call with a late report', () => {
  for (const status of ['running', 'failed'] as const) {
    it(`is not in doubt (record ${status}); without the report it is`, async () => {
      const j = toJournal(new InMemoryStorage().runs);
      await seed(j, 'r1', status, true);
      await seed(j, 'r2', status, false);
      const p = await pendingWork(j);
      expect(p.inDoubt.map((c) => c.runId)).toEqual(['r2']);
    });
  }
});
