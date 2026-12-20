// Test helper: a person's question (and what comes of its call) written through the STORE's own operations, as the
// engine's gates write them. A 0.18 journal key (`<run>:tool:<id>` suspended, `<run>:approval:<id>`) is not read by the
// engine any more; the question is the store's (`askPerson`), its answer the store's (`answerQuestion` / `readAnswers`).
import { scopeOf } from '../../src/store-scope.js';
import { seedRun } from '../store-seed.js';

export interface AskOpts {
  kind?: 'nested' | 'guard' | 'confirm' | 'approve' | 'duplicate' | 'semantic' | 'taint' | 'outcome';
  needs?: 'confirm' | 'approve';
  toolName?: string;
  questionId?: string;
  args?: Record<string, unknown>;
  /** Members of the suspend sentinel beside the standard ones (`nested`, `delegatedTo`, `twin`, ...). */
  extra?: Record<string, unknown>;
  delegation?: boolean;
  /** The run is a composed family's (`agent:`, `task:`, ...): begun with its composer's mark. */
  mint?: boolean;
  caller?: NonNullable<Parameters<typeof seedRun>[2]>['caller'];
}

export const callFacts = (runId: string, toolCallId: string, toolName = 'pay') => ({ callId: `c-${runId}-${toolCallId}`, toolCallId, toolName, callAddress: `${runId}:tool:${toolCallId}`, argsHash: '0000000000000007', sideEffect: true });

/** `runId` (admitted) has its call `toolCallId` suspended on a question of kind `kind` (default `confirm`), as the gate 'before-claim' writes it. Returns the run's attempt epoch. */
export async function askQuestion(journal: object, runId: string, toolCallId: string, opts: AskOpts = {}): Promise<number> {
  const s = await scopeOf(journal, 'askQuestion');
  const epoch = await seedRun(journal, runId, { ...(opts.caller ? { caller: opts.caller } : {}), ...(opts.mint ? { mint: true } : {}) });
  const kind = opts.kind ?? 'confirm';
  const needs = opts.needs ?? (kind === 'approve' ? 'approve' : 'confirm');
  const toolName = opts.toolName ?? 'pay';
  const call = { ...callFacts(runId, toolCallId, toolName), ...(opts.delegation ? { delegation: true } : {}) };
  // A question the body returned (a sub-agent's, `nested`) is asked at gate 8, after the claim.
  let holder: unknown;
  if (kind === 'nested') {
    const taken = await s.store.toolCalls.takeClaim({ ...s.at, runId, attemptEpoch: epoch, call, claimTtlMs: 60_000, holdId: `h-${call.callId}-nest` } as never);
    if (taken.outcome !== 'taken') throw new Error(`the claim was not taken: ${JSON.stringify(taken)}`);
    holder = taken.holder;
  }
  const out = await s.store.toolCalls.askPerson({
    ...s.at, runId, attemptEpoch: epoch, call, pass: holder ? 'gate8' : 'before-claim', ...(holder ? { holder } : {}), kind, needs,
    questionId: opts.questionId ?? toolCallId, prompt: { title: 'ok?' },
    sentinel: { __gnl_suspend: { toolCallId, toolName, args: opts.args ?? {}, reason: 'q', kind, needs, ...opts.extra } }, denialReason: 'Confirmation denied.',
  } as never);
  if (out.outcome !== 'asked') throw new Error(`the question was not asked: ${JSON.stringify(out)}`);
  return epoch;
}

/** The call `toolCallId` runs and ends (`succeeded` by default, or `failed`) through the store, over the row it stands on (the question's row, once answered). */
export async function endCallOf(journal: object, runId: string, toolCallId: string, state: 'succeeded' | 'failed' = 'succeeded', result: unknown = { ok: true }): Promise<void> {
  const s = await scopeOf(journal, 'endCallOf');
  const call = callFacts(runId, toolCallId);
  const seen = await s.store.toolCalls.readCall({ ...s.at, callId: call.callId } as never);
  const taken = await s.store.toolCalls.takeClaim({
    ...s.at, runId, attemptEpoch: await seedRun(journal, runId), call, claimTtlMs: 60_000, holdId: `h-${call.callId}-run`,
    ...(seen ? { over: { state: seen.state, claimEpoch: seen.claimEpoch } } : {}),
  } as never);
  if (taken.outcome !== 'taken') throw new Error(`the claim was not taken: ${JSON.stringify(taken)}`);
  await s.store.toolCalls.endCall({ ...s.at, runId, holder: taken.holder, ending: state === 'succeeded' ? { state, result } : { state, error: 'failed' } } as never);
}

/** The run's recorded answers (the store's `readAnswers`), optionally one id's. */
export async function answersOf(journal: object, runId: string, id?: string) {
  const s = await scopeOf(journal, 'answersOf');
  const all = await s.store.toolCalls.readAnswers({ ...s.at, runId });
  return id === undefined ? all : all.find((a) => a.id === id);
}

/** The call's questions as the store lists them. */
export async function questionsOf(journal: object, runId: string, toolCallId: string) {
  const s = await scopeOf(journal, 'questionsOf');
  return s.store.toolCalls.readQuestions({ ...s.at, runId, callAddress: `${runId}:tool:${toolCallId}` } as never);
}

/** The store's row of the call with the provider's `toolCallId` in `runId` (`listRunCalls`), or undefined: its `state` is `running`, `succeeded`, `suspended`, ... */
export async function callRowOf(journal: object, runId: string, toolCallId: string) {
  const s = await scopeOf(journal, 'callRowOf');
  return (await s.store.toolCalls.listRunCalls({ ...s.at, runId })).find((r) => r.toolCallId === toolCallId);
}
