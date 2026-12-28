// `pendingWork` / `gnl pending` on the new store (plan A14c; design §9g.5 cell K; today `pending-work.ts:131-158,
// 184-205, 245-300`): what an organization's store still has in hand, in today's three groups, read every time.
//
// THE LISTING (cell K). Each open run (`running` or `suspended`; a run neither lists nothing, `pw:197`) is read through
// its `tool_calls` rows WHOLE (`store.toolCalls.listRunCalls`): a row with `window_pointed` stands for THE ROW its
// `source_*` names, read whole (`store.toolCalls.readWindow`; `pw:136-145`), listed under the POINTER's run and call; a
// ROW that is gone, or `refused` (only W1 writes it), lists nothing; a row with `ord` set that is not A MIRROR (a
// call-mode row, `source_*` NULL; a W15 refusal, `state = 'refused'`) by its own state; a mirror, and a row with `ord`
// NULL and no pointer (a seat or PARK ROW), skipped (`pw:147-151`); one entry per key (`pw:153-157`).
//
// THE GROUPS. A `running` row whose holder is alive (the caller's process liveness, else THE HOLDER IS ALIVE by the
// store's clock) → running (`since` = `renewed_at`, `holder` = `holder_process_id`). An attempt in doubt (today
// `doubtFormOf`: a dead `running` claim, a side-effecting failure that is not a plain "did not run", a 0.18 gate
// question over either), not answered "it did not run" for its attempt (`answeredNotDone`), with no late report beside
// it (the effect happened) → in doubt. A `suspended` row that carries no outcome question → awaiting approval (a run
// suspended on nothing listed is listed once, with no call). The executor's `running` record of a run with no live call
// → "the run is executing". What a process HOLDS in memory (today `heldUnits`) is the process's, not the store's: the
// caller adds it.
import { callsFromModelSteps } from '../../compensation.js';
import { isOutcomeQuestion } from '../../guard.js';
import { StoreViewRefusedError } from '../errors.js';
import type { Store } from '../port.js';
import { describeRestriction, hasPerson } from '../restriction.js';
import { displayMillis } from '../time.js';
import { awaitsAnswer, doubtForm, type DoubtFacts } from '../tool-calls/doubt.js';
import type { CallRow, RunCallRow } from '../tool-calls/types.js';
import type { WindowKey, WindowRow } from '../tool-calls/window-types.js';
import type { ReadsImpl } from './ops.js';
import type { ReadScopeHelpers } from './records-ops.js';
import { summaryOf, type DoubtfulStep } from './rules.js';
import type { ReadRunStatus, Scoped } from './types.js';

const ENDED: ReadonlySet<ReadRunStatus> = new Set(['completed', 'failed', 'canceled']);

/** The listed row an answer is written over: a call-mode row, or THE ROW of a windowed call (with its key). */
export type ListedRow = { readonly mode: 'call'; readonly row: CallRow } | { readonly mode: 'window'; readonly key: WindowKey; readonly row: WindowRow };

/** A side-effecting call that started, has no outcome, and has no live holder (today `InDoubtCall`). */
export interface PendingInDoubt {
  readonly scope?: string;
  readonly runId: string;
  readonly agent?: string;
  /** The listing run's call row (the POINTER, for a windowed call). */
  readonly callId: string;
  readonly toolCallId: string;
  readonly toolName: string;
  /** 'running': it stopped mid-body; 'failed': it failed after its body may have reached the effect. */
  readonly status: 'running' | 'failed';
  readonly attempts: number;
  readonly idempotencyKey?: string;
  /** The arguments the model gave it, from the run's model step. */
  readonly input?: unknown;
  /** The row as read, whole: a decision is written only over it. */
  readonly listed: ListedRow;
}
export interface PendingRunning {
  readonly scope?: string;
  readonly runId: string;
  readonly agent?: string;
  readonly what: string;
  readonly holder?: string;
  readonly since?: number;
}
export interface PendingApproval {
  readonly scope?: string;
  readonly runId: string;
  readonly agent?: string;
  readonly toolCallId?: string;
  readonly toolName?: string;
  /** The run that started this one, when it has ENDED: the answer does not change its result. */
  readonly startedBy?: { readonly runId: string; readonly status: ReadRunStatus };
}
/**
 * A workflow's `sideEffect` step whose effect nobody can tell: its body threw, or its claim outlived its life, with no output
 * and no verdict. Listed whatever its run reads, unless the run completed (retention keeps the same ones).
 */
export interface PendingStepInDoubt {
  readonly scope?: string;
  readonly runId: string;
  /** The workflow's registered name, when the run has one. */
  readonly workflow?: string;
  /** The run's own status: a failed run's answer is recorded, and the run is started again by its caller. */
  readonly runStatus: ReadRunStatus;
  /** The step's stored key, `wf:<step>`; `resolveWorkflowStep` takes it. */
  readonly stepKey: string;
  readonly status: 'running' | 'failed';
  readonly attempts: number;
  readonly idempotencyKey: string;
  /** Since when: its claim's start. */
  readonly since: number;
  /** What the step's error said, when the run waits for this answer. */
  readonly message?: string;
}
export interface PendingWorkRead {
  readonly inDoubt: PendingInDoubt[];
  readonly stepsInDoubt: PendingStepInDoubt[];
  /** Suspended runs with nothing to approve: they wait only through runs they delegated, or for a step's outcome, listed themselves (or answered). */
  readonly overWaiting: string[];
  readonly running: PendingRunning[];
  readonly awaitingApproval: PendingApproval[];
  /** Whether anything blocks a shutdown or an upgrade: running, or in doubt in a run that has not ended. */
  readonly blocking: boolean;
}
export interface PendingReadsOps {
  /**
   * `pendingWork(journal)` of ONE organization (the port's; the raw store's `orgId`, `''` the root scope): an operator's
   * read, refused through a person's port. `isLive`: the caller's process liveness of a `running` holder (default THE
   * HOLDER IS ALIVE by the store's clock); a process that cannot be asked counts as alive, as today.
   * `runId`: what that run alone has in hand (none of it: a run that does not execute, wait or stand in doubt).
   */
  pendingWork(i: Scoped & { readonly runId?: string; readonly isLive?: (holder: { readonly processId: string | null; readonly holdId: string | null; readonly liveByAge: boolean }) => boolean | Promise<boolean> }): Promise<PendingWorkRead>;
  /** The workflow steps in doubt alone (`PendingWorkRead.stepsInDoubt`), in one read: what a page that is polled asks. */
  stepsInDoubt(i: Scoped & { readonly runId?: string }): Promise<PendingStepInDoubt[]>;
}

/** A row of the listing: the call's own, or THE ROW a pointer stands for. */
type Entry = { readonly call: RunCallRow; readonly listed: ListedRow };

/** One shape of both forms for the rules below. */
interface Facts {
  readonly state: string;
  readonly holderProcessId: string | null;
  readonly holderHoldId: string | null;
  readonly liveByAge: boolean;
  readonly renewedAt: number | null;
  readonly attempts: number | null;
  readonly sideEffect: boolean;
  readonly didNotRun: boolean | null;
  readonly answeredNotRun: boolean;
  readonly result: unknown;
  readonly idempotencyKey: string | null;
  /** The engine's "concluded dead" mark (`concluded_dead_at`): such a claim is live for no reader (`claimIsLive`). */
  readonly concludedDead: boolean;
}
function factsOf(l: ListedRow): Facts {
  if (l.mode === 'call') {
    const r = l.row;
    return {
      state: r.state, holderProcessId: r.processId, holderHoldId: r.holdId, liveByAge: r.liveByAge, renewedAt: r.renewedAt ? displayMillis(r.renewedAt) : null,
      attempts: r.attempt, sideEffect: r.sideEffect, didNotRun: r.didNotRun,
      // A call-mode "it did not run" is cleared by the next claim: present, it answers this attempt.
      answeredNotRun: r.declaredNotDone !== undefined && r.declaredNotDone !== null, result: r.result, idempotencyKey: r.idempotencyKey,
      concludedDead: r.concludedDeadAt !== null,
    };
  }
  const r = l.row;
  return {
    state: r.state, holderProcessId: r.holderProcessId, holderHoldId: r.holderHoldId, liveByAge: r.liveByAge, renewedAt: r.renewedAt ? displayMillis(r.renewedAt) : null,
    attempts: r.attempts, sideEffect: r.sideEffect === true, didNotRun: r.didNotRun,
    answeredNotRun: r.declaredNotDone !== undefined && r.declaredNotDone !== null && r.declaredNotDoneAttempts === (r.attempts ?? 1), result: r.result, idempotencyKey: r.idempotencyKey,
    concludedDead: r.concludedDeadAt !== null,
  };
}

type Sus = { kind?: unknown; nested?: { interrupts?: unknown[] }; inDoubt?: { status?: unknown }; outcome?: { key?: unknown }; needs?: unknown };
const suspendOf = (result: unknown): Sus | undefined => (result as { __gnl_suspend?: Sus } | null | undefined)?.__gnl_suspend;

/** The shared rule's facts of a row (tool-calls/doubt.ts: retention keeps the run of every row it holds). */
const doubtFacts = (f: Facts): DoubtFacts => ({
  state: f.state, attempts: f.attempts, sideEffect: f.sideEffect, didNotRun: f.didNotRun, inDoubtStatus: suspendOf(f.result)?.inDoubt?.status, answeredNotRun: f.answeredNotRun,
});

/** Today's `carriesOutcomeQuestion` (`pw:213-218`): a descendant's outcome question surfaced on the call. */
function carriesOutcomeQuestion(result: unknown): boolean {
  const sus = suspendOf(result);
  if (!sus) return false;
  const inner = sus.kind === 'nested' ? (sus.nested?.interrupts ?? []) : [];
  const surfaced = (inner.length ? inner : [sus]) as Array<Parameters<typeof isOutcomeQuestion>[0]>;
  return surfaced.some(isOutcomeQuestion);
}

export function pendingReadsOps(store: () => Store, impl: Pick<ReadsImpl, 'runs' | 'pending' | 'stepsInDoubt' | 'outcomeWaits'>, h: Pick<ReadScopeHelpers, 'portOf' | 'viewOf'>): PendingReadsOps {
  /** The run's listing (cell K), one entry per key. */
  async function entriesOf(orgId: string, runId: string): Promise<Entry[]> {
    const out: Entry[] = [];
    const seen = new Set<string>();
    for (const call of await store().toolCalls.listRunCalls({ orgId, runId })) {
      if (call.windowPointed) {
        if (!call.source) continue;
        const key = call.source;
        const id = `w\u0000${key.scopeKind}\u0000${key.scopeId}\u0000${key.toolName}\u0000${key.digest}`;
        if (seen.has(id)) continue;
        const row = await store().toolCalls.readWindow({ orgId, key });
        // Gone: as today's pointer to an absent key. Refused (W1 only): not live, not in doubt, not suspended, not succeeded.
        if (!row || row.state === 'refused') continue;
        seen.add(id);
        out.push({ call, listed: { mode: 'window', key, row } });
        continue;
      }
      // A mirror (a copy of THE ROW's outcome) and a row with no record (a seat, a PARK ROW) are skipped.
      if (call.ord === null || (call.source !== null && call.state !== 'refused')) continue;
      const id = `c\u0000${call.callId}`;
      if (seen.has(id)) continue;
      seen.add(id);
      out.push({ call, listed: { mode: 'call', row: call } });
    }
    return out;
  }

  /** A late report beside the row: the body finished, the effect HAPPENED (today `readCallOutcome`). */
  async function happened(orgId: string, l: ListedRow): Promise<boolean> {
    if (l.mode === 'call') return (await store().toolCalls.readLateReports({ orgId, callId: l.row.callId })).length > 0;
    return (await store().toolCalls.readWindowLateReports({ orgId, key: l.key })).length > 0;
  }

  /** The steps a person is asked about: those whose claim is over. */
  const asked = (orgId: string, steps: readonly DoubtfulStep[]): PendingStepInDoubt[] => steps.filter((s) => !s.inFlight).map((s) => ({
    ...(orgId !== '' ? { scope: orgId } : {}), runId: s.runId, ...(s.workflow !== null ? { workflow: s.workflow } : {}), runStatus: s.status, stepKey: s.stepKey, status: s.state, attempts: s.attempts,
    idempotencyKey: `${s.runId}:${s.stepKey}`, since: s.claimedAt, ...(s.message !== undefined ? { message: s.message } : {}),
  }));

  /** Each approval of a run whose starter has ended is told so: a person answers knowing nobody waits for the result. */
  async function tellStarters(orgId: string, list: PendingApproval[]): Promise<void> {
    const read = async (ids: readonly string[]) => new Map(ids.length ? (await impl.runs({ orgId }, { topLevel: false, ids: [...new Set(ids)] }, { desc: false })).map((r) => [r.runId, r] as const) : []);
    const own = await read(list.map((a) => a.runId));
    const starters = await read([...own.values()].flatMap((r) => (r.parentRunId !== null ? [r.parentRunId] : [])));
    for (const [n, a] of list.entries()) {
      const by = starters.get(own.get(a.runId)?.parentRunId ?? '');
      if (by && ENDED.has(by.status)) list[n] = { ...a, startedBy: { runId: by.runId, status: by.status } };
    }
  }

  /** The organization an operator's read is for; a person's port is refused. */
  const operatorOf = (i: Scoped, where: string) => {
    const r = h.portOf(i.via, where).restriction;
    if (hasPerson(r)) throw new StoreViewRefusedError(where, describeRestriction(r), 'what the store has in hand is an operator\'s read; nothing was read.');
    return h.viewOf(i, where);
  };

  return {
    async stepsInDoubt(i) {
      const v = operatorOf(i, 'stepsInDoubt');
      return v === 'nothing' ? [] : asked(v.orgId, await impl.stepsInDoubt(v.orgId, i.runId));
    },
    async pendingWork(i) {
      const v = operatorOf(i, 'pendingWork');
      const out = { inDoubt: [] as PendingInDoubt[], running: [] as PendingRunning[], awaitingApproval: [] as PendingApproval[], stepsInDoubt: [] as PendingStepInDoubt[], overWaiting: [] as string[], blocking: false };
      if (v === 'nothing') return out;
      const orgId = v.orgId;
      const live = async (f: Facts): Promise<boolean> => {
        if (f.state !== 'running' || f.concludedDead) return false;
        const holder = { processId: f.holderProcessId, holdId: f.holderHoldId, liveByAge: f.liveByAge };
        return i.isLive ? (await i.isLive(holder)) !== false : f.liveByAge;
      };
      const exec = new Map((await impl.pending(orgId)).rows.map((x) => [x.runId, x] as const));
      const org = orgId !== '' ? { scope: orgId } : {};
      const steps = await impl.stepsInDoubt(orgId, i.runId);
      for (const s of steps) if (s.inFlight) out.running.push({ ...org, runId: s.runId, what: `step '${s.stepKey.slice('wf:'.length)}' is running`, since: s.claimedAt });
      out.stepsInDoubt.push(...asked(orgId, steps));
      // The open runs, `(created_at, run_id)` order (today `listRunsPaged({ statuses: ['running', 'suspended'] })`).
      for (const run of await impl.runs({ orgId }, { statuses: ['running', 'suspended'], topLevel: false, ...(i.runId !== undefined ? { ids: [i.runId] } : {}) }, { desc: false })) {
        const s = summaryOf(run);
        const at = { ...(orgId !== '' ? { scope: orgId } : {}), runId: s.runId, ...(s.agent !== undefined ? { agent: s.agent } : {}) };
        const entries = await entriesOf(orgId, s.runId);
        const liveOnes: Entry[] = [];
        const questions: Array<{ e: Entry; status: 'running' | 'failed' }> = [];
        for (const e of entries) {
          const f = factsOf(e.listed);
          if (await live(f)) { liveOnes.push(e); continue; }
          if (!awaitsAnswer(doubtFacts(f))) continue;
          if (await happened(orgId, e.listed)) continue;
          const form = doubtForm(doubtFacts(f))!;
          const status = form === 'question' ? (suspendOf(f.result)!.inDoubt!.status as 'running' | 'failed') : (f.state as 'running' | 'failed');
          questions.push({ e, status });
        }
        if (s.status === 'suspended') {
          // An outcome question is listed in doubt, never as an approval; a descendant's surfaced one is listed at its own run.
          const asked = new Set(questions.map((q) => q.e.call.callId));
          const suspendedOn = entries.filter((e) => factsOf(e.listed).state === 'suspended' && !asked.has(e.call.callId));
          const approvals = suspendedOn.filter((e) => !carriesOutcomeQuestion(factsOf(e.listed).result));
          // A run with nothing of its own to answer is no approval: what it waits for is asked at the run it delegated to.
          // Nor is a wait for a step's outcome: asked above, or answered and about to go on.
          const bare = !approvals.length && !questions.length && suspendedOn.length === approvals.length;
          if (run.ownWaits <= 0 || (bare && run.kind === 'workflow' && run.ownWaits <= await impl.outcomeWaits(orgId, s.runId))) out.overWaiting.push(s.runId);
          else if (bare) out.awaitingApproval.push(at);
          for (const e of approvals) out.awaitingApproval.push({ ...at, toolCallId: e.call.toolCallId, toolName: e.call.toolName });
          if (!questions.length) continue;
        }
        let calls: Map<string, { input: unknown; toolName?: string }> | undefined;
        const callOf = async (toolCallId: string) => {
          calls ??= callsFromModelSteps((await store().steps.readRun({ orgId, runId: s.runId })).map((x) => ({ kind: x.kind, value: x.value })));
          return calls.get(toolCallId);
        };
        for (const e of liveOnes) {
          const f = factsOf(e.listed);
          out.running.push({
            ...at, what: `tool '${e.call.toolName}' is running`,
            ...(f.holderProcessId !== null ? { holder: f.holderProcessId } : {}), ...(f.renewedAt !== null ? { since: f.renewedAt } : {}),
          });
        }
        for (const { e, status } of questions) {
          const f = factsOf(e.listed);
          const call = await callOf(e.call.toolCallId);
          out.inDoubt.push({
            ...at, callId: e.call.callId, toolCallId: e.call.toolCallId, toolName: e.call.toolName, status, attempts: f.attempts ?? 1,
            ...(f.idempotencyKey !== null ? { idempotencyKey: f.idempotencyKey } : {}), ...(call ? { input: call.input } : {}), listed: e.listed,
          });
        }
        if (liveOnes.length) continue;
        // The run on the executor: running while its holder is (the caller's liveness, else counted alive).
        const x = exec.get(s.runId);
        if (x && (x.execStatus === 'running' || x.execStatus === 'ending')) {
          const alive = i.isLive ? (await i.isLive({ processId: x.holderProcessId, holdId: x.holderHoldId, liveByAge: true })) !== false : true;
          if (alive) out.running.push({ ...at, what: 'the run is executing', ...(x.holderProcessId !== null ? { holder: x.holderProcessId } : {}), ...(x.quietFrom ? { since: displayMillis(x.quietFrom) } : {}) });
        }
      }
      await tellStarters(orgId, out.awaitingApproval);
      out.blocking = out.inDoubt.length > 0 || out.running.length > 0 || out.stepsInDoubt.some((x) => !ENDED.has(x.runStatus));
      return out;
    },
  };
}
