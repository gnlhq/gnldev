// The workflow domain's test fixture (plan A6, THE WORKFLOW RUN'S ROWS). Runs are built through the store's own
// operations: a registry workflow run is admitted with no outcome (PL58a); its steps through `writeStepOutput`.
import type { Store } from '../../../src/store/port.js';
import { admitRun } from '../tool-calls/fixture.js';
import { countRows, rowOf } from '../admission/fixture.js';

export { countRows, rowOf };
export { eachLeg } from '../admission/fixture.js';

/** A registry workflow run (`kind = 'workflow'`, no `outcome`, `entity_name` the workflow's name). */
export function wfRun(s: Store, o: string, runId: string): Promise<number> {
  return admitRun(s, o, runId, { kind: 'workflow', entityName: 'wf', writesOutcome: false });
}

/** A workflow run with the outputs of its first `n` top-level steps of `STEPS` recorded, and a nested key under the first. */
export async function wfWithSteps(s: Store, o: string, runId: string, n: number): Promise<void> {
  await wfRun(s, o, runId);
  for (const id of STEPS.slice(0, n)) await s.workflow.writeStepOutput({ orgId: o, runId, stepKey: `wf:${id}`, output: { v: id } });
  if (n > 0) await s.workflow.writeStepOutput({ orgId: o, runId, stepKey: `wf:${STEPS[0]}:inner`, output: { v: 'inner' } });
}
export const STEPS = ['a', 'b', 'c', 'd'] as const;

/** The workflow columns of a run as read. */
export const wfCols = (s: Store, o: string, runId: string) => rowOf(s, 'runs', { org_id: o, run_id: runId }, {
  wf_status: 'text', wf_step_id: 'text', forked_from_step_id: 'text', suspend_seq: 'int', suspended_count: 'int', outcome: 'text', canceled_by: 'text', cancel_reason: 'json',
});

/** A run's waits by key: state and suspend point. */
export async function waitsOf(s: Store, o: string, runId: string): Promise<Record<string, { state: string; suspendSeq: number | null }>> {
  const out: Record<string, { state: string; suspendSeq: number | null }> = {};
  for (const w of await s.steps.readWaits({ orgId: o, runId })) out[w.waitKey] = { state: w.state, suspendSeq: w.suspendSeq };
  return out;
}
