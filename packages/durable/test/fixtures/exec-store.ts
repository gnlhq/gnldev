// Test helper: the executor's record of a run, written and read through the STORE's own operations (what the executor
// writes). A 0.18 journal key (`__exec__:…`) is not read by the executor any more; only the store's row is.
import { admitIn, STAFF } from '../../src/run-identity.js';
import { scopeOf } from '../../src/store-scope.js';
import type { ExecutionRow } from '../../src/store/reads/types.js';

export interface SeedExec {
  /** The process that holds the run (default: one that is gone). */
  owner?: string;
  hold?: string;
  /** `running` (default), `parked` or `released`. */
  status?: 'running' | 'parked' | 'released';
  /** A parked row's reason; with `awaits`, the park is the call-outcome park. */
  reason?: string;
  /** The agent the run was started for (the row's entity name). */
  agent?: string;
  /** A parked row that waits on a call's outcome. */
  awaits?: { callId: string; person?: boolean; askMs?: number };
  /** Admit the run first (default true): false when the run already exists. */
  admit?: boolean;
  startedBy?: string;
  /** Who begins the run (default: staff). */
  caller?: Parameters<typeof admitIn>[1]['caller'];
  /** The run has a past: a model step of it is recorded (what a run that had begun carries). */
  past?: boolean;
}

/** Admits `runId` (unless `admit: false`) and gives it the executor record `o` says; returns the run's attempt epoch. */
export async function seedExec(journal: object, runId: string, o: SeedExec = {}): Promise<number> {
  const s = await scopeOf(journal, 'seedExec');
  const adm = o.admit === false ? undefined
    : await admitIn(journal, { runId, caller: o.caller ?? STAFF, kind: 'agent', newRun: true, ...(o.agent !== undefined ? { entityName: o.agent } : {}), ...(o.startedBy !== undefined ? { startedBy: o.startedBy } : {}) } as never);
  if (o.past) {
    const e = adm?.attemptEpoch ?? (await s.store.endings.readCompletion({ ...s.at, runId }))?.attemptEpoch ?? 1;
    const holdId = `seed-past-${runId}`;
    await s.store.steps.claimModelStep({ ...s.at, runId, step: 0, attemptEpoch: e, holdId } as never);
    await s.store.steps.answerModelStep({ ...s.at, runId, step: 0, holdId, attemptEpoch: e, claimNo: 1, record: { content: [{ type: 'text', text: 'x' }], finishReason: 'stop', usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10 } } } as never);
  }
  const seen = (await s.store.reads.readExecutions({ via: s.at.via })).find((r) => r.runId === runId);
  const seenEpoch = seen?.attemptEpoch ?? adm?.attemptEpoch ?? (await s.store.endings.readCompletion({ ...s.at, runId }))?.attemptEpoch ?? 1;
  const owner = o.owner ?? 'a-process-that-died';
  const hold = o.hold ?? `${owner}.hold-${runId}`;
  const t = await s.store.steps.takeOver({ ...s.at, runId, seenEpoch, from: { none: true }, holder: { processId: owner, holdId: hold } });
  if (t.outcome !== 'taken') throw new Error(`seedExec: the executor record of '${runId}' could not be written (${t.outcome})`);
  const status = o.status ?? 'running';
  if (status === 'parked' && o.awaits) {
    const a = await s.store.steps.suspendStep({ ...s.at, runId, attemptEpoch: t.attemptEpoch, waitKey: `${runId}:wait:${o.awaits.callId}`, park: { kind: 'outcome', processId: owner, callId: o.awaits.callId, person: o.awaits.person ?? false, ...(o.awaits.askMs !== undefined ? { outcomeAskMs: o.awaits.askMs } : {}) } });
    if (a.outcome !== 'waiting') throw new Error(`seedExec: the park of '${runId}' was refused (${a.outcome})`);
  } else if (status === 'parked') {
    const a = await s.store.steps.settleExecution({ ...s.at, runId, holdId: hold, to: { parked: o.reason ?? 'waiting' } });
    if (a !== 'settled') throw new Error(`seedExec: the park of '${runId}' was refused (${a})`);
  } else if (status === 'released') {
    const a = await s.store.steps.releaseExecution({ ...s.at, runId, attemptEpoch: t.attemptEpoch, processId: owner });
    if (a !== 'released') throw new Error(`seedExec: the release of '${runId}' was refused (${a})`);
  }
  return t.attemptEpoch;
}

/** The executor's record of `runId` as the store reads it (`undefined`: none — the run is not carried by anyone). */
export async function execRowOf(journal: object, runId: string): Promise<ExecutionRow | undefined> {
  const s = await scopeOf(journal, 'execRowOf');
  return (await s.store.reads.readExecutions({ via: s.at.via })).find((r) => r.runId === runId);
}

/** The ids of the runs that have an executor record (what `listKeys('__exec__')` named). */
export async function execRunIds(journal: object): Promise<string[]> {
  const s = await scopeOf(journal, 'execRunIds');
  return (await s.store.reads.readExecutions({ via: s.at.via })).map((r) => r.runId);
}

/** The executor's records as plain objects (what listing `__exec__` keys and reading each used to give): owner is the holder, else the last one. */
export async function execRecordsOf(journal: object): Promise<Array<{ runId: string; scope?: string; status: string; owner?: string; reason?: string }>> {
  const s = await scopeOf(journal, 'execRecordsOf');
  return (await s.store.reads.readExecutions({ via: s.at.via })).map((r) => ({
    runId: r.runId, ...(r.scope !== undefined ? { scope: r.scope } : {}), status: r.execStatus,
    ...((r.holderProcessId ?? r.lastHolder) !== null ? { owner: (r.holderProcessId ?? r.lastHolder)! } : {}), ...(r.parkedReason !== null ? { reason: r.parkedReason } : {}),
  }));
}
