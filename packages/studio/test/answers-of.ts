// Test helper: a run's recorded answers as the STORE holds them (`readAnswers`), for tests of a door that answers a question.
// The engine keeps a question and its answer only on the store; `<run>:approval:<id>` is the 0.18 shape (read only by `gnl upgrade`).
// `scopeOf` is the engine's own (the build of @gnldev/durable these sources import): the same module as the one the door uses.
import { scopeOf } from '../../durable/dist/store-scope.js';

export interface RecordedAnswer { id: string; decision: boolean; grants: 'confirm' | 'approve' | null; actor: string | null; answeredBy: string | null; answeredAs: string | null; from: 'question' | 'denial' }

export async function answersOf(journal: object, runId: string): Promise<RecordedAnswer[]> {
  const s = await scopeOf(journal, 'test');
  return (await s.store.toolCalls.readAnswers({ ...s.at, runId })) as RecordedAnswer[];
}
export async function answerOf(journal: object, runId: string, id: string): Promise<RecordedAnswer | undefined> {
  return (await answersOf(journal, runId)).find((a) => a.id === id);
}

import { admitIn, STAFF } from '../../durable/dist/run-identity.js';

/** `runId` (admitted) has its call `toolCallId` answered `decision` and, for a yes, run and succeeded: the state a decision that already took effect leaves, written through the store's ops. */
export async function answeredAndRun(journal: object, runId: string, toolCallId: string, decision: boolean, opts: { ran?: boolean } = {}): Promise<void> {
  const s = await scopeOf(journal, 'test');
  const epoch = (await admitIn(journal, { runId, caller: STAFF, kind: 'agent', newRun: true })).attemptEpoch;
  const call = { callId: `c-${runId}-${toolCallId}`, toolCallId, toolName: 'createOrder', callAddress: `${runId}:tool:${toolCallId}`, argsHash: '0000000000000007', sideEffect: true };
  const asked = await s.store.toolCalls.askPerson({
    ...s.at, runId, attemptEpoch: epoch, call, pass: 'before-claim', kind: 'confirm', needs: 'confirm', questionId: toolCallId,
    prompt: { title: 'ok?' }, sentinel: { __gnl_suspend: { toolCallId, toolName: 'createOrder', args: {}, reason: 'q', kind: 'confirm', needs: 'confirm' } }, denialReason: 'Confirmation denied.',
  } as never);
  if (asked.outcome !== 'asked') throw new Error(`the question was not asked: ${JSON.stringify(asked)}`);
  const ans = await s.store.toolCalls.answerQuestion({ ...s.at, runId, call, decision, answeredBy: 'pat', answeredAs: 'staff' } as never);
  if ((ans as { outcome: string }).outcome !== 'answered') throw new Error(`the question was not answered: ${JSON.stringify(ans)}`);
  if (opts.ran) {
    const seen = (await s.store.toolCalls.readCall({ ...s.at, callId: call.callId } as never))!;
    const taken = await s.store.toolCalls.takeClaim({ ...s.at, runId, attemptEpoch: epoch, call, claimTtlMs: 60_000, holdId: `h-${call.callId}-run`, over: { state: seen.state, claimEpoch: seen.claimEpoch } } as never);
    if (taken.outcome !== 'taken') throw new Error(`the claim was not taken: ${JSON.stringify(taken)}`);
    await s.store.toolCalls.endCall({ ...s.at, runId, holder: taken.holder, ending: { state: 'succeeded', result: { ok: true } } } as never);
  }
}
