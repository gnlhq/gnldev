// GET /semantic-guard `precision`: of the calls the guard asked a person about, how many were stopped and how many let
// run. What became of a call that was let run (it failed, it runs now, the tool itself refused) does not change that a
// person let it run; and a question that closed without a person's answer is `notDecided`, not pending for ever.
import { describe, it, expect } from 'vitest';
import { InMemoryJournal, cancelAgentRun, recordIncident } from '@gnldev/durable';
import { scopeOf } from '../../durable/dist/store-scope.js';
import { admitIn, STAFF } from '../../durable/dist/run-identity.js';
import { createStudioApi } from '../src/server.js';
import { call } from './call.js';

type Ending = { state: 'succeeded'; result: unknown } | { state: 'failed'; error: string } | { state: 'refused'; result: unknown };
const RAN: Record<string, Ending | undefined> = { succeeded: { state: 'succeeded', result: { ok: true } }, failed: { state: 'failed', error: 'boom' }, refused: { state: 'refused', result: { refused: true } }, running: undefined };

/** A run whose one call the guard asked about, then: `answer` yes (and the call left as `RAN` says) or no; or none given and the call `closed` so. */
async function asked(journal: InMemoryJournal, runId: string, how: { yes: keyof typeof RAN } | { no: true } | { closed: 'reflected' | 'skipped' } | { open: true }) {
  const s = await scopeOf(journal, 'test');
  const attemptEpoch = (await admitIn(journal, { runId, caller: STAFF, kind: 'agent', newRun: true })).attemptEpoch;
  const c = { callId: `c-${runId}`, toolCallId: `t-${runId}`, toolName: 'refund', callAddress: `${runId}:tool:t-${runId}`, argsHash: '0000000000000007', sideEffect: true };
  const at = { ...s.at, runId, attemptEpoch, call: c };
  const must = async (what: string, want: string, p: Promise<unknown>) => { const got = await p as { outcome: string }; if (got.outcome !== want) throw new Error(`${what}: ${JSON.stringify(got)}`); return got as any; };
  const seen = async () => { const r = (await s.store.toolCalls.readCall({ ...s.at, callId: c.callId } as never))!; return { state: r.state, claimEpoch: r.claimEpoch }; };
  await recordIncident(journal, runId, { at: Date.now(), source: 'semantic-guard', action: 'suspend', toolName: 'refund', toolCallId: c.toolCallId, message: 'the same refund?', detail: { identityKeys: ['orderId'] } });
  if ('closed' in how) { await must('decideCall', 'decided', s.store.toolCalls.decideCall({ ...at, state: how.closed, result: { note: how.closed } } as never)); return; }
  await must('askPerson', 'asked', s.store.toolCalls.askPerson({
    ...at, pass: 'before-claim', kind: 'semantic', needs: 'approve', questionId: c.toolCallId, prompt: { title: 'the same refund?' }, denialReason: 'denied',
    sentinel: { __gnl_suspend: { toolCallId: c.toolCallId, toolName: 'refund', args: {}, reason: 'q', kind: 'semantic', needs: 'approve' } },
  } as never));
  if ('open' in how) return;
  await must('answerQuestion', 'answered', s.store.toolCalls.answerQuestion({ ...s.at, runId, call: c, decision: 'yes' in how, answeredBy: 'pat', answeredAs: 'staff' } as never));
  if ('no' in how) {
    if ((await seen()).state !== 'denied') await must('decideCall', 'decided', s.store.toolCalls.decideCall({ ...at, state: 'denied', result: { denied: true }, over: await seen() } as never));
    return;
  }
  const { holder } = await must('takeClaim', 'taken', s.store.toolCalls.takeClaim({ ...at, claimTtlMs: 60_000, holdId: `h-${runId}`, over: await seen() } as never));
  const ending = RAN[how.yes];
  if (ending) await must('endCall', 'written', s.store.toolCalls.endCall({ ...s.at, runId, holder, ending } as never));
}

const guard = async (journal: InMemoryJournal) => (await (await call(createStudioApi({ allowOpenAccess: true, reader: journal }) as never, '/semantic-guard')).json()) as any;
/** The state the reader gives the call, so that a case is what its name says. */
const stateOf = async (journal: InMemoryJournal, runId: string) => ((await journal.readRun(runId)).find((e) => e.key === `${runId}:tool:t-${runId}`)?.value as { status?: string } | undefined)?.status;
const NONE = { approved: 0, denied: 0, pending: 0, notDecided: 0, rate: null };

describe('GET /semantic-guard precision', () => {
  it.each(Object.keys(RAN))('approved by a person, then %s: approved', async (state) => {
    const journal = new InMemoryJournal();
    await asked(journal, 'r', { yes: state });
    expect(await stateOf(journal, 'r')).toBe(state);
    const got = await guard(journal);
    expect(got.precision).toEqual({ ...NONE, approved: 1, rate: 0 });
    expect(got.byDeclaration).toEqual([{ toolName: 'refund', keys: ['orderId'], suspend: 1, approved: 1, denied: 0 }]);
  });

  it('refused by a person: denied', async () => {
    const journal = new InMemoryJournal();
    await asked(journal, 'r', { no: true });
    expect(await stateOf(journal, 'r')).toBe('denied');
    const got = await guard(journal);
    expect(got.precision).toEqual({ ...NONE, denied: 1, rate: 1 });
    expect(got.byDeclaration[0]).toMatchObject({ approved: 0, denied: 1 });
  });

  it('nobody has answered yet: pending', async () => {
    const journal = new InMemoryJournal();
    await asked(journal, 'r', { open: true });
    expect(await stateOf(journal, 'r')).toBe('suspended');
    expect((await guard(journal)).precision).toEqual({ ...NONE, pending: 1 });
  });

  it.each(['reflected', 'skipped'] as const)('closed by the engine as %s, with no person\'s answer: not decided, in the declaration\'s counts neither', async (closed) => {
    const journal = new InMemoryJournal();
    await asked(journal, 'r', { closed });
    expect(await stateOf(journal, 'r')).toBe(closed);
    const got = await guard(journal);
    expect(got.precision).toEqual({ ...NONE, notDecided: 1 });
    expect(got.byDeclaration[0]).toMatchObject({ suspend: 1, approved: 0, denied: 0 });
  });

  it('its record is gone: not decided', async () => {
    const journal = new InMemoryJournal();
    await asked(journal, 'r', { open: true });
    await recordIncident(journal, 'r', { at: Date.now(), source: 'semantic-guard', action: 'suspend', toolName: 'refund', toolCallId: 'gone', message: 'q', detail: {} });
    expect((await guard(journal)).precision).toEqual({ ...NONE, pending: 1, notDecided: 1 });
  });

  it('the rate is over the decided ones alone, and every question is in exactly one count', async () => {
    const journal = new InMemoryJournal();
    const all: Array<Parameters<typeof asked>[2]> = [{ yes: 'succeeded' }, { yes: 'failed' }, { yes: 'running' }, { yes: 'refused' }, { no: true }, { open: true }, { closed: 'reflected' }, { closed: 'skipped' }];
    for (const [i, how] of all.entries()) await asked(journal, `r${i}`, how);
    const { precision, totals } = await guard(journal);
    expect(precision).toEqual({ approved: 4, denied: 1, pending: 1, notDecided: 2, rate: 1 / 5 });
    expect(precision.approved + precision.denied + precision.pending + precision.notDecided).toBe(totals.suspend);
  });

  it('its run was canceled while it waited: nobody is asked any more, so it is not pending', async () => {
    const journal = new InMemoryJournal();
    await asked(journal, 'r', { open: true });
    await cancelAgentRun(journal, 'r', { reason: 'wrong customer' });
    expect((await guard(journal)).precision).toEqual({ ...NONE, notDecided: 1 });
  });
});
