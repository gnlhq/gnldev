// Exactly-once prevented the DUPLICATE; this module undoes what DID
// happen when the overall transaction can't complete (charge ✓ → reserve ✓ → ship ✗ → refund+release).
//
// PRINCIPLES (each one a deliberate decision — see the design discussion):
// EXPLICIT trigger only. `compensateRun` is an operator/host DECISION ("this run is abandoned").
// NEVER automatic on failure: a transient failure + resume is GNL's whole point — auto-unwinding
//    would refund a charge that the resume then re-charges.
// CONDEMN FIRST, then unwind. The tombstone is claimed BEFORE any compensation runs; from that
//    moment the run REFUSES to resume (see assertNotCompensated in run.ts) — otherwise a resume of a
//    half-unwound run would replay memoized successes over an already-reverted world.
// Compensations are side effects TOO: each one goes through the same claim → execute → terminal
//    discipline as the original tool call: the compensation group of THE CALL'S ROW (`comp_*`, store
//    `claimCompensation` / `settleCompensation`), 1:1 per EXECUTED call. Re-running compensateRun after a
//    crash/failure continues exactly where it stopped — a refund can never run twice.
// REVERSE order, STOP on failure. Later steps may depend on earlier ones (release the reservation
//    before refunding the charge); on a failed compensation the remaining (earlier) ones are NOT
//    attempted — fix the hook/world and re-run.
// UNCERTAINTY is surfaced, not guessed. A stale 'running'/'failed' record might or might not have
//    hit the provider: `recover` (H9) resolves it against the source of truth when declared;
//    otherwise the entry is reported 'uncertain' for a human. Nothing is compensated on a guess.
// SCOPE BOUND (deliberate): `idempotencyWindow: 'cross-run'` and `'thread'` records live OUTSIDE any
//    run's key space (xrun:* / xthr:*) and are NOT unwound here — a shared-window action belongs to no
//    single run, and reverting it while unwinding ONE run could invalidate OTHER runs that legitimately
//    deduped onto it. Not unwound is not unreported: each such step is in the report as
//    'skipped-shared' (with its key and whether this run executed it) — a refund the unwind did not
//    make must never look like a step that did not exist. Sub-agent (agent:*) nested runs are also not recursed in v1 (documented; v1.1).
// WHAT HAPPENED is read by the one reader of a call's records (call-outcome.ts): the record AND the late
//    reports kept beside it — a call whose effect a late report proves is undone with the reported
//    result, also beside a person's 'denied' (the answer stays; the effect happened anyway).
// A BACKGROUND CALL is its task's call. The parent's record is the launcher's answer ({ status:
//    'started', taskId }), not the effect: unwinding the parent unwinds the TASK's call — condemning the
//    task first (store `condemnTask`), then on the task's call row (its comp group, its idempotency key) —
//    so unwinding the parent, the task, or both is ONE compensation, exactly once, with one key. The
//    continuation that answered the agent is a turn of its own, not recursed (as sub-agents).
// THE STORE (B4 S6): the run's condemnation is `runs.compensated_at` (`condemnRun`), a task's is its
//    launcher's mark and its own `compensated_at` (`condemnTask`), a call's compensation is its row's
//    `comp_*` group. No journal key is read or written for any of them; a journal with no store port is
//    refused (StorePortMissingError). Lock order, per store transaction: runs → the call's row (THE ROW).
import { runRecordKey, runRecordPrefix } from './run-id-grammar.js';
import { runKeys, executedHere, operatorJournal, type OperatorJournal } from './journal.js';
import { readCallOutcome, callRecordKey, type CallEffect } from './call-outcome.js';
import { orgScopeOf, orgPrefix } from './organization.js';
import { upgradeFormat } from './format.js';
import type { Journal, JournalReader, ToolJournalRecord } from './journal.js';
import type { AnyTool } from './types.js';
import { refuseUnknownNames } from '@gnldev/options';
import { COMPENSATE_RUN_NAMES } from './option-names.js';
import { existingRun, withCallContext, recordedIdentityOf, type RunIdentity } from './run-identity.js';
import { recordOfRow, readCallRow, readRecordAt } from './call-row.js';
import { scopeOf } from './store-scope.js';
import { procStampFor } from './process-liveness.js';
import { RunNotFoundError } from './errors.js';
import { randomUUID } from 'node:crypto';

/** The run was unwound (compensateRun condemned it) — it can never be resumed, forked, or allowed to
 *  execute further side effects (see assertNotCompensated call sites + the durable-tool mid-flight gate). */
export class CompensatedRunError extends Error {
  public readonly detail: { runId: string };
  constructor(runId: string) {
    super(
      `@gnldev/durable: run '${runId}' has been COMPENSATED (its side effects were unwound) — it cannot ` +
      'continue: replaying/continuing would treat already-reverted side effects as if they still hold.',
    );
    this.name = 'CompensatedRunError';
    this.detail = { runId };
  }
}

export interface CompensationEntry {
  /** The original journal key suffix (call mode: the toolCallId; args mode: the dedupe key). */
  suffix: string;
  toolCallId?: string;
  toolName?: string;
  status:
    | 'compensated' // the hook ran (this pass) and its result was journaled
    | 'already-compensated' // journaled by an earlier pass — the hook did NOT run again
    | 'would-compensate' // dryRun only: a hook-bearing executed record that WOULD be unwound
    | 'skipped-no-hook' // executed, but the tool declares no `compensate` — nothing the runtime can do
    | 'skipped-not-executed' // uncertainty resolved by `recover`: the side effect never happened
    | 'uncertain' // running/failed record, no (working) `recover` — a human must resolve it
    | 'busy' // another compensator holds this entry's claim right now (stop; re-run later)
    | 'failed' // the hook threw — journaled as comp-failed; re-running retries it
    | 'not-attempted' // an earlier (later-step) compensation failed/busy → stopped before this one
    | 'skipped-shared'; // an effect under a 'thread' / 'cross-run' window — shared, never unwound by one run (see `shared`)
  error?: string;
  /** Set on 'skipped-shared': the shared record this run's step is a shadow of. */
  shared?: SharedEffect;
}

/**
 * A step whose record lives in a SHARED idempotency window ('thread' / 'cross-run'): other runs may have
 * deduplicated onto it, so a single run's unwind does not undo it — it reports it. Undoing it is the
 * operator's call, made outside compensateRun (the tool's own refund path).
 */
export interface SharedEffect {
  /** The authoritative record's journal key (`xthr:<thread>:args-…` / `xrun:args-…`). */
  key: string;
  window: 'thread' | 'cross-run';
  /** True: this run executed it. False: this run answered from another run's execution. Undefined: the
   *  record predates the execution stamp (written before 0.17.2) — who executed it is not recorded. */
  executedHere: boolean | undefined;
}

export interface CompensationReport {
  runId: string;
  dryRun: boolean;
  /** True once the tombstone exists — the run is condemned and refuses resume (never set by dryRun). */
  condemned: boolean;
  /** In UNWIND order (reverse execution order). */
  entries: CompensationEntry[];
}

/** The refund's own key, before the org part (0.18's compensation record key, kept byte for byte: the upgrade carries it). */
const compKey = (runId: string, suffix: string): string => runRecordKey(runId, 'comp', suffix);

/**
 * The `org:<id>:` part of a provider-facing key, or '' when nothing is scoped.
 *
 * The two keys below LEAVE THE PROCESS: one is what recover() probes the provider with, the other is
 * the refund's own idempotency key. durable-tool.ts folds the org into the execution key for exactly
 * this reason, and both of these have to agree with it — the probe because it must present the key
 * the charge actually carried, and the refund because two organizations unwinding the same runId
 * would otherwise hand the provider one key and have the second refund deduped against the first.
 * Journal isolation is a key prefix and does not reach either value.
 */
function orgPart(journal: Journal): string {
  const org = orgScopeOf(journal);
  return org === undefined ? '' : orgPrefix(org);
}

/** True once the run has been condemned by compensateRun (tombstone present). Load-bearing read:
 *  runDurable/streamDurable/forkRun refuse on it, and durable-tool refuses NEW side effects mid-flight
 *  (a still-running worker must not keep producing effects while an operator unwinds the run). */
export async function runCompensated(journal: Journal, runId: string): Promise<boolean> {
  // The run's `compensated_at`, else (a task condemned and never born) its launcher's mark.
  const s = await scopeOf(journal, 'runCompensated');
  return s.store.toolCalls.runCompensated({ ...s.at, runId });
}

/** Throws CompensatedRunError if the run was condemned (used by runDurable/streamDurable/forkRun). */
export async function assertNotCompensated(journal: Journal, runId: string): Promise<void> {
  if (await runCompensated(journal, runId)) throw new CompensatedRunError(runId);
}

/** Args AND toolName for records that never stored them, recovered from the model steps' tool-call
 *  parts (both generate `content` and stream `parts` shapes). Succeeded records of compensate-bearing
 *  tools carry `input` themselves; UNCERTAIN records ('running'/'failed') carry NEITHER input NOR
 *  toolName — this map is the only way to know which tool an uncertain call even belongs to. */
export function callsFromModelSteps(entries: { kind: string; value: unknown }[]): Map<string, { input: unknown; toolName?: string }> {
  const map = new Map<string, { input: unknown; toolName?: string }>();
  for (const e of entries) {
    if (e.kind !== 'model') continue;
    const v = e.value as { content?: unknown[]; parts?: unknown[] } | undefined;
    for (const part of [...(v?.content ?? []), ...(v?.parts ?? [])] as any[]) {
      if (part?.type !== 'tool-call' || !part.toolCallId) continue;
      let input = part.input;
      if (typeof input === 'string') {
        try { input = JSON.parse(input); } catch { /* keep the raw string — better than nothing */ }
      }
      map.set(part.toolCallId, { input, toolName: part.toolName });
    }
  }
  return map;
}

/** For a record written before records carried their key (`ToolJournalRecord.idempotencyKey`): the
 *  key as the call-mode or run-scoped args-mode execution derived it. A record that carries its key is
 *  asked about that key — recover must probe the provider with the SAME key the execution carried. */
function originalIdempotencyKey(journal: Journal, runId: string, suffix: string): string {
  const m = suffix.match(/^args-(.+)-([0-9a-f]{16})$/);
  return `${orgPart(journal)}${m ? `${runId}:${m[1]}:${m[2]}` : `${runId}:${suffix}`}`;
}

/**
 * Unwinds an abandoned run: every EXECUTED side effect (succeeded record) whose tool declares
 * `compensate` is undone in REVERSE order, exactly-once. See the module header for the principles.
 * Re-runnable: continues past 'already-compensated', retries 'comp-failed'. `dryRun` previews the
 * work without condemning or executing anything.
 */
export async function compensateRun(
  runId: string,
  opts: { journal: OperatorJournal; tools?: Record<string, AnyTool>; dryRun?: boolean },
): Promise<CompensationReport> {
  refuseUnknownNames('compensateRun', opts, COMPENSATE_RUN_NAMES);
  const { tools = {}, dryRun = false } = opts;
  const journal = operatorJournal(opts.journal);
  if (typeof journal.readRun !== 'function') {
    throw new Error('@gnldev/durable compensateRun: the journal does not support readRun — cannot enumerate the run');
  }
  // An unwind continues a run; it does not begin one. Absent, nothing is written (run-identity.ts).
  await existingRun(journal, runId);

  // Worklist: EXECUTED-or-uncertain calls, in REVERSE journal (≈ execution) order. `owner`: the run
  // whose keys the call's unwind lives under — this run's, or a background call's task's.
  const prefix = runRecordPrefix(runId, 'tool');
  // `callId`: the row whose compensation group the unwind claims (undefined for a shared step, which is never claimed).
  const work: { suffix: string; owner: string; callId?: string; record: ToolJournalRecord | undefined; effect: Exclude<CallEffect, { state: 'none' }>; shared?: SharedEffect }[] = [];
  const sharedSeen = new Set<string>();
  // A call-mode call's record is its row in the store (call-row.ts), in the order the run took its calls; a windowed call's, its journal entry.
  const s = await scopeOf(journal, 'compensateRun');
  // CONDEMN FIRST (never in dryRun), BEFORE the run's calls are listed: from this moment the run refuses resume, and
  // no task of it is born any more (the task's admission reads `compensated_at` under the lock this takes), so every
  // task born before is on a launcher row the listing below finds and condemns. `runs.compensated_at` first wins (a
  // re-run keeps the original). A run gone since `existingRun` is not unwound.
  if (!dryRun && (await s.store.toolCalls.condemnRun({ ...s.at, runId })) === 'no-run') {
    throw new RunNotFoundError(runId, { orgScoped: orgScopeOf(journal) !== undefined });
  }
  const entries = await journal.readRun(runId);
  const callsMap = callsFromModelSteps(entries);
  // A windowed call's own row (its mirror, `source` the window it copies) reads as today's mirror record (`mirrorOf`, `ranBy`).
  const rows = (await s.store.toolCalls.listRunCalls({ ...s.at, runId })).sort((a, b) => (a.ord ?? 0) - (b.ord ?? 0));
  const stored: Array<{ kind: 'tool'; key: string; value: unknown; fromStore: true }> = [];
  // Each of the run's entry keys → its row's `call_id` (an upgraded args row under today's key, as the run's entries name it).
  const callIdOfKey = new Map<string, string>();
  for (const r of rows) {
    callIdOfKey.set(r.source === null && r.dedupe === 'args' && r.argsHash !== null ? `${runId}:tool:args-${r.toolName}-${r.argsHash}` : runKeys.tool(runId, r.toolCallId), r.callId);
  }
  for (const r of rows) {
    // An upgraded 0.18 args-mode row (PL93a, `tool_call_id` = `args-<sha(tool)>-<hash>`, no window) is already among the
    // run's entries under today's key `<run>:tool:args-<tool>-<hash>` (store/steps/rules.ts `toolEntryKey`): read there
    // once, its refund keyed by today's suffix, never a second call under its internal id.
    if (r.source === null && r.dedupe === 'args' && r.argsHash !== null) continue;
    const key = runKeys.tool(runId, r.toolCallId);
    if (r.source === null) {
      const value = recordOfRow(r);
      if (value) stored.push({ kind: 'tool', key, value, fromStore: true });
      continue;
    }
    const value = (await readRecordAt(journal, key)).rec;
    if (value) stored.push({ kind: 'tool', key, value, fromStore: true });
  }
  // A call the store holds is read from its row once (a view's entries may carry the same call without its window).
  const onStore = new Set(stored.map((x) => x.key));
  for (const e of [...entries.filter((x) => !(x.kind === 'tool' && onStore.has(x.key))).map((x) => ({ ...x, fromStore: false })), ...stored]) {
    if (e.kind !== 'tool' || !e.key.startsWith(prefix)) continue;
    const record = upgradeFormat(e.value as any, e.key) as ToolJournalRecord | undefined;
    if (!record) continue;
    const suffix = e.key.slice(prefix.length);
    // A SHADOW of a record whose authoritative key is not run-scoped (the `cross-run` window). The
    // action is SHARED — other runs may depend on it — so it is deliberately outside a single run's
    // unwind, which is why its real record lives outside the run's key space at all. The shadow only
    // gives the run a history and the operator something to approve; unwinding it here would refund a
    // charge another run is still relying on. See ToolJournalRecord.mirrorOf.
    // A request-window record is the exception (journal.ts ranBy): the request's runs dedup against it,
    // but the action belongs to the run that executed it, and that run's unwind is its unwind — the
    // sub-agent that booked is the one whose rollback cancels. Every other run's mirror stays skipped.
    //
    // A thread / cross-run SHADOW is not unwound either — and not silently dropped (d25: a saga's
    // deposit, under the 'thread'/'cross-run' window the docs recommend for money, vanished from the
    // report while the deposit stayed held). It is REPORTED as 'skipped-shared', once per shared
    // record, read from the authoritative record (the shadow is best-effort), so the operator who
    // condemned the run sees the money step this unwind did not undo and whether this run executed it.
    const window = record.mirrorOf !== undefined ? runKeys.toolWindowOf(record.mirrorOf) : undefined;
    if (window === 'thread' || window === 'cross-run') {
      const sharedKey = record.mirrorOf!;
      if (sharedSeen.has(sharedKey)) continue;
      sharedSeen.add(sharedKey);
      const outcome = await readCallOutcome(journal, sharedKey);
      if (outcome.effect.state === 'none') continue; // nothing happened under it — nothing to account for
      const by = outcome.record?.ranBy;
      work.push({ suffix, owner: runId, record: outcome.record, effect: outcome.effect, shared: { key: sharedKey, window, executedHere: by === undefined ? undefined : by.runId === runId } });
      continue;
    }
    if (record.mirrorOf !== undefined && !executedHere(record, runId, suffix)) continue;
    // A background call: its task's call (the head of this file), read only once the task is condemned
    // — a task that had not reached its call yet never will, so "no record" stays true. The condemnation
    // is the store's one transaction (launcher's run → THE LAUNCHER'S ROW → the task's run): a task
    // admitted before it is condemned with it; one admitted after is refused at its admission.
    const call = await callRecordKey(journal, runId, suffix);
    if (call.taskRunId !== undefined && call.launcherCallId !== undefined && !dryRun) {
      await s.store.toolCalls.condemnTask({ ...s.at, runId, callId: call.launcherCallId });
    }
    // An entry the run's steps list under a key that names no row by its provider id (an upgraded args row): its record
    // as listed, and its row's late reports by `call_id`.
    const listedOnly = call.taskRunId === undefined && !e.fromStore;
    const outcome = await readCallOutcome(journal, call.key, listedOnly ? { record, ...(callIdOfKey.has(e.key) ? { callId: callIdOfKey.get(e.key)! } : {}) } : undefined);
    // Nothing EXECUTED (an answer with no late report, a question, a task that never ran its call) →
    // nothing to unwind, not even reported.
    if (outcome.effect.state === 'none') continue;
    const callId = call.taskRunId === undefined ? callIdOfKey.get(e.key) : (await readCallRow(s, call.runId, suffix))?.callId;
    work.push({ suffix, owner: call.runId, ...(callId !== undefined ? { callId } : {}), record: outcome.record, effect: outcome.effect });
  }
  work.reverse();

  // The process that holds a compensation claim (its row's `comp_holder_process_id`): this process's liveness id.
  const processId = procStampFor(journal).proc ?? `unwind-${randomUUID()}`;

  // A hook runs for the RUN'S OWNER — who the work was done for — read once per run that owns a call (this
  // run, or a background call's task), never the operator who started the unwind (run-identity.ts).
  const identities = new Map<string, Promise<RunIdentity>>();
  const identityOfRun = (owner: string): Promise<RunIdentity> => {
    let got = identities.get(owner);
    if (!got) identities.set(owner, (got = recordedIdentityOf(journal, owner)));
    return got;
  };
  const report: CompensationReport = { runId, dryRun, condemned: !dryRun, entries: [] };
  let stopped = false;
  for (const { suffix, owner, callId, record, effect, shared } of work) {
    // A shared step is named by THIS run's call (its shadow's key); the shared record's own
    // resolvedToolCallIds name whichever run executed it.
    const toolCallId = shared !== undefined ? suffix
      : record?.status === 'succeeded' && record.resolvedToolCallIds?.length ? record.resolvedToolCallIds[0]
      : suffix;
    const toolName = (record as { toolName?: string } | undefined)?.toolName
      ?? callsMap.get(toolCallId)?.toolName // uncertain records store no toolName — the model step knows
      ?? (suffix.match(/^args-(.+)-[0-9a-f]{16}$/)?.[1]);
    const base: Omit<CompensationEntry, 'status'> = { suffix, toolCallId, toolName };
    // Accounted for, never unwound by one run (the module header's SCOPE BOUND). Reported even past a
    // stop: nothing is attempted for it, so what it says does not depend on the steps before it.
    if (shared !== undefined) {
      report.entries.push({ ...base, status: 'skipped-shared', shared });
      continue;
    }
    if (stopped) {
      report.entries.push({ ...base, status: 'not-attempted' });
      continue;
    }
    const tool = toolName ? tools[toolName] : undefined;

    // THE KEY OF THE OPERATION THIS ENTRY UNDOES: the one its call carried (`record.idempotencyKey`, or for a
    // record from before records carried it, derived as the execution derived it). Asked of the provider
    // below (recover) and handed to compensate as `callIdempotencyKey` — one value, read once, so the two
    // cannot disagree. `opts.idempotencyKey` of compensate stays the REFUND's own key.
    const callIdempotencyKey = record?.idempotencyKey ?? originalIdempotencyKey(journal, owner, suffix);
    // 1) Resolve what actually HAPPENED for uncertain records — against the provider, never a guess.
    let output: unknown;
    if (effect.state === 'happened') {
      output = effect.output;
    } else {
      if (typeof tool?.recover !== 'function') {
        report.entries.push({ ...base, status: 'uncertain' });
        continue;
      }
      try {
        const args = (record as any)?.input ?? callsMap.get(toolCallId)?.input;
        const probe = await tool.recover(args, withCallContext(await identityOfRun(owner), { idempotencyKey: callIdempotencyKey, toolCallId }));
        if (!probe.done) {
          report.entries.push({ ...base, status: 'skipped-not-executed' });
          continue;
        }
        output = probe.output;
      } catch (e) {
        report.entries.push({ ...base, status: 'uncertain', error: String((e as Error)?.message ?? e) });
        continue;
      }
    }

    if (typeof tool?.compensate !== 'function') {
      report.entries.push({ ...base, status: 'skipped-no-hook' });
      continue;
    }

    // 2) Exactly-once compensation: terminal check → claim → execute → terminal write, on THE CALL'S ROW.
    // The terminal check comes BEFORE the dryRun branch on purpose (honesty fix): a dryRun on a
    // PARTIALLY-unwound run must report the already-done entries as 'already-compensated', not
    // pretend it 'would-compensate' work that has already happened.
    if (callId === undefined) {
      // Every executed call of the run has its row (call-row.ts); one without is not unwound on a guess.
      throw new Error(`@gnldev/durable compensateRun: run '${owner}' has no call row for '${suffix}' — cannot record its compensation`);
    }
    const seen = await s.store.toolCalls.readCompensation({ ...s.at, callId });
    if (seen?.state === 'compensated') {
      report.entries.push({ ...base, status: 'already-compensated' });
      continue;
    }
    if (dryRun) {
      report.entries.push({ ...base, status: 'would-compensate' });
      continue;
    }
    // THE CLAIM (first wins) or THE RE-CLAIM of a failed / stale claim, conditional on the row as read: of two
    // unwinders, one claims and the other is `busy` (store transaction: the row's run shared → THE ROW).
    // Without the org part, two organizations unwinding the same runId would hand the provider one key and
    // the second refund would be deduped against the first (see orgPart). A key the row already holds is kept.
    const c = await s.store.toolCalls.claimCompensation({ ...s.at, runId: owner, callId, processId, providerKey: `${orgPart(journal)}${compKey(owner, suffix)}` });
    if (c.outcome === 'already-compensated') {
      report.entries.push({ ...base, status: 'already-compensated' });
      continue;
    }
    if (c.outcome === 'busy') {
      // A live compensator owns this entry — proceeding to EARLIER steps would break the reverse
      // ordering invariant, so stop here; a later re-run picks up whatever remains.
      report.entries.push({ ...base, status: 'busy' });
      stopped = true;
      continue;
    }
    if (c.outcome !== 'claimed') {
      throw new Error(`@gnldev/durable compensateRun: the call row of '${suffix}' in run '${owner}' is gone — cannot record its compensation`);
    }
    try {
      const args = (record as any)?.input ?? callsMap.get(toolCallId)?.input;
      const result = await tool.compensate(args, output, withCallContext(await identityOfRun(owner), {
        // Stable downstream key — the refund is exactly-once at the provider too, PER ORGANIZATION: the key
        // the claim holds on the row, the same for every retry.
        idempotencyKey: c.providerKey,
        // The operation's own key (the one execute and recover were given): where a tool matches its own row.
        callIdempotencyKey,
        toolCallId, runId: owner,
      }));
      // A refund that happened is a fact: written whatever claim wrote it.
      await s.store.toolCalls.settleCompensation({ ...s.at, runId: owner, callId, claimEpoch: c.claimEpoch, outcome: { result } });
      report.entries.push({ ...base, status: 'compensated' });
    } catch (e) {
      // A failure is written only over this claim (a newer claim's state is not overwritten).
      await s.store.toolCalls.settleCompensation({ ...s.at, runId: owner, callId, claimEpoch: c.claimEpoch, outcome: { error: String((e as Error)?.message ?? e), attempts: c.nextAttempts } });
      report.entries.push({ ...base, status: 'failed', error: String((e as Error)?.message ?? e) });
      stopped = true; // earlier steps may depend on this one — do not unwind past a failure
    }
  }
  return report;
}
