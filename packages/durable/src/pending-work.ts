// WHAT A STORE STILL HAS IN HAND — what `gnl pending` and `gnl upgrade` show before a shutdown or an
// upgrade (Karar 2.2), in three groups:
//
//   · in doubt — a side-effecting tool call that started and has no outcome (no result and no late report:
//     `readCallOutcome`, the call's one reader), and whose process is gone:
//     its effect may have happened. BLOCKS: another version continuing the run would decide it under
//     its own code. The tool's recover() is asked first; what it cannot answer, an operator decides —
//     done or, for a call that stopped mid-body, not done (each recorded as their declaration), the run
//     canceled, or finished by the version that started it. An approval given before the call ran is not
//     that decision: it answered whether the call may run, not what it did.
//   · running — work a live process is executing now (a run's step, a tool body, a queue job, a
//     scheduler fire). BLOCKS until it ends or is canceled; `--wait` waits for it. Read from what a
//     process HOLDS — the same set its drain waits for (process-liveness.ts `heldUnits`: this process's
//     own, and the shadows of the live others) — and from the running tool claims and executor records.
//     A WORKFLOW'S STEP is asked the same way (`stepsInDoubt`), in a failed or canceled run too: there it does not block.
//   · awaiting approval — a run suspended on a human's answer. Does NOT block: nothing is executing, and
//     the new version asks the same question.
//
// Read every time it is asked: the list a decision was made on is never reused.
import type { Journal, ToolJournalRecord } from './journal.js';
import { runKeys } from './journal.js';
import { withOrg, withRootScope, registeredOrganizations, parseOrganizationKey, isOrganizationKey, orgPrefix, orgScopeOf } from './organization.js';
import { holderIsLive, type StampHolder } from './liveness.js';
import { heldUnits, askWithStoreLiveness, livenessFor, type HeldUnit } from './process-liveness.js';
import { callsFromModelSteps } from './compensation.js';
import type { ErasedClaimAnswer, ErasedClaimKey, ErasedClaimRow, OutcomeVerdict } from './store/endings/types.js';
import { plannedSideKeys } from './store/tool-calls/side-rules.js';
import { attemptsInDoubt, hasSideRecords, plannedSideRecordsOf, readLaterSteps, doubtFormOf, sideRecordsDueOver } from './durable-tool.js';
import { cancelAgentRun, type AgentRunCancel } from './cancel.js';
import { withCallContext, recordedIdentityOf, type GnlToolContext } from './run-identity.js';
import { readCallOutcome } from './call-outcome.js';
import { callIdOf, callKeyParts, declaredAttemptsOf, readCallRow, readRecordAt, recordOfRow, seenOf } from './call-row.js';
import { parseWindowKey, windowKeyText } from './store/tool-calls/window-rules.js';
import type { PendingWindowInput, WindowKey, WindowRow } from './store/tool-calls/window-types.js';
import { recordOfWindow, tripleOf } from './window-row.js';
import { sideKeysOfPlan } from './side-rows.js';
import { scopeOf, type StoreScope } from './store-scope.js';
import { sidesOfPlan } from './side-rows.js';
import { refuseUnknownNames } from '@gnldev/options';
import { RECOVER_ENDED_CALL_NAMES, RECOVER_ENDED_HOW_NAMES, RECOVER_OPERATOR_NAMES, RECOVER_ERASED_CLAIM_NAMES, RECOVER_ERASED_OPERATOR_NAMES, STEPS_IN_DOUBT_NAMES } from './option-names.js';
import type { CallRow } from './store/tool-calls/types.js';
import type { PendingStepInDoubt } from './store/reads/pending-ops.js';
import type { Interrupt } from './guard.js';
import type { RunStatus } from './contract/journal.js';
import { RUN_STATE_KINDS, stateKindOf } from './states.js';
import { encodeStepRecord } from './step-record.js';
import { STEP_CLAIM_TTL_MS } from './store/tool-calls/doubt.js';

/** A side-effecting call that started, has no outcome, and has no live process holding it. */
export interface InDoubtCall {
  /** The organization, or absent for the root. */
  scope?: string;
  runId: string;
  agent?: string;
  /** The key its record lives under (in its scope's view). */
  key: string;
  toolCallId?: string;
  toolName?: string;
  /** 'running': it stopped mid-body; 'failed': it failed after its body may have reached the effect. */
  status: 'running' | 'failed';
  attempts: number;
  /** The key the call carried downstream (its record's), when the record holds it. */
  idempotencyKey?: string;
  /** The arguments the model gave it, from the run's model step. */
  input?: unknown;
  /** The record as read — a decision is written only over this exact record. */
  readonly record: ToolJournalRecord;
}

/**
 * A workflow's `sideEffect` step that threw or was cut off, with no output and no verdict: whether its effect happened is not
 * known, and the workflow never runs it again unasked. Listed whatever its run reads, unless the run completed. The answer is
 * `resolveStepInDoubt` (@gnldev/workflow's `resolveWorkflowStep`): it happened, with what the step returned (the next step reads
 * it), or it did not.
 */
export interface InDoubtStep {
  /** The organization, or absent for the root. */
  scope?: string;
  runId: string;
  /** The workflow's registered name, when the run has one. */
  workflow?: string;
  /** The run's status. `failed`: the answer is recorded, and the run stays failed until it is started again. */
  runStatus: RunStatus;
  /** The step's stored key (`wf:<step>`), which `resolveWorkflowStep` takes. */
  stepKey: string;
  /** The step's name: its key without the prefix. */
  step: string;
  /** 'running': it stopped mid-body; 'failed': its body threw after it may have reached the effect. */
  status: 'running' | 'failed';
  attempts: number;
  /** The key the step was given to carry downstream (`ctx.idempotencyKey`): what to look the effect up by. */
  idempotencyKey: string;
  /** Its claim's start (ms since the epoch). */
  since: number;
  /** What the step's error said, when the run waits for this answer. */
  message?: string;
}

export interface RunningWork {
  scope?: string;
  runId: string;
  agent?: string;
  /** What is executing: the run's step, or a named tool body. */
  what: string;
  /** The process holding it (its liveness id), when the record names one — what an operator checks or stops. */
  holder?: string;
  /** Since when it has been held (ms since the epoch), when the record says. */
  since?: number;
}

export interface AwaitingApproval {
  scope?: string;
  runId: string;
  agent?: string;
  toolCallId?: string;
  toolName?: string;
  /** The run that started this one, when it has already ended: this answer does not change its result (a failed one reads it when it is started again). */
  startedBy?: { runId: string; status: RunStatus };
}

/**
 * A claim kept `erased` with no success: its run was deleted while its call-mode call was in flight, so no call row is
 * left to answer and nothing ends it but `gnl calls recover --claim` with its key (`kind`, `scopeKind`, `scopeId`,
 * `toolName`, `keyHash`) or the person's erasure. `holderAlive`: the holder the row kept is alive ("did not run" is refused).
 */
export interface ErasedClaimInDoubt extends ErasedClaimRow {
  scope?: string;
  holderAlive: boolean;
}

export interface PendingWork {
  inDoubt: InDoubtCall[];
  /** Workflow steps in doubt. One of a run that has ended (failed, canceled) does not block. */
  stepsInDoubt: InDoubtStep[];
  /** Erased claims in doubt (ruling NR4): settled only by the operator's `gnl calls recover --claim`. They do not block. */
  erasedClaims: ErasedClaimInDoubt[];
  running: RunningWork[];
  awaitingApproval: AwaitingApproval[];
  /** Whether anything blocks a shutdown or an upgrade: running, or in doubt in a run that has not ended. */
  blocking: boolean;
}

interface Scope { scope?: string; view: Journal }

/**
 * The organization space a run read from the root lives in (`org:<id>:`, nested ones included): its prefix, or '' for a
 * root run. An organization nobody registered is listed from the root as it is (AC4, AA7): its run ids carry the prefix.
 */
function orgSpaceOfRun(runId: string): string {
  let space = '';
  for (let org = parseOrganizationKey(runId); org !== undefined; org = parseOrganizationKey(org.rest)) space += orgPrefix(org.orgId);
  return space;
}

/** Every record of a run's tool calls, by the key it is authoritative under, with the call's id. */
async function toolRecordsOf(view: Journal, runId: string): Promise<ToolEntry[]> {
  const out: ToolEntry[] = [];
  // A call-mode call's record is its row in the store (call-row.ts); a windowed call's, the window row its own row names
  // (B4 S4), listed under the window's key as the run's own view names it: relative to the run's organization (AG4, R20).
  const s = await scopeOf(view, 'toolRecordsOf');
  for (const r of await s.store.toolCalls.listRunCalls({ ...s.at, runId })) {
    if (r.source !== null) {
      const rec = recordOfWindow(await s.store.toolCalls.readWindow({ ...s.at, key: r.source }));
      if (rec) out.push({ key: orgSpaceOfRun(runId) + windowKeyText(r.source), toolCallId: r.toolCallId, rec });
      continue;
    }
    const rec = recordOfRow(r);
    if (rec) out.push({ key: runKeys.tool(runId, r.toolCallId), toolCallId: r.toolCallId, rec });
  }
  // Two calls of the run under one window read the same window row: one entry per key.
  const seen = new Set<string>();
  return out.filter((e) => (seen.has(e.key) ? false : (seen.add(e.key), true)));
}

/**
 * Whether any tool call of this run has COMPLETED (its record says `succeeded`). The one reading behind a
 * provider-failure answer's `effectsRan`: a person told only "the model is rate limited" would ask again for
 * a payment that already went through. gnl cannot tell an undeclared tool's effect from a read, so a
 * completed read-only call counts too — the answer is "something ran", never "nothing did" by guess.
 * `view` is the journal the run lives in (an organization's view, for an organization's run).
 */
export async function effectsRanIn(view: Journal, runId: string): Promise<boolean> {
  return (await toolRecordsOf(view, runId)).some((t) => t.rec.status === 'succeeded');
}

type ToolEntry = { key: string; toolCallId?: string; rec: ToolJournalRecord };

/**
 * Lists what the store still has in hand (see the head of this file). Reads; writes nothing.
 *
 * Each organization's listing is the store's (`reads.pendingWork`, one per scope: the root, then every organization the
 * store holds — registered or not, an organization's runs are its own), judged by this process's liveness of each
 * holder (`holderIsLive`; a holder nobody can answer for: a claim by its age, the executor counted alive). What
 * processes HOLD (`heldUnits`: this process's own units and every live process's `host` rows) is added, a run listed
 * from its own rows not twice. A journal with no store port is refused (StorePortMissingError).
 */
export async function pendingWork(journal: Journal): Promise<PendingWork> {
  const out: PendingWork = { inDoubt: [], stepsInDoubt: [], erasedClaims: [], running: [], awaitingApproval: [], blocking: false };
  // What processes hold now — a run in its model step, a job its worker runs, a fire. A run listed below
  // from its own rows (a tool body, the executor) is not listed twice.
  // Through an organization's view: that organization's units only, relative to the view (as its calls are listed).
  const org = orgScopeOf(journal);
  const units = (await heldUnits(journal)).flatMap((u): HeldUnit[] => {
    if (org === undefined) return [u];
    if (u.scope !== org) return [];
    const { scope: _own, ...rest } = u;
    return [rest];
  });
  const held = new Map(units.map((u) => [`${u.scope ?? ''}\u0000${u.name}`, u] as const));
  const isLive = holderAsk(journal);
  for (const { scope, view } of await pendingScopesOf(journal)) {
    const s = await scopeOf(view, 'pendingWork');
    const read = await s.store.reads.pendingWork({ ...s.at, isLive });
    const at = (r: { runId: string; agent?: string }) => ({ ...(scope !== undefined ? { scope } : {}), runId: r.runId, ...(r.agent !== undefined ? { agent: r.agent } : {}) });
    for (const c of read.inDoubt) {
      const record = c.listed.mode === 'call' ? recordOfRow(c.listed.row) : recordOfWindow(c.listed.row);
      if (!record) continue;
      out.inDoubt.push({
        ...at(c), key: c.listed.mode === 'call' ? runKeys.tool(c.runId, c.toolCallId) : windowKeyText(c.listed.key), status: c.status, attempts: c.attempts,
        toolCallId: c.toolCallId, toolName: c.toolName, ...(c.idempotencyKey !== undefined ? { idempotencyKey: c.idempotencyKey } : {}),
        ...(c.input !== undefined ? { input: c.input } : {}), record,
      });
    }
    for (const x of read.stepsInDoubt) out.stepsInDoubt.push(stepOf(x, scope));
    for (const r of read.running) {
      held.delete(`${scope ?? ''}\u0000${r.runId}`);
      out.running.push({ ...at(r), what: r.what, ...(r.holder !== undefined ? { holder: r.holder } : {}), ...(r.since !== undefined ? { since: r.since } : {}) });
    }
    for (const c of await s.store.endings.listErasedClaims({ ...s.at })) {
      const holderAlive = c.holder === null ? false : await isLive({ processId: c.holder.processId, holdId: c.holder.holdId, liveByAge: c.liveByAge });
      out.erasedClaims.push({ ...(scope !== undefined ? { scope } : {}), ...c, holderAlive });
    }
    for (const a of read.awaitingApproval) out.awaitingApproval.push({ ...at(a), ...(a.toolCallId !== undefined ? { toolCallId: a.toolCallId } : {}), ...(a.toolName !== undefined ? { toolName: a.toolName } : {}), ...(a.startedBy ? { startedBy: a.startedBy } : {}) });
  }
  for (const u of held.values()) {
    out.running.push({
      ...(u.scope !== undefined ? { scope: u.scope } : {}), runId: u.name, what: u.what,
      ...(u.holder !== undefined ? { holder: u.holder } : {}), ...(u.since !== undefined ? { since: u.since } : {}),
    });
  }
  out.blocking = out.inDoubt.length > 0 || out.running.length > 0 || out.stepsInDoubt.some(stepBlocks);
  return out;
}

/** A step as the journal's caller names it: its organization `scope` where the listing names one. */
function stepOf(x: PendingStepInDoubt, scope: string | undefined): InDoubtStep {
  const { scope: _own, ...rest } = x;
  return { ...(scope !== undefined ? { scope } : {}), ...rest, step: x.stepKey.slice('wf:'.length) };
}

/**
 * The workflow steps in doubt this journal reaches, in one read (`pendingWork` lists them too, with all else a store has in
 * hand): of one run with `runId`. An organization's view: that organization's alone; the root journal: the root's.
 */
export async function stepsInDoubt(journal: Journal, opts: { runId?: string } = {}): Promise<InDoubtStep[]> {
  refuseUnknownNames('stepsInDoubt', opts, STEPS_IN_DOUBT_NAMES);
  const s = await scopeOf(journal, 'stepsInDoubt');
  return (await s.store.reads.stepsInDoubt({ ...s.at, ...(opts.runId !== undefined ? { runId: opts.runId } : {}) })).map((x) => stepOf(x, undefined));
}

/** Whether a step in doubt holds back a shutdown or an upgrade: its run has not ended, so another version would go on with it. */
export const stepBlocks = (s: Pick<InDoubtStep, 'runStatus'>): boolean => stateKindOf(RUN_STATE_KINDS, s.runStatus) === 'running' || stateKindOf(RUN_STATE_KINDS, s.runStatus) === 'waiting';

/**
 * A PERSON'S ANSWER on a workflow step in doubt, as @gnldev/workflow's `resolveWorkflowStep` records it: `{ kind: 'landed',
 * output }`: it happened, `output` is what the step returned and the next step reads it (`undefined` for a step that returns
 * nothing, said on purpose); `{ kind: 'never-fired' }`: it did not happen, the next start of the run runs the step again. True when
 * it was written; false, writing nothing, when the step is not in doubt any more or its claim may still be at work.
 */
export async function resolveStepInDoubt(journal: Journal, step: Pick<InDoubtStep, 'scope' | 'runId' | 'stepKey'>, verdict: { kind: 'landed'; output: unknown } | { kind: 'never-fired' }): Promise<boolean> {
  if (verdict.kind === 'landed' && !('output' in verdict)) throw new TypeError(`@gnldev/durable: resolveStepInDoubt: "it happened" needs the step's output, which the next step reads: give { kind: 'landed', output }, with output undefined for a step that returns nothing. Nothing was written.`);
  const s = await scopeOf(await viewOf(journal, step.scope), 'resolveStepInDoubt');
  if (!(await s.store.reads.stepsInDoubt({ ...s.at, runId: step.runId })).some((x) => x.stepKey === step.stepKey)) return false;
  return s.store.workflow.resolveStep({ ...s.at, runId: step.runId, stepKey: step.stepKey, claimTtlMs: STEP_CLAIM_TTL_MS, verdict: verdict.kind === 'landed' ? { kind: 'landed', output: encodeStepRecord(verdict.output) } : { kind: 'never-fired' } });
}

/** Whether a claim's holder is alive: the process liveness of its holder, else its age by the store's clock. */
const holderAsk = (journal: Journal) => async (h: { readonly processId: string | null; readonly holdId: string | null; readonly liveByAge: boolean }): Promise<boolean> => {
  if (h.processId === null && h.holdId === null) return h.liveByAge;
  const alive = await holderIsLive({ ...(h.processId !== null ? { proc: h.processId } : {}), ...(h.holdId !== null ? { hold: h.holdId } : {}) }, journal);
  return alive ?? h.liveByAge;
};

/**
 * The questions a run waits on that no approval answers: for each call whose effect may or may not have happened, "did it
 * happen?" (`outcome`, a person's answer in `gnl pending`; `isOutcomeQuestion`). Such a run reads `running` in every list; a
 * door that says what a run waits for asks this. Empty for any other run, one that executes now included.
 */
export async function outcomeQuestionsOf(journal: Journal, runId: string): Promise<Interrupt[]> {
  const s = await scopeOf(journal, 'outcomeQuestionsOf');
  const read = await s.store.reads.pendingWork({ ...s.at, runId, isLive: holderAsk(journal) });
  if (read.running.length > 0) return [];
  return read.inDoubt.map((c) => ({
    toolCallId: c.toolCallId, toolName: c.toolName, args: c.input,
    reason: `'${c.toolName}' started and its result is not known: its effect may have happened. Did it?`,
    outcome: { key: c.listed.mode === 'call' ? runKeys.tool(c.runId, c.toolCallId) : windowKeyText(c.listed.key) },
  }));
}

/**
 * The scopes `pendingWork` lists. Handed the root journal: the root, then every organization the store holds
 * (registered or not). Handed an organization's view: that organization only, its calls listed relative to the view
 * (no `scope`, as before B6) — never the root's or another organization's (they cannot see each other's keys).
 */
async function pendingScopesOf(journal: Journal): Promise<Scope[]> {
  if (orgScopeOf(journal) !== undefined) return [{ view: journal }];
  const s = await scopeOf(journal, 'pendingWork');
  const orgs = (await s.store.owners.listOrganizations({ via: s.at.via })).map((o) => o.orgId);
  return [
    { view: orgs.length ? withRootScope(journal) : journal },
    ...orgs.map((scope) => ({ scope, view: withOrg(journal, scope) as Journal })),
  ];
}

/** The view a call's record is written through. An organization's view writes through itself: its calls are listed relative to it. */
async function viewOf(journal: Journal, scope: string | undefined): Promise<Journal> {
  if (scope === undefined && orgScopeOf(journal) !== undefined) return journal;
  if (scope === undefined) return (await registeredOrganizations(journal)).length ? withRootScope(journal) : journal;
  return withOrg(journal, scope) as Journal;
}

/**
 * WHERE A CALL'S RECORD LIVES, read from its own key (AC4, AE3). A call listed under its organization (`scope`) is
 * written through that organization's view. A call listed from the root whose key is in an organization's space
 * (`org:<id>:…` — an organization nobody registered: the root lists it as it is) lives in that organization: its
 * records — the call's own and every side record that names it — are written through the organization's view, with
 * the key, run and call relative to it, as a registered organization's are. Never a relative side record at the root
 * for such a call (measured: a root-scope run was then told the organization's work "already completed", and under
 * 'skip' its own work never ran). `known: false`: the key is in the reserved space but names no organization (its run
 * does not match it) — the scope cannot be told, and no side record is written.
 */
interface CallPlace { view: Journal; key: string; runId: string; scope?: string; known: boolean }
async function placeOf(journal: Journal, call: InDoubtCall): Promise<CallPlace> {
  if (call.scope !== undefined) return { view: withOrg(journal, call.scope) as Journal, key: call.key, runId: call.runId, scope: call.scope, known: true };
  let view: Journal | undefined;
  let key = call.key;
  let runId = call.runId;
  let scope: string | undefined;
  for (let org = parseOrganizationKey(key); org !== undefined; org = parseOrganizationKey(key)) {
    const prefix = orgPrefix(org.orgId);
    if (!runId.startsWith(prefix)) return { view: await viewOf(journal, undefined), key: call.key, runId: call.runId, known: false };
    view = withOrg(view ?? journal, org.orgId) as Journal;
    scope = scope === undefined ? org.orgId : scope;
    key = org.rest;
    runId = runId.slice(prefix.length);
  }
  if (view === undefined) return { view: await viewOf(journal, undefined), key, runId, known: !isOrganizationKey(key) };
  return { view, key, runId, ...(scope !== undefined ? { scope } : {}), known: true };
}

/**
 * NOTHING SETTLES A CALL FROM OUTSIDE WHILE ITS HOLDER IS KNOWN ALIVE (AG1, AI4, AI6; Q2 enforced at the answer) — the
 * one check of every settler: `declareInDoubtDone`, `declareInDoubtNotDone` and `recoverInDoubt` (before the tool's
 * recover() is asked). A claim listed by a reader that judged it by its age alone (no process liveness there) may belong
 * to a process the store knows is alive: its body is running, its outcome is not unknown — it may still land its effect
 * ("it did not run" would run it twice) or fail ("it ran" would record an effect that never happened). Where the
 * store's liveness answers for the claim's holder and says alive, the settler refuses (false, as a moved record is).
 * Nobody can answer (no liveness, no process on the stamp) or the holder is dead: the settler goes on, as before (the
 * known limit: a holder cut off past its TTL where no liveness is available).
 *
 * WHOEVER CALLS IT (AJ1): the store's liveness is settled here, by the rule every primitive called directly follows
 * (process-liveness.ts `bindOwnLiveness`) — one already bound, else the store's own, else the installed one. A script,
 * a door or a test that opened the store and never bound its liveness is asked the same question `gnl pending` is: the
 * rule does not depend on the caller. Binding writes nothing and holds nothing: no record names this process, no
 * hold is registered here. What the settler had to bind for this question it gives back before it returns (AO2): a
 * script that never closes its store exits as it did before (process-liveness.ts `askWithStoreLiveness`). A store that
 * cannot offer a liveness — behind a transaction-mode pooler, or with none — is not asked: the holder is judged as
 * without liveness, and nothing throws (AO3).
 */
async function heldByALiveProcess(view: Journal, cur: { status?: string } | undefined): Promise<boolean> {
  if (cur?.status !== 'running') return false;
  return askWithStoreLiveness(view, async () => (await holderIsLive(cur as StampHolder, view)) === true);
}

/**
 * A call-mode call's row where the store holds it (call-row.ts). `undefined` for a windowed call's key (its window row,
 * `windowRowOf`) and for a call the store does not know.
 */
async function callModeRowOf(place: CallPlace): Promise<{ s: StoreScope; row: CallRow } | undefined> {
  const parts = callKeyParts(place.key);
  if (!parts) return undefined;
  const s = await scopeOf(place.view, 'pendingAnswer');
  const row = await readCallRow(s, parts.runId, parts.toolCallId);
  return row ? { s, row } : undefined;
}

/** A windowed call's window row where the store holds it (B4 S4): its key parsed from the listed key. */
async function windowRowOf(place: CallPlace): Promise<{ s: StoreScope; key: WindowKey; row: WindowRow } | undefined> {
  const key = parseWindowKey(place.key);
  if (!key) return undefined;
  const s = await scopeOf(place.view, 'pendingAnswer');
  const row = await s.store.toolCalls.readWindow({ ...s.at, key });
  return row ? { s, key, row } : undefined;
}

/** A person's answer on a window row as listed (W24–W26, `answerWindowPending`): over THE TRIPLE listed and the re-read's version. */
async function answerWindow(journal: Journal, call: InDoubtCall, place: CallPlace, at: { s: StoreScope; key: WindowKey; row: WindowRow }, answer: PendingWindowInput['answer']): Promise<boolean> {
  const cur = recordOfWindow(at.row);
  if (!listedAs(cur, call)) return false;
  if (await heldByALiveProcess(place.view, cur)) return false;
  const out = await at.s.store.toolCalls.answerWindowPending({ ...at.s.at, key: at.key, runId: place.runId, ...(call.toolCallId ? { toolCallId: call.toolCallId } : {}), listed: tripleOf(at.row), reread: at.row.rev, answer });
  if (out.outcome !== 'written') return false;
  return true;
}

/** A person's "it ran" (or recover()'s "done") over a window row: today's `succeeded` record, its side rows first (W24, W25). */
async function settleWindow(journal: Journal, call: InDoubtCall, next: ToolJournalRecord, place: CallPlace, at: { s: StoreScope; key: WindowKey; row: WindowRow }): Promise<boolean> {
  if (next.status !== 'succeeded') return false;
  const cur = recordOfWindow(at.row);
  const failedWith = cur?.status === 'failed' ? (cur as { error?: unknown }).error : undefined;
  const planned = plannedSideRecordsOf(cur);
  const by = planned?.by ?? { runId: place.runId, toolCallId: call.toolCallId ?? '' };
  const sides = hasSideRecords(planned) && place.known ? sidesOfPlan(planned, { ...by, key: planned.by?.key ?? place.key }) : [];
  const declared = declaredByOf(next);
  return answerWindow(journal, call, place, at, {
    kind: 'happened', settler: callIdOf(by.runId, by.toolCallId), ...(sides.length ? { sides } : {}),
    record: {
      state: 'succeeded', result: (next as { output?: unknown }).output, attempts: at.row.attempts ?? 1, sideRecords: planned ?? null,
      ...(at.row.argsHash !== null ? { argsHash: at.row.argsHash } : {}),
      ...(typeof failedWith === 'string' ? { priorFailure: { error: failedWith } } : {}),
      ...(declared ? { declaredBy: declared.by, declaredAt: 'now' as const, ...(declared.note ? { declaredNote: declared.note } : {}) } : {}),
    },
  });
}

/** Whether the record a row stands for is the one the call was listed with (what the journal path compares). */
function listedAs(cur: ToolJournalRecord | undefined, call: InDoubtCall): cur is ToolJournalRecord {
  const was = call.record as { status?: string; startedAt?: number; attempts?: number };
  const c = cur as { status?: string; startedAt?: number; attempts?: number } | undefined;
  return c !== undefined && c.status === was.status && c.startedAt === was.startedAt && c.attempts === was.attempts;
}

/** A person's declaration on a record (`declaredBy`), as the row's resolution columns take it. */
function declaredByOf(next: ToolJournalRecord): { by: string; note?: string } | undefined {
  const d = (next as { declaredBy?: { by?: unknown; note?: unknown } }).declaredBy;
  if (!d || typeof d.by !== 'string') return undefined;
  return { by: d.by, ...(typeof d.note === 'string' ? { note: d.note } : {}) };
}

/** A person's "it ran" (or recover()'s "done") over a call-mode call: the ladder's settle on the row as listed (`settleCall`). */
async function settleRow(journal: Journal, call: InDoubtCall, next: ToolJournalRecord, place: CallPlace, at: { s: StoreScope; row: CallRow }): Promise<boolean> {
  const { s, row } = at;
  const cur = recordOfRow(row);
  if (!listedAs(cur, call) || next.status !== 'succeeded') return false;
  if (await heldByALiveProcess(place.view, cur)) return false;
  // A success answered over a failure keeps the failure (U1), as the journal path does.
  const failedWith = cur.status === 'failed' ? (cur as { error?: unknown }).error : undefined;
  const planned = plannedSideRecordsOf(cur);
  // A call whose scope cannot be told gets no side rows (AC4), as no side record on the journal path.
  const sides = hasSideRecords(planned) && place.known
    ? sidesOfPlan(planned, { ...(planned.by ?? { runId: place.runId, toolCallId: call.toolCallId ?? '' }), key: planned.by?.key ?? place.key })
    : [];
  const out = await s.store.toolCalls.settleCall({
    ...s.at, runId: place.runId, callId: row.callId, judged: { state: row.state, claimEpoch: row.claimEpoch, attempt: attemptsInDoubt(cur) ?? row.attempt, declaredNotDoneAttempts: declaredAttemptsOf(row) },
    result: (next as { output?: unknown }).output, ...(typeof failedWith === 'string' ? { priorFailure: { error: failedWith } } : {}),
    sideRecords: planned ?? null, ...(sides.length ? { sides } : {}),
    // Who declared it ran, and the note: the row's resolution columns (the time is the store's clock), whatever the output.
    ...(declaredByOf(next) ? { declaredBy: declaredByOf(next)! } : {}),
    // The holder was judged just above by the store's process liveness (heldByALiveProcess); the answer is not judged again by age.
    isLive: () => false,
  });
  if (out.outcome !== 'settled') return false;
  return true;
}

/**
 * Writes `next` over the call's record only if it is still the record the decision was made on. A SUCCESS
 * carries the dedup side records its attempt planned at its claim (durable-tool PlannedSideRecords): written
 * here, by whoever settles the call — the owning run need not be read again — then the run is woken.
 */
async function overTheSame(journal: Journal, call: InDoubtCall, next: ToolJournalRecord): Promise<boolean> {
  // Written where the call's record lives — its organization's view when its key says so (AC4).
  const place = await placeOf(journal, call);
  const stored = await callModeRowOf(place);
  if (stored) return settleRow(journal, call, next, place, stored);
  const window = await windowRowOf(place);
  if (window) return settleWindow(journal, call, next, place, window);
  // Neither a call row nor a window row: nothing the store holds to answer (a 0.18 journal record is the upgrade's).
  return false;
}

/**
 * Asks the tool's `recover()` whether the call's effect happened — with the key the call carried.
 * 'happened': its output is recorded as the call's result (the run continues from it, as the engine's
 * own recover path does). 'not-happened': nothing is written; the run re-runs the call when it
 * continues, which is safe. 'unknown': no recover(), it threw, or it answered in a shape it may not.
 * 'moved': the record changed since it was listed — list again. `false`: refused, recover() not asked — the store's
 * process liveness knows the claim's holder is alive (its body is running; heldByALiveProcess).
 *
 * @internal — `gnl pending`'s action on an item it listed.
 */
export async function recoverInDoubt(
  journal: Journal,
  call: InDoubtCall,
  tool: { recover?: (input: unknown, opts: { idempotencyKey: string; toolCallId: string; gnl: GnlToolContext }) => Promise<unknown> } | undefined,
): Promise<'happened' | 'not-happened' | 'unknown' | 'moved' | false> {
  // Not asked while the claim's holder is known alive (AI6): the tool's own answer settles the call as a person's does.
  const place = await placeOf(journal, call);
  if (await heldByALiveProcess(place.view, (await readRecordAt(place.view, place.key)).rec as { status?: string } | undefined)) return false;
  if (typeof tool?.recover !== 'function' || !call.idempotencyKey) return 'unknown';
  let probe: unknown;
  try {
    probe = await tool.recover(call.input, withCallContext(await recordedIdentityOf(journal, call.runId), { idempotencyKey: call.idempotencyKey, toolCallId: call.toolCallId ?? '' }));
  } catch {
    return 'unknown';
  }
  const p = probe as { done?: unknown; output?: unknown } | null | undefined;
  // recover() says the effect did not happen: an answer like a person's "it did not run" — the record stays (the run
  // attempts the call again when it continues), its side records are as its attempt left them (AA1).
  if (p?.done === false) { await sideRecordsAfterNotRun(journal, call); return 'not-happened'; }
  if (p?.done !== true || !('output' in p)) return 'unknown';
  const ok = await overTheSame(journal, call, { status: 'succeeded', output: p.output, ...(call.toolName ? { toolName: call.toolName } : {}), ...(call.toolCallId ? { resolvedToolCallIds: [call.toolCallId], resolvedBy: [{ runId: call.runId, toolCallId: call.toolCallId }] } : {}) } as ToolJournalRecord);
  return ok ? 'happened' : 'moved';
}

/**
 * An operator's declaration that the call's effect happened. Recorded as the call's result, with who
 * declared it and when (`declaredBy`) — the run continues from it as from any result. Over a call that FAILED
 * (its body threw), the failure stays on the success (`priorFailure`): a model step recorded after the failure
 * already received that error, and the run keeps telling it so — the answer changes what runs, never what a
 * recorded step was told. False when the record changed since it was listed, and when the store's process liveness
 * knows the claim's holder is alive (its body is running: AI4, heldByALiveProcess).
 *
 * @internal — `gnl pending`'s action on an item it listed.
 */
export async function declareInDoubtDone(
  journal: Journal,
  call: InDoubtCall,
  declaration: { by: string; note?: string; output?: unknown },
): Promise<boolean> {
  const at = Date.now();
  const output = declaration.output ?? { declaredDone: true, by: declaration.by, ...(declaration.note ? { note: declaration.note } : {}) };
  return overTheSame(journal, call, {
    // The dedup side records (duplicate marker, cross-channel id, semantic record) are written with it, from
    // the plan the attempt's record carries (overTheSame): a later duplicate meets it as a success.
    status: 'succeeded', output, ...(call.toolName ? { toolName: call.toolName } : {}),
    ...(call.toolCallId ? { resolvedToolCallIds: [call.toolCallId], resolvedBy: [{ runId: call.runId, toolCallId: call.toolCallId }] } : {}),
    declaredBy: { by: declaration.by, at, ...(declaration.note ? { note: declaration.note } : {}) },
  } as ToolJournalRecord);
}

/** What `recoverEndedRunCall` did: the store's answer (`endings.recoverEndedCall`), or `unknown` (no verdict: nothing written). */
export type EndedCallRecovery = 'ran' | 'not-run' | 'unknown' | 'no-run' | 'no-call' | 'not-ended' | 'windowed' | 'not-open' | 'no-question' | 'still-running' | 'moved';

/**
 * RECOVER A CALL OF AN ENDED RUN (`gnl calls recover`, IN9; design "recover a call of an ended run"): a call-mode call
 * that was executing or in doubt when its run reached a FINAL ending, whose holder is not alive, so that no pass will
 * come. The verdict is the tool's `recover()` (asked outside any pass: found → "ran" with its output, not found → "did
 * not run", anything else → no verdict, nothing written), or, for a tool without one, the operator's own (`operator`:
 * "ran" recorded as a declaration, "did not run" with who said it). The store writes it as "answer an outcome question
 * of an ended run" does, and refuses: a run with no final ending (`not-ended`), a windowed call (`windowed`), a call
 * not executing or suspended (`not-open`), "did not run" while the holder is alive (`still-running`). The holder's
 * liveness is this process's (`holderIsLive`; a holder nobody can answer for counts as alive), or, where no liveness is
 * established, the store's clock. A journal with no store port is refused (StorePortMissingError).
 */
export async function recoverEndedRunCall(
  journal: Journal,
  call: { scope?: string; runId: string; toolCallId: string },
  how: {
    /** The tool the run's agent (its run row's) declares under the call's name, whose recover() is asked. */
    toolOf?: (c: { agent?: string; toolName: string }) => { recover?: (input: unknown, opts: { idempotencyKey: string; toolCallId: string; gnl: GnlToolContext }) => Promise<unknown> } | undefined;
    operator?: { ran: boolean; by: string; note?: string };
  },
): Promise<EndedCallRecovery> {
  refuseUnknownNames('recoverEndedRunCall', call, RECOVER_ENDED_CALL_NAMES);
  refuseUnknownNames('recoverEndedRunCall', how, RECOVER_ENDED_HOW_NAMES);
  refuseUnknownNames('recoverEndedRunCall: operator', how.operator, RECOVER_OPERATOR_NAMES);
  const view = await viewOf(journal, call.scope);
  const s = await scopeOf(view, 'recoverEndedRunCall');
  const rows = (await s.store.toolCalls.listRunCalls({ ...s.at, runId: call.runId })).filter((r) => r.toolCallId === call.toolCallId);
  if (!rows.length) return 'no-call';
  const own = rows.find((r) => r.source === null && !r.windowPointed);
  if (!own) return 'windowed';
  let verdict: OutcomeVerdict | undefined;
  if (how.operator) {
    const o = how.operator;
    verdict = o.ran
      ? { ran: true, result: { declaredDone: true, by: o.by, ...(o.note ? { note: o.note } : {}) }, declaredBy: { by: o.by, ...(o.note ? { note: o.note } : {}) } }
      : { ran: false, declared: { attempts: own.attempt ?? 1, by: o.by, at: Date.now(), ...(o.note ? { note: o.note } : {}) } };
  } else if (how.toolOf && own.idempotencyKey !== null) {
    const agent = (await s.store.reads.listAllRuns({ ...s.at, runIdPrefix: call.runId })).find((r) => r.runId === call.runId)?.agent;
    const tool = how.toolOf({ ...(agent !== undefined ? { agent } : {}), toolName: own.toolName });
    if (typeof tool?.recover !== 'function') return 'unknown';
    const asked = callsFromModelSteps((await s.store.reads.readRun({ ...s.at, runId: call.runId })).map((e) => ({ kind: e.kind, value: e.value }))).get(call.toolCallId);
    let probe: unknown;
    try {
      probe = await tool.recover(asked?.input, withCallContext(await recordedIdentityOf(view, call.runId), { idempotencyKey: own.idempotencyKey, toolCallId: call.toolCallId }));
    } catch {
      return 'unknown';
    }
    const p = probe as { done?: unknown; output?: unknown } | null | undefined;
    if (p?.done === true && 'output' in p) verdict = { ran: true, result: p.output };
    else if (p?.done === false) verdict = { ran: false, declared: { attempts: own.attempt ?? 1, by: 'recover()', at: Date.now() } };
  }
  if (!verdict) return 'unknown';
  // THE SIDE ROWS of each verdict, from the plan the call's attempt kept on its row (`side_records`), written by the store in
  // the verdict's own transaction, over the claim epoch they were read at (`seenClaimEpoch`: a row that moved is refused).
  // "Ran": THE ONE RULE over the planned rows (a plan with none: nothing to write); no plan at all (a record 0.18 wrote):
  // `side_records_due`, the run plans them. "Did not run": AFTER "DID NOT RUN", THE SIDE ROWS — the run has ended, so the
  // call will not run again: its `dup` and `xid` rows given back, its `sem` row removed (as `declareNotRun` over the row's plan).
  if (verdict.ran) {
    const due = sideRecordsDueOver(own);
    if (due !== true) {
      const by = due?.by ?? { runId: call.runId, toolCallId: call.toolCallId };
      verdict = { ...verdict, sides: due === undefined ? [] : sidesOfPlan(due, { ...by, key: due.by?.key ?? runKeys.tool(call.runId, call.toolCallId) }) };
    }
  } else {
    verdict = { ...verdict, sides: plannedSideKeys(own.sideRecords) };
  }
  return (await s.store.endings.recoverEndedCall({ ...s.at, runId: call.runId, callId: own.callId, verdict, seenClaimEpoch: own.claimEpoch, ...(isLiveOf(journal) ? { isLive: isLiveOf(journal)! } : {}) })).outcome;
}

/** THE HOLDER IS ALIVE by this process's liveness (a holder nobody can answer for counts as alive); undefined: none established. */
function isLiveOf(journal: Journal): ((h: { readonly processId: string | null; readonly holdId: string }) => Promise<boolean>) | undefined {
  if (livenessFor(journal) === undefined) return undefined;
  return async (h) => (await holderIsLive({ ...(h.processId !== null ? { proc: h.processId } : {}), hold: h.holdId }, journal)) !== false;
}

/** What `recoverErasedClaim` did: the store's answer (`endings.recoverErasedClaim`). */
export type ErasedClaimRecovery = ErasedClaimAnswer['outcome'];

export type { ErasedClaimKey } from './store/endings/types.js';

/**
 * RECOVER A CALL OF AN ENDED RUN, AN ERASED CLAIM WITH NO CALL ROW (`gnl calls recover --claim`, ruling NR4): a side row
 * (`dup`, `xid`, `sem`) of a call-mode call whose run was deleted while the call was in flight, kept `erased` with its
 * holder. No call row is left, so the claim is named by its key (kind, scope, tool, digest) and the operator's verdict
 * is written on it as the owner's answer would be (§4.4 READING AN `erased` ROW): "ran" settles it (later callers read
 * "succeeded, output erased"); "did not run" removes it while it holds no success (the next caller runs the effect), and
 * is refused while the holder the row kept is alive (`still-running`). The tool's recover() is not asked here: the
 * call's input and its idempotency key went with the deleted run, and the claim keeps only a keyed digest of them.
 */
export async function recoverErasedClaim(
  journal: Journal,
  claim: { scope?: string; key: ErasedClaimKey },
  operator: { ran: boolean },
): Promise<ErasedClaimRecovery> {
  refuseUnknownNames('recoverErasedClaim', claim, RECOVER_ERASED_CLAIM_NAMES);
  refuseUnknownNames('recoverErasedClaim', operator, RECOVER_ERASED_OPERATOR_NAMES);
  const view = await viewOf(journal, claim.scope);
  const s = await scopeOf(view, 'recoverErasedClaim');
  const isLive = isLiveOf(journal);
  return (await s.store.endings.recoverErasedClaim({ ...s.at, key: claim.key, ran: operator.ran, ...(isLive ? { isLive } : {}) })).outcome;
}

/**
 * WHAT A PERSON IS TOLD BEFORE ANSWERING "IT DID NOT RUN" (AM2), word for word, wherever such an answer is taken —
 * `gnl pending` today, and any later answer surface imports this same text. The answer runs the work again: if it is
 * wrong, the work is done twice. Not knowing is a safe state: an unanswered call waits and is not lost. A surface that
 * takes the answer without a terminal (a flag, a script) requires the confirmation to be stated explicitly, and refuses
 * with this sentence otherwise.
 */
export const DID_NOT_RUN_CONFIRMATION = 'Are you sure? If this work did happen, it will be done a second time. If you do not know, do not answer — the work waits and is not lost.';

/**
 * An operator's declaration that the effect of a call that stopped mid-body did NOT happen — the other
 * answer to the outcome question (`declareInDoubtDone` is the first). Recorded on the call's record, bound
 * to the attempt it was listed with (`declaredNotDone.attempts`): the run, when it continues, runs the call
 * again as a new attempt, and if that attempt dies too it is asked about again. Survives a crash before
 * the run continues (it is the record). False when the record changed since it was listed, and when the
 * store's process liveness knows the claim's holder is alive (its body may still be running: AG1, Q2, heldByALiveProcess).
 *
 * Any form of a call in doubt: its process died in the body, its side-effecting body threw, or a 0.18 gate
 * question sits over such an attempt.
 *
 * @internal — `gnl pending`'s action on an item it listed.
 */
export async function declareInDoubtNotDone(
  journal: Journal,
  call: InDoubtCall,
  declaration: { by: string; note?: string },
): Promise<boolean> {
  if (doubtFormOf(call.record) === undefined) {
    throw new TypeError(`@gnldev/durable: declareInDoubtNotDone answers a call whose outcome is unknown; '${call.key}' is not one (status '${call.record.status}').`);
  }
  const place = await placeOf(journal, call);
  const stored = await callModeRowOf(place);
  if (stored) {
    // A call-mode call's "it did not run" is the store's (`declareNotRun`): the row's mark and its side rows, one transaction.
    const cur = recordOfRow(stored.row);
    if (!listedAs(cur, call)) return false;
    if (await heldByALiveProcess(place.view, cur)) return false;
    const out = await stored.s.store.toolCalls.declareNotRun({
      ...stored.s.at, runId: place.runId, callId: stored.row.callId, seen: seenOf(stored.row), by: declaration.by,
      ...(declaration.note ? { note: declaration.note } : {}), laterStep: (await readLaterSteps(place.view, place.runId))?.(call.toolCallId ?? '') ?? true,
      // The holder was judged just above by the store's process liveness (heldByALiveProcess); the answer is not judged again by age.
      isLive: () => false,
    });
    if (out.outcome !== 'declared') return false;
    return true;
  }
  const window = await windowRowOf(place);
  if (window) {
    // W26: THE ROW's columns as listed plus the answer; the side rows after "did not run" (THE ONE RULE).
    const planned = plannedSideRecordsOf(recordOfWindow(window.row));
    const by = planned?.by ?? { runId: place.runId, toolCallId: call.toolCallId ?? '' };
    return answerWindow(journal, call, place, window, {
      kind: 'not-run', listedRow: window.row, declared: { by: declaration.by, at: Date.now(), ...(declaration.note ? { note: declaration.note } : {}) },
      ...(hasSideRecords(planned) && place.known ? { sides: sideKeysOfPlan(planned), callId: callIdOf(by.runId, by.toolCallId) } : {}),
    });
  }
  if (parseWindowKey(place.key)) return false;
  const ok = await overTheSame(journal, call, {
    ...call.record,
    declaredNotDone: { attempts: call.attempts, by: declaration.by, at: Date.now(), ...(declaration.note ? { note: declaration.note } : {}) },
  } as ToolJournalRecord);
  // NOTHING SAYS "ALREADY SUCCEEDED" ABOUT A CALL THAT DID NOT RUN (Y1, X4, AA1): its side records — whether a torn
  // "it happened" completed them or its attempt left them in flight — are set to what its own attempt left: given back
  // when it will never run again, in flight while its run will attempt it again (the store's `sidesAfterNotRun`).
  if (ok) await sideRecordsAfterNotRun(journal, call);
  return ok;
}

/**
 * The side records of a call answered "it did not run", as its own attempt left them (the store's
 * `sidesAfterNotRun`) — and the run parked on that call woken (every answer on a call wakes it: a spurious
 * wake is harmless, the run re-checks; a missing one leaves it parked). A call-mode call's side rows and the wake are
 * one store transaction (`sidesAfterNotRun` with `wake`); otherwise the wake is that op with no side rows of its own.
 */
async function sideRecordsAfterNotRun(journal: Journal, call: InDoubtCall): Promise<void> {
  const due = sideRecordsDueOver(call.record);
  // Only where the call's record lives (AC4).
  const place = await placeOf(journal, call);
  if (!place.known) return;
  const parts = callKeyParts(place.key);
  const runId = parts?.runId ?? place.runId;
  const wake = parts?.toolCallId ?? call.toolCallId;
  const stored = due !== undefined ? await callModeRowOf(place) : undefined;
  if (stored) {
    // A call-mode call's side rows after "it did not run": the store's one rule, over the plan its row keeps.
    await stored.s.store.toolCalls.sidesAfterNotRun({ ...stored.s.at, runId: place.runId, callId: stored.row.callId, laterStep: (await readLaterSteps(place.view, place.runId))?.(call.toolCallId ?? '') ?? true, ...(wake ? { wake } : {}) });
    return;
  }
  if (!wake) return;
  // No side rows of the store's to write: the wake alone, in a transaction of its own.
  const s = await scopeOf(place.view, 'pendingAnswer');
  await s.store.toolCalls.sidesAfterNotRun({ ...s.at, runId, callId: callIdOf(runId, wake), sides: [], laterStep: true, wake });
}

/** Cancels the run a pending item belongs to (durably: a process executing it stops at its next boundary); a run that
 * had already ended is not rewritten, and the answer says so (`AgentRunCancel`).
 * @internal — `gnl pending`'s action; a host cancels with `cancelAgentRun`.
 */
export async function cancelPendingRun(journal: Journal, item: { scope?: string; runId: string }, reason?: string): Promise<AgentRunCancel> {
  return cancelAgentRun(await viewOf(journal, item.scope), item.runId, reason ? { reason } : {});
}
