// The side and mark rows of a CALL-MODE call (plan A4, "A4a2"; design §4.4 `call_claims` THE SIDE AND MARK ROWS' PLAIN
// VALUES, THE GIVE-BACK OF A `dup` OR `xid` ROW WRITES A NEW VALUE, the `erased` rules; §8 "the duplicate guard's one-time
// nudge", "a success lands on a side record", "the semantic record of a call", "answer", "resume a suspended call").
//
// Every side row written here is a CALL-MODE call's: `windowed_call = false` (bound from the writing call's mode), so
// the `erased` rules (DELETION, READING AN `erased` ROW, PG2, PG3) reach it. A completion that becomes a row names the
// completing call's own mode, told by its stored call key (§4.4 WHETHER ITS CALL IS WINDOWED). THE WINDOW'S ROW
// (`kind = 'idem'`) and a windowed call's side rows are A4b's.
//
// The run id and the call key of a row's call, of a completion beside it and of a displaced holder are PLAIN VALUES of
// the row, in `record_rest` (today's `firstRunId`, `callKey`, `completedBy`, `priorHolder`), never read from a
// `tool_calls` row.
import type { ExactTime } from '../time.js';
import type { Scoped } from '../owners/types.js';
import type { CallRow, Holder, SeenRow } from './types.js';
import type { WindowKey } from './window-types.js';

/** The side kinds of a call (§4.4): the duplicate marker, the cross-channel id, the semantic record. */
export type SideKind = 'dup' | 'xid' | 'sem';
/** The mark kinds: a declined repeat, the duplicate guard's and the taint gate's one-time nudge. */
export type MarkKind = 'declined' | 'dup_nudge' | 'taint_nudge';
export type ScopeKind = 'request' | 'run' | 'thread' | 'subject' | 'org';

/** A side row's place: its kind, scope, tool and TODAY'S DIGEST `d` (16 hex characters); the key is HMAC(claim key, d). */
export interface SideKey {
  readonly kind: SideKind;
  readonly scopeKind: ScopeKind;
  readonly scopeId: string;
  readonly toolName: string;
  /** Today's 16-hex digest of the claim (`argsHash`, the custom key's, the cross-channel identity's). */
  readonly digest: string;
}

/** A call as a side row names it in its plain values (today `{ runId?, toolCallId, key? }`). */
export interface CallRef { readonly runId?: string; readonly toolCallId: string; readonly key?: string }

/** The plain values of a side row (`record_rest`, PL124a). */
export interface SideRest {
  /** `dup`, `sem`: today's `firstToolCallId`, `firstRunId` (`sem`: the column `run_id`), `callKey`. */
  readonly firstToolCallId?: string;
  readonly firstRunId?: string;
  readonly callKey?: string;
  /** `xid`: today's `first` (its `at` and `channel` are columns). */
  readonly first?: { readonly runId: string; readonly toolCallId: string; readonly callKey?: string };
  /** `sem`: the argument digest of the record. */
  readonly argsHash?: string;
  /** The completion beside a live holder, its plain values (`completed_by_*` hold the rest). */
  readonly completedBy?: CallRef;
  /** The holder a success displaced, its plain values (`prior_holder_*` hold the rest). */
  readonly priorHolder?: CallRef;
  /** A mark's call. */
  readonly toolCallId?: string;
}

export type SideState = 'in_flight' | 'provisional' | 'succeeded' | 'released' | 'erased';

/** A side row as the store holds it. */
export interface SideRow {
  readonly kind: SideKind;
  readonly scopeKind: ScopeKind;
  readonly scopeId: string;
  readonly toolName: string;
  readonly state: SideState;
  readonly holderCallId: string | null;
  readonly holderClaimEpoch: number | null;
  readonly holderProcessId: string | null;
  readonly holderHoldId: string | null;
  readonly claimTtlMs: number | null;
  readonly renewedAt: ExactTime | null;
  readonly at: ExactTime;
  readonly settledAt: ExactTime | null;
  readonly committed: boolean;
  readonly nudged: boolean;
  readonly windowedCall: boolean | null;
  readonly completedBy: { readonly callId: string; readonly at: ExactTime | null; readonly nonce: string | null; readonly amounts: unknown; readonly channel: string | null } | null;
  readonly priorHolder: { readonly callId: string; readonly at: ExactTime | null } | null;
  readonly ownerKind: string | null;
  readonly subjectId: string | null;
  readonly threadId: string | null;
  readonly runId: string | null;
  readonly channel: string | null;
  readonly identity: unknown;
  readonly amounts: unknown;
  readonly discriminators: unknown;
  readonly canonical: string | null;
  readonly embedding: unknown;
  readonly embedModelId: string | null;
  readonly templateVersion: string | null;
  readonly rest: SideRest | undefined;
  /** The row's version (§4.4 `rev`): every write from outside the holder is conditioned on the value it read. */
  readonly rev: bigint;
  /** THE HOLDER IS ALIVE by the store's clock: an `in_flight` row renewed within its own time limit. */
  readonly liveByAge: boolean;
}

/** A mark row as the store holds it. */
export interface MarkRow { readonly holderCallId: string | null; readonly at: ExactTime; readonly toolCallId: string | null }

/** The cross-channel id's business values (`xid` rows: `identity`, `amounts`, `channel`). */
export interface XidValues { readonly identity: unknown; readonly amounts: unknown; readonly channel?: string }

/** A semantic draft (today's `SemDraft`): the sentence embedded and the fields extracted. */
export interface SemDraftValues {
  readonly argsHash: string;
  readonly canonical: string;
  /** Today's `vecB64`; absent when the embedder failed. */
  readonly embedding?: string;
  readonly embedModelId: string;
  readonly templateVersion: string;
  readonly identity: unknown;
  readonly amounts: unknown;
  readonly discriminators: unknown;
}

/** A side row the call holds, with the row it took over from a prior holder an approval stood for (K12-39), restored at a give-back. */
export interface HeldSide extends SideKey { readonly prior?: SideRow }

/** A side row of the call's success (THE ONE RULE): the call's own plain values, and the kind's values. */
export interface SuccessSide extends HeldSide {
  /** The succeeding call's own run, provider id and record key (today's `SuccessBy`). */
  readonly ref: CallRef & { readonly runId: string };
  readonly xid?: XidValues;
  readonly sem?: SemDraftValues & { readonly threadId: string };
}

/** What a side row of the call became at an ending. */
export type SideOutcome = 'succeeded' | 'beside' | 'kept' | 'given-back' | 'completion' | 'prior' | 'not-held';

/** "claim a side row in flight" (today `Attempt.claimDup`, `Attempt.claimXid`, and the approval's takeovers). */
export interface ClaimSideInput extends Scoped {
  readonly runId: string;
  readonly holder: Holder;
  readonly processId?: string;
  readonly claimTtlMs: number;
  readonly side: SideKey & { readonly kind: 'dup' | 'xid' };
  /** The call's provider id (its plain values name it). */
  readonly toolCallId: string;
  readonly threadId?: string;
  readonly xid?: XidValues;
  /** A REPLACE over the row as read (a takeable one: released, past its window, its own entry, a stale one of this call). */
  readonly over?: { readonly rev: bigint };
  /** An approval's takeover (K12-39): the completion beside the row read goes over with it. */
  readonly takeOver?: boolean;
  /** The claiming call runs under a window key (`windowed_call`, PL128d): a window's side row, never `erased`. */
  readonly windowed?: boolean;
  /**
   * The window THE ROW the claiming call holds (a windowed call: `windowed` is implied). Its ownership is read there, not
   * on its mirror (whose state is THE ROW's record, not the pass's): `state = 'running'`, `holder_hold_id` = the
   * holder's hold, `declared_not_done IS NULL` (a person's "it did not run" ends the attempt's ownership, W26).
   */
  readonly window?: WindowKey;
}
export type ClaimSideAnswer =
  | { readonly outcome: 'claimed' }
  | { readonly outcome: 'busy'; readonly row: SideRow }
  | { readonly outcome: 'lost' | 'no-run' };

/** A give-back of side rows the call holds (today `releaseHeldDup`, `releaseXid`). */
export interface ReleaseSidesInput extends Scoped {
  readonly runId: string;
  readonly holder: Holder;
  readonly sides: readonly HeldSide[];
}

/** "answer"'s accepted "did not run" (§8 "answer", ruling NR2; today `declareInDoubtNotDone`). */
export interface DeclareNotRunInput extends Scoped {
  readonly runId: string;
  readonly callId: string;
  /** The call's row as it was listed: the answer lands only over it. */
  readonly seen: SeenRow;
  readonly by: string;
  readonly note?: string;
  /**
   * The call's side rows (from the plan its attempt kept), as the engine knows them. ABSENT (`gnl pending`, which lists
   * the row and knows no plan): the plan the row keeps (`side_records`, read under the row's lock; `plannedSideKeys`).
   */
  readonly sides?: readonly SideKey[];
  /** A model step of the run was recorded after the step that issued the call (today `willRunAgain` over `readLaterSteps`). */
  readonly laterStep: boolean;
  /** THE HOLDER IS ALIVE (the store's process liveness); default the store's clock. */
  readonly isLive?: (row: CallRow) => boolean | Promise<boolean>;
}
export type DeclareNotRunAnswer = { readonly outcome: 'declared' | 'still-running' | 'not-in-doubt' | 'moved' | 'no-run' };

/** AFTER "DID NOT RUN" alone (today `recoverInDoubt` whose `recover()` says not done, the engine's ladder): the side rows only. */
export interface SidesAfterNotRunInput extends Scoped {
  readonly runId: string;
  readonly callId: string;
  /** As `DeclareNotRunInput.sides`: absent, the plan the call's row keeps. */
  readonly sides?: readonly SideKey[];
  readonly laterStep: boolean;
  /**
   * A person's (or recover()'s) "it did not happen": the call's tool call id, whose parked run is woken in this same
   * transaction (every answer on a call wakes the run parked on it; a spurious wake is harmless, the run re-checks).
   */
  readonly wake?: string;
}

/** The one-time nudge (§8; gate 3): the duplicate guard's over a completed marker, or the taint gate's. */
export interface NudgeInput extends Scoped {
  readonly runId: string;
  readonly attemptEpoch: number;
  readonly call: import('./types.js').CallFacts;
  readonly gate: 'duplicate' | 'taint';
  /** The call's argument digest (16 hex): the nudge mark's key. */
  readonly digest: string;
  /** `duplicate`: the completed marker as read (its `nudged` stamped over that read). */
  readonly marker?: { readonly side: SideKey & { readonly kind: 'dup' }; readonly seen: SideRow };
  /** The call's row as read, when one stands (a decision before the claim over it). */
  readonly over?: SeenRow;
  /** Today's `reflected` output of the gate. */
  readonly result: unknown;
}
export type NudgeAnswer =
  /** The nudge delivered: the call `reflected`. */
  | { readonly outcome: 'nudged'; readonly ord: number }
  /** `duplicate`: the marker was nudged already, or another writer won the nudge: block (nothing written for the call). */
  | { readonly outcome: 'block' }
  /** `taint`: the nudge was given before: the call goes on, with a `warn` incident. */
  | { readonly outcome: 'warn' }
  | { readonly outcome: 'busy'; readonly row: CallRow }
  | { readonly outcome: 'ended' }
  | import('./types.js').RunRefusal;

/** The declined repeat (gate 3; today `declinedRepeat`): a "no" to a duplicate question stands for the same keyless repeat. */
export interface DenyRepeatInput extends Scoped {
  readonly runId: string;
  readonly attemptEpoch: number;
  readonly call: import('./types.js').CallFacts;
  /** The call's argument digest (16 hex). */
  readonly digest: string;
  readonly over?: SeenRow;
}
export type DenyRepeatAnswer =
  | { readonly outcome: 'denied'; readonly ord: number; readonly declinedAs: string | null }
  | { readonly outcome: 'none' }
  | { readonly outcome: 'busy'; readonly row: CallRow }
  | { readonly outcome: 'ended' }
  | import('./types.js').RunRefusal;

/** "the semantic record of a call" (1): the provisional record, when the attempt starts. */
export interface SemProvisionalInput extends Scoped {
  readonly runId: string;
  readonly callId: string;
  readonly toolCallId: string;
  readonly callKey?: string;
  readonly threadId: string;
  readonly toolName: string;
  readonly draft: SemDraftValues;
  /** The window: a succeeded row older than it is replaced. */
  readonly ttlMs?: number;
}
export interface SemRef extends Scoped { readonly threadId: string; readonly toolName: string; readonly argsHash: string; readonly runId: string; readonly callId: string }

/** "resume a suspended call"'s yes: the override mark (`tool_calls.override`). */
export interface OverrideInput extends Scoped {
  readonly runId: string;
  readonly callId: string;
  readonly reason?: string;
  readonly kind: string;
  readonly channel?: string;
}

/** "resume a suspended call"'s yes to a semantic question: the pair ruled different work (`semantic_pairs` `kind = 'tomb'`). */
export interface TombInput extends Scoped {
  readonly threadId: string;
  readonly toolName: string;
  /** The question's prior argument digest and this call's, keyed (§7d), in that order. */
  readonly priorDigest: string;
  readonly newDigest: string;
  readonly byCallRef: string;
}

/** A pair on a thread whose tomb is read: the two keyed argument digests (hex), in either order. */
export interface TombPair extends Scoped {
  readonly threadId: string;
  readonly toolName: string;
  readonly digests: readonly [string, string];
}

/** The side-row operations of the tool-calls domain. */
export interface SideOps {
  /** A side row by its key. */
  readSide(i: Scoped & SideKey): Promise<SideRow | undefined>;
  /**
   * A thread's semantic rows of one tool (the semantic scan's read; today `listKeys('xthr:<thread>:sem-<tool>-')`), in key
   * order, `erased` rows left out. A person's port reads none.
   */
  listSemRows(i: Scoped & { readonly threadId: string; readonly toolName: string }): Promise<SideRow[]>;
  /** A mark row (`declined`, `dup_nudge`, `taint_nudge`) by its key. */
  readMark(i: Scoped & { readonly kind: MarkKind; readonly scopeId: string; readonly toolName: string; readonly digest: string }): Promise<MarkRow | undefined>;
  /** The in-flight claim of a `dup` or `xid` row by a call-mode call that holds its own claim. */
  claimSide(i: ClaimSideInput): Promise<ClaimSideAnswer>;
  /**
   * THE READER'S REPAIR (`completionOverEndedHolder`; readers `attempt.ts:160-166`, `xid.ts:188-193`): an in-flight row
   * with a completion beside it whose holder ended becomes that completion, the holder kept as the displaced one unless
   * its call is settled as not run; one write over the row as read. `moved`: the row is not the one read.
   */
  repairSide(i: Scoped & { readonly side: SideKey; readonly seen: SideRow; readonly holderRan: boolean }): Promise<'repaired' | 'moved'>;
  /** The holder's give-back of its side rows (each by THE GIVE-BACK'S NEW VALUE). */
  releaseSides(i: ReleaseSidesInput): Promise<{ readonly outcome: 'released'; readonly sides: readonly SideOutcome[] } | { readonly outcome: 'no-run' }>;
  /** "answer"'s accepted "did not run", with AFTER "DID NOT RUN", THE SIDE ROWS. */
  declareNotRun(i: DeclareNotRunInput): Promise<DeclareNotRunAnswer>;
  /** AFTER "DID NOT RUN", THE SIDE ROWS, for an answer that writes nothing on the call (`recover()` says not done). */
  sidesAfterNotRun(i: SidesAfterNotRunInput): Promise<'written' | 'no-run'>;
  /** The one-time nudge. */
  nudge(i: NudgeInput): Promise<NudgeAnswer>;
  /** The declined repeat's `denied`, its first write. */
  denyRepeat(i: DenyRepeatInput): Promise<DenyRepeatAnswer>;
  /** The provisional semantic record (best-effort: an error answers `undefined`). */
  writeSemProvisional(i: SemProvisionalInput): Promise<{ readonly at: ExactTime } | undefined>;
  /** The provisional record committed (best-effort). */
  commitSemProvisional(i: SemRef & { readonly at: ExactTime }): Promise<'committed' | 'moved' | undefined>;
  /** The provisional record removed where it still names the call (best-effort). */
  removeSemProvisional(i: SemRef): Promise<'removed' | 'left' | undefined>;
  /** The override mark of a yes (an overwrite; best-effort). */
  recordOverride(i: OverrideInput): Promise<'written' | 'no-call' | undefined>;
  /** The semantic tomb of a yes (first wins; best-effort). */
  recordSemanticTomb(i: TombInput): Promise<'recorded' | 'kept' | undefined>;
  /**
   * The semantic tomb's read: whether a person ruled the pair different work, a `semantic_pairs` `kind = 'tomb'` row in
   * either order of the two keyed digests (§7d; the ruling is about the PAIR). A person's port reads none.
   */
  hasSemanticTomb(i: TombPair): Promise<boolean>;
}
