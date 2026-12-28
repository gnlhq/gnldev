// The admission domain's typed inputs and results (plan A3: the birth of a run, its `runs` row and what its first
// transaction writes; tables `threads` (the owner record and the turn), `runs`, `run_holds`, `run_details`,
// `request_totals`, `org_run_counts`, `run_changes`).
//
// Every operation takes `via` (the store, a handle, or a view; the store itself when absent) and reads its
// organization from that object's BOUND PORT, as the owners domain does (owners/types.ts head). An operation that
// DECIDES (an admission, a birth, the owner read) refuses a port bound to a person, with today's message.
import type { Caller } from '../../identity-types.js';
import type { RunKind, RunOwner } from '../../contract/store-shapes.js';
import type { ExactTime } from '../time.js';
import type { Scoped } from '../owners/types.js';

export type { Scoped } from '../owners/types.js';

/** `runs.started_by` (§4.1): who started the run. */
export type StartedBy =
  | 'direct' | 'sub_agent' | 'workflow_tool' | 'task' | 'continuation' | 'network_step' | 'batch_item' | 'fire' | 'job' | 'eval' | 'fork';

/** `runs.status` (R5), derived from `outcome`, `suspended_count` and `admitted_at` (`pending`: never admitted, no outcome). */
export type RunStatus = 'canceled' | 'suspended' | 'failed' | 'running' | 'pending' | 'completed';

/**
 * A `run_holds` kind (§4.1). `named`: a NAMED lease (`acquireLease`), keyed by its name in `run_id`, not by a run; no
 * run's hold, the queue's job lease (`lease`) or a run's purge ever reads or deletes it.
 */
export type HoldKind = 'lock' | 'lease' | 'waker' | 'host' | 'named';

/** A hold to take: today's lock record `{ owner, expires, token, proc?, hold? }` (`run-lock.ts:40-58`). */
export interface HoldTake {
  readonly owner: string;
  readonly token: string;
  /** The hold's life from now, on the store's clock (a whole number of milliseconds above 0). */
  readonly ttlMs: number;
  /** The holder's process, when the store can tell process liveness (required for a `host` row). */
  readonly processId?: string;
  /** The taking execution's in-process hold id; written only with `processId` (none for a `host` row). */
  readonly holdId?: string;
}

/**
 * How a take meets a row that is there (§4.1 `run_holds`: "a takeover is `WHERE token = :seen AND (expires_at <
 * STORE_NOW() OR (the holder's process is judged dead AND expires_at = :seen_expires))`"):
 *  - `expired` (the default): insert, else take over the row when its life has passed on the store's clock;
 *  - `never`: insert only (a row that is there answers `held`);
 *  - a `HoldOver`: no insert; take over exactly the row read (`token` and `expires_at` as read, so a renewal that
 *    landed since beats it), and only when its life has passed unless `holderDead` (the engine judged its process dead).
 */
export interface HoldOver {
  readonly token: string;
  readonly expiresAt: ExactTime;
  readonly holderDead: boolean;
}
export type HoldTakeover = 'expired' | 'never' | HoldOver;

/** The limits of a run as typed columns of `run_details` (§4.2; today `<runId>:cfg:limits`, `journal.ts:418`). */
export interface RunLimitColumns {
  readonly maxCostUsd?: number;
  readonly maxTokens?: number;
  readonly maxToolCalls?: number;
  readonly maxConcurrency?: number;
  readonly maxSteps?: number;
  readonly loopMaxRepeats?: number;
  readonly loopOnRepeat?: 'block' | 'reflect';
  readonly taintedSideEffects?: 'off' | 'warn' | 'reflect' | 'block' | 'suspend' | 'approve' | 'confirm';
  readonly taintScope?: 'run' | 'thread';
  readonly taintLifetime?: 'persistent' | 'content-window';
  readonly strict?: boolean;
  /** The validated plain-data policy, kept whole as JSON. */
  readonly sideEffectDuplicates?: unknown;
  readonly toolPolicy?: 'strict' | 'strict-critical';
  readonly exclusiveModelStepTtlMs?: number;
  readonly exclusiveModelStep?: boolean;
  readonly replayDisclosure?: 'explain' | 'silent';
  /**
   * `legacy_unreadable` (ruling K2-1): a 0.18 run whose recorded limits today's reader refuses; written only by the
   * upgrade, every limit column NULL, and every reader of the run's limits refuses the run (RunLimitsUnreadableError).
   */
  readonly limitsSource?: 'birth' | 'legacy_row' | 'legacy_absent' | 'legacy_unreadable' | 'override' | 'tightened';
  readonly limitsVersion?: number;
}

/** What admission's `run_details` upsert writes (only into columns still NULL). */
export interface AdmitDetails {
  /** The call's actor stamp (THE ACTOR LOCK). Written with the insert of a new `runs` row only. */
  readonly actor?: string;
  /** `startedByOf` (four eyes). Written with the insert of a new `runs` row only. */
  readonly starter?: string;
  readonly workKey?: string;
  /** The sha256 of the work key (64 hex characters or 32 bytes); required with `workKey`. */
  readonly workKeyHash?: string | Uint8Array;
  readonly workScope?: string;
  readonly workScopeKind?: 'resource' | 'org';
  /** A workflow run's birth digest (`inputHash` → `json`, `inputArgsHash` → `args`), written only by the insert. */
  readonly inputHash?: { readonly hash: string | Uint8Array; readonly form: 'json' | 'args' };
  /**
   * "a workflow run's input fingerprint" (§8, PL56i): a workflow START's digest, decided inside this admission:
   * `wf_input_hash` filled where NULL (first wins) and read back under the run's lock; another hash rolls the whole
   * admission back, `RunInputMismatchError` (no attempt taken), its ledger line appended after the rollback.
   */
  readonly wfInputHash?: string | Uint8Array;
  readonly limits?: RunLimitColumns;
}

/**
 * "write a run's limits" (§4.2 Limits columns; today `resolveProtections`' tightening by `putIfMatch` on `:input`,
 * `run.ts:3419-3441`, and `heldNetworkLimits`' by the same, `registry.ts:1470-1482`). The limit columns WHOLE, as the
 * record is written whole today: a column the value leaves out becomes NULL.
 */
export interface WriteRunLimitsInput extends Scoped {
  readonly runId: string;
  /** The run's guards as they must read now (the recorded ones, tightened; or the host's, `override`). */
  readonly limits: Omit<RunLimitColumns, 'limitsSource' | 'limitsVersion'>;
  /**
   * `tightened`: a call tightened the recorded limits (the registry's door, a network's members);
   * `override`: a host that calls the engine itself named the limits and they REPLACE the recorded ones (`run.ts:3412-3416`).
   */
  readonly source: 'tightened' | 'override';
  /** `limits_version` as the writer read it; absent when it was NULL (no write has moved it). The compare-and-set. */
  readonly expectedVersion?: number;
}

/** `written`: the columns and `limits_version + 1` (this version) are stored; `stale`: another writer moved the version, nothing written; `no-run`: no `run_details` row. */
export type LimitsWrite = { readonly outcome: 'written'; readonly version: number } | { readonly outcome: 'stale' } | { readonly outcome: 'no-run' };

/**
 * One `host` row (EKSİK 4): a unit a process holds in hand (a run it executes, a job from its lease to its settle, a
 * fire from its lock to its release), as `gnl pending` lists the work every process holds. `owner` is what the unit
 * is doing, for a person ("the run is executing"). A host row is judged by its process's liveness, never by its age.
 */
export interface HostHoldRow {
  /** `''`: the root scope. */
  readonly orgId: string;
  readonly runId: string;
  readonly processId: string;
  readonly owner: string;
  readonly token: string;
  readonly acquiredAt: ExactTime;
  readonly expiresAt: ExactTime;
}

/** How the admission takes the run's thread (§8 "admit a run"). */
export type ThreadAccess = 'own' | 'sub_agent' | 'continuation';

/** "admit a run" (§8). */
/** The process that executes a run from its birth: a detached start's record, written with the insert of its `runs` row,
 * or by its admission on a row that names no executor. */
export interface Executor { readonly processId: string; readonly holdId: string; /** The run's last event before this execution. */ readonly eventsFromSeq: number }

/**
 * THE CALL THAT EXECUTES A WORKFLOW RUN (workflow-call.ts), kept on the run's row while it does (`holder_process_id`,
 * `holder_hold_id`, with no `exec_status`: that one says a detached executor). A second call is refused while the first
 * lives. `over`: the hold of a call judged gone, which this one takes the place of.
 */
export interface RunCall { readonly processId?: string; readonly holdId: string; readonly over?: string }

/**
 * THE CALL A WRITE IS MADE BY: the hold it entered the run with. A wait, a pause or a failure is written only while the run's row
 * still names it (`taken`: another call took the run over, nothing is written), and only its own write takes it off the row, in
 * the same statement.
 */
export interface ByCall { readonly holdId: string }

export interface AdmitRunInput extends Scoped {
  /** A workflow run's: the call that executes it from here. Another live-looking call on the row: `RunHeldError`, nothing written. */
  readonly call?: RunCall;
  readonly executor?: Executor;
  readonly runId: string;
  /** Who calls (the door's caller). A new run acts for it; an existing run for its recorded owner. */
  readonly caller: Caller;
  readonly kind: RunKind;
  readonly startedBy: StartedBy;
  /** The agent's, workflow's or network's name (`entity_name`). */
  readonly entityName?: string;
  readonly parentRunId?: string;
  readonly parentCallId?: string;
  /** The request's root run (default: the run itself); a request's root inserts its `request_totals` row. */
  readonly requestRootId?: string;
  readonly familyRootId?: string;
  readonly threadId?: string;
  /** Default `own` (`FOR UPDATE`); `sub_agent` reads the parent's thread `FOR SHARE`. */
  readonly threadAccess?: ThreadAccess;
  /** The caller's lock (kind `lock`): the FIRST write of the admission (variant (b)). */
  readonly lock?: HoldTake;
  readonly details?: AdmitDetails;
  /** False: no write-ahead `outcome` is written (no door passes it today; the registry's workflow door writes `running`, as the agent door). Default true. */
  readonly writesOutcome?: boolean;
  /** `'ignore'`: "run a swept id again" (an agent run on a raw id only, PL52a). */
  readonly tombstonePolicy?: 'ignore';
}

/** What an admission did. */
export interface Admitted {
  /**
   * `born`: this call inserted the `runs` row; `admitted`: it admitted a row that had only its birth record;
   * `entered`: the run was admitted before and is entered again (a new attempt); `final`: a run with a final
   * ending (`entersFinal`: a workflow run's, a canceled network run's, or a cancel flag over an outcome that does not say `canceled`), entered without a write (W12).
   */
  readonly outcome: 'born' | 'admitted' | 'entered' | 'final';
  /** Who the run acts for (`actingCaller`). */
  readonly acting: Caller;
  readonly attemptEpoch: number;
  readonly status: RunStatus;
  /**
   * The run's recorded ending as this admission read it, BEFORE its write-ahead `running` (`entered`, `admitted`):
   * `failed`, `completed`, `canceled`, `running` or null. The entry reads what the run was when it entered it here, in
   * the admission's own transaction: read after, a `failed` run already says `running`. Absent on a birth.
   */
  readonly priorOutcome?: string | null;
  /** A `swept` tombstone this admission deleted ("run a swept id again"), or passed (a root-scope row). */
  readonly ranAgain?: 'deleted' | 'passed';
}

/** "a primitive's first write under an id nobody began" (§8; `birthIfMissing`). */
export interface BirthInput extends Scoped {
  readonly executor?: Executor;
  readonly runId: string;
  /** The ctx's identity (no identity: `unknown`). */
  readonly caller: Caller;
  /**
   * THE RUN-ID GATE (the spelling and, for a composed family, the composer's mark): asked after the plain read
   * finds no row, before the birth's transaction; a refusal writes nothing. The gate lives with the engine
   * (`run-id-grammar.ts` `admitRunId`, called only from `run-identity.ts`), so the caller hands it in.
   */
  readonly gate?: (runId: string) => Promise<void>;
}

/** `existed`: the run was there and nothing was written; `born`: this call wrote the birth record. */
export type Birth = { readonly outcome: 'existed' } | { readonly outcome: 'born' | 'lost'; readonly owner: Caller };

/** One run as the run list reads it. */
export interface RunListItem {
  readonly runId: string;
  readonly status: RunStatus;
  readonly kind?: RunKind;
  readonly entityName?: string;
  readonly ownerKind: 'user' | 'staff' | 'unknown';
  readonly subjectId?: string;
  readonly threadId?: string;
  readonly parentRunId?: string;
  readonly createdAt: ExactTime;
  readonly admitted: boolean;
}

/** A keyset place in the run list: the last row's `(created_at, run_id)`. */
export interface RunListPlace { readonly createdAt: ExactTime; readonly runId: string }

/** "list runs by agent" and the run list without one (`listRunsPaged({ agent, status })`). */
export interface ListRunsInput {
  readonly via?: unknown;
  readonly orgId?: string;
  /** `entity_name = :agent AND kind = 'agent'`. */
  readonly agent?: string;
  /** Applied on the walk, before the page is cut. */
  readonly status?: RunStatus;
  readonly order?: 'asc' | 'desc';
  readonly limit?: number;
  readonly after?: RunListPlace;
}

export interface RunListPage {
  readonly items: RunListItem[];
  readonly next?: RunListPlace;
}

/** THE FROZEN REQUEST'S RULE FIELDS, read by the run's key (§9g.1 (2)); `undefined` when the run has no row. */
export interface FrozenRequest {
  readonly actor?: string;
  readonly starter?: string;
  readonly origin?: 'host' | 'door';
  /** `run_details.input IS NOT NULL` (`hasFrozenInput`). */
  readonly hasInput: boolean;
  /** `runs.owner_recorded`. */
  readonly ownerRecorded: boolean;
  /** `run_details.input`, as stored (the processed input), when frozen. */
  readonly input?: { readonly prompt?: unknown; readonly messages?: unknown; readonly system?: unknown };
  readonly inputHash?: Buffer;
  /** `run_details.input_hash_form` as stored, when a hash is. */
  readonly inputHashForm?: string;
  readonly kind?: RunKind;
  readonly wfStatus?: string;
  /** `run_details.wf_input_hash`: a workflow START's input fingerprint (B8, "a workflow run's input fingerprint"), hex. */
  readonly wfInputHash?: string;
  /** `run_details.memory_layout` as stored (today's `:memctx` whole), when frozen with the input. */
  readonly memoryLayout?: unknown;
}

/** One round of "take a thread's turn for a background continuation". */
export interface TurnRound extends Scoped {
  readonly threadId: string;
  readonly runId: string;
  readonly parentRunId: string;
  /**
   * The engine's own reading of the two facts the round judges by, for as long as the store's columns for them are
   * not written on the runtime path: whether the turn's holder is FREE (erased, or not executing with an outcome)
   * and whether any of the thread's other runs EXECUTES. Absent: the store reads them itself (`runs.exec_status`,
   * `runs.outcome`, the `runs` row and the tombstones; design §8). Given: the store still reads the thread's state,
   * the holder, makes the one compare-and-set and lists the thread's other runs (`task:` ids and the continuation
   * itself left out), and asks the judge instead of those columns. The engine passes it until the run's execution
   * record (B5) and its erasure (B6) are the store's.
   */
  readonly judge?: TurnJudge;
}
/** See `TurnRound.judge`. */
export interface TurnJudge {
  /** The holder of the turn (another continuation) is done with it: erased, or its run is over or waits on a human. */
  holderFree(holder: { readonly runId: string; readonly parentRunId: string | null }): Promise<boolean>;
  /** Any of these runs of the thread executes now (here or in another process; a dead process's run counts too). */
  executing(runIds: readonly string[]): Promise<boolean>;
}
/** `taken`: the turn is this continuation's and no other run of the thread executes; `wait`: poll again. */
export type TurnAnswer = { readonly outcome: 'taken' } | { readonly outcome: 'wait'; readonly why: 'held' | 'lost' | 'executing' };

/** The admission domain (`store.admission`). */
export interface AdmissionOps {
  /** "admit a run" (with "the caller's lock", "run a swept id again", "record a run's change for Studio's live feed"). */
  admit(i: AdmitRunInput): Promise<Admitted>;
  /** "a primitive's first write under an id nobody began". */
  birthIfMissing(i: BirthInput): Promise<Birth>;
  /** "a hold's id and start time": insert or take over a `run_holds` row (`acquired_at`, `hold_id`); `held` when it is live. */
  takeHold(i: Scoped & { readonly runId: string; readonly kind: HoldKind; readonly takeover?: HoldTakeover } & HoldTake): Promise<'taken' | 'taken-over' | 'held'>;
  /** A renewal: `expires_at` only, under the holder's token; false when the token no longer holds it. */
  renewHold(i: Scoped & { readonly runId: string; readonly kind: HoldKind; readonly token: string; readonly ttlMs: number; readonly processId?: string }): Promise<boolean>;
  /** A release (§4.1: "a released hold's row is deleted"), by the holder's token; false when the token no longer holds it. */
  releaseHold(i: Scoped & { readonly runId: string; readonly kind: HoldKind; readonly token: string; readonly processId?: string }): Promise<boolean>;
  /** The hold's row as stored (`gnl pending`'s held-work list reads `acquired_at`). */
  readHold(i: Scoped & { readonly runId: string; readonly kind: HoldKind; readonly processId?: string }): Promise<{ owner: string; token: string; holdId?: string; processId?: string; acquiredAt: ExactTime; expiresAt: ExactTime } | undefined>;
  /**
   * Every `host` row (EKSİK 4; `gnl pending` lists the units held by EVERY process, owner ruling 2): the raw store and a
   * root port read every organization, an organization's port its own; refused through a person (an operator's read).
   * In `(org_id, run_id, process_id)` order.
   */
  listHostHolds(i: { readonly via?: unknown }): Promise<HostHoldRow[]>;
  /** "record the model choice": first wins, only with more than one candidate; 0 rows is no error. */
  recordModelChoice(i: Scoped & { readonly runId: string; readonly spec: string; readonly candidates: readonly string[] }): Promise<'written' | 'kept'>;
  /** The model choice as the router reads it: the stored spec when it names a candidate, else `undefined`. */
  readModelChoice(i: Scoped & { readonly runId: string; readonly candidates: readonly string[] }): Promise<string | undefined>;
  /** The run list (by agent, or all), keyset-paged, the status filter before the page is cut. */
  listRuns(i: ListRunsInput): Promise<RunListPage>;
  /** THE FROZEN REQUEST'S RULE FIELDS by the run's key. */
  readFrozenRequest(i: Scoped & { readonly runId: string }): Promise<FrozenRequest | undefined>;
  /** `runOwnerOf` → `RunOwner` (§9g.1 (1b), (2)). */
  runOwnerOf(i: Scoped & { readonly runId: string }): Promise<RunOwner>;
  /** The run's limit columns (absent when NULL); `undefined` without a `run_details` row. */
  readRunLimits(i: Scoped & { readonly runId: string }): Promise<RunLimitColumns | undefined>;
  /**
   * "write a run's limits": compare-and-set on `limits_version` (absent = NULL), the columns replaced whole,
   * `limits_source` = `tightened` or `override`, `limits_version` + 1 (the first write makes it 1). The read is `readRunLimits`.
   */
  writeRunLimits(i: WriteRunLimitsInput): Promise<LimitsWrite>;
  /** One round of "take a thread's turn for a background continuation" (a thread not `live` refuses). */
  takeThreadTurn(i: TurnRound): Promise<TurnAnswer>;
}
