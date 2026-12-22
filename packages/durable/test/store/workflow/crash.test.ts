// Crash at every statement of the workflow rows' multi-transaction paths and of the suspend (plan A6), on every store,
// by the pattern of cancel/crash.test.ts: THE STORE LAYER'S FAULT INJECTION stops the call at statement N, before it is
// sent (`throw`) or after the server ran it (`throw-after`), for EVERY N recorded per store; the store is closed and
// reopened (as after a SIGKILL). The invariants are the design's: THE SUSPEND is ONE transaction (after a kill the run
// is as before it, or as a clean suspend leaves it, never half); a fork killed mid-copy has no status and is forked
// again into the same id, to a clean fork's rows (PL56a); a workflow cancel killed anywhere is finished by the same call
// again and the maintenance pass, to a clean cancel's rows.
import { expect } from 'vitest';
import type { Store } from '../../../src/store/port.js';
import type { Target } from '../harness.js';
import { openRecorded } from '../recorder.js';
import { child } from '../cancel/fixture.js';
import { STEPS, eachLeg, rowOf, waitsOf, wfCols, wfRun, wfWithSteps } from './fixture.js';

interface Path {
  readonly name: string;
  readonly op: string;
  seed(s: Store, o: string): Promise<void>;
  call(s: Store, o: string): Promise<unknown>;
  /** After a kill and a reopen: finish the call as an engine would (absent: the call is ONE transaction); false: refused as today. */
  again?(s: Store, o: string): Promise<boolean | void>;
  state(s: Store, o: string): Promise<unknown>;
}

const steps = async (s: Store, o: string, runId: string) => {
  const out: Record<string, unknown> = {};
  for (const id of [...STEPS, `${STEPS[0]}:inner`]) {
    const r = await s.workflow.readStep({ orgId: o, runId, stepKey: `wf:${id}` });
    out[id] = r ? { state: r.state, attempts: r.attempts, output: r.output } : null;
  }
  return out;
};

const PATHS: readonly Path[] = [
  { name: 'the suspend (ONE transaction)', op: 'workflow.suspendRun',
    seed: async (s, o) => { await wfRun(s, o, 'w'); await s.workflow.suspendRun({ orgId: o, runId: 'w', stepId: 'a', waitKey: 'a' }); },
    call: (s, o) => s.workflow.suspendRun({ orgId: o, runId: 'w', stepId: 'b', waitKey: 'b', reason: { kind: 'time', untilMs: 5 } }),
    state: async (s, o) => ({ cols: await wfCols(s, o, 'w'), waits: await waitsOf(s, o, 'w') }) },
  { name: 'a workflow fork (birth, three copies, the status)', op: 'workflow.forkRun',
    seed: async (s, o) => { await wfWithSteps(s, o, 'src', 3); },
    call: (s, o) => s.workflow.forkRun({ orgId: o, sourceRunId: 'src', fromStepId: 'c', topLevelStepIds: [...STEPS], dstRunId: 'f' }),
    // No status: the fork is in no list. The same fork again finishes it while no top-level output was copied; once one
    // was, it is refused as today (`workflow.ts:1327-1338`), and the half fork stays invisible.
    again: async (s, o) => {
      if (await s.workflow.readStatus({ orgId: o, runId: 'f' })) return true;
      expect((await s.workflow.listRuns({ orgId: o })).items.map((x) => x.runId)).not.toContain('f');
      return s.workflow.forkRun({ orgId: o, sourceRunId: 'src', fromStepId: 'c', topLevelStepIds: [...STEPS], dstRunId: 'f' })
        .then(() => true, (e: unknown) => { if (/already holds workflow state/.test(String(e))) return false; throw e; });
    },
    state: async (s, o) => ({ status: await s.workflow.readStatus({ orgId: o, runId: 'f' }).then((x) => x && { status: x.status, forkedFrom: x.forkedFrom }), steps: await steps(s, o, 'f') }) },
  { name: 'a workflow cancel (STEP 1 with the status, then the cascade)', op: 'workflow.cancelRun',
    seed: async (s, o) => { await wfRun(s, o, 'w'); await s.workflow.suspendRun({ orgId: o, runId: 'w', stepId: 'a', waitKey: 'a' }); await child(s, o, 'w.k', 'w', 'w'); },
    call: (s, o) => s.workflow.cancelRun({ orgId: o, runId: 'w', reason: 'stop' }),
    again: async (s, o) => { await s.workflow.cancelRun({ orgId: o, runId: 'w', reason: 'stop' }); await s.cancel.passCascades({ orgId: o }); },
    state: async (s, o) => ({
      cols: await wfCols(s, o, 'w'), waits: await waitsOf(s, o, 'w'),
      child: await rowOf(s, 'runs', { org_id: o, run_id: 'w.k' }, { outcome: 'text', canceled_by: 'text' }),
      stamped: (await rowOf(s, 'runs', { org_id: o, run_id: 'w' }, { cancel_cascade_at: 'time' }))?.cancel_cascade_at !== null,
    }) },
];

async function killEach(target: Target, path: Path, mode: 'throw' | 'throw-after'): Promise<void> {
  let r = await openRecorded(target);
  const scratch = `${mode}-scratch`;
  await path.seed(r.store, scratch);
  const before = await path.state(r.store, scratch);
  let m = r.mark();
  await path.call(r.store, scratch);
  const N = r.since(path.op, m).length;
  const clean = await path.state(r.store, scratch);
  expect(N).toBeGreaterThanOrEqual(3);
  for (let n = 1; ; n++) {
    const org = `${mode}-${n}`;
    await path.seed(r.store, org);
    r.arm({ operation: path.op, statement: n, mode: { kind: mode } });
    m = r.mark();
    const out = await path.call(r.store, org).then((value) => ({ value }), (error: unknown) => ({ error }));
    if ('value' in out) {
      expect(n - 1, `the kill at ${n} did not fire: recorded ${N}`).toBe(N);
      break;
    }
    expect(String(out.error)).toMatch(/injected fault/);
    await r.store.close();
    r = await openRecorded(target);
    if (path.again) {
      if ((await path.again(r.store, org)) !== false) expect(await path.state(r.store, org), `${path.name}: again after a kill at ${mode} ${n}`).toEqual(clean);
    } else {
      expect([before, clean], `${path.name}: whole or nothing after a kill at ${mode} ${n}`).toContainEqual(await path.state(r.store, org));
    }
  }
  await r.store.close();
}

eachLeg('workflow crash', (leg, it) => {
  for (const path of PATHS) {
    for (const mode of ['throw', 'throw-after'] as const) {
      it(`a kill at every statement of ${path.name} (${mode === 'throw' ? 'before it is sent' : 'after it ran'})`, async () => {
        if (leg.memory) return; // an in-memory database cannot be reopened; the file leg runs the same case
        await killEach(await leg.fresh(), path, mode);
      }, 600_000);
    }
  }
});
