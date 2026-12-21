// THE WINDOW'S ROW (plan A4, "A4b"; design §4.4 THE WINDOW'S ROW, THE MIRROR; §8.1 THE WINDOW'S WRITES): the typed
// inputs and results of a WINDOWED call's writes. A windowed call is an args-mode call whose record lives under a
// window key (request `xreq:`, thread `xthr:`, cross-run `xrun:`): its shared record is THE ROW (`call_claims`,
// `kind = 'idem'`), today's record under that key WHOLE; its own `tool_calls` row is A MIRROR, A POINTER ROW, A PARK
// ROW or its own `refused` row. Each operation below is one write of §8.1 (or a group the design groups so), named by
// its W-number; the engine decides (the gates, the ladder, liveness) and the store writes, in one transaction, with
// the COMPARE §8.1 gives that write and its GONE clause.
import type { ExactTime } from '../time.js';
import type { Scoped } from '../owners/types.js';
import type { CallFacts, ResolvedBy } from './types.js';
import type { ClaimSideAnswer, HeldSide, SideKey, SideOutcome, SideRow, SuccessSide, XidValues } from './side-types.js';

/** A window's scope: request (`xreq:<root>:`), thread (`xthr:<thread>:`), cross-run (`xrun:`, the organization). */
export type WindowScope = 'request' | 'thread' | 'org';

/** One window key: today's `x…:args-<tool>-<digest>` as THE ROW's primary key (`key_hash` = HMAC of the digest, Z11). */
export interface WindowKey {
  readonly scopeKind: WindowScope;
  /** The request's root run, the thread, or `''` for the cross-run window (one per organization). */
  readonly scopeId: string;
  readonly toolName: string;
  /** Today's 16-hex argument digest (`argsHash`). */
  readonly digest: string;
}

/** THE ROW's `state` (§4.4 STATE BY KIND): today's statuses, `refused` written only by the adoption (W1). */
export type IdemState = 'running' | 'suspended' | 'succeeded' | 'failed' | 'denied' | 'reflected' | 'released' | 'refused';

/** The cross-run owner (today's companion `xrun:owner-<tool>-<hash>`, `ownerFields`): its three columns. */
export interface WindowOwner {
  readonly kind: 'user' | 'staff' | 'unknown' | 'system';
  readonly subjectId?: string | null;
  readonly orgId?: string | null;
}

/** THE ROW as stored, every column today's record holds (times in THE EXACT TIME form), with its version. */
export interface WindowRow {
  readonly key: WindowKey;
  readonly state: IdemState;
  readonly holderCallId: string | null;
  readonly holderClaimEpoch: number | null;
  readonly holderProcessId: string | null;
  readonly holderHoldId: string | null;
  readonly claimTtlMs: number | null;
  readonly renewedAt: ExactTime | null;
  readonly at: ExactTime;
  readonly notStarted: boolean;
  readonly ownerKind: string | null;
  readonly subjectId: string | null;
  readonly ownerOrgId: string | null;
  readonly attempts: number | null;
  readonly result: unknown;
  readonly error: unknown;
  readonly argsHash: string | null;
  readonly idempotencyKey: string | null;
  readonly ranBy: ResolvedBy | null;
  readonly sideEffect: boolean | null;
  readonly didNotRun: boolean | null;
  readonly concludedDeadAt: ExactTime | null;
  readonly declaredNotDone: unknown;
  readonly declaredNotDoneAttempts: number | null;
  readonly declaredBy: string | null;
  readonly declaredAt: ExactTime | null;
  readonly declaredNote: string | null;
  readonly answers: unknown;
  readonly overruledAnswer: unknown;
  readonly priorFailure: unknown;
  readonly sideRecords: unknown;
  readonly sideRecordsDue: boolean | null;
  readonly suspendKind: string | null;
  readonly suspendCallId: string | null;
  readonly suspendInDoubt: string | null;
  readonly resolvedCallIds: readonly string[] | null;
  readonly resolvedBy: readonly ResolvedBy[] | null;
  readonly rest: unknown;
  /** REV: a random 62-bit start at the insert, + 1 at every statement that changes the row. */
  readonly rev: bigint;
  /** THE HOLDER IS ALIVE by the store's clock (`running`, a hold, `renewed_at + claim_ttl_ms > now`, no dead mark). */
  readonly liveByAge: boolean;
}

/** The fields of today's record a write of THE ROW names (a REPLACE sets every other non-kept column NULL). */
export interface WindowRecord {
  readonly state: IdemState;
  readonly attempts?: number | null;
  readonly result?: unknown;
  readonly error?: unknown;
  readonly argsHash?: string | null;
  readonly idempotencyKey?: string | null;
  readonly ranBy?: ResolvedBy | null;
  readonly sideEffect?: boolean | null;
  readonly didNotRun?: boolean | null;
  readonly declaredNotDone?: unknown;
  readonly declaredNotDoneAttempts?: number | null;
  readonly declaredBy?: string | null;
  /** `'now'` = STORE_NOW(); an ExactTime is bound back unchanged. */
  readonly declaredAt?: ExactTime | 'now' | null;
  readonly declaredNote?: string | null;
  readonly answers?: unknown;
  readonly overruledAnswer?: unknown;
  readonly priorFailure?: unknown;
  readonly sideRecords?: unknown;
  readonly sideRecordsDue?: boolean | null;
  readonly suspendKind?: string | null;
  readonly suspendCallId?: string | null;
  readonly suspendInDoubt?: string | null;
  readonly resolvedCallIds?: readonly string[] | null;
  readonly resolvedBy?: readonly ResolvedBy[] | null;
  readonly rest?: unknown;
  readonly notStarted?: boolean;
}

/** THE TRIPLE: today's `recordId` (`state | startedAt | attempts`), `renewed_at` by THE EXACT TIME. */
export interface WindowTriple {
  readonly state: IdemState;
  readonly renewedAt: ExactTime | null;
  readonly attempts: number | null;
}

/** What a read of THE ROW gives a later compare: THE TRIPLE and REV. */
export interface WindowSeen extends WindowTriple { readonly rev: bigint }

/**
 * THE OWN-STAMP FENCE's binds (OSF): what the attempt's own last write (its take, W8/W10, or its last renewal, W11)
 * put on THE ROW, `renewed_at` exactly as the store returned it, and the call's pass (its seat and side-row holder).
 */
export interface WindowStamp {
  readonly holdId: string;
  readonly processId: string | null;
  readonly renewedAt: ExactTime;
  readonly attempts: number;
  readonly claimTtlMs: number;
  readonly idempotencyKey: string | null;
  readonly sideRecords?: unknown;
  readonly answers?: unknown;
  /** The call that holds (C) and its pass's epoch (`tool_calls.claim_epoch`); `attempt` the attempt's count. */
  readonly callId: string;
  readonly claimEpoch: number;
}

/** A windowed call: its own row's facts and its run (absent for the stand-alone helper, T-SA). */
export interface WindowCall extends CallFacts {
  readonly runId: string;
  readonly attemptEpoch: number;
}

/** A question a write asks (§8 "ask a person"): the call's own `questions` row. */
export interface WindowQuestion {
  readonly kind: 'guard' | 'confirm' | 'approve' | 'duplicate' | 'semantic' | 'taint' | 'outcome';
  readonly needs: 'confirm' | 'approve';
  readonly questionId: string;
  readonly prompt: unknown;
}

/** A late report of a window (§4.4 `tool_call_late_reports`, A WINDOW'S REPORTS): `call_id` and every person column NULL. */
export interface WindowLateReport {
  readonly reportId: string;
  readonly attempt: number | null;
  readonly outcome: 'succeeded' | 'failed';
  readonly result: unknown;
  readonly sameAsSettled: boolean | null;
  readonly reportedAt: ExactTime;
  readonly callId: string | null;
  readonly runId: string | null;
  readonly subjectId: string | null;
  readonly writerSubjectId: string | null;
}

/** A windowed call's own `tool_calls` row: a mirror, a pointer row, a park row, or its `refused` row. */
export interface WindowCallRow {
  readonly callId: string;
  readonly runId: string | null;
  readonly toolCallId: string;
  readonly toolName: string;
  readonly state: string;
  readonly ord: number | null;
  readonly windowPointed: boolean;
  readonly source: WindowKey | null;
  readonly result: unknown;
  readonly error: unknown;
  readonly argsHash: string | null;
  readonly dedupe: string;
  readonly attempt: number | null;
  readonly idempotencyKey: string | null;
  readonly ranBy: ResolvedBy | null;
  readonly resolvedCallIds: readonly string[] | null;
  readonly resolvedBy: readonly ResolvedBy[] | null;
  readonly claimEpoch: number;
  readonly holdId: string | null;
  readonly seatState: string;
  readonly sideEffect: boolean;
  readonly delegation: boolean;
  readonly didNotRun: boolean | null;
  readonly declaredNotDone: unknown;
  readonly priorFailure: unknown;
  readonly renewedAt: ExactTime | null;
}

// ── the operations' inputs and answers ─────────────────────────────────────────────────────────────

/** A pass whose run is gone (N3), or whose run was re-entered by another process (THE RUN'S OWN FENCE). */
export type RunRefusal = { readonly outcome: 'no-run' } | { readonly outcome: 'stale' };

export interface PointWindowInput extends Scoped { readonly call: WindowCall; readonly key: WindowKey }
export interface ParkOnWindowInput extends Scoped { readonly runId: string; readonly toolCallId: string; readonly callId: string; readonly key: WindowKey }
export interface AdoptWindowInput extends Scoped { readonly runId: string; readonly key: WindowKey }

/** W2 and W2a–W2s, W9 (path T-DEC): a decision before the claim, THE ROW and the call's mirror in one transaction. */
export interface DecideWindowInput extends Scoped {
  readonly call: WindowCall;
  readonly key: WindowKey;
  readonly owner: WindowOwner;
  /** THE TRIPLE the gates read (`decidedOn`), or null when they read no row (the INSERT, or a `released` one). */
  readonly seen: WindowTriple | null;
  readonly record: WindowRecord;
  /** A `suspended` decision's question (§8 "ask a person"); a re-ask closes the call's open one. */
  readonly question?: WindowQuestion;
  /** W2a over a duplicate question: the `declined` mark written in the decision's transaction. */
  readonly declined?: { readonly digest: string };
  /** W2n / W2r: the nudge mark inserted after THE ROW; won → `record`; lost → `lost` (or nothing). */
  readonly nudge?: { readonly kind: 'dup_nudge' | 'taint_nudge'; readonly marker?: { readonly side: SideKey; readonly seen: SideRow }; readonly lost?: WindowRecord };
  /** Gate 3's standing "no" (`call_denials`): a question over it becomes this `denied` record instead (W2e, W2i shape). */
  readonly standingNo?: WindowRecord;
}
export type DecideWindowAnswer =
  | RunRefusal
  | { readonly outcome: 'written'; readonly ord: number; readonly state: IdemState; readonly questionNo?: number; readonly nudge?: 'won' | 'lost' }
  /** Cell C: THE ROW moved since the gates' read (the triple missed): nothing written on THE ROW. */
  | { readonly outcome: 'moved'; readonly row: WindowRow; readonly nudge?: 'won' | 'lost' }
  /** GONE (PL125a): the gates read a row and the re-read finds none: BUSY, nothing written. */
  | { readonly outcome: 'busy'; readonly nudge?: 'won' | 'lost' }
  /** W2n / W2r: the nudge was given before and no next branch was named: the marks committed, THE ROW untouched. */
  | { readonly outcome: 'nudge-lost' };

/** W7 and every consume (path T-CON). */
export interface ConsumeWindowInput extends Scoped {
  readonly call: WindowCall;
  readonly key: WindowKey;
  /** A consume of a `suspended` ROW: the call's own question (A16: one per suspended call id). */
  readonly question?: WindowQuestion;
  /** The answer the call read at gate 1: over no row (GONE) its mirror is that answer, no append (`dt:1087-1088`, then `:1183`). */
  readonly read?: WindowRow;
}
export type ConsumeWindowAnswer =
  | RunRefusal
  | { readonly outcome: 'consumed'; readonly row: WindowRow; readonly ord: number; readonly appended: boolean; readonly questionNo?: number }
  /** GONE: no row: no append; the consumer keeps the answer it read, its mirror that answer (`ord` when one was read). */
  | { readonly outcome: 'gone'; readonly ord?: number }
  /** THE ROW is neither an answer nor suspended now: nothing written (the caller reads again). */
  | { readonly outcome: 'not-an-answer'; readonly row: WindowRow };

/** The take (W8) and the takeover (W10, W23), path T-TAKE. */
export interface TakeWindowInput extends Scoped {
  readonly call: WindowCall;
  readonly key: WindowKey;
  readonly owner: WindowOwner;
  readonly holdId: string;
  readonly processId?: string;
  readonly claimTtlMs: number;
  /** The derived key (`keyOf`), used when the row carries none. */
  readonly idempotencyKey?: string;
  /** The side-record plan (`sideRecords`). */
  readonly sideRecords?: unknown;
  /** W8 over a `released` row, or W10 over the row judged (LIVENESS FIRST): its REV as read. Absent: the INSERT. */
  readonly over?: { readonly rev: bigint; readonly takeover: boolean; readonly attempts?: number };
}
export type TakeWindowAnswer =
  | RunRefusal
  | { readonly outcome: 'taken'; readonly stamp: WindowStamp; readonly prior: WindowRow | undefined; readonly attempt: number }
  /** First wins lost, or the row moved (REV missed), or (GONE) the row judged is gone. */
  | { readonly outcome: 'lost'; readonly row: WindowRow | undefined }
  /** The taking run is CONDEMNED (`compensated_at`, or a task's launcher mark): nothing written, the body never runs. */
  | { readonly outcome: 'condemned' };

export interface RenewWindowInput extends Scoped {
  readonly runId?: string;
  readonly key: WindowKey;
  readonly stamp: WindowStamp;
  readonly slotRequestRootId?: string;
  readonly sides?: readonly SideKey[];
}
export type RenewWindowAnswer = { readonly outcome: 'renewed'; readonly stamp: WindowStamp; readonly outOfRun: boolean } | { readonly outcome: 'lost' };

/** The holder's endings by OSF (W12, W13, W16, W17, W19, W20; path T-FACT, or T-OUT without its run). */
export type WindowEnding =
  | { readonly state: 'suspended'; readonly result: unknown; readonly suspendKind: string; readonly suspendCallId: string; readonly suspendInDoubt?: string | null; readonly question: WindowQuestion; readonly keepMarkers?: boolean }
  | { readonly state: 'denied'; readonly result: unknown }
  | { readonly state: 'succeeded'; readonly result: unknown; readonly argsHash: string; readonly sideRecords?: unknown; readonly delegation?: boolean }
  | { readonly state: 'failed'; readonly error: unknown; readonly attempts: number; readonly sideEffect: boolean; readonly didNotRun?: boolean; readonly sideRecords?: unknown };

export interface EndWindowInput extends Scoped {
  readonly call: WindowCall;
  readonly key: WindowKey;
  readonly owner: WindowOwner;
  readonly stamp: WindowStamp;
  readonly ending: WindowEnding;
  readonly sides?: readonly SuccessSide[];
  readonly held?: readonly HeldSide[];
  /** LIVENESS FIRST's judgement of a `running` row in the lost branch (W18); the store's clock when absent. */
  readonly isLive?: (row: WindowRow) => boolean | Promise<boolean>;
  readonly isLiveSide?: (row: SideRow) => boolean | Promise<boolean>;
  /** A late report's erasure fence baseline: the runs of the writer's lineage (its parent when it remembers one). */
  readonly lineage?: readonly string[];
}
export type EndWindowAnswer =
  | { readonly outcome: 'written'; readonly outOfRun: boolean; readonly counted: boolean; readonly ended?: WindowKey; readonly sides?: SideOutcome[]; readonly questionNo?: number }
  /** W18: the lost attempt's success written over a row neither answered nor live, by REV. */
  | { readonly outcome: 'written-over'; readonly outOfRun: boolean; readonly ended?: WindowKey; readonly sides?: SideOutcome[] }
  /** W21: a late report keyed by THE ROW (`call_id` NULL), or none kept (fenced). */
  | { readonly outcome: 'late'; readonly reportId: string | null; readonly counted: boolean }
  | { readonly outcome: 'lost' };

/** The give-back (W14) and the refusal (W15), path T-FACT. */
export interface GiveBackWindowInput extends Scoped {
  readonly call: WindowCall;
  readonly key: WindowKey;
  readonly stamp: WindowStamp;
  /** The row the take replaced, as its own statement read it (TakeWindowAnswer.prior). */
  readonly prior: WindowRow | undefined;
  readonly held?: readonly HeldSide[];
  /** W15: the body returned `refused()`: the owner cleared when it is C's and the prior was absent; C's row `refused`. */
  readonly refused?: { readonly result: unknown; readonly owner: WindowOwner };
}
export type GiveBackWindowAnswer = { readonly outcome: 'given-back' | 'refused'; readonly outOfRun: boolean } | { readonly outcome: 'lost' };

/** The ladder's settles (W3, W4, W5, W6, W6′; path T-LAD). */
export interface LadderWindowInput extends Scoped {
  readonly runId: string;
  readonly key: WindowKey;
  /** T-SA (the stand-alone helper): no `runs` read, no mirror; side rows owned by the helper's caller. */
  readonly alone?: { readonly owner: WindowOwner };
}
export interface SettleDueInput extends LadderWindowInput { readonly sides?: readonly SuccessSide[]; readonly settler: string; readonly isLiveSide?: (row: SideRow) => boolean | Promise<boolean> }
export interface SettleWithInput extends Scoped {
  readonly call: WindowCall;
  readonly key: WindowKey;
  readonly owner: WindowOwner;
  /** T-SA (the stand-alone helper): no `runs` read, no mirror; side rows owned by the helper's caller. */
  readonly alone?: { readonly owner: WindowOwner };
  /** The ladder's record (THE TRIPLE) and REV of `rawJudged`. */
  readonly judged: WindowSeen;
  readonly record: WindowRecord;
  readonly sides?: readonly SuccessSide[];
  readonly isLiveSide?: (row: SideRow) => boolean | Promise<boolean>;
}
export interface MarkWindowInput extends LadderWindowInput { readonly judged: WindowTriple; readonly idempotencyKey?: string }
export interface NotRunSidesWindowInput extends LadderWindowInput { readonly callId: string; readonly sides: readonly SideKey[]; readonly notAgain: boolean }
export type LadderAnswer = { readonly outcome: 'written'; readonly ord?: number } | { readonly outcome: 'moved'; readonly row: WindowRow } | { readonly outcome: 'gone' };

/** A person's decisions from `gnl pending` (W24–W26; path T-PER). */
export interface PendingWindowInput extends Scoped {
  readonly key: WindowKey;
  /** The run the listing named, woken by the answer (its `runs` row may be gone). */
  readonly runId: string;
  /** The listed call's provider id: a run parked on it is woken (`awaits_woken`) in the answer's transaction. */
  readonly toolCallId?: string;
  /** THE TRIPLE of the listed record. */
  readonly listed: WindowTriple;
  /** REV of the re-read LIVENESS FIRST judged (`heldByALiveProcess` false). */
  readonly reread: bigint;
  readonly answer:
    /** W24 ("it happened") and W25 (`recover()` done): today's `succeeded` record, the side rows first (THE ONE RULE). */
    | { readonly kind: 'happened'; readonly record: WindowRecord; readonly sides?: readonly SuccessSide[]; readonly settler: string; readonly isLiveSide?: (row: SideRow) => boolean | Promise<boolean> }
    /** W26 ("it did not run"): THE ROW's columns AS LISTED plus the answer; the side rows after not run. */
    | { readonly kind: 'not-run'; readonly listedRow: WindowRow; readonly declared: unknown; readonly sides?: readonly SideKey[]; readonly callId?: string };
}
export type PendingWindowAnswer = { readonly outcome: 'written'; readonly woke: boolean } | { readonly outcome: 'moved' };

/** W27 `releaseFailedClaim` (path T-REL): a thread's or the organization's ROW. */
export interface ReleaseWindowInput extends Scoped {
  readonly scopeKind: 'thread' | 'org';
  readonly scopeId: string;
  readonly toolName: string;
  readonly digest: string;
  /** `releasedAt`: the process clock, as today (`Date.now()`). */
  readonly releasedAt: number;
}
export type ReleaseWindowAnswer =
  | { readonly outcome: 'released' }
  | { readonly outcome: 'absent'; readonly lookedFor: string; readonly siblings: readonly string[]; readonly more: boolean }
  | { readonly outcome: 'not-failed'; readonly state: IdemState }
  | { readonly outcome: 'changed' };

// ── THE STAND-ALONE HELPER (T-SA, design "the window's row" §2.1: THE ROW only — no `runs`, no mirror, no pointer) ──

/**
 * A call of the stand-alone helper (`withIdempotency`): no run stands behind it, so its writes are THE ROW's alone
 * (no call row, no question, no seat, no slot, no ENDED SET). `runId` is the helper's scope name as the record names
 * it (`resolved_by`, `ran_by_*`), never a `runs` row; `callId` is the holder's id on THE ROW (`holder_call_id`).
 */
export interface AloneCall {
  readonly runId: string;
  readonly toolCallId: string;
  readonly callId: string;
  readonly toolName: string;
}

/** W8 and W10 of the stand-alone helper. */
export interface TakeAloneInput extends Scoped {
  readonly call: AloneCall;
  readonly key: WindowKey;
  readonly owner: WindowOwner;
  readonly holdId: string;
  readonly processId?: string;
  readonly claimTtlMs: number;
  readonly idempotencyKey?: string;
  readonly sideRecords?: unknown;
  readonly over?: { readonly rev: bigint; readonly takeover: boolean; readonly attempts?: number };
}
export type TakeAloneAnswer = Exclude<TakeWindowAnswer, RunRefusal | { readonly outcome: 'condemned' }>;

/** W2 of the stand-alone helper: a decision before the claim, THE ROW only (no question row: no run owns one). */
export interface DecideAloneInput extends Scoped {
  readonly call: AloneCall;
  readonly key: WindowKey;
  readonly owner: WindowOwner;
  readonly seen: WindowTriple | null;
  readonly record: WindowRecord;
}
export type DecideAloneAnswer =
  | { readonly outcome: 'written'; readonly state: IdemState }
  | { readonly outcome: 'moved'; readonly row: WindowRow }
  | { readonly outcome: 'busy' };

/** W7 of the stand-alone helper: the append to THE ROW's lists, no mirror. */
export interface ConsumeAloneInput extends Scoped { readonly call: AloneCall; readonly key: WindowKey }
export type ConsumeAloneAnswer =
  | { readonly outcome: 'consumed'; readonly row: WindowRow; readonly appended: boolean }
  /** THE ROW waits for a person: nothing written (no run to ask in). */
  | { readonly outcome: 'suspended'; readonly row: WindowRow }
  | { readonly outcome: 'gone' }
  | { readonly outcome: 'not-an-answer'; readonly row: WindowRow };

/** The holder's endings (W12–W21) of the stand-alone helper, by OSF; no lineage (no run an erasure fences). */
export interface EndAloneInput extends Scoped {
  readonly call: AloneCall;
  readonly key: WindowKey;
  readonly owner: WindowOwner;
  readonly stamp: WindowStamp;
  readonly ending: WindowEnding;
  readonly sides?: readonly SuccessSide[];
  readonly held?: readonly HeldSide[];
  readonly isLive?: (row: WindowRow) => boolean | Promise<boolean>;
  readonly isLiveSide?: (row: SideRow) => boolean | Promise<boolean>;
}

/**
 * The helper's in-flight side row (its duplicate marker or its cross-channel id, 0.18's journal claim of the same scope),
 * held under its claim of THE ROW `key`: claimed only while THE ROW is that stamp's (`running`, its hold and call),
 * THE ROW read FOR UPDATE before the side row (§8.1's order); its owner the helper's caller (no run to read it from).
 */
export interface ClaimSideAloneInput extends Scoped {
  readonly key: WindowKey;
  readonly stamp: WindowStamp;
  /** The helper's scope name (its `runId`), as the side row's plain values name the call. */
  readonly runId: string;
  readonly toolCallId: string;
  readonly owner: WindowOwner;
  readonly side: SideKey & { readonly kind: 'dup' | 'xid' };
  readonly xid?: XidValues;
  readonly over?: { readonly rev: bigint };
  readonly takeOver?: boolean;
}
export type ClaimSideAloneAnswer = Exclude<ClaimSideAnswer, { outcome: 'lost' | 'no-run' }> | { readonly outcome: 'lost' };

/** The helper gives back side rows it holds (today `releaseHeldDup`, `releaseXid`): each by its own holder, no run read. */
export interface ReleaseSidesAloneInput extends Scoped {
  readonly runId: string;
  readonly stamp: WindowStamp;
  readonly sides: readonly HeldSide[];
}

/** W14 and W15 of the stand-alone helper. */
export interface GiveBackAloneInput extends Scoped {
  readonly call: AloneCall;
  readonly key: WindowKey;
  readonly stamp: WindowStamp;
  readonly prior: WindowRow | undefined;
  readonly held?: readonly HeldSide[];
  readonly refused?: { readonly result: unknown; readonly owner: WindowOwner };
}

/** THE PASS'S END (T-PEND): the ENDED SET's keys, each with the run that ended it. */
export interface EndPassInput extends Scoped { readonly ended: ReadonlyArray<{ readonly key: WindowKey; readonly runId: string; readonly lineage?: readonly string[] }> }

export interface WindowOps {
  /** THE ROW of a key, whole (the engine's reads of §9g.5 read it). */
  readWindow(i: Scoped & { key: WindowKey }): Promise<WindowRow | undefined>;
  /** THE ROW's late reports, by its key. */
  readWindowLateReports(i: Scoped & { key: WindowKey }): Promise<WindowLateReport[]>;
  /** A windowed call's own row (its mirror, pointer or park row) by its call id. */
  readWindowCall(i: Scoped & { callId: string }): Promise<WindowCallRow | undefined>;
  /** The pointer (gate 4; T-PTR): `window_pointed`, the row inserted as A POINTER ROW when absent. */
  pointWindow(i: PointWindowInput): Promise<'pointed' | 'no-run'>;
  /** The park's rows (T-PARK): A PARK ROW when the call has none, THE ROW read shared for the after-check (PK). */
  parkOnWindow(i: ParkOnWindowInput): Promise<{ outcome: 'parked'; row: WindowRow | undefined } | { outcome: 'no-run' }>;
  /** W1 (T-ADOPT): a legacy `'args'` row of the run adopted as the request window's ROW, first wins. */
  adoptLegacyWindow(i: AdoptWindowInput): Promise<'adopted' | 'present' | 'none'>;
  decideWindow(i: DecideWindowInput): Promise<DecideWindowAnswer>;
  consumeWindow(i: ConsumeWindowInput): Promise<ConsumeWindowAnswer>;
  takeWindow(i: TakeWindowInput): Promise<TakeWindowAnswer>;
  renewWindow(i: RenewWindowInput): Promise<RenewWindowAnswer>;
  endWindow(i: EndWindowInput): Promise<EndWindowAnswer>;
  giveBackWindow(i: GiveBackWindowInput): Promise<GiveBackWindowAnswer>;
  /** W3: `succeeded` with `side_records_due`, the side rows first, then the flag cleared (REV of the locked read). */
  settleWindowDue(i: SettleDueInput): Promise<LadderAnswer>;
  /** W4: `settleWith`, LIVENESS FIRST, THE TRIPLE and REV. */
  settleWindowWith(i: SettleWithInput): Promise<LadderAnswer>;
  /** W5: the engine's dead mark (`concludeDead`), by THE TRIPLE. */
  markWindowDead(i: MarkWindowInput): Promise<LadderAnswer>;
  /** W6: `plainFailure`'s `did_not_run`, by THE TRIPLE. */
  markWindowNotRun(i: MarkWindowInput): Promise<LadderAnswer>;
  /** W6′: `recover()` "not done": the side rows only, THE ROW read shared. */
  windowSidesNotRun(i: NotRunSidesWindowInput): Promise<{ outcome: 'written'; present: boolean } | { outcome: 'no-run' }>;
  /** W24–W26: `gnl pending`'s answers on THE ROW. */
  answerWindowPending(i: PendingWindowInput): Promise<PendingWindowAnswer>;
  /** W27: `releaseFailedClaim`. */
  releaseFailedWindow(i: ReleaseWindowInput): Promise<ReleaseWindowAnswer>;
  /** Cell A0's proof (`dt:1440-1443`): a `suspended` cross-run ROW with no owner takes the caller as owner, only when the caller's own row is A MIRROR of it. */
  claimWindowOwner(i: Scoped & { call: WindowCall; key: WindowKey; owner: WindowOwner }): Promise<'claimed' | 'not-proved' | 'condemned'>;
  /** T-SA (the stand-alone helper, no run): W8/W10, W2, W7, W12–W21, W14/W15 on THE ROW only. A run-bound call never uses these. */
  takeWindowAlone(i: TakeAloneInput): Promise<TakeAloneAnswer>;
  decideWindowAlone(i: DecideAloneInput): Promise<DecideAloneAnswer>;
  consumeWindowAlone(i: ConsumeAloneInput): Promise<ConsumeAloneAnswer>;
  endWindowAlone(i: EndAloneInput): Promise<EndWindowAnswer>;
  giveBackWindowAlone(i: GiveBackAloneInput): Promise<GiveBackWindowAnswer>;
  /** T-SA: the helper's duplicate marker or id record claimed under its claim of THE ROW (`claimSide`'s rules, no run). */
  claimSideAlone(i: ClaimSideAloneInput): Promise<ClaimSideAloneAnswer>;
  /** T-SA: the helper's held side rows given back (`releaseSides`, no run). */
  releaseSidesAlone(i: ReleaseSidesAloneInput): Promise<{ outcome: 'released'; sides: SideOutcome[] }>;
  /** THE PASS'S END (T-PEND, W35m): the FENCED keys' ROWS deleted with their late reports, in one transaction. */
  endWindowPass(i: EndPassInput): Promise<{ deleted: number; fenced: number }>;
}
