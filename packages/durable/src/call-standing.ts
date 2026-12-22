// THE CALL'S OWN RECORD IS THE TRUTH; A DUPLICATE SIDE RECORD IS AN INDEX THAT NAMES ITS CALL (K-1 X4, AC2).
//
// A success writes side records beside the call's record — the duplicate marker (run / thread window), the
// cross-channel id, the semantic record — so a later duplicate check finds the same work. They are written FIRST and
// the call's record LAST (the store writes them in the call's own transaction), so a writer killed between the two leaves side records
// that say "completed" over a call whose record does not. Read on their own they told a duplicate "already succeeded"
// for a call still listed in doubt, or for one a person then answered "it did not run" (measured: a racing pair of
// opposite answers left a false success that nobody could answer). So EVERY side record that names a call — completed
// or in flight — is read through the record of the call it names, whatever that record's status:
//   - 'succeeded'  the call succeeded: the side record speaks, as after a normal success — the ONLY standing that lets
//                  anything say "already succeeded". One still in flight there (a writer killed between a 0.18
//                  success and its side records) is completed by its reader, best effort;
//   - 'open'       its outcome is still unknown (a dead attempt, a side-effecting body that threw, unanswered), or it
//                  was answered "it did not run" and its run will attempt it again (Y1), or the record is in any state
//                  this rule does not name (a question, a denial, a nudge): met as an attempt that has not finished
//                  and may have run — never as a success;
//   - 'live'       an attempt is in its body now (a live claim): met as a concurrent attempt;
//   - 'not-run'    it did not run and never will again (answered "it did not run", or a plain failure, and its run
//                  ended or a later recorded step consumed the failure; a claim given back before its body): the side
//                  record is stale — ignored and given back, whenever the run ended;
//   - 'unknown'    NO record (retention purged it): the side record speaks as before. Only an absent record is unknown.
//
// A RECORD SPEAKS FOR A SIDE RECORD ONLY IF IT IS THE SAME WORK (AG3). A side record names its call by its key (or its
// run and call id), and that name is not unique in time: a run id used again after retention swept its records mints
// the same call ids, and the record under the old name is then another call's — other arguments, maybe another tool.
// Read through it, a stale marker of work that never ran was told "already succeeded" by another work's success
// (measured: under 'skip' the work was never done). So the record is read for the side record only when it is the
// same work — the same tool, and the same arguments digest (the side record's key, as the call's own plan names it,
// else the record's `argsHash`); a record of other work is treated as ABSENT, and the side record speaks as it does
// with no record. A record that carries neither (written before plans and digests) cannot be told apart and is read.
import { runKeys, type Journal, type JournalReader, type ToolJournalRecord } from './journal.js';
import { readRecordAt, windowPointerOf } from './call-row.js';
import { claimIsLive, journalNow } from './liveness.js';
import { readRunOutcome } from './outcome.js';
import { doubtFormOf, answeredNotDone, readLaterSteps, plannedSideRecordsOf } from './durable-tool.js';
import { isUnstartedRelease } from './attempt.js';
import { xidKey } from './xid.js';
import { semKey } from './semantic-dup.js';

export type CallStanding = 'succeeded' | 'open' | 'live' | 'not-run' | 'unknown';

/** The call a side record names: its record's key when the record kept it, else the run and call it names. */
export interface CallRef { key?: string; runId?: string; toolCallId?: string; work?: SideWork }

/**
 * The work a side record stands for (AG3): which family it is, the key it is stored under in the reader's view, and the
 * tool and arguments digest it carries itself (a duplicate marker carries both in its key only; a cross-channel id its
 * tool; a semantic record both).
 */
export interface SideWork { kind: 'dup' | 'xid' | 'sem'; key: string; toolName?: string; argsHash?: string }

/** Whether `rec` is the record of the work `work` stands for (see the head of this file). */
function sameWork(rec: ToolJournalRecord, work: SideWork): boolean {
  const r = rec as { toolName?: unknown; argsHash?: unknown };
  if (work.toolName !== undefined && typeof r.toolName === 'string' && r.toolName !== work.toolName) return false;
  // The call's own plan names the side record of each family its success writes (durable-tool PlannedSideRecords).
  const plan = plannedSideRecordsOf(rec);
  const planned = work.kind === 'dup' ? plan?.dupKey
    : work.kind === 'xid' ? (plan?.xid ? xidKey(plan.xid.resourceId, plan.xid.toolName, plan.xid.identity) : undefined)
    : (plan?.sem ? semKey(plan.sem.threadId, plan.sem.toolName, plan.sem.argsHash) : undefined);
  if (planned !== undefined) return planned === work.key;
  if (typeof r.argsHash !== 'string') return true;
  if (work.argsHash !== undefined) return r.argsHash === work.argsHash;
  // A duplicate marker's digest is its key's last part (`…dup-<tool>-<argsHash>`, durable-tool dupMarkerKey).
  if (work.kind === 'dup' && typeof r.toolName === 'string') return work.key.endsWith(`dup-${r.toolName}-${r.argsHash}`);
  return true;
}

/** A claim written before claims carried their own TTL is judged by this (as pending-work does). */
const FALLBACK_CLAIM_TTL_MS = 30_000;

/** The record of the call `ref` names, where it is authoritative: its key, else the run's own record (or what its mirror or window pointer names). */
async function callRecordOf(journal: Journal, ref: CallRef): Promise<{ key: string; rec: ToolJournalRecord } | undefined> {
  // A call-mode call's record is its row in the store, a window's its window row (call-row.ts readRecordAt).
  const read = async (key: string) => {
    const rec = (await readRecordAt(journal, key)).rec;
    return rec === undefined ? undefined : { key, rec };
  };
  if (ref.key) return read(ref.key);
  if (!ref.runId || !ref.toolCallId) return undefined;
  const own = await read(runKeys.tool(ref.runId, ref.toolCallId));
  const mirrorOf = (own?.rec as { mirrorOf?: unknown } | undefined)?.mirrorOf;
  if (typeof mirrorOf === 'string') return read(mirrorOf);
  if (own && !isUnstartedRelease(own.rec)) return own;
  // A call under a window that holds no record of its own yet (or only its own claim given back): the window its row
  // points at (B4 S4); else the given-back claim itself — it did not run (not-run), never "no record".
  const pointed = await windowPointerOf(journal, ref.runId, ref.toolCallId);
  return pointed === undefined ? own : read(pointed);
}

/**
 * Where the record of the call `ref` names is kept (its key), found exactly as `readCallStanding` finds it; none when no record.
 * `works`: the work the caller knows the call stands for, in each form it can be stored under. A record that is none of them is
 * other work under the same name (AG3) and treated as ABSENT: no key (K12-39 O1 — a question pinned another work's record).
 */
export async function callRecordKeyOf(journal: Journal, ref: CallRef, works?: readonly SideWork[]): Promise<string | undefined> {
  const found = await callRecordOf(journal, ref);
  // No record, and a record of other work under that name (below), read the same: no key.
  if (!found) return undefined;
  const all = [...(ref.work ? [ref.work] : []), ...(works ?? [])];
  return all.length === 0 || all.some((w) => sameWork(found.rec, w)) ? found.key : undefined;
}

/**
 * Whether a call answered "it did not run" will be attempted again: its run has not ended, and no later recorded
 * model step consumed its failure (R31, T1). A store that cannot read a run's steps is read as "it may": the side
 * record then stays, and the duplicate is asked — the safe direction.
 */
export async function willRunAgain(journal: Journal, runId: string | undefined, toolCallId: string | undefined): Promise<boolean> {
  if (!runId) return true;
  const outcome = await readRunOutcome(journal, runId);
  if (outcome?.status === 'completed' || outcome?.status === 'failed' || outcome?.status === 'canceled') return false;
  if (!toolCallId || typeof (journal as unknown as Partial<JournalReader>).readRun !== 'function') return true;
  const consumed = await readLaterSteps(journal, runId);
  return consumed === undefined ? true : !consumed(toolCallId);
}

/** What reading a side record's call found: its standing, and the record it was read from (absent for 'unknown'). */
export interface CallReading {
  standing: CallStanding;
  /** The key the call's record lives under, and the record as read. */
  key?: string;
  rec?: ToolJournalRecord;
  /** The call was answered "it did not run" for the attempt its record holds (a person's, or recover()'s at the throw). */
  answeredNotRun?: boolean;
}

/**
 * The readings one invocation of a call already made, by side-record key, with the side record's value they were made
 * for (AG5). The duplicate gate reads the marker through its call's record, and the claim's arbitration a few writes
 * later reads the same marker again: when the marker is still the value the gate read, its call's record is not read a
 * second time. A marker that moved is read afresh. Safe by the arbitration's own compare-and-set over the marker: a
 * reading a moment old can only choose the refusing side (a call it read open that has just settled), never let a body
 * run that a fresh reading would stop.
 */
export type SideReadings = Map<string, { raw: string; reading: CallReading }>;

/** The same claim as read before (durable-tool `notLiveAsItStands`): the same status, start, attempt count and hold. */
function sameClaim(a: { key: string; rec: ToolJournalRecord } | undefined, b: { key: string; rec: ToolJournalRecord }): boolean {
  const x = a?.rec as { status?: unknown; startedAt?: unknown; attempts?: unknown; hold?: unknown } | undefined;
  const y = b.rec as { status?: unknown; startedAt?: unknown; attempts?: unknown; hold?: unknown };
  return x !== undefined && a!.key === b.key && x.status === y.status && x.startedAt === y.startedAt && x.attempts === y.attempts && x.hold === y.hold;
}

/** How the call a side record names stands, read from its own record (see the head of this file). */
export async function readCallStanding(journal: Journal, ref: CallRef): Promise<CallReading> {
  let found = await callRecordOf(journal, ref);
  for (;;) {
    // No record, or a record of other work under the same name (AG3): read as absent.
    if (!found || (ref.work !== undefined && !sameWork(found.rec, ref.work))) return { standing: 'unknown' };
    const { key, rec } = found;
    const at = (standing: CallStanding, answeredNotRun?: boolean): CallReading => ({ standing, key, rec, ...(answeredNotRun ? { answeredNotRun } : {}) });
    if (rec.status === 'succeeded') return at('succeeded');
    // A claim given back before its body started (Attempt.giveBack): nothing ran, and the call is free.
    if (isUnstartedRelease(rec)) return at('not-run');
    const runId = ref.runId ?? runOfKey(key);
    const toolCallId = ref.toolCallId;
    if (rec.status === 'running') {
      // The store's clock only if the holder's process cannot answer (AG5: one read fewer where a liveness answers).
      if (await claimIsLive(rec, () => journalNow(journal), FALLBACK_CLAIM_TTL_MS, journal)) return at('live');
      // A "NOT LIVE" VERDICT IS OF THE RECORD AS IT STANDS (durable-tool `notLiveAsItStands`): the claim was judged on a
      // copy read before an await, and its attempt may have ended meanwhile — an attempt this process ended reads dead
      // (liveness.ts `endedHere`) once its outcome is written. Read on that copy, a finished twin's call stood 'open' and a
      // duplicate asked whether work that had succeeded ran. So the record is read again: another record (an answer, a
      // new claim) is judged again; only the same claim, still not live, stands as below. A read, nothing written.
      const again = await callRecordOf(journal, ref);
      if (!sameClaim(again, found)) { found = again; continue; }
    }
    const doubt = doubtFormOf(rec) !== undefined;
    // Answered "it did not run" for its attempt (whatever the form: a dead claim, a throw, a 0.18 question over one), or a
    // failure that says it did not run: the work is that run's while it will attempt it again, stale once it never will (Y1).
    const answered = doubt && answeredNotDone(rec);
    if (answered || (rec.status === 'failed' && !doubt)) return at((await willRunAgain(journal, runId, toolCallId)) ? 'open' : 'not-run', answered);
    // Unanswered doubt, or any state this rule does not name: not finished, may have run — never a success, never unknown.
    return at('open');
  }
}

/** How the call a side record names stands, read from its own record (see the head of this file). */
export async function standingOfCall(journal: Journal, ref: CallRef): Promise<CallStanding> {
  return (await readCallStanding(journal, ref)).standing;
}

/** The run a call's record key belongs to (`<runId>:tool:<id>`), for a side record that named only the key. */
function runOfKey(key: string): string | undefined {
  const i = key.lastIndexOf(':tool:');
  return i > 0 ? key.slice(0, i) : undefined;
}
