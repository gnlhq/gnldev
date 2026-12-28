// The workflow domain's operations (plan A6, §2.2 `store/<domain>/ops.ts`): THE ORGANIZATION FROM THE BOUND PORT, the
// id and value gates, the refusal of a person's port (every write decides), and the dispatch to the one path
// (paths.ts) over the engine family's statements.
import { StoreValueError } from '../errors.js';
import type { Store } from '../port.js';
import { landing } from '../landing.js';
import { digestBytes, gateId } from '../values.js';
import { exactTimeText, isExactTime, type ExactTime } from '../time.js';
import { failsRun, outcomeErrorOf, storedMessage } from '../../outcome.js';
import { runFailedWith } from '../../run-failures.js';
import type { LineageEngine } from '../lineage/paths.js';
import {
  adoptPath, answerAgainPath, attemptPath, beginPath, boundaryCancelPath, cancelPath, claimPath, completePath, forkPath, pausePath, resolvePath, sharedStepPath, studioCancelPath, studioForkPath, suspendPath,
  writeOutputPath, type WorkflowDeps, type WorkflowEngine,
} from './paths.js';
import { WF, WF_STATUSES } from './rules.js';
import { gateByCall, gateRunCall } from '../admission/ops.js';
import type { WorkflowOps } from './types.js';

export interface WorkflowImpl {
  engine(orgId: string): WorkflowEngine;
  lineage(orgId: string): LineageEngine;
}

const stepKeyOf = (field: string, v: unknown): string => {
  const k = gateId(field, v);
  if (!k.startsWith(WF) || k.length === WF.length) throw new StoreValueError(field, `must be a workflow step's stored key ('wf:<keyPrefix><step id>'), got ${JSON.stringify(k)}`);
  return k;
};
const whole = (field: string, v: unknown, min = 0): number => {
  if (!Number.isSafeInteger(v) || (v as number) < min) throw new StoreValueError(field, `must be a whole number from ${min}, got ${String(v)}`);
  return v as number;
};
const json = (field: string, v: unknown): unknown => {
  if (v === undefined) throw new StoreValueError(field, 'must be a JSON value (a void output is the engine\'s void record)');
  return v;
};
/** The claim a caller says is its own, when it says so. */
const claimOf = (v: unknown): ExactTime | undefined => {
  if (v !== undefined && !isExactTime(v)) throw new StoreValueError('mine', 'must be the claim\'s own claimStartedAt');
  return v;
};
const ids = (field: string, list: unknown): string[] => {
  if (!Array.isArray(list)) throw new StoreValueError(field, 'must be a list of step ids');
  return list.map((x, n) => gateId(`${field}[${n}]`, x));
};
/** The question about a step's effect carries the step's error: its text is masked, as a failed run's is. */
const maskedReason = (r: unknown): unknown => {
  const x = r as Record<string, unknown> | null | undefined;
  if (x?.kind !== 'outcome') return r;
  return { ...x, ...(typeof x.message === 'string' ? { message: storedMessage(x.message) } : {}), ...(typeof x.recoverError === 'string' ? { recoverError: storedMessage(x.recoverError) } : {}) };
};
const optName = (v: string | undefined) => (v === undefined ? undefined : gateId('workflowName', v));

export function workflowOps(store: () => Store, impl: WorkflowImpl): WorkflowOps {
  const at = (i: { via?: unknown; orgId?: string }, where: string) => landing(store(), i, where, true);
  const deps = (orgId: string): WorkflowDeps => ({
    lineage: impl.lineage(orgId),
    async cascade(runId) { await store().cancel.runCascade({ orgId, runId }); },
    openUnder: (runId) => store().cancel.openUnder({ orgId, runId }),
  });
  const ref = (i: { runId: string; stepKey: string }) => ({ runId: gateId('runId', i.runId), key: stepKeyOf('stepKey', i.stepKey) });
  return {
    async beginRun(i) {
      const { orgId } = at(i, 'beginRun');
      const { inputHash, ...rest } = i;
      return beginPath(impl.engine(orgId), deps(orgId), orgId, { ...rest, runId: gateId('runId', i.runId), ...(inputHash !== undefined ? { inputHash: digestBytes('inputHash', inputHash) } : {}) });
    },
    async takeRun(i) {
      const { orgId } = at(i, 'takeRun');
      const runId = gateId('runId', i.runId);
      const call = gateRunCall(i);
      return impl.engine(orgId).tx('workflow.takeRun', async (t) => {
        if (await t.takeCall(runId, call)) return { outcome: 'taken' as const };
        return t.callOn(runId);
      });
    },
    async readCall(i) {
      const { orgId } = at(i, 'readCall');
      const a = await impl.engine(orgId).tx('workflow.readCall', (t) => t.callOn(gateId('runId', i.runId)));
      return a.outcome === 'held' ? a.holder : undefined;
    },
    async leaveRun(i) {
      const { orgId } = at(i, 'leaveRun');
      return impl.engine(orgId).tx('workflow.leaveRun', (t) => t.leaveCall(gateId('runId', i.runId), gateId('holdId', i.holdId)));
    },
    async readStep(i) {
      const { orgId } = landing(store(), i, 'readStep');
      const r = ref(i);
      return impl.engine(orgId).step(r.runId, r.key);
    },
    async enterStep(i) {
      const { orgId } = landing(store(), i, 'enterStep');
      const r = ref(i);
      const mine = claimOf(i.mine);
      const at = await impl.engine(orgId).entry(r.runId, r.key, gateByCall(i.by).by);
      const held = mine === undefined || (at.step?.state === 'running' && at.step.output === undefined && exactTimeText(at.step.claimStartedAt) === exactTimeText(mine));
      return held ? at : { ...at, moved: true };
    },
    async readRunSteps(i) {
      const { orgId } = landing(store(), i, 'readRunSteps');
      return impl.engine(orgId).outputs(gateId('runId', i.runId));
    },
    async writeStepOutput(i) {
      const { orgId } = at(i, 'writeStepOutput');
      const r = ref(i);
      return writeOutputPath(impl.engine(orgId), r.runId, r.key, json('output', i.output));
    },
    async claimStep(i) {
      const { orgId } = at(i, 'claimStep');
      const r = ref(i);
      return claimPath(impl.engine(orgId), r.runId, r.key, whole('claimTtlMs', i.claimTtlMs, 1), gateByCall(i.by).by);
    },
    async adoptStep(i) {
      const { orgId } = at(i, 'adoptStep');
      if (!i.seen || !isExactTime(i.seen.claimStartedAt)) throw new StoreValueError('seen', 'must be what claimStep saw (its state and claimStartedAt)');
      const r = ref(i);
      return adoptPath(impl.engine(orgId), r.runId, r.key, i.seen, i.claimTtlMs === undefined ? undefined : whole('claimTtlMs', i.claimTtlMs, 1), gateByCall(i.by).by);
    },
    async renewStep(i) {
      const { orgId } = at(i, 'renewStep');
      if (!isExactTime(i.mine)) throw new StoreValueError('mine', 'must be the claim\'s own claimStartedAt');
      const r = ref(i);
      return sharedStepPath(impl.engine(orgId), 'workflow.renewStep', r.runId, undefined, (t) => t.renew(r.runId, r.key, i.mine));
    },
    async stampStep(i) {
      const { orgId } = at(i, 'stampStep');
      if (i.stamp !== 'released' && i.stamp !== 'failed') throw new StoreValueError('stamp', `must be 'released' or 'failed', got ${JSON.stringify(i.stamp)}`);
      if (!isExactTime(i.mine)) throw new StoreValueError('mine', 'must be the claim\'s own claimStartedAt');
      const r = ref(i);
      return sharedStepPath(impl.engine(orgId), 'workflow.stampStep', r.runId, false, (t) => t.stamp(r.runId, r.key, i.stamp, i.mine));
    },
    async countAttempt(i) {
      const { orgId } = at(i, 'countAttempt');
      const r = ref(i);
      const mine = claimOf(i.mine);
      const n = await attemptPath<number>(impl.engine(orgId), 'workflow.countAttempt', r.runId, gateByCall(i.by).by, -1, (t) => t.addAttempt(r.runId, r.key, mine));
      if (typeof n === 'number' && n < 0) throw new StoreValueError('runId', `names no run ('${r.runId}')`);
      return n;
    },
    async markFallback(i) {
      const { orgId } = at(i, 'markFallback');
      const r = ref(i);
      const fb = stepKeyOf('fallbackStepKey', i.fallbackStepKey);
      const mine = claimOf(i.mine);
      return attemptPath<boolean>(impl.engine(orgId), 'workflow.markFallback', r.runId, gateByCall(i.by).by, false,
        async (t) => (await t.setFallback(r.runId, r.key, fb, mine)) || (mine === undefined ? false : undefined));
    },
    async resolveStep(i) {
      const { orgId } = at(i, 'resolveStep');
      const v = i.verdict;
      if (!v || (v.kind !== 'landed' && v.kind !== 'never-fired')) throw new StoreValueError('verdict', 'must be { kind: \'landed\', output } or { kind: \'never-fired\' }');
      if (v.kind === 'landed') json('verdict.output', v.output);
      const r = ref(i);
      return resolvePath(impl.engine(orgId), r.runId, r.key, whole('claimTtlMs', i.claimTtlMs, 1), v);
    },
    async putResumePayload(i) {
      const { orgId } = at(i, 'putResumePayload');
      const runId = gateId('runId', i.runId);
      const waitKey = gateId('waitKey', i.waitKey);
      const payload = json('payload', i.payload);
      if (i.meanwhile === true) return answerAgainPath(impl.engine(orgId), runId, waitKey, payload);
      return sharedStepPath(impl.engine(orgId), 'workflow.putResumePayload', runId, 'no-run' as const, async (t) => { await t.putResume(runId, waitKey, payload); return 'written' as const; });
    },
    async dropAnsweredAgain(i) {
      const { orgId } = at(i, 'dropAnsweredAgain');
      const keys = ids('waitKeys', i.waitKeys);
      await impl.engine(orgId).tx('workflow.dropAnsweredAgain', (t) => t.dropAgain(gateId('runId', i.runId), keys));
    },
    async readResumePayload(i) {
      const { orgId } = landing(store(), i, 'readResumePayload');
      return impl.engine(orgId).resume(gateId('runId', i.runId), gateId('waitKey', i.waitKey));
    },
    async cancelAtBoundary(i) {
      const { orgId } = at(i, 'cancelAtBoundary');
      return boundaryCancelPath(impl.engine(orgId), deps(orgId), gateId('runId', i.runId), gateId('stepId', i.stepId), optName(i.workflowName), gateByCall(i.by).by);
    },
    async suspendRun(i) {
      const { orgId } = at(i, 'suspendRun');
      const name = optName(i.workflowName);
      return suspendPath(impl.engine(orgId), {
        ...i, ...gateByCall(i.by), runId: gateId('runId', i.runId), stepId: gateId('stepId', i.stepId), waitKey: gateId('waitKey', i.waitKey), reason: maskedReason(i.reason),
        ...(i.waits ? { waits: i.waits.map((w, n) => ({ ...w, reason: maskedReason(w.reason), waitKey: gateId(`waits[${n}].waitKey`, w.waitKey), ...(w.stepKey !== undefined ? { stepKey: stepKeyOf(`waits[${n}].stepKey`, w.stepKey) } : {}) })) } : {}),
        ...(name !== undefined ? { workflowName: name } : {}),
      });
    },
    async pauseRun(i) {
      const { orgId } = at(i, 'pauseRun');
      const name = optName(i.workflowName);
      return pausePath(impl.engine(orgId), { runId: gateId('runId', i.runId), stepId: gateId('stepId', i.stepId), passed: ids('passed', i.passed), ...gateByCall(i.by), ...(name !== undefined ? { workflowName: name } : {}) });
    },
    async completeRun(i) {
      const { orgId } = at(i, 'completeRun');
      return completePath(impl.engine(orgId), gateId('runId', i.runId), optName(i.workflowName), gateByCall(i.by).by);
    },
    async failRun(i) {
      const { orgId } = at(i, 'failRun');
      const runId = gateId('runId', i.runId);
      if (!failsRun(i.error, runId)) return 'not-a-failure';
      runFailedWith(i.error); // a door answers it as the run's failure, not as the caller's bad request
      if ((await impl.engine(orgId).run(runId))?.kind !== 'workflow') return 'no-run';
      const epoch = (await store().endings.readCompletion({ orgId, runId }))?.attemptEpoch;
      if (epoch === undefined || epoch < 1) return 'no-run';
      return (await store().steps.failRun({ orgId, runId, attemptEpoch: epoch, error: outcomeErrorOf(i.error, i.failedSteps), ...gateByCall(i.by) })).outcome;
    },
    async cancelRun(i) {
      const { orgId } = at(i, 'cancelRun');
      return cancelPath(impl.engine(orgId), deps(orgId), gateId('runId', i.runId), i.reason);
    },
    async cancelFromStudio(i) {
      const { orgId } = at(i, 'cancelFromStudio');
      return studioCancelPath(impl.engine(orgId), deps(orgId), gateId('runId', i.runId));
    },
    async readStatus(i) {
      const { orgId } = landing(store(), i, 'readStatus');
      return impl.engine(orgId).status(gateId('runId', i.runId));
    },
    async listRuns(i) {
      const { orgId } = landing(store(), i, 'listRuns');
      if (i.status !== undefined && !WF_STATUSES.has(i.status)) throw new StoreValueError('status', `must be one of ${[...WF_STATUSES].join(', ')}, got ${JSON.stringify(i.status)}`);
      if (i.limit !== undefined && whole('limit', i.limit, 1) > 500) throw new StoreValueError('limit', `must be at most 500, got ${i.limit}`);
      if (i.cursor !== undefined) whole('cursor', i.cursor, 0);
      return impl.engine(orgId).list({ ...i, ...(i.subjectId !== undefined ? { subjectId: gateId('subjectId', i.subjectId) } : {}) });
    },
    async forkRun(i) {
      const { orgId } = at(i, 'forkRun');
      return forkPath(impl.engine(orgId), deps(orgId), orgId, {
        ...i, sourceRunId: gateId('sourceRunId', i.sourceRunId), dstRunId: gateId('dstRunId', i.dstRunId), fromStepId: gateId('fromStepId', i.fromStepId),
        topLevelStepIds: ids('topLevelStepIds', i.topLevelStepIds),
      });
    },
    async forkFromStudio(i) {
      const { orgId } = at(i, 'forkFromStudio');
      return studioForkPath(impl.engine(orgId), deps(orgId), orgId, {
        ...i, sourceRunId: gateId('sourceRunId', i.sourceRunId), workflowName: gateId('workflowName', i.workflowName), keptStepIds: ids('keptStepIds', i.keptStepIds),
        topLevelStepIds: ids('topLevelStepIds', i.topLevelStepIds), ...(i.newRunId !== undefined ? { newRunId: gateId('newRunId', i.newRunId) } : {}),
      });
    },
  };
}
