// The lineage domain's test fixture (plan A5c). A source run is built through the store's own operations: an admitted
// run with an input, a model step naming a call-mode call and a request-window call, both settled, then a second step.
import type { Store } from '../../../src/store/port.js';
import { forkCallId } from '../../../src/store/lineage/rules.js';
import { ANN, O, admitRun, claimed, facts, hash, took, wcall, xreq } from '../tool-calls/window-fixture.js';
import { countRows, freezeInput, rowOf } from '../admission/fixture.js';

export { O };
export { countRows, rowOf };

/** A step's record naming `calls` as its tool calls, with its usage. */
export const stepRecord = (calls: readonly string[], n: number) => ({
  content: [{ type: 'text', text: `step ${n}` }, ...calls.map((t) => ({ type: 'tool-call', toolCallId: t, toolName: 'charge', input: '{"amount":1}' }))],
  finishReason: 'tool-calls', usage: { inputTokens: { total: 10 + n }, outputTokens: { total: 5 }, totalTokens: 15 + n + 3 },
});

/** The engine's digest of a tool call's input, as a test gives it (the fixture's calls all carry `hash(7)`). */
export const argsHashOf = () => hash(7);

/** The source run `runId` in `orgId`: step 0 names `t1` (call mode) and `w1` (request window), both settled; step 1 names nothing. */
export async function seedSource(s: Store, orgId: string, runId = 'src'): Promise<number> {
  const e = await admitRun(s, orgId, runId, { threadId: `th-${runId}` });
  await freezeInput(s, orgId, runId, { messages: [{ role: 'user', content: 'hello' }] });
  await s.steps.claimModelStep({ orgId, runId, step: 0, attemptEpoch: e, holdId: 'h0' });
  await s.steps.answerModelStep({ orgId, runId, step: 0, holdId: 'h0', attemptEpoch: e, claimNo: 1, record: stepRecord(['t1', 'w1'], 0), spend: { inputTokens: 10, outputTokens: 5, totalTokens: 18, costUsd: '0.01', model: 'm-1' } });
  const c = facts(runId, 't1');
  const h = await claimed(s, orgId, runId, e, c);
  await s.toolCalls.endCall({ orgId, runId, holder: h, ending: { state: 'succeeded', result: { ok: 't1' } } });
  const k = xreq(runId);
  const st = await took(s, wcall(runId, e, 'w1'), k, { orgId });
  await s.toolCalls.endWindow({ orgId, call: wcall(runId, e, 'w1'), key: k, owner: ANN, stamp: st, ending: { state: 'succeeded', result: { ok: 'w1' }, argsHash: k.digest } });
  await s.steps.claimModelStep({ orgId, runId, step: 1, attemptEpoch: e, holdId: 'h1' });
  await s.steps.answerModelStep({ orgId, runId, step: 1, holdId: 'h1', attemptEpoch: e, claimNo: 1, record: stepRecord([], 1), spend: { inputTokens: 11, outputTokens: 5, totalTokens: 19, costUsd: '0.01', model: 'm-1' } });
  return e;
}

/** What a fork holds, read the same on every store (no random `rev`, no times but the copied `input_at`). */
export async function forkSnapshot(s: Store, orgId: string, forkId: string, sourceRunId = 'src'): Promise<unknown> {
  return {
    run: await rowOf(s, 'runs', { org_id: orgId, run_id: forkId }, {
      started_by: 'text', forked_from_run_id: 'text', owner_kind: 'text', subject_id: 'text', thread_id: 'text', entity_name: 'text', kind: 'text', status: 'text', owner_recorded: 'bool',
      next_ord: 'int', model_steps: 'int', tool_calls: 'int', succeeded_tool_calls: 'int', input_tokens: 'int', output_tokens: 'int', total_tokens: 'int',
      loop_last_tool: 'text', loop_last_args_hash: 'bytes', loop_repeats: 'int', loop_reflected: 'bool', admitted_at: 'time', parent_run_id: 'text', request_root_id: 'text',
    }),
    steps: await rowOf(s, 'steps', { org_id: orgId, owner_kind: 'run', owner_id: forkId, step_key: 'model:0' }, { ord: 'int', payload: 'json', estimate_charged: 'bool', state: 'text' }),
    steps1: await countRows(s, 'steps', { org_id: orgId, owner_id: forkId }),
    t1: await rowOf(s, 'tool_calls', { org_id: orgId, call_id: forkCallId(forkId, `c-${sourceRunId}-t1`) }, { ord: 'int', state: 'text', result: 'json', run_id: 'text', call_address: 'text', seat_state: 'text' }),
    w1: await rowOf(s, 'tool_calls', { org_id: orgId, call_id: forkCallId(forkId, `c-${sourceRunId}-w1`) }, { ord: 'int', state: 'text', source_scope_kind: 'text', source_scope_id: 'text', request_root_id: 'text' }),
    calls: await countRows(s, 'tool_calls', { org_id: orgId, run_id: forkId }),
    row: await s.toolCalls.readWindow({ orgId, key: xreq(forkId) }).then((r) => (r ? { state: r.state, result: r.result, attempts: r.attempts, renewedAt: r.renewedAt, ownerKind: r.ownerKind } : undefined)),
    details: await rowOf(s, 'run_details', { org_id: orgId, run_id: forkId }, { input: 'json', input_at: 'time', actor: 'text', origin: 'text' }),
    feed: await countRows(s, 'run_changes', { org_id: orgId, run_id: forkId }),
  };
}
