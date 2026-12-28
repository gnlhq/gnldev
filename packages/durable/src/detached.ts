// A RUN DETACHED FROM ITS CALLER — started by a request, executed by the process that took the request,
// followed by anyone, continued by any process when that one is gone.
//
// The request used to BE the run: `await run(...)` inside the HTTP handler. A slow side effect held the
// request open, the client timed out and retried, the retry reached another process, and that process
// judged the first one's claim stale by its age and ran the effect beside it (release audit E6).
//
// Here the request starts the run and follows it:
//
//   · ONE EXECUTION PER RUN. The run's executor record (its `runs` row on the store: `exec_status`, the
//     holder's process and hold) names the process executing the run. A retry of the same run — in this process or another —
//     finds it and FOLLOWS the run instead of starting a second execution. The record is taken over only
//     when its process is dead by the operating system or the database session (process-liveness.ts),
//     never by its age: a frozen process keeps its runs.
//   · EVERY STEP IS AN EVENT in the run's own journal (run-events.ts). The caller that started the run
//     streams it live on the same connection; a caller that left reconnects from its last `seq`;
//     a process that is not executing the run serves it from the journal (woken by a signal — Postgres
//     LISTEN/NOTIFY — or by polling). The run does not depend on any caller: it continues when they leave.
//   · A DEAD EXECUTOR IS REPLACED. Any process (every app process runs the sweep; a dedicated one may)
//     takes a run whose process is gone and continues it from the journal: finished steps replay, the
//     call that was in flight goes through the crash ladder (idempotency key → recover() → a human),
//     never blindly again.
//   · GRACEFUL DRAIN. `drain()`: no new run is accepted, the running tool finishes, no new step starts,
//     the runs are released and another process continues them at once.
//
// This module owns no HTTP: a door (REST, chat, AG-UI, MCP) or a plain script hands it a `launch`.
import { readRunInput, withStoreEntries } from './store-run-view.js';
import { ThreadNotLiveError, unlessPortMissing } from './store/errors.js';
import { decodeStepRecord } from './step-record.js';
import { declaredForHeldAttempt } from './store/steps/rules.js';
import { executingAs, type Executing } from './store/executing.js';
import { asGenerateRecord } from './durable-model.js';
import { refuseUnknownNames } from '@gnldev/options';
import { DETACHED_RUNS_NAMES, FOLLOW_NAMES, EXEC_CANCEL_NAMES } from './option-names.js';
import { randomUUID } from 'node:crypto';
import { type Journal, type ToolAttempt } from './journal.js';
import { interruptsFromSteps } from './agent-stream.js';
import { LIMIT_ERROR_CODES, blockedCodeOf, maskSecrets, RunBusyError } from './errors.js';
import { hearRunFailures } from './run-failures.js';
import { limitBreachFromSteps, blockedFromSteps, isEndingRefusal, surfacedInterrupts } from './run.js';
import { RUN_EVENT_VERSION, DELTA_KINDS, encodePart, errorData, failureDataOf } from './event-codec.js';
import { readRunOutcome, attemptEndOf, failRunOnStore, lostAttempt, runWaits } from './outcome.js';
import { othersLeft } from './process-liveness.js';
import { agentRunCanceled, assertNotCanceled, cancelAgentRun } from './cancel.js';
import {
  beginDrain, bindLiveness, giveBack, isDraining, isProcessLocal, livenessFor, inMemoryLiveness, LivenessUnavailableError,
  within, settledExceptOwn, outsideHeld, type ProcessLiveness,
} from './process-liveness.js';
import { appendRunEvent, endsFollow, lastRunEvent, readRunEvents, readRunEventsBack, type RunEvent, type RunState } from './run-events.js';
import { EXEC_PREFIX, execKey } from './exec-record.js';
import { settleErasedRun } from './model.js';
import { withStartSeat } from './start-seat.js';
import { scopeOf } from './store-scope.js';
import type { CompletionRow } from './store/endings/types.js';
import { displayMillis, exactTimeText } from './store/time.js';
import type { ExecutionRow } from './store/reads/types.js';
import { runOwnerOf, runTargetOf, type RawJournal } from './run-identity.js';
import { erasureBaseline, runErasedSince, assertNotErased, type ErasureBaseline } from './erasure-fence.js';
import { createHash } from 'node:crypto';
import { holderIsLive, newHoldId, holdHere, releaseHold } from './liveness.js';
import { executionGrant, continuesElsewhere, type ExecutionGrant } from './execution-grant.js';
import { LivenessRequiredError } from './contract/errors.js';
import { formatAnswerOf, isStoreUpgradeRefusal } from './own-store-format.js';
export { LivenessRequiredError } from './contract/errors.js';


/** The execution record: which process executes a run, and what another process needs to continue it. */
export interface ExecRecord {
  v: 1;
  runId: string;
  /** The scope the run's journal is in (an organization id), `undefined` for the root. */
  scope?: string;
  /** The process executing it; `status: 'released'` / `'parked'`: none. */
  owner: string;
  /**
   * The execution holding it, in the owner's process (liveness.ts `hold`): held there from the claim
   * until the execution settles. Its own process reads a 'running' record whose execution is no longer
   * here as given up — not as live because the process is.
   */
  hold?: string;
  /** `ending`: the run has ended and its holder still owes the end hook and the notice (read as `running` by `pending()`). */
  status: 'running' | 'parked' | 'released' | 'ending';
  at: number;
  /** The run's attempt epoch as the record was read (what a take is conditioned on). */
  epoch?: number;
  /**
   * What `resume` needs to find how to continue the run elsewhere (an agent's name) — never content and
   * never a person: this record lives in the platform journal, outside every organization's partition.
   * Whom the run is for is the run's own owner record (`:input`), read when it is continued.
   */
  meta?: Record<string, unknown>;
  /** Why a run that nothing will move on its own waits (`parked`): a human's answer, or a launch that failed. */
  reason?: string;
  /** The last event `seq` before this execution's first: where a reader of THIS execution starts. */
  from?: number;
  /**
   * A run parked on a call whose outcome is unknown (`waiting-outcome`): the call's record (`key`, in the
   * run's journal) is what continues it. Any process's sweep continues the run as soon as that record holds
   * a result (a late attempt's, an operator's), and at `nextAt` to ask the tool again (`asks` so far,
   * backing off, at most OUTCOME_ASKS times — then only a result moves it, and `pending` says a person is needed).
   * `person`: the outcome question of a call whose process died mid-body — a person's to answer
   * (`declareInDoubtDone` / `declareInDoubtNotDone`): a caller's repeat re-asks it like any question.
   */
  awaits?: { key: string; toolCallId?: string; asks: number; nextAt: number; person?: true; woken?: true };
}

/**
 * What starts or continues a run: an agent stream (a `streamDurable` / registry `stream` result). The
 * function itself may carry `end` (`LaunchEnd`): work that belongs to the run's ENDING, done by whichever
 * execution ends it — read off the launch, never off what it returns, so an execution that only closes a
 * run (it launches nothing) finds it as the one that ran it does.
 */
export type Launch = ((signal: AbortSignal) => Promise<unknown>) & { end?: LaunchEnd };

/**
 * A run's ending work (a background task's wake, deferred.ts): called when an execution ends the run
 * completed or failed — also an execution that only closes a run whose previous process died after its
 * end — before the execution record goes. Until it returns, the run is not over: a process that dies in
 * it leaves the record to be taken over, and a throw RELEASES the record (the next sweep, here or in
 * another process, ends the run again and calls it again). So it is called at least once per ending, and
 * must be idempotent; what it starts is kept to once by its own ids.
 */
/**
 * What a cancel did (`DetachedRuns.cancel`, `gnl.cancel`): `'delivered'` (stopped now in this process), `'recorded'`
 * (the cancel record stands; the process executing the run, if any, stops it at its next event), or `{ ended }` (the
 * run had already ended, `completed` or `failed`: nothing was written).
 */
export type RunCancelAnswer = 'delivered' | 'recorded' | { readonly ended: 'completed' | 'failed' };

export type LaunchEnd = (state: 'completed' | 'failed', signal: AbortSignal) => Promise<void>;

/** Cross-process wake-up for followers (optional; followers poll without it). */
export interface RunSignal {
  notify(key: string): Promise<void>;
  subscribe(onKey: (key: string) => void): Promise<void>;
}

export interface DetachedRunsOptions {
  /** Where the execution records live: the platform (unscoped) journal every process shares. */
  journal: Journal;
  /** The journal a scope's runs are in (default: `journal` for every scope). */
  journalFor?: (scope: string | undefined) => Journal;
  /** How a process that did not start a run continues it (takeover, approval): its launch. */
  resume: (rec: ExecRecord, journal: Journal) => Launch | Promise<Launch>;
  /** This process's liveness (default: the installed one, else an in-memory one — single process). */
  liveness?: ProcessLiveness;
  signal?: RunSignal;
  /** Poll interval of a follower in a process that is not executing the run. Default 200 ms. */
  pollMs?: number;
  /** Sweep interval (takeover of runs whose process is gone). Default 1 s; 0: no sweeper here. */
  sweepMs?: number;
  /**
   * Deltas within this window are one event in the store (the first of a step is written at once).
   * Default 1 s: measured on Postgres (ADR-0008), 30 ms wrote 337–355 KB of WAL per
   * 30 s answer, 1 s wrote 34–41 KB at the same throughput. A reader in the executing process does not
   * wait for the window: it reads each delta from memory as it is produced.
   */
  coalesceMs?: number;
  /**
   * A run waiting on a call's unknown outcome is continued to ask the tool again after this, doubling each
   * time (at most 5 min apart, OUTCOME_ASKS times). It is never what decides the outcome: a result recorded
   * for the call continues the run whenever it arrives. Default 2 s.
   */
  outcomeAskMs?: number;
  /**
   * Completion notice: at least once per ENDING of a run (completed, failed or canceled). `id` names the ending,
   * `<scope>/<runId>@<when it ended>` (UTC, six digits of a second, the store's clock, the same form on every store):
   * the same in every delivery of that ending, whichever process delivers it, and a new one when a failed run is run
   * again and ends again. So a receiver that drops an `id` it has seen drops repeats and nothing else. An ending carried
   * from an older version with no recorded moment has the id `<scope>/<runId>`: a run has at most one, since every
   * ending written by this version records its moment.
   */
  onComplete?: (c: { id: string; runId: string; scope?: string; state: RunState }) => Promise<void>;
  /**
   * Which scopes this process can continue (its sweep takes over only these). Default: every scope.
   * A scope with no registered journal here is somebody else's to continue — `pending()` names it.
   */
  handles?: (scope: string | undefined) => boolean;
}

/**
 * What `start` is given. `admit`: the question "may this caller act on this run?" — asked of the owner of
 * that rule (the engine's admission, `admitAgentRun`) EVERY time, before a run is executed, taken over,
 * resumed or attached to. This module keeps no rule of its own about whose a run is.
 */
export interface StartRequest { runId: string; scope?: string; launch: Launch; admit?: () => Promise<void>; meta?: Record<string, unknown>; resumeIntent?: boolean; onWaiting?: () => void }

/** A canceled run's launch when it is taken over to write its ending: it runs nothing (executeBody ends it from its outcome first). */
const closesCanceled: Launch = async () => ({ fullStream: (async function* () { /* nothing: the run is canceled */ })() });

/** Whether the run's last event is its `canceled` ending (`executeBody` writes it, then the record goes). */
async function endedCanceled(journal: Journal, runId: string): Promise<boolean> {
  const last = await lastRunEvent(journal, runId);
  return last?.kind === 'status' && (last.data as { state?: unknown }).state === 'canceled';
}

/**
 * Whether the run has a PAST: its event log has an event, or a model step or tool call of it is recorded. A
 * run's `outcome` record says nothing of that — it is written when the run is begun, before its first step —
 * so "no step ever ran" is read from the steps themselves. The one exception goes to the SAFE side: an
 * outcome with no recorded input is a run this engine did not begin (the engine writes the input first), so
 * nothing says it never ran, and it counts as having a past — parked for a person, never silently dropped.
 */
async function runHasPast(journal: Journal, runId: string): Promise<boolean> {
  if (await lastRunEvent(journal, runId)) return true;
  const s = await scopeOf(journal, 'runHasPast');
  return (await s.store.steps.readRun({ ...s.at, runId })).length > 0;
}

/** The run's executor record on the store (its `runs` row's executor columns), `undefined` when the run has no row. */
async function readExec(journal: Journal, runId: string): Promise<CompletionRow | undefined> {
  const s = await scopeOf(journal, 'DetachedRuns');
  return s.store.endings.readCompletion({ ...s.at, runId });
}

/** What continues a run elsewhere (`resume`), from its row: the agent's name and, for a background call's run, which kind. */
function metaOf(row: { entityName: string | null; startedBy: string | null }): Record<string, unknown> | undefined {
  if (row.entityName === null) return undefined;
  const deferred = row.startedBy === 'task' ? 'task' : row.startedBy === 'continuation' ? 'continuation' : undefined;
  return { agent: row.entityName, ...(deferred ? { deferred } : {}) };
}

/** The executor record as `ExecRecord` (what `resume` and `pending()` read); `undefined` for a row with no record. */
function recordOf(runId: string, scope: string | undefined, row: CompletionRow | ExecutionRow): ExecRecord | undefined {
  const status = 'execStatus' in row ? row.execStatus : null;
  if (status === null) return undefined;
  const meta = metaOf(row);
  const key = 'awaitsKey' in row && row.awaitsKey !== null ? row.awaitsKey : row.awaitsCallId;
  return {
    v: 1, runId, ...(scope !== undefined ? { scope } : {}), owner: row.holderProcessId ?? row.lastHolder ?? '', ...(row.holderHoldId !== null ? { hold: row.holderHoldId } : {}),
    status, at: 0, epoch: row.attemptEpoch, from: 'eventsFromSeq' in row ? row.eventsFromSeq ?? 0 : 0, ...(meta ? { meta } : {}), ...(row.parkedReason !== null ? { reason: row.parkedReason } : {}),
    ...(key !== null && row.awaitsCallId !== null ? { awaits: { key, toolCallId: row.awaitsCallId, asks: row.awaitsAsks ?? 0, nextAt: row.awaitsNextAtMs ?? 0, ...(row.awaitsPerson ? { person: true as const } : {}), ...(row.awaitsWoken ? { woken: true as const } : {}) } } : {}),
  };
}

/** The reason a failed launch parks a run with (`execute`); a run parked on a call's outcome keeps `awaits` and is retried. */
const NOT_CONTINUED = 'could not be continued: ';
/** What became of a record through this process's writes in its last failed launch, kept per record key (`DetachedRuns.fates`) so the sweep's operator line says what happened without asking the store a second time. */
type Fate = 'released-upgrade' | 'released' | 'removed' | 'parked';
/**
 * A FINAL refusal of a thread in an error or its causes: `ThreadNotLiveError` of a thread being deleted (`deleting`) or
 * not there (`absent`) — neither comes back. A copy being built (`building`) becomes live: not final, tried again.
 */
function threadNeverLive(e: unknown): ThreadNotLiveError | undefined {
  for (let x = e, n = 0; x !== null && x !== undefined && n < 8; x = (x as { cause?: unknown }).cause, n++) {
    if (x instanceof ThreadNotLiveError) return x.state === 'deleting' || x.state === 'absent' ? x : undefined;
  }
  return undefined;
}
const notContinued = (rec: ExecRecord): boolean => rec.status === 'parked' && !rec.awaits && typeof rec.reason === 'string' && rec.reason.startsWith(NOT_CONTINUED);
/** How many idle checks a reader waits for the ending of a run a direct call works on (2 s each: a minute, as `pending`'s quiet time). */
const DIRECT_WAITS = 30;
/** What a reader of such a run is told when that ending did not come (not in the log): the run may still be worked on. */
function notFollowable(runId: string, seq: number): RunEvent {
  return {
    v: RUN_EVENT_VERSION, seq, kind: 'status', step: -1, at: Date.now(),
    data: {
      state: 'failed',
      error: {
        name: 'RunBusyError', code: 'run_busy',
        message: `@gnldev/durable: run '${runId}' has no ending yet, and no execution of it can be followed: a direct call (resumeRun, runDurable) works on it, or its process is gone. ` +
          'Follow it again later, or start it again with the same runId.',
      },
    },
  };
}
/** The ending a follower of such a run reads (not in the log): a failure that says the run waits for an operator. */
function notContinuedEnding(runId: string, seq: number): RunEvent {
  return {
    v: RUN_EVENT_VERSION, seq, kind: 'status', step: -1, at: Date.now(),
    data: {
      state: 'failed',
      error: {
        name: 'RunNotContinuedError', code: 'run_not_continued',
        message: `@gnldev/durable: run '${runId}' stopped part-way and could not be continued — nothing was run again. ` +
          'It waits for an operator (the server logged why); sending the same request again does not move it.',
      },
    },
  };
}

export type StartState = 'started' | 'attached' | 'took-over' | 'resumed' | 'finished' | 'parked';

/**
 * What `start` found and where its caller reads from: `from` is the last event before the execution the
 * caller is joining (or, for a run that is over or waiting, before its last ending) — so a follow from
 * there sees this execution and its ending, never an earlier attempt's ending.
 */
export interface Started { runId: string; state: StartState; from: number }

/** Refused start: the process is draining (a door answers 503). */
export class DrainingError extends Error {
  readonly code = 'draining';
  constructor() { super('@gnldev/durable: this process is shutting down and accepts no new run'); this.name = 'DrainingError'; }
}

interface Local {
  key: string;
  runId: string;
  journal: Journal;
  /** This execution's right to run (execution-grant.ts): its launch's signal, and why it was stopped. */
  grant: ExecutionGrant;
  next: number;
  /** Events this execution appended, for followers in this process (no store read). */
  log: RunEvent[];
  firstSeq: number;
  wake: Set<() => void>;
  done: Promise<void>;
  /** The erasure state at its start, the last fence check, and whether it found the run erased. */
  baseline?: ErasureBaseline;
  fenceAt: number;
  erased: boolean;
  /** When this execution last read its run's cancel record (`obeyCancel`). */
  cancelAt: number;
  /** What this execution's launch and stream run inside: an admission in there is this execution's own. */
  readonly executing: Executing;
  /** The delta segment produced and not yet written (event `afterSeq + 1` once it is): what a reader here sees live. */
  live?: { afterSeq: number; kind: string; step: number; data: { id?: string; text: string } };
  /** The launch's ending work (`LaunchEnd`). */
  end?: LaunchEnd;
  /** The call this execution stopped on with its outcome unknown (`waiting-outcome`). */
  awaits?: { key: string; toolCallId?: string; person?: true };
  /** Another call of its run got ahead of it (`lostAttempt`): given back, and continued at once (`continueLost`). */
  lost?: boolean;
  /** Its ending is decided (and about to be, or already, in the log): nothing more of it is to be followed. */
  ending?: boolean;
  /** That ending ends the run (completed, failed, canceled): a start waits for it to settle and reads the settled run. */
  final?: boolean;
  /**
   * It ended while another call works on its run, so the run has not (`goesOnElsewhere`): what it told its own caller (`failed`), or
   * nothing yet (`completed`: it stopped before the answer). Another reader reads the run on, from the store.
   */
  left?: 'failed' | 'completed';
}

/**
 * How long an answer waits for an ended execution to give its run back (its record parked) before it is
 * refused as busy. The park is one write after the ending; this bounds a process frozen between the two.
 */
const ENDING_SETTLE_MS = 5_000;

/** The clear of an ending's record, tried at once and again after these waits before the ending is given back (closeEnding). */
const CLEAR_RETRY_MS = [0, 100, 1_000] as const;
/** The `run_waits` key of the executor's park ("suspend a step (a wait)" with its park): one per run, rewritten by each park. */
const EXEC_PARK_WAIT = 'exec-park';
/** How long a start with no row yet holds its run id (a `lease` hold) while its launch's admission bears the row. */
const START_GUARD_MS = 60_000;

/** The wait for a run's row another transaction holds (`skipped`): 5 ms doubling to 100 ms a call, RunBusyError past ENDING_SETTLE_MS. */
function waitForLockedRow(runId: string, retry: string): () => Promise<void> {
  let until: number | undefined;
  let wait = 5;
  return async () => {
    until ??= Date.now() + ENDING_SETTLE_MS;
    if (Date.now() >= until) throw new RunBusyError(`@gnldev/durable: run '${runId}' is held by another transaction and was not given free in time — retry ${retry} shortly`);
    await new Promise((r) => setTimeout(r, wait));
    wait = Math.min(wait * 2, 100);
  };
}

/** How often (at most) an executor reads its run's erasure fence before an append. */
const FENCE_EVERY_MS = 250;


/** Run endings that wait on a human decision rather than end the run (the crash ladder's last rung). */
const ASKS_A_HUMAN = new Set(['side_effect_retry_blocked']);
/** The ending that waits on a call's outcome (OutcomeUnknownError): the call's recorded result continues the run. */
const WAITS_FOR_OUTCOME = 'outcome_unknown';
/** How many times a run waiting on an outcome is continued to ask the tool again, and the longest gap between two. */
const OUTCOME_ASKS = 12;
/**
 * How often a process looks at a call parked on a PERSON's answer by itself, in case its wake was lost (the
 * answer wakes the run: pending-work marks the execution record). A run suspended on an approval is never
 * looked at by the sweep; this is the slow net under the wake, not a poll.
 */
const PERSON_SAFETY_MS = 300_000;
const OUTCOME_ASK_MAX_MS = 300_000;
/** A call's record that answers it (durable-tool.ts `isDone`, or a question asked since). */
const ANSWERED = new Set(['succeeded', 'denied', 'skipped', 'reflected', 'refused', 'suspended']);
// The cross-process signal is one channel every process of every organization shares: it carries a
// hash of the run, never its organization or its id (a run id can carry a person's name).
const wakeKey = (scope: string | undefined, runId: string) => createHash('sha256').update(`${scope ?? ''}/${runId}`).digest('hex').slice(0, 32);
/** The nudge a cancel sends on the same channel: "read this run's cancel record now" — never the decision itself. */
const STOP_NUDGE = 'stop:';

export class DetachedRuns {
  readonly liveness: ProcessLiveness;
  private readonly local = new Map<string, Local>();
  /** When this process last looked at a person-parked call itself (the safety net under its wake). */
  private readonly personChecked = new Map<string, number>();
  private readonly starting = new Map<string, Promise<Started>>();
  /** Starts of each run in their admission (before `starting` holds them): the sweep takes none of these runs meanwhile. */
  private readonly admitting = new Map<string, number>();
  /**
   * ANSWERS QUEUED BEHIND AN EXECUTION HERE (`start`): a request carrying an answer that met an execution of its run in
   * this process, which was not started with it. Each is started, in arrival order, once the execution before it is done.
   */
  private readonly answersAfter = new Map<string, StartRequest[]>();
  private readonly remoteWake = new Map<string, Set<() => void>>();
  private draining = false;
  private sweeper: ReturnType<typeof setInterval> | undefined;
  private sweeping = false;
  /** The sweep under way, settled when it is over. */
  private swept: Promise<void> | undefined;
  /** Aborted when this executor drains: an execution that waits for another call of its run gives the run back. */
  private readonly leaving = new AbortController();
  /** The sweep interval: the first gap of a refused launch's backoff (`refused`). */
  private readonly sweepEvery: number;
  private subscribed: Promise<void> | undefined;
  /** Store statements this object issued (measurement). */
  stats = { appends: 0, reads: 0, execWrites: 0, notifies: 0 };

  constructor(private readonly opts: DetachedRunsOptions) {
    refuseUnknownNames('DetachedRuns', opts, DETACHED_RUNS_NAMES);
    // In-memory liveness answers "dead" for every id that is not this process's. That is true only of
    // a journal no other process can reach; on a shared store it made another process's sweep take a
    // LIVE run over and execute it a second time beside its owner (T1). Refused instead.
    const given = opts.liveness ?? livenessFor(opts.journal);
    if (!given && !isProcessLocal(opts.journal)) throw new LivenessRequiredError();
    this.liveness = given ?? inMemoryLiveness();
    // It answers for this store from here on: every stamp written into it carries its id (process-liveness.ts).
    bindLiveness(opts.journal, this.liveness);
    const every = opts.sweepMs ?? 1_000;
    this.sweepEvery = every;
    if (every > 0) {
      // Outside any held unit: the sweeper outlives the call that built this executor, and what it starts is nobody's part.
      this.sweeper = outsideHeld(() => setInterval(() => { void this.sweep().catch((e) => console.warn('@gnldev/durable: sweep failed:', e)); }, every));
      this.sweeper.unref?.();
    }
  }

  /** Whether a record's holder still holds it (liveness.ts `holderIsLive`) — asked of THIS executor's liveness (the store's). */
  private alive(rec: Pick<ExecRecord, 'owner' | 'hold'>, onWait?: () => void): Promise<boolean | undefined> {
    return holderIsLive({ proc: rec.owner, hold: rec.hold }, this.opts.journal, this.liveness, onWait);
  }

  private journalOf(scope: string | undefined): Journal {
    return this.opts.journalFor ? this.opts.journalFor(scope) : this.opts.journal;
  }

  /**
   * Starts the run, or joins it: a run already executing (here or in a live process) is FOLLOWED, never
   * executed twice; a run whose process is gone is taken over; a run waiting on a human is continued
   * only when `resumeIntent` (the request carries the answer). Never waits for the run. A request carrying an answer
   * that finds the run executing in THIS process is attached to that execution, and its answer is applied after it
   * (the run is started again with it once that execution is done: `answerAfter`), never dropped.
   */
  async start(req: StartRequest): Promise<Started> {
    if (this.draining || isDraining()) throw new DrainingError();
    const key = execKey(req.scope, req.runId);
    // WHOSE run: the engine's answer, before anything here is written or joined. For a new run it is
    // also its birth (the owner record, first writer wins), so a second caller racing the first for an
    // unborn id loses there — before an execution record exists to be attached to. While it is asked, this
    // process's sweep does not take the run over (`admitting`): a run parked on a question whose answer this
    // start carries is continued by this start, not by a sweep that has no answer.
    this.admitting.set(key, (this.admitting.get(key) ?? 0) + 1);
    try { await req.admit?.(); } finally {
      const n = (this.admitting.get(key) ?? 1) - 1;
      if (n > 0) this.admitting.set(key, n); else this.admitting.delete(key);
    }
    const loc = this.local.get(key);
    // AN ANSWER NEVER JOINS AN EXECUTION THAT HAS ENDED. The caller is told the question as soon as the
    // ending is in the log; the record is parked a moment later. An answer arriving in between, attached,
    // read that ending again — the question, asked again, and the answer dropped (seen in the upgrade test
    // U4; 5 of 1,000 rounds on Postgres under load). It waits for the execution to end, then continues it.
    // A START NEVER JOINS AN EXECUTION THAT ENDED THE RUN either: it waits for that ending to settle (the hook, the
    // notice, the clear) and answers from the settled run — `finished` for a run that is over, a new execution for the
    // retry of a failed one — never the earlier execution's ending read again.
    // AN ANSWER IS NEVER DROPPED: a request carrying one (`resumeIntent`) that meets an execution here which was not
    // started with it is attached to that execution at once, as any start is, and its answer is QUEUED: once that
    // execution is done, the run is started again with the answer, in this process, by the same start (`answerAfter`).
    // Queuing writes nothing and spends no attempt; the run is still executed once at a time.
    if (loc && !loc.final && !(req.resumeIntent && loc.ending)) {
      if (req.resumeIntent) this.answerAfter(key, loc, req);
      return { runId: req.runId, state: 'attached', from: loc.firstSeq - 1 };
    }
    if (loc) await loc.done;
    const inFlight = this.starting.get(key);
    if (inFlight) return inFlight.then((r) => ({ ...r, state: 'attached' as StartState }));
    const p = this.startOnce(key, req).finally(() => this.starting.delete(key));
    this.starting.set(key, p);
    return p;
  }

  /**
   * Queues `req`'s answer behind the execution `loc` of its run: when it is done, the run is started with the answer
   * (`start`, its admission already asked), and so for each answer queued meanwhile, in arrival order — each after the
   * execution before it, so no two run at once. An answer that finds the run over meets what a late answer meets
   * (`startOnce`: `finished`). A follower of the run does not stop at a pause while an answer is queued (`follow`).
   */
  private answerAfter(key: string, loc: Local, req: StartRequest): void {
    const queued = this.answersAfter.get(key);
    if (queued) { queued.push(req); return; }
    const list = [req];
    this.answersAfter.set(key, list);
    void (async () => {
      let before: Local | undefined = loc;
      while (list.length) {
        if (before) await before.done.catch(() => undefined);
        const next = list.shift()!;
        try {
          // `start` again: an execution that began here meanwhile queues it behind that one (pushed onto this list).
          const { admit: _asked, ...again } = next;
          await this.start(again);
        } catch (e) {
          console.warn(`@gnldev/durable: an answer to run '${next.runId}' queued behind its execution here could not be applied: ${String((e as Error)?.message ?? e).split('\n')[0]!.trim()} (send it again)`);
        }
        before = this.local.get(key);
      }
    })().finally(() => { if (this.answersAfter.get(key) === list) this.answersAfter.delete(key); });
  }

  private async startOnce(key: string, req: StartRequest): Promise<Started> {
    // A process that cannot prove it holds its own lock is read as dead by the others: a run it started
    // now would be theirs to take over at once — executed twice. It starts and attaches nothing.
    if (!(await this.liveness.confirm())) throw new LivenessUnavailableError();
    const runJournal = this.journalOf(req.scope);
    const s = await scopeOf(runJournal, 'DetachedRuns.start');
    // Held here before it is written (liveness.ts): a reader in this process never sees it written and not held.
    const hold = (): string => { const h = newHoldId(); holdHere(h, this.opts.journal); return h; };
    const holder = (h: string) => ({ processId: this.liveness.id, holdId: h });
    const mine = (h: string, from: number, epoch: number, row?: CompletionRow): ExecRecord => ({
      ...(row ? recordOf(req.runId, req.scope, row) : undefined), v: 1, runId: req.runId, ...(req.scope !== undefined ? { scope: req.scope } : {}),
      owner: this.liveness.id, hold: h, status: 'running', at: Date.now(), from, epoch, ...(req.meta ? { meta: req.meta } : row && metaOf(row) ? { meta: metaOf(row) } : {}),
    });
    // A run that is over (or waits on a human): its reader reads its last execution, whole.
    const before = () => lastExecutionStart(runJournal, req.runId);
    // Over: completed. An answer (resumeIntent) sent to an over run is an answer already used:
    // there is no question left to release, so it starts nothing and its reader reads the last execution,
    // whole (the final answer again). A FAILED run is not over — its retry does fresh work (the engine's rule,
    // runResumeGates): a new call starts it again. A CANCELED run is over only once its log says so
    // (`endedCanceled` below): one canceled while nothing executed it (parked on a question) has a log that
    // still ends `waiting-approval`, and reading that execution back told an answer sent after the cancel
    // that the run still waits. It is taken over instead, and its execution writes the `canceled` ending.
    const isOver = async () => { const o = await readRunOutcome(runJournal, req.runId); return o?.status === 'completed'; };
    // What a taken-over execution launches: nothing for a canceled run (executeBody closes it from its
    // outcome before it reads any stream: the `canceled` ending, through this one writer), else the run.
    const launchOf = async (): Promise<Launch> => (await readRunOutcome(runJournal, req.runId))?.status === 'canceled' ? closesCanceled : req.launch;
    // A ROW ANOTHER TRANSACTION HOLDS THIS MOMENT (`skipped`: SKIP LOCKED on Postgres and MySQL) is not a lost round:
    // the start waits for it (5 ms doubling to 100 ms, as `recordMoves`) and reads it again. Before, eight such rounds
    // passed in milliseconds and the start fell through to the log read from 0: an answer read the earlier question
    // again and was dropped. Past ENDING_SETTLE_MS the request is refused as busy (retried, never dropped).
    const rowFree = waitForLockedRow(req.runId, req.resumeIntent ? 'the answer' : 'the call');
    for (let round = 0; round < 8; round++) {
      const row = await readExec(runJournal, req.runId);
      if (row === undefined || row.execStatus === null) {
        // A deleted run is never started again, whoever names it (an `admit` says so too; without one
        // this is the only check).
        await assertNotErased(runJournal, req.runId, undefined);
        if (await isOver()) return { runId: req.runId, state: 'finished', from: await before() };
        // A run that ENDED canceled is over, answered or not: its reader reads that ending (the same
        // `run_canceled` a follower of it was told), not a refusal thrown before there is a stream to put
        // it in. A canceled run never resumes, so an answer for it reads the same ending.
        if (await endedCanceled(runJournal, req.runId)) return { runId: req.runId, state: 'finished', from: await before() };
        // A CANCEL OVER AN OUTCOME THAT DOES NOT SAY SO (a failed child its parent's cancel reached, an older version's
        // row): the launch would be refused by this same question at its entry. It is asked BEFORE the executor is taken,
        // so a refused start writes nothing: taken first, every retry moved the run's last activity, and retention with
        // it. An outcome `canceled` with no ending in its log is taken once, to write that ending.
        if (row?.canceled && row.outcome !== 'canceled') await assertNotCanceled(runJournal, req.runId);
        const h = hold();
        this.stats.execWrites++;
        if (row === undefined) {
          // NO ROW YET (a start with no `admit`: the launch's admission is the run's birth). The start is guarded by a
          // `lease` hold on the run id until the launch has born the row and the record is written on it: a second
          // starter meets the hold and attaches, as it met today's record.
          const token = h;
          const got = await s.store.admission.takeHold({ ...s.at, runId: req.runId, kind: 'lease', owner: this.liveness.id, token, ttlMs: START_GUARD_MS, processId: this.liveness.id, holdId: h });
          if (got === 'held') { releaseHold(h, this.opts.journal); return { runId: req.runId, state: 'attached', from: 0 }; }
          const from = (await lastRunEvent(runJournal, req.runId))?.seq ?? 0;
          const rec = mine(h, from, 0);
          try { await this.execute(key, rec, runJournal, req.launch, { guard: token }); } finally { this.fates.delete(key); }
          return { runId: req.runId, state: 'started', from };
        }
        const t = await s.store.steps.takeOver({ ...s.at, runId: req.runId, seenEpoch: row.attemptEpoch, from: { none: true }, holder: holder(h) });
        if (t.outcome === 'taken') {
          const rec = mine(h, t.eventsFromSeq, t.attemptEpoch, row);
          try { await this.execute(key, rec, runJournal, await launchOf()); } finally { this.fates.delete(key); }
          return { runId: req.runId, state: 'started', from: t.eventsFromSeq };
        }
        releaseHold(h, this.opts.journal);
        if (t.outcome === 'skipped') { await rowFree(); round--; }
        continue;
      }
      const cur = recordOf(req.runId, req.scope, row)!;
      if (row.execStatus === 'running' || row.execStatus === 'ending') {
        // `onWaiting`: the holder's lock is gone and its grace runs — the caller can tell its reader it is waiting for a takeover.
        const live = row.holderProcessId === null ? false : await this.alive(cur, req.onWaiting);
        if (live !== false) {
          // An answer and an execution (here or in another process) whose ending is already in the log:
          // the same moment as above, seen through the store. Wait for its record to move, then read again.
          // A FAILED run whose ending is still owed (`ending`) is not resumed before it is delivered (RunBusyError).
          // A FAILED RUN IN ITS ENDING (`ending`: the failure is recorded, its hook, notice and clear under way) is not
          // attached to: a start of it is its retry, which waits for that ending to settle and starts afresh — it never
          // reads the earlier attempt's failure again. A run that ended otherwise is attached to: its follower reads that
          // ending, published once it has settled.
          // AN ANSWER IS NOT ATTACHED TO AN EXECUTION IT DOES NOT REACH: that execution was not started with it, and one
          // that parks on the question again would answer the follower with that question, the answer dropped. One
          // executing here (begun since `start` looked) queues it, as `start` does (`answerAfter`). One in another
          // process has no queue for it: the answer waits for the record to move (that execution ends, parks, or its
          // process is gone) and reads again; past ENDING_SETTLE_MS it is refused as busy (retried, never dropped).
          const here = req.resumeIntent ? this.local.get(key) : undefined;
          if (here && !here.final && !here.ending) {
            this.answerAfter(key, here, req);
            return { runId: req.runId, state: 'attached', from: here.firstSeq - 1 };
          }
          const elsewhere = req.resumeIntent === true;
          const settling = elsewhere || (row.execStatus === 'ending' && (await readRunOutcome(runJournal, req.runId))?.status === 'failed')
            || (req.resumeIntent && (await endedSince(runJournal, req.runId, row.eventsFromSeq ?? 0)));
          if (!settling) return { runId: req.runId, state: 'attached', from: row.eventsFromSeq ?? 0 };
          await this.recordMoves(runJournal, row, req.runId, elsewhere ? 'is executing elsewhere and has not given the run back yet' : undefined);
          round--;
          continue;
        }
        if (row.execStatus === 'ending') {
          // Its holder is gone in its ending: the ending is taken over and closed here (the hook and the notice again).
          if (await this.takeEnding(key, runJournal, row, req.scope, req.runId)) return { runId: req.runId, state: 'took-over', from: await before() };
          continue;
        }
      } else if (row.execStatus === 'parked' && !req.resumeIntent && ((cur.awaits && !cur.awaits.person) || notContinued(cur))) {
        // Parked on a call's outcome (the sweep asks the tool again) or on a launch that failed: nothing a
        // caller's repeat would change. A run parked on a QUESTION is different — see below; the outcome
        // question a person answers (`awaits.person`) is one.
        return { runId: req.runId, state: 'parked', from: await before() };
      }
      // Its process is gone, it was released by a draining process, a human's answer arrived, or a question
      // is asked again: a run parked on a question answers a repeat by evaluating it NOW (the replay runs no
      // model and no tool; the question is built from today's journal, not read back from the day it was
      // first asked — it may have been settled by another run's work since, and the question must say so).
      if (await runErasedSince(runJournal, req.runId, undefined)) continue;
      const h = hold();
      this.stats.execWrites++;
      const from = row.execStatus === 'parked' ? { parked: true as const } : row.execStatus === 'released' ? { released: true as const } : { deadProcessId: row.holderProcessId! };
      const t = await s.store.steps.takeOver({ ...s.at, runId: req.runId, seenEpoch: row.attemptEpoch, from, holder: holder(h) });
      if (t.outcome === 'taken') {
        const rec = mine(h, t.eventsFromSeq, t.attemptEpoch, row);
        // The fate is for the sweep's operator line only; a start has no reader for it.
        try { await this.execute(key, rec, runJournal, await launchOf()); } finally { this.fates.delete(key); }
        return { runId: req.runId, state: row.execStatus === 'parked' ? 'resumed' : 'took-over', from: t.eventsFromSeq };
      }
      releaseHold(h, this.opts.journal);
      if (t.outcome === 'skipped') { await rowFree(); round--; }
    }
    // THE ROUNDS ARE SPENT (each lost to another taker, or the run's row kept moving). The log is never read from 0
    // here: that is the run's FIRST execution, and its earlier ending (a question, a failure) would answer this
    // request as if it were today's. A plain start follows an execution that is running now, from where it began;
    // anything else, and any answer (an execution it was not started with would drop it), is refused as busy.
    await assertNotErased(runJournal, req.runId, undefined);
    const last = await readExec(runJournal, req.runId);
    if (!req.resumeIntent && last?.execStatus === 'running' && last.holderProcessId !== null
      && (await this.alive(recordOf(req.runId, req.scope, last)!)) !== false) {
      return { runId: req.runId, state: 'attached', from: last.eventsFromSeq ?? 0 };
    }
    throw new RunBusyError(`@gnldev/durable: run '${req.runId}' kept changing hands while it was started — retry ${req.resumeIntent ? 'the answer' : 'the call'} shortly`);
  }

  /**
   * Waits until the run's executor record is no longer `cur` (an ended execution delivers its ending and clears it,
   * parks it, or its process is gone and it is taken over). Refused as busy past ENDING_SETTLE_MS: an answer is never
   * dropped silently — the caller retries it.
   */
  private async recordMoves(journal: Journal, cur: CompletionRow, runId: string, why = 'ended its last execution and has not given the run back yet'): Promise<void> {
    const until = Date.now() + ENDING_SETTLE_MS;
    for (let wait = 5; Date.now() < until; wait = Math.min(wait * 2, 100)) {
      await new Promise((r) => setTimeout(r, wait));
      const now = await readExec(journal, runId);
      if (now?.execStatus !== cur.execStatus || now?.holderHoldId !== cur.holderHoldId || now?.attemptEpoch !== cur.attemptEpoch) return;
      if (now.holderProcessId === null || (await this.alive(recordOf(runId, undefined, now)!)) === false) return;
    }
    throw new RunBusyError(`@gnldev/durable: run '${runId}' ${why} — retry the answer shortly`);
  }

  /**
   * Takes over the ENDING of a run whose holder is gone (or gave it back) and closes it here: the run's last status
   * event when the log lacks it, its end hook, its notice (at least once), then THE CLEAR. Nothing of the run is
   * executed again. True when this process took it. A run that RUNS AGAIN (it failed and was retried before its ending was
   * closed) has not ended: the store gives its record back to an execution to continue, or clears it (`TakeOverEndingInput`).
   */
  private async takeEnding(key: string, journal: Journal, row: CompletionRow | ExecutionRow, scope: string | undefined, runId: string): Promise<boolean> {
    const s = await scopeOf(journal, 'DetachedRuns.takeEnding');
    const h = newHoldId();
    holdHere(h, this.opts.journal);
    const from = row.holderProcessId === null ? { noHolder: true as const } : { deadProcessId: row.holderProcessId };
    const t = await s.store.endings.takeOverEnding({ ...s.at, runId, seenEpoch: row.attemptEpoch, from, holder: { processId: this.liveness.id, holdId: h } });
    if (t.outcome !== 'taken') { releaseHold(h, this.opts.journal); return false; }
    try {
      // As the takeover's own transaction read it: a caller may have started the run again since.
      const state: RunState = t.ended;
      const o = await readRunOutcome(journal, runId);
      const rec: ExecRecord = { ...recordOf(runId, scope, row)!, owner: this.liveness.id, hold: h, status: 'ending', epoch: t.attemptEpoch, at: Date.now() };
      // The end hook is the launch's own (`LaunchEnd`, given with the launch): asked of `resume`, never launched.
      let end: LaunchEnd | undefined;
      if (state !== 'canceled') {
        try { end = (await this.opts.resume(rec, journal)).end; } catch { end = undefined; }
      }
      // The run's last `status`, unless the log already ends with it.
      const statusEvent = async (): Promise<RunEvent | undefined> => {
        const last = await lastRunEvent(journal, runId);
        if (last?.kind === 'status' && (last.data as { state?: unknown }).state === state) return undefined;
        return { v: RUN_EVENT_VERSION, seq: (last?.seq ?? 0) + 1, kind: 'status', data: { state, ...(state === 'failed' && o?.error !== undefined ? { error: { message: String(o.error) } } : {}), ...(state === 'canceled' ? await canceledEnd(journal, runId) : {}) }, step: -1, at: Date.now() };
      };
      // As the holder's own ending (execute): a failed run is published before its ending settles, so a retry's first
      // event never meets this status's number. A run that is over is published WITH the clear of its record (one
      // transaction, closeEnding's `final`): a follower that reads the record gone finds the status in the log. A
      // completed run's missing tail is written first, under this hold, so the status stays the log's last event.
      if (state === 'failed') {
        const ev = await statusEvent();
        if (ev) await appendRunEvent(journal, runId, ev);
      } else if (state === 'completed') await writeMissingTail(journal, runId);
      const final = state === 'failed' ? undefined : await statusEvent();
      await this.closeEnding({ journal, runId, scope, hold: h, endedAt: t.endedAt, end, signal: new AbortController().signal }, state, final);
      return true;
    } finally {
      releaseHold(h, this.opts.journal);
      void key;
    }
  }

  /** Takes over every run whose executing process is gone (or that a draining process released). */
  async sweep(): Promise<number> {
    if (this.sweeping || this.draining || isDraining()) return 0;
    // Takes nothing over while it cannot prove its own lock (it would stamp an id the others read as dead).
    if (!(await this.liveness.confirm())) return 0;
    this.sweeping = true;
    let over!: () => void;
    this.swept = new Promise<void>((r) => (over = r));
    try {
      const handles = this.opts.handles ?? (() => true);
      // Not a run executing here, nor one a start here is admitting or starting (that start continues it itself).
      const rows = (await this.executionRows()).filter((r) => { const k = execKey(r.scope, r.runId); return !this.local.has(k) && !this.admitting.has(k) && !this.starting.has(k) && handles(r.scope); });
      // A record that is gone, or executing here, has no refusal period left.
      const listed = new Set(rows.map((r) => execKey(r.scope, r.runId)));
      for (const k of this.refused.keys()) if (!listed.has(k)) this.refused.delete(k);
      // One liveness question per process, not per run: a few processes hold every run.
      const alive = new Map<string, Promise<boolean | undefined>>();
      // (This process's own records are answered by the execution holding each, not by the process.)
      const isAlive = (r: ExecRecord) => { if (r.owner === this.liveness.id) return this.alive(r); let p = alive.get(r.owner); if (!p) alive.set(r.owner, (p = this.alive(r))); return p; };
      let taken = 0;
      for (const row of rows) {
        const key = execKey(row.scope, row.runId);
        const cur = recordOf(row.runId, row.scope, row)!;
        const runJournal = this.journalOf(row.scope);
        if (row.execStatus === 'parked' && !(cur.awaits && (await this.outcomeMoves(cur)))) continue;
        if ((row.execStatus === 'running' || row.execStatus === 'ending') && row.holderProcessId !== null && (await isAlive(cur)) !== false) continue;
        if (row.execStatus === 'ending') {
          try { if (await this.takeEnding(key, runJournal, row, row.scope, row.runId)) taken++; } catch (e) {
            console.warn(`@gnldev/durable: the ending of run '${row.runId}' could not be closed here: ${String((e as Error)?.message ?? e).split('\n')[0]!.trim()} (a later sweep tries again)`);
          }
          continue;
        }
        // Its own store refused its launch a moment ago: not launched again before its backoff has passed (a clock set back ends the wait).
        const refusal = this.refused.get(key);
        if (refusal !== undefined && Date.now() < refusal.retryAt && Date.now() >= refusal.retryAt - refusal.gapMs) continue;
        // The attempt starts HERE: its backoff is counted from this moment, so the gap from one launch to the next is the
        // backoff itself — never the backoff plus this attempt's own reads, launch and failure path.
        const attemptAt = Date.now();
        // An erased run is not continued (the erasure deletes its row and its record with it).
        if (await runErasedSince(runJournal, row.runId, undefined)) continue;
        const hold = newHoldId();
        holdHere(hold, this.opts.journal);
        const s = await scopeOf(runJournal, 'DetachedRuns.sweep');
        const from = row.execStatus === 'parked' ? { parked: true as const } : row.execStatus === 'released' ? { released: true as const } : { deadProcessId: row.holderProcessId! };
        this.stats.execWrites++;
        const t = await s.store.steps.takeOver({ ...s.at, runId: row.runId, seenEpoch: row.attemptEpoch, from, holder: { processId: this.liveness.id, holdId: hold } });
        if (t.outcome !== 'taken') { releaseHold(hold, this.opts.journal); continue; }
        const rec: ExecRecord = { ...cur, owner: this.liveness.id, hold, status: 'running', at: Date.now(), from: t.eventsFromSeq, epoch: t.attemptEpoch };
        try {
          // Asking HOW to continue it is part of beginning the execution: a resume that throws (an agent this
          // deployment lacks, an unreadable owner) fails the launch, and a failed launch gives the record back
          // through execute's one failure path — parked with its reason, or cleared for a run with no past. It
          // used to throw here, after the record was taken: "running" under a live process that ran nothing,
          // which nobody else may take (release audit A6).
          const resumed: Launch = async (signal) => { const l = await this.opts.resume(rec, runJournal); resumed.end = l.end; return l(signal); };
          await this.execute(key, rec, runJournal, resumed);
          this.refused.delete(key);
          taken++;
        } catch (e) {
          // ONE line for the operator: which run, why (the error's own message, first line) and where to look. The Error
          // object printed here used to arrive as a multi-line stack trace, which says nothing an operator can act on.
          const why = String((e as Error)?.message ?? e).split('\n')[0]!.trim();
          // The launch's failure path remembered what it changed (only after the write happened); with nothing remembered, nothing was changed here.
          // A fate is read once: it is removed here, so a shared error object never carries it to a later run.
          const fate = this.fates.get(key);
          this.fates.delete(key);
          if (fate === 'released-upgrade') {
            // RELEASED BECAUSE ITS OWN STORE IS NOT UPGRADED: launched again after a doubling gap, from the sweep interval to
            // 32 x it (the queue's empty-poll backoff), kept in this process's memory only. Said once per period (until a
            // launch of it starts).
            const before = this.refused.get(key);
            const gapMs = before === undefined ? this.sweepEvery : Math.min(before.gapMs * 2, this.sweepEvery * 32);
            const period = { gapMs, retryAt: attemptAt + gapMs, said: before?.said ?? false };
            this.refused.set(key, period);
            if (!period.said) { period.said = true; console.warn(`@gnldev/durable: run '${rec.runId}' could not be continued here: ${why} (it waits for \`gnl upgrade\`)`); }
            continue;
          }
          this.refused.delete(key);
          const where = fate === 'released' ? 'released; a later sweep continues it' : fate === 'removed' ? 'removed' : fate === 'parked' ? 'parked; see `gnl pending`' : 'its record was not changed here';
          console.warn(`@gnldev/durable: run '${rec.runId}' could not be continued here: ${why} (${where})`);
        }
      }
      return taken;
    } finally {
      this.sweeping = false;
      this.swept = undefined;
      over();
    }
  }

  /** Every executor record on the store (`reads.readExecutions`, every organization the platform port reads). */
  private async executionRows(): Promise<ExecutionRow[]> {
    const s = await scopeOf(this.opts.journal, 'DetachedRuns.sweep');
    return s.store.reads.readExecutions({ via: s.at.via });
  }

  /** The wait before asking a call's tool again, after `asks` asks: doubling from `outcomeAskMs`, capped. */
  private askDelay(asks: number): number {
    return Math.min((this.opts.outcomeAskMs ?? 2_000) * 2 ** asks, OUTCOME_ASK_MAX_MS);
  }

  /** Whether the call's row holds a result, or a person's "it did not run" for its attempt (the store's call row). */
  private async callSettled(scope: string | undefined, runId: string, toolCallId: string, person: boolean): Promise<boolean> {
    try {
      const s = await scopeOf(this.journalOf(scope), 'DetachedRuns.callSettled');
      const call = await s.store.toolCalls.readCallOf({ ...s.at, runId, toolCallId });
      if (!call) return false;
      // `suspended` (a question asked since) moves a run parked on an unknown outcome; a person's own question is `suspended` itself.
      // A person's "it did not run" counts for the attempt the row still holds only (store/steps/rules.ts `declaredForHeldAttempt`).
      // (A call's row counts its attempt in `attempt`, a window row in `attempts`.)
      const settled = (r: { state: string; declaredNotDone: unknown; declaredNotDoneAttempts?: number | null; attempt?: number | null; attempts?: number | null }) =>
        ANSWERED.has(r.state) && !(person && r.state === 'suspended') || declaredForHeldAttempt(r.declaredNotDone, r.declaredNotDoneAttempts, r.attempt ?? r.attempts);
      if (settled(call)) return true;
      // A windowed call claims under THE ROW (its own row points at it, `window_pointed`): a person's answer is written
      // there, not on the call's own row (`answerWindowPending`) — read it there, as `hasRunProbe` does.
      const own = await s.store.toolCalls.readWindowCall({ ...s.at, callId: call.callId });
      if (!own?.windowPointed || !own.source) return false;
      const row = await s.store.toolCalls.readWindow({ ...s.at, key: own.source });
      return row !== undefined && settled(row);
    } catch { return false; }
  }

  /**
   * Whether a run parked on a call's unknown outcome is to be continued now: the call's record holds a
   * result (whoever wrote it — the one path that settles the call), or it is time to ask the tool again.
   */
  private async outcomeMoves(rec: ExecRecord): Promise<boolean> {
    const awaits = rec.awaits!;
    // A PERSON'S QUESTION IS NOT POLLED. Asking again cannot answer it; the answer wakes the run (the store marks the
    // record `awaits_woken` and its next look `now`, in the answer's own transaction) — and, should a wake be lost,
    // this process looks at the call itself once every PERSON_SAFETY_MS (in memory: no write).
    if (awaits.person) {
      if (awaits.woken) return true;
      if (Date.now() < awaits.nextAt) {
        const last = this.personChecked.get(`${rec.scope ?? ''}/${rec.runId}`) ?? 0;
        if (Date.now() - last < PERSON_SAFETY_MS) return false;
      }
      this.personChecked.set(`${rec.scope ?? ''}/${rec.runId}`, Date.now());
      return this.callSettled(rec.scope, rec.runId, awaits.toolCallId ?? awaits.key, true);
    }
    if (await this.callSettled(rec.scope, rec.runId, awaits.toolCallId ?? awaits.key, false)) return true;
    return awaits.asks + 1 < OUTCOME_ASKS && Date.now() >= awaits.nextAt;
  }

  /**
   * Follows a run from `after` (the last `seq` the reader holds): what was written, then live, until
   * the run ends (or, with `untilPause`, waits on a human). Served from memory when this process
   * executes the run, from the journal otherwise. The run does not depend on the follower.
   */
  async *follow(req: { runId: string; scope?: string; after?: number; afterOffset?: number; signal?: AbortSignal; untilPause?: boolean; idleCheckMs?: number }): AsyncGenerator<RunEvent> {
    refuseUnknownNames('DetachedRuns.follow', req, FOLLOW_NAMES);
    const key = execKey(req.scope, req.runId);
    const journal = this.journalOf(req.scope);
    let cursor = req.after ?? 0;
    // How much of the delta segment after `cursor` this reader already holds (a reader here saw it live, or a
    // reconnect said so in its cursor): the event that segment becomes is handed on without it.
    let offset = req.afterOffset ?? 0;
    const rest = (ev: RunEvent): RunEvent | undefined => {
      if (!offset) return ev;
      const d = ev.data as { text?: unknown };
      const held = offset;
      offset = 0;
      if (typeof d?.text !== 'string') return ev;
      const text = d.text.slice(held);
      return text ? { ...ev, data: { ...d, text } } : undefined;
    };
    await this.ensureSubscribed();
    let idleSince = Date.now();
    // The follow's last word is the LOG's: nobody executing the run (its record) is read after the events,
    // so events written before the record went may be newer than the events read. The run's last status is
    // written in the SAME transaction as the clear of its record (a failed run's, before it): once the record
    // says nobody executes it, every event of that execution is in the log. So the log is read again, and the
    // follow ends on the first read that brings nothing (release audit A4: a follower a store round trip away
    // ended without the run's last events).
    let settled = false;
    // A run parked because its takeover failed (`execute`'s failure path): nothing will move it on its own.
    let stalled = false;
    // How often this reader asked a run no execution of its own works on (`recordPastLog` answered `wait`).
    let direct = 0;
    // The execution this reader follows: its failure is this reader's answer though the run goes on (`Local.left`).
    const mine = this.local.get(key)?.left ? undefined : this.local.get(key);
    const readHere = (loc: Local) => cursor >= loc.firstSeq - 1 && (!loc.left || (loc.left === 'failed' && loc === mine));
    while (!req.signal?.aborted) {
      const loc = this.local.get(key);
      if (loc?.erased) return;
      let batch: RunEvent[];
      if (loc && readHere(loc)) batch = loc.log.filter((e) => e.seq > cursor);
      else { this.stats.reads++; batch = await readRunEvents(journal, req.runId, cursor); }
      const here = loc !== undefined && readHere(loc);
      let past = false;
      for (const [i, ev] of batch.entries()) {
        const out = ev.seq === cursor + 1 ? rest(ev) : ev;
        cursor = ev.seq;
        // AN ENDING THE RUN WENT PAST IS NOT ITS ENDING: another execution follows it in the log (a failed run run again, an
        // answered question), or the record has gone on without the log (`recordPastLog`). It is passed over, and the reader
        // reads on to the ending the run has. One this process's own execution writes is the run's as it is written.
        if (!here && endsFollow(ev, req.untilPause)) {
          if (i < batch.length - 1) continue;
          const now = await recordPastLog(journal, req.runId, ev);
          if (now === 'read') { past = true; continue; }
          if (now === 'wait') continue;
          if (now !== 'level') { yield now; return; }
        }
        if (out) yield out;
        // A pause is not the end while an answer to the run is queued here (`answerAfter`): the run goes on with it.
        if (endsFollow(ev, req.untilPause) && (endsFollow(ev) || !this.answersAfter.has(key))) return;
      }
      // The segment in progress, here: what this reader does not hold yet, as part of event `cursor + 1`.
      const live = loc?.live;
      if (live && live.afterSeq === cursor && live.data.text.length > offset) {
        const text = live.data.text.slice(offset);
        offset = live.data.text.length;
        yield { v: RUN_EVENT_VERSION, seq: cursor, kind: live.kind, data: { ...live.data, text }, step: live.step, at: Date.now(), offset } as RunEvent;
        idleSince = Date.now();
        continue;
      }
      if (batch.length) idleSince = Date.now();
      if (past) { settled = false; continue; }
      if (!batch.length && settled) {
        // ITS READER IS TOLD, not handed the last execution's replay and an end with no answer (d25 U6: a
        // reconnect read `start, tool-call` and a 200 with nothing after it, the reason only in a server log).
        // Not written to the log: the run did not fail — an operator may still continue it.
        if (stalled) { yield notContinuedEnding(req.runId, cursor); return; }
        // Nobody executes it as a run that can be followed, and its log says no ending: the record is asked.
        const now = await recordPastLog(journal, req.runId, undefined);
        if (now === 'read') { settled = false; continue; }
        if (now === 'wait') {
          // A call that is no execution of its own (`resumeRun`, a direct `runDurable`) works on it, or did and died: its
          // ending is waited for, up to DIRECT_WAITS idle checks, and then the reader is told that it is not known.
          settled = false;
          if (++direct > DIRECT_WAITS) { yield notFollowable(req.runId, cursor); return; }
          await this.waitForMore(key, req.scope, req.runId, req.signal);
          continue;
        }
        if (now !== 'level') yield now;
        return;
      }
      // Nothing is executing it and nothing new came: a run that ended without a final event (a run that
      // finished before it was detached, or one whose record is gone) ends the follow — after the log
      // read that follows this answer (`settled`).
      // (At once on the first empty read: a run nobody executes and nothing was written for is over.)
      if (!batch.length && !this.local.has(key) && ((cursor === (req.after ?? 0) && direct === 0) || Date.now() - idleSince > (req.idleCheckMs ?? 2_000))) {
        idleSince = Date.now();
        const row = await readExec(journal, req.runId);
        const rec = row ? recordOf(req.runId, req.scope, row) : undefined;
        if (await runErasedSince(journal, req.runId, undefined)) return;
        if (!rec || (rec.status === 'parked' && req.untilPause && !this.answersAfter.has(key))) { settled = true; stalled = !!rec && notContinued(rec); continue; }
      }
      await this.waitForMore(key, req.scope, req.runId, req.signal);
    }
  }

  /** Stops accepting runs, lets every local run reach its next boundary, releases them. Resolves when none is left. */
  async drain(): Promise<void> {
    this.draining = true;
    this.leaving.abort();
    beginDrain();
    if (this.sweeper) clearInterval(this.sweeper);
    // Every run here except the one the caller runs inside (a tool body that drains): that one would wait for itself.
    await settledExceptOwn(() => [...this.local.values()].map((l) => l.done));
  }

  /**
   * Whether any of these runs (of `scope`) is executing now, here or in another process — a run whose
   * process died counts too: it is about to be continued. What a background tool's continuation waits
   * on before it writes into a thread (deferred.ts).
   */
  async executing(scope: string | undefined, runIds: string[]): Promise<boolean> {
    if (!runIds.length) return false;
    // `ending` counts as executing (PL107e): the run's end hook and notice are still owed by its holder.
    const s = await scopeOf(this.journalOf(scope), 'DetachedRuns.executing');
    for (const runId of runIds) if (await s.store.reads.isExecuting({ ...s.at, runId })) return true;
    return false;
  }

  /** Runs that cannot move on their own: waiting on a human, or held by a live process that has gone quiet. */
  async pending(quietMs = 60_000): Promise<Array<{ runId: string; scope?: string; status: ExecRecord['status']; owner: string; reason: string }>> {
    const out: Array<{ runId: string; scope?: string; status: ExecRecord['status']; owner: string; reason: string }> = [];
    for (const row of await this.executionRows()) {
      const rec = recordOf(row.runId, row.scope, row)!;
      if (rec.status === 'parked' && rec.awaits) {
        out.push({ ...pick(rec), reason: rec.awaits.person
          ? `a call's attempt ended without an outcome (${rec.awaits.key}: its claim was not renewed, or its body threw): whether its effect happened is a person's to answer — it happened / it did not (gnl pending)`
          : rec.awaits.asks + 1 >= OUTCOME_ASKS
          ? `a call's outcome is unknown (${rec.awaits.key}) and the tool was asked ${rec.awaits.asks + 1} times — a late result still continues it; otherwise a person decides (gnl pending)`
          : `waiting for a call's outcome (${rec.awaits.key}): continued when it is recorded, the tool asked again ${new Date(rec.awaits.nextAt).toISOString()}` });
        continue;
      }
      if (rec.status === 'parked') { out.push({ ...pick(rec), reason: notContinued(rec) ? rec.reason! : 'waiting on a human (approval)' }); continue; }
      // `ending` reads as `running` (PL107e): its holder still owes the run's end hook and notice.
      if ((rec.status === 'running' || rec.status === 'ending') && row.holderProcessId !== null && (await this.alive(rec)) !== false && Date.now() - (row.quietFromMs ?? Date.now()) > quietMs) {
        out.push({ ...pick(rec), status: 'running', reason: `its process is alive and wrote nothing for ${Math.round((Date.now() - (row.quietFromMs ?? Date.now())) / 1000)} s — not taken over (it may be one instruction from its effect); kill it to hand the run over` });
      }
    }
    return out;
  }

  /**
   * Cancels a run wherever it executes. THE RECORD is the cancel (`cancelAgentRun`: durable, first one
   * wins, every later resume refused); every executor obeys it (`obeyCancel`) — read before each event it
   * writes, and while an answer streams, at most every FENCE_EVERY_MS. This only makes the holder read it
   * now: here directly, elsewhere through the signal channel when there is one.
   *
   * `'delivered'`: the run executes in this process and was stopped now. `'recorded'`: it executes
   * elsewhere (that process stops it at its next event, or at once on the signal) or nowhere (no
   * execution of it starts again). `{ ended }`: the run had already ended, `completed` or `failed`, and
   * nobody executes it: nothing was written and no holder is told anything. A cancel used to reach only
   * this process's own requests' controllers, and a run executing in another one ran on to `completed`
   * with every token billed (release audit D2).
   */
  async cancel(req: { runId: string; scope?: string; reason?: unknown }): Promise<RunCancelAnswer> {
    refuseUnknownNames('DetachedRuns.cancel', req, EXEC_CANCEL_NAMES);
    const out = await cancelAgentRun(this.journalOf(req.scope), req.runId, req.reason !== undefined ? { reason: req.reason } : {});
    if (!out.canceled) return { ended: out.ended };
    const loc = this.local.get(execKey(req.scope, req.runId));
    if (loc) return (await this.obeyCancel(loc, true)) ? 'delivered' : 'recorded';
    if (this.opts.signal) void this.opts.signal.notify(STOP_NUDGE + wakeKey(req.scope, req.runId)).catch(() => undefined);
    return 'recorded';
  }

  /**
   * Whether the run's cancel record is there — and if so this execution is aborted: its stream ends, and
   * the run ends `canceled` through its normal ending (executeBody). Read at most every FENCE_EVERY_MS
   * unless `force`. The one place an executor learns of a cancel.
   */
  private async obeyCancel(loc: Local, force = false): Promise<boolean> {
    if (loc.grant.signal.aborted) return true;
    if (!force && Date.now() - loc.cancelAt < FENCE_EVERY_MS) return false;
    loc.cancelAt = Date.now();
    if ((await agentRunCanceled(loc.journal, loc.runId).catch(() => undefined)) === undefined) return false;
    loc.grant.revoke('canceled', `run '${loc.runId}' was canceled`);
    return true;
  }

  async close(): Promise<void> {
    if (this.sweeper) clearInterval(this.sweeper);
    const stopping = [...this.local.values()];
    // Released, not ended: another process continues these runs from the journal (closeExecutorFor).
    for (const l of stopping) l.grant.revoke('released');
    // Stopped, then settled, before the store under them closes: a settle reading a closed store was an
    // unhandled rejection, and a settle skipped could leave a write that landed after an erasure
    // (a-store-closed-under-a-finishing-run.test.ts).
    await settledExceptOwn(() => stopping.map((l) => l.done));
  }

  // ── execution ───────────────────────────────────────────────────────────────────────────────────

  /** The fate of each record key's last failed launch here: cleared when a launch of that key starts, written by its failure path (or its give-back), read once by the sweep's operator line. */
  private readonly fates = new Map<string, Fate>();
  /** The records whose launch their own store refused here, and their backoff and what was said (the sweep): this process's memory, never the record. */
  private readonly refused = new Map<string, { gapMs: number; retryAt: number; said: boolean }>();

  /**
   * Launches the run (its admission — owner, thread, limits — happens in the launch, and a refusal is
   * thrown to the caller, nothing written under the run), then executes it apart from the caller.
   */
  private async execute(key: string, rec: ExecRecord, journal: Journal, launch: Launch, opts: { guard?: string } = {}): Promise<void> {
    this.fates.delete(key);
    const grant = executionGrant(`run '${rec.runId}'`);
    // Where this execution starts in the log is what its record says (`from`, read before the record was
    // claimed): one place, so a caller attached before the execution reads anything is told the same
    // place as the caller that started it. It used to be read again later (executeBody), and a caller
    // attached in between was told 0 — and read an earlier execution's ending (release audit A5).
    const first = rec.from! + 1;
    const s = await scopeOf(journal, 'DetachedRuns.execute');
    // The start's guard (a run with no row yet): given back once the record is on the row, or the launch failed.
    const unguard = async () => { if (opts.guard !== undefined) { const g = opts.guard; opts.guard = undefined; await s.store.admission.releaseHold({ ...s.at, runId: rec.runId, kind: 'lease', token: g, processId: this.liveness.id }).catch(() => undefined); } };
    // The execution holds its record (rec.hold) until it leaves this process's table, however it ends.
    const executing: Executing = { holdId: rec.hold!, ranAgain: false, over: false };
    const settled = () => { executing.over = true; this.local.delete(key); releaseHold(rec.hold, this.opts.journal); };
    let baseline: ErasureBaseline;
    try { baseline = await erasureBaseline(journal, await recordedParent(journal, rec.runId)); } catch (e) { releaseHold(rec.hold, this.opts.journal); await unguard(); throw e; }
    const loc: Local = {
      key, runId: rec.runId, journal, grant, next: first, log: [], firstSeq: first, wake: new Set(), done: Promise.resolve(),
      baseline, fenceAt: 0, erased: false, cancelAt: 0, executing,
    };
    // The execution is one unit from its launch to its settle: its launch and its body run as part of it
    // (`within`), so a wait from inside the run (a tool body that drains or closes) does not wait for it.
    let ended!: (p: Promise<void>) => void;
    loc.done = new Promise<void>((r) => (ended = r));
    this.local.set(key, loc);
    // The holder of a run hears a cancel sent from another process (the signal's stop nudge).
    await this.ensureSubscribed().catch(() => undefined);
    let result: { fullStream: AsyncIterable<any>; steps?: unknown } | undefined;
    const bornHere = opts.guard !== undefined;
    try {
      // A launch that admitted its run and failed it before there was a stream (an input processor refused it) is an execution that
      // failed, not a launch that did not run: it ends like any other, with its failure in the run's log.
      const launched = () => hearRunFailures((ownWork) => (within(loc.done, () => executingAs(loc.executing, () => launch(grant.signal))) as Promise<NonNullable<typeof result>>)
        .catch((e) => { if (!ownWork(e)) throw e; return { fullStream: (async function* () { yield { type: 'error', error: e }; })() }; }));
      // A run with no row yet is born by the launch, and this execution's record with it, in one write (start-seat.ts).
      result = opts.guard === undefined ? await launched()
        : await withStartSeat(s, rec.runId, { processId: this.liveness.id, holdId: rec.hold!, eventsFromSeq: rec.from! }, launched);
      // Read once it has launched: a sweep's launch learns its run's launch (and its end) from `resume` inside it.
      if (typeof launch.end === 'function') loc.end = launch.end;
      if (opts.guard !== undefined) {
        // Born or admitted by the launch: the row names this execution. A launch that did neither (a loop of its own, on a
        // row another caller bore meanwhile): the record is written on it here, or this execution stops (another start
        // recorded itself first) before its stream is read. A row locked this moment (`skipped`) is not another start's: it is waited for.
        const rowFree = waitForLockedRow(rec.runId, 'the call');
        let row = await readExec(journal, rec.runId);
        let mine = row?.holderHoldId === rec.hold;
        while (!mine && row?.execStatus === null) {
          const t = await s.store.steps.takeOver({ ...s.at, runId: rec.runId, seenEpoch: row.attemptEpoch, from: { none: true }, holder: { processId: this.liveness.id, holdId: rec.hold! } });
          mine = t.outcome === 'taken';
          if (t.outcome !== 'skipped') break;
          await rowFree();
          row = await readExec(journal, rec.runId);
          mine = row?.holderHoldId === rec.hold;
        }
        await unguard();
        if (!mine) {
          if (row !== undefined) { grant.revoke('lease-lost', `run '${rec.runId}' is executed by another process`); settled(); ended(Promise.resolve()); return; }
          // No row: the launch began no run (executeBody says so and writes nothing).
        } else rec.epoch = row!.attemptEpoch;
      }
    } catch (e) {
      // A run its launch already took to `failed` or `canceled` is run again by a new call only, never by a sweep: its record is
      // cleared, not given back.
      const overAsRecorded = async (): Promise<boolean> => bornHere && ['failed', 'canceled'].includes((await readRunOutcome(journal, rec.runId))?.status ?? '');
      if (result !== undefined) {
        // THE LAUNCH IS UNDER WAY and could not be recorded or read back (a row never given free, a store error): it is
        // stopped, and its record is given back once its stream has settled (`released`: a sweep, or the caller's retry,
        // continues the run); until then a start here waits for it (`final`). A tool body that ignores the abort may end
        // later still, as after any stop: its call's claim is what keeps the effect to one.
        const stopped = result;
        loc.final = true;
        grant.revoke('lease-lost', `run '${rec.runId}' could not be recorded as executing here`);
        ended(quiesced(stopped).catch(() => undefined).then(async () => { 
          void grant.dispose(); settled(); this.wakeAll(loc); await unguard();
          if (await overAsRecorded().catch(() => false)) await s.store.steps.settleExecution({ ...s.at, runId: rec.runId, holdId: rec.hold!, to: 'cleared' }).catch(() => undefined);
          await this.giveBackRecord(key, rec); // nothing to give back once cleared
        }));
        throw e;
      }
      // A launch may have started the run and then thrown: what it started is stopped before its record is decided.
      grant.revoke('lease-lost', `the launch of run '${rec.runId}' failed`);
      settled();
      ended(Promise.resolve());
      await unguard();
      // Refused or failed before it ran: nothing of this execution was written under the run. A run that
      // has a past (taken over, resumed) waits for a person (`pending` names it) instead of being retried
      // by every sweep; a run that never started leaves no record at all, and neither does one that is over
      // (deleted, canceled: the engine's refusal says so — nobody is to continue it).
      try {
        const cur = await readExec(journal, rec.runId);
        if (cur && cur.execStatus === 'running' && cur.holderHoldId === rec.hold) {
          // THE ONE DECISION for a launch that did not run, by WHAT was refused: a run that is FINISHED (canceled,
          // erased) has nothing to wait for; a run that never ran a step has nothing to protect (the same request
          // starts it from the beginning); only a run with a past that this process cannot continue waits for a
          // person — its last step's effect is uncertain.
          const code = (e as { code?: unknown })?.code;
          // The other rules first: a run that is over (`run_erased`, `run_canceled`) is cleared before the upgrade question is asked.
          // Then a launch REFUSED BECAUSE A STORE IS NOT UPGRADED: only the launch's OWN store decides (ruling S2). Its format
          // check is asked: when it refuses too, nothing ran and nothing is wrong with the run — the store waits for `gnl upgrade`.
          // The record is RELEASED, as a draining process leaves it: neither cleared (a run with no event yet would be lost) nor
          // parked for a person (no sweep would continue it). A sweep after the upgrade takes it over and continues it once; until
          // then the sweep launches it again after a doubling gap, and says it once. When the own store cannot be asked, nothing
          // is spent either: the record is released. When the own store SERVES, the refusal came from ANOTHER store the launch
          // wrote to: it is decided by the branches below, like any other failure of a launch.
          // A fate is remembered only AFTER the write happened (a lost conditional write or a throw changed nothing here).
          const settle = (to: 'released' | 'cleared' | { parked: string; outcomeAskMs?: number }) =>
            s.store.steps.settleExecution({ ...s.at, runId: rec.runId, holdId: rec.hold!, to });
          const over = code === 'run_erased' || code === 'run_canceled';
          const own = !over && isStoreUpgradeRefusal(e) ? (await formatAnswerOf(s.store)).answer : 'serves';
          if (over) { if ((await settle('cleared')) === 'settled') this.fates.set(key, 'removed'); }
          else if (own === 'refuses') { if ((await settle('released')) === 'settled') this.fates.set(key, 'released-upgrade'); }
          else if (own === 'unknown') { if ((await settle('released')) === 'settled') this.fates.set(key, 'released'); }
          else if (!(await runHasPast(journal, rec.runId))) { if ((await settle('cleared')) === 'settled') this.fates.set(key, 'removed'); }
          // A NEW run whose launch began it and then failed: given back, and the caller's retry or a sweep continues it.
          else if (await overAsRecorded()) { if ((await settle('cleared')) === 'settled') this.fates.set(key, 'removed'); }
          else if (bornHere) { if ((await settle('released')) === 'settled') this.fates.set(key, 'released'); }
          // Waiting on a call's outcome: the next ask backs off like any other, not every sweep (the store counts it).
          else if ((await settle({ parked: `${NOT_CONTINUED}${errorData(e).message}`, ...(this.opts.outcomeAskMs !== undefined ? { outcomeAskMs: this.opts.outcomeAskMs } : {}) })) === 'settled') this.fates.set(key, 'parked');
        }
      } catch { /* an error of the failure path itself never replaces the launch's own error; the record is then given back below */
      } finally {
        // A give-back that rewrote the record while no fate was remembered (the failure path decided nothing or threw) released it.
        if ((await this.giveBackRecord(key, rec)) && !this.fates.has(key)) this.fates.set(key, 'released');
      }
      throw e;
    }
    const running = result;
    ended(within(loc.done, () => executingAs(loc.executing, () => this.executeBody(loc, rec, running)))
      .catch((e) => console.warn(`@gnldev/durable: detached run '${rec.runId}' stopped:`, e))
      // THE SETTLE, after the run's stream has quiesced — never on an early exit before it: a write in
      // flight when the run was stopped (a stream checkpoint) lands after the worker's own settle
      // (erasure-fence.ts "once more after its LAST write").
      .then(async () => {
        await quiesced(running);
        if (loc.erased || (await this.erasedRun(loc, true))) await settleErasedRun(loc.journal, loc.runId, loc.baseline).catch(() => undefined);
      })
      // A settle that fails (a store error) is said, as a stopped body is — never an unhandled rejection.
      .catch((e) => console.warn(`@gnldev/durable: detached run '${rec.runId}' was not settled here:`, e))
      .finally(async () => { void grant.dispose(); settled(); this.wakeAll(loc); await this.giveBackRecord(key, rec); if (loc.lost) this.continueLost(); }));
  }

  /**
   * An execution another call got ahead of was given back with its run still going: it is continued now, not at the next
   * sweep's time (an executor that sweeps by hand has none), so whoever reads the run reads on.
   */
  private continueLost(): void {
    outsideHeld(() => {
      void (async () => {
        // A sweep under way read the records before this one was given back: it is waited for, and another one takes it.
        while (this.swept && !this.draining) await this.swept;
        await this.sweep();
      })().catch((e) => console.warn('@gnldev/durable: sweep failed:', e));
    });
  }

  /**
   * An execution that has ended here leaves no record naming it as running: its ending moved the record
   * (parked, released, ending, cleared) — or that write failed, and while this process lives the others read the
   * record as held, so the run would wait for this process to die. It is released then (the next sweep,
   * here or elsewhere, continues the run as it does a run whose process is gone), and retried until it
   * lands (process-liveness.ts `giveBack`). Only THIS execution's record (its `hold`) is ever touched.
   */
  private async giveBackRecord(key: string, rec: ExecRecord): Promise<boolean> {
    let changed = false;
    void key;
    await giveBack(rec.hold!, this.opts.journal, async () => {
      const s = await scopeOf(this.journalOf(rec.scope), 'DetachedRuns.giveBack');
      if ((await s.store.steps.settleExecution({ ...s.at, runId: rec.runId, holdId: rec.hold!, to: 'released' })) === 'settled') changed = true;
    });
    return changed;
  }

  private async executeBody(loc: Local, rec: ExecRecord, result: { fullStream: AsyncIterable<any>; steps?: unknown }): Promise<void> {
    const { runId, journal } = loc;
    // A launch that began no run (no owner record, no rows) has nothing to log: its events would be the
    // first records of a run nobody began (run-identity.ts). Its execution record goes, as for a run
    // that never began.
    if ((await runOwnerOf(journal as RawJournal, runId)).state === 'missing') return;
    // How the run stood: its last event — `rec.from`'s, unless another executor wrote since, and then this
    // execution's first append (`loc.next`) finds its number taken and stops (first writer wins).
    const prior = await lastRunEvent(journal, runId);
    // A run whose log already ends it (its process died after the end and before the record went): close it.
    const outcome = await readRunOutcome(journal, runId);
    // (A failed one is not ended: this execution IS its retry.)
    const priorState = prior?.kind === 'status' ? (prior.data as { state: RunState }).state : undefined;
    if (priorState === 'completed' || priorState === 'canceled') { await this.finish(loc, rec, priorState); return; }
    // A run that ENDED without its log saying so — a late process finished it, its events refused, or a
    // process died between its outcome and its last events — is not closed with a bare status: its
    // reader would never get what it produced. It is executed below like any continued run: the steps
    // the log lacks replay from the journal (no model call, no tool call) through this one writer.
    // A canceled run has nothing more to produce.
    if (outcome?.status === 'canceled') {
      loc.ending = true;
      loc.final = true;
      // Published once its ending has settled, as every run that is over (see the end of this execution).
      const why = await canceledEnd(journal, runId);
      if (await this.finish(loc, rec, outcome.status)) await this.emit(loc, 'status', { state: outcome.status, ...why }, -1);
      return;
    }
    // Continuing a run that has events: the steps before the last one replay from the journal and are
    // not written again; the last one is produced again whole, so readers discard what they hold of it.
    let skipBelow = -1;
    if (prior) {
      skipBelow = prior.step < 0 ? -1 : prior.step;
      if (!(await this.emit(loc, 'step-retry', { step: skipBelow }, skipBelow))) return;
    }
    if (!(await this.emit(loc, 'status', { state: 'running' }, Math.max(skipBelow, -1)))) return;

    let chain: Promise<boolean> = Promise.resolve(true);
    let lost = false;
    // A STORE ERROR on one of the chained appends (a connection cut mid-query). The chain is started with
    // `void` from the stream loop, so a rejection there had no handler: an unhandled rejection, and Node
    // ended the process — a healthy process killed by a database failover, its runs read dead by the others
    // (a-store-error-on-an-event-write-releases-the-run.test.ts). Kept here instead: it stops every later
    // write like a lost number does, and is thrown where this execution is awaited (below), so the
    // executor's failure path says it and gives the run back for the next sweep (`giveBackRecord`).
    let writeFailed: { error: unknown } | undefined;
    // Appends run in order; the first that finds its number taken (or its run erased) stops every later one.
    // Writes queued and not yet in the log: a live segment's event comes after all of them.
    let queued = 0;
    const write = (kind: string, data: unknown, s: number) => {
      queued++;
      chain = chain.then(async (ok) => {
        try {
          if (!ok || lost) return false;
          if (await this.emit(loc, kind, data, s)) return true;
          lost = true;
          return false;
        } catch (e) {
          writeFailed ??= { error: e };
          lost = true;
          // The body is stopped HERE, before it reaches its ending: a run recorded completed on top of a gap in its
          // log would be closed with a bare `completed` and its follower would never read what it produced. Given
          // back (`released`), the next execution replays the steps from the journal and writes them again.
          loc.grant.revoke('released', `run '${runId}': an event write failed (${e instanceof Error ? e.message : String(e)}) — given back`);
          return false;
        } finally { queued--; }
      });
      return chain;
    };
    // Deltas (text, reasoning, tool input) are written in batches: the first of a step at once, the rest
    // every `coalesceMs`.
    let step = -1;
    let pending: { kind: string; data: { id?: string; text: string } } | undefined;
    let pendingStep = -1;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stepHadDelta = false;
    const flush = () => {
      if (timer) { clearTimeout(timer); timer = undefined; }
      if (!pending) return chain;
      const p = pending; pending = undefined;
      const written = write(p.kind, p.data, pendingStep);
      // The segment stays readable here until its event is in the log (emit pushes it, then this clears).
      void written.then(() => { if (loc.live?.data === p.data) loc.live = undefined; });
      return written;
    };
    // EVERY ATTEMPT OF A CALL, AS IT ENDS (Q6.2): a `tool-attempt` event — an `idempotent` tool is attempted again
    // inside its step, and each attempt is visible. They come from the engine (run.ts `attemptFeed`), not the stream.
    // ONE EVENT PER RECORDED ATTEMPT (X5, Y4): a process killed between an attempt's record and its event lost the
    // event, and the stream read [2,3] for a call that made 3 attempts. A continuation names the attempt it found
    // recorded (`reconcile`) before it makes the next one; it is written here only when this run's log does not hold
    // that attempt already (read once, and only for a run that has events from an earlier execution).
    const logged = prior ? await loggedAttempts(journal, runId) : new Set<string>();
    (result as { __gnlToolAttempts?: (to: (a: ToolAttempt) => void) => void }).__gnlToolAttempts?.((a) => {
      const id = `${a.toolCallId}\u0000${a.attempt}`;
      if (a.reconcile && logged.has(id)) return;
      logged.add(id);
      const { reconcile: _r, ...event } = a;
      void flush(); void write('tool-attempt', { ...event, ...(event.error ? { error: { message: maskSecrets(event.error.message) } } : {}) }, step);
    });
    // HOW IT ENDED is read, never assumed: `completed` only when the stream said it finished (its `finish`
    // part) — a stream that stops because this execution was stopped (a close, a cancel: the AI SDK ends
    // it with an `abort` part and no error) ends as its revocation says (`endingOf`).
    let ended: RunState | undefined;
    let finished = false;
    let end: Record<string, unknown> = {};
    try {
      for await (const part of result.fullStream) {
        if (lost) break;
        if (part?.type === 'finish') finished = true;
        if (part?.type === 'start-step') { step++; stepHadDelta = false; }
        if (step < skipBelow) continue;
        const ev = encodePart(part);
        if (!ev) continue;
        if (DELTA_KINDS.has(ev.kind)) {
          const d = ev.data as { id?: string; text: string };
          if (pending && (pending.kind !== ev.kind || pending.data.id !== d.id)) void flush();
          if (pending) pending.data.text += d.text;
          else { pending = { kind: ev.kind, data: { ...d } }; pendingStep = step; loc.live = { afterSeq: loc.next - 1 + queued, kind: ev.kind, step, data: pending.data }; }
          // A reader in this process sees the delta now; the store sees the segment at the window's end.
          this.wakeLocal(loc);
          // An answer that streams writes an event only every `coalesceMs`: it reads its cancel meanwhile.
          void this.obeyCancel(loc);
          if (!stepHadDelta) { stepHadDelta = true; void flush(); continue; }
          if (!timer) timer = setTimeout(() => { void flush(); }, this.opts.coalesceMs ?? 1_000);
          continue;
        }
        void flush();
        if (ev.kind === 'tool-error' && isDraining()) continue; // a body the drain did not start — not an error of the run
        // A call stopped because this process's own session is gone (LivenessUnavailableError): the model must not
        // be told "the tool failed" and finish the run without it. The execution is released and the next sweep
        // continues the run from its log, here once the session is back or in another process. A body that never
        // started runs then, once; one told to stop after it started may have had its effect, so its call stays
        // failed and the retry ladder asks (idempotency key → recover() → SideEffectRetryBlockedError), it does
        // not run it again. durable-tool leaves every such call under this one name — a body stopped by the
        // session signal however it said so (its own error, Node's AbortError), an effect whose record the store
        // did not take — because the event keeps a name, never a `cause` (event-codec.ts errorData).
        if (ev.kind === 'tool-error' && attemptEndOf(ev.data.error, runId) === 'released') { loc.grant.revoke('released'); continue; }
        // The run's own cancel is told once, by the `canceled` status that ends its log (the stream ends with it below).
        if (ev.kind === 'error' && attemptEndOf(part.error, runId) === 'canceled') { ended = 'canceled'; continue; }
        if (ev.kind === 'error') {
          // ANOTHER CALL WORKS ON THIS RUN AND IS AHEAD (AttemptLost, a direct call beside this execution): nothing ended. This
          // execution is given back and the next one replays what that call recorded, or closes the ending it wrote.
          loc.lost = lostAttempt(part.error, runId);
          ended = isDraining() || loc.lost ? 'released' : 'failed';
          end = { error: ev.data.error };
          if (ended === 'released') continue;
        }
        void write(ev.kind, ev.data, step);
        if (ev.kind === 'tool-call') void write('status', { state: 'tool', tool: ev.data.toolName }, step);
      }
      await flush();
      if (ended === undefined) {
        const by = endingOf(loc.grant, finished);
        if (by !== 'unfinished') ended = by;
        else { ended = 'failed'; end = { error: { message: `the run's stream ended without finishing (no finish part, and nothing stopped it)`, code: 'run_unfinished' } }; }
      }
      if (ended === 'completed') {
        // How the run ended is in its steps — the same reading the doors made of the in-request stream:
        // a limit, a refusal, or calls that wait on a human.
        const steps = ((await Promise.resolve(result.steps).catch(() => undefined)) ?? []) as any[];
        const breach = limitBreachFromSteps(steps);
        const blocked = breach ? undefined : blockedFromSteps(steps);
        const interrupts = interruptsFromSteps(steps);
        if (breach) { ended = 'failed'; end = { error: { message: maskSecrets(breach.message), name: 'RunLimitExceededError', code: breach.kind === 'loop' ? LIMIT_ERROR_CODES.toolLoopDetected : LIMIT_ERROR_CODES.runLimitExceeded, detail: breach.detail } }; }
        else if (blocked) {
          const code = blockedCodeOf(blocked.code);
          const key = (blocked.detail as { key?: unknown } | undefined)?.key;
          // A CALL ANOTHER LIVE ATTEMPT HOLDS (RunBusyError naming its key) is not a failure of the run: that
          // attempt settles the call — a body still running elsewhere, a claim about to be given back, a success
          // still being written (durable-tool settleSuccess). Ended `failed`, the run had no one to continue it:
          // a process that lost only its liveness session past the grace was taken over, came back, gave its
          // claim back, and the taker had already failed the run on it (liveness-audit D2: 10 of 10). It waits
          // for the call like an unknown outcome: continued at once when the call's record answers it, else
          // asked again on the doubling backoff (askDelay) — never a tight loop against a holder that stays.
          const waitsOnCall = code === WAITS_FOR_OUTCOME || (blocked.code === 'RunBusyError' && typeof key === 'string');
          ended = ASKS_A_HUMAN.has(code) ? 'waiting-approval' : waitsOnCall ? 'waiting-outcome' : 'failed';
          end = { error: { message: maskSecrets(blocked.message), name: blocked.code, code, detail: blocked.detail } };
          if (ended === 'waiting-outcome' && typeof key === 'string') loc.awaits = { key, toolCallId: blocked.toolCallId, ...((blocked.detail as { person?: unknown } | undefined)?.person === true ? { person: true as const } : {}) };
        } else if (interrupts.length) { ended = 'waiting-approval'; end = { interrupts }; }
      }
    } catch (e) {
      await flush();
      const by = endingOf(loc.grant, false);
      loc.lost = lostAttempt(e, runId);
      ended = isDraining() || loc.lost || by === 'released' ? 'released' : by === 'canceled' || (await agentRunCanceled(journal, runId)) ? 'canceled' : 'failed';
      // The stream ended with the store's refusal of the run's ending write (run.ts `endingGated`): as the gate below.
      end = ended === 'failed' ? { error: isEndingRefusal(e) ? { ...errorData(e), code: 'run_ending_not_recorded' } : errorData(e) } : {};
    }
    // THE ENDING IS RECORDED BEFORE IT IS PUBLISHED: a stream that finished has its ending's write settled first
    // (run.ts `__gnlEnding`); a write the store refused fails this run's callers, never a silent `completed`.
    if (ended === 'completed') {
      const written = (result as { __gnlEnding?: Promise<void> }).__gnlEnding;
      if (written) {
        try { await Promise.race([written, new Promise<void>((r) => setTimeout(r, 30_000).unref?.())]); } catch (e) {
          ended = 'failed';
          end = { error: { ...errorData(e), code: 'run_ending_not_recorded' } };
        }
      }
    }
    if (ended === 'completed' && (await agentRunCanceled(journal, runId))) ended = 'canceled';
    // A write the store failed: this execution ends here, through the executor's failure path (see `writeFailed`).
    const wrote = await chain;
    if (writeFailed) throw writeFailed.error;
    if (!wrote || lost) return; // another executor owns the run now (or it was erased): write nothing more
    if (ended === 'completed') {
      const o = await readRunOutcome(journal, runId);
      if (o?.status === 'failed') ended = 'failed';
    }
    loc.ending = true;
    loc.executing.over = true;
    // A terminal state the store has not recorded (the executor's own reading: a limit, a stream that stopped
    // unfinished, an ending write the store refused) is recorded as the run's failure first, so the record turns
    // `ending` and the hook and notice are owed like any ending's.
    if (ended === 'completed' || ended === 'failed' || ended === 'canceled') {
      loc.final = true;
      const recorded = await this.recordEnding(loc, rec, ended, end);
      if (!recorded) return;
      if (recorded.others) { await this.goesOnElsewhere(loc, rec, ended === 'failed' ? 'failed' : 'completed', end, step); return; }
      // (The run's own second attempt never ended: `failed`, whatever the launch's stream said.)
      if (recorded.state !== ended) { ended = recorded.state; end = { error: { ...errorData(recorded.error), code: 'run_ending_not_recorded' } }; }
    }
    // A RUN THAT IS OVER IS PUBLISHED ONLY ONCE ITS ENDING HAS SETTLED (its record cleared): a reader told `completed`
    // or `canceled` who starts the run again is answered `finished`, never attached to an ending still under way.
    // An ending given back (a hook or notice that failed) is published by the sweep that closes it (takeEnding).
    // A failed run is published first, as before: its retry is a new execution, and once its record is cleared a
    // retry's first event could take the number this status would be written under.
    // Its status is written IN THE CLEAR'S TRANSACTION (`finish` with `final`): a follower that reads the record gone
    // finds the status in the log, and an execution that dies between the two leaves neither half.
    if (ended === 'completed' || ended === 'canceled') {
      if (ended === 'canceled') end = await canceledEnd(journal, runId);
      const final = this.eventOf(loc, 'status', { state: ended, ...end }, step);
      if (await this.finish(loc, rec, ended, final)) this.appended(loc, final);
      return;
    }
    if (ended !== 'released') await this.emit(loc, 'status', { state: ended, ...end }, step);
    await this.finish(loc, rec, ended);
  }

  /** Appends one event; false when the sequence number was taken (the run is another executor's now). */
  private async emit(loc: Local, kind: string, data: unknown, step: number): Promise<boolean> {
    if (await this.erasedRun(loc)) return false;
    // A canceled run still writes its ending (`canceled`): the cancel aborts the execution, not its log.
    void this.obeyCancel(loc);
    const ev = this.eventOf(loc, kind, data, step);
    if (!(await appendRunEvent(loc.journal, loc.runId, ev))) { loc.grant.revoke('lease-lost'); return false; }
    this.appended(loc, ev);
    return true;
  }

  /** The run's next event (its number is the next one this execution writes). */
  private eventOf(loc: Local, kind: string, data: unknown, step: number): RunEvent {
    this.stats.appends++;
    return { v: RUN_EVENT_VERSION, seq: loc.next, kind, data, step, at: Date.now() };
  }

  /** An event the store holds now (appended, or written with the clear): readers here and elsewhere are woken. */
  private appended(loc: Local, ev: RunEvent): void {
    loc.next++;
    loc.log.push(ev);
    this.wakeAll(loc);
    if (this.opts.signal) { this.stats.notifies++; void this.opts.signal.notify(wakeKey(scopeOfKey(loc.key), loc.runId)).catch(() => undefined); }
  }

  /**
   * Makes sure the run's ending is on the store before it is published: the record is `ending` under this execution's
   * hold (the engine's complete / fail moved it), or, still `running` under it with no ending recorded, the run is
   * recorded failed here (fenced by its attempt). Answers the state to tell; undefined: this execution no longer holds
   * the run. A stream that finished is told `completed` also when the store refused its ending (an attempt another caller's
   * refused call moved on, for one): its work is done. Not so where the launch ran the run again and that attempt has not ended.
   */
  private async recordEnding(loc: Local, rec: ExecRecord, state: RunState, end: Record<string, unknown>): Promise<{ state: RunState; error?: Error; others?: true } | undefined> {
    if (await this.erasedRun(loc, true)) return undefined;
    const row = await readExec(loc.journal, loc.runId);
    if (!row || row.holderHoldId !== rec.hold) return undefined;
    if (row.execStatus !== 'running' || state === 'canceled') return { state };
    const again = loc.executing.ranAgain && row.outcome === 'running';
    const err = (end.error as { message?: unknown } | undefined);
    const why = new Error(typeof err?.message === 'string' ? err.message : `run ended ${state} without its ending recorded`);
    Object.assign(why, end.error ?? {});
    // (`others`: another call works on the run, so it has not ended; outcome.ts `failRunOnStore`.)
    try { if ((await failRunOnStore(loc.journal, loc.runId, row.attemptEpoch, why, loc)) === 'lost') return { state, others: true }; } catch (e) {
      console.warn(`@gnldev/durable: the ending of '${loc.runId}' could not be recorded (released; continued by the next sweep):`, e);
      return undefined;
    }
    // (A run already over keeps its ending: the fail yields to it.)
    return again && (await readRunOutcome(loc.journal, loc.runId))?.status === 'failed' ? { state: 'failed', error: why } : { state };
  }

  /**
   * THIS EXECUTION IS OVER AND ITS RUN IS NOT: it failed, or stopped by its own `stopWhen`, while a direct call works on the run. Its
   * own caller is told its failure at once. The record stays this execution's, so the run's ending, whoever brings it, finds its
   * end hook and its notice owed here: they are delivered once, for the ending that stands. When the other calls have left and none
   * ended the run, this execution's failure does; a run that waits, or one this execution only stopped, is given back and continued.
   */
  private async goesOnElsewhere(loc: Local, rec: ExecRecord, told: 'failed' | 'completed', end: Record<string, unknown>, step: number): Promise<void> {
    const { journal, runId } = loc;
    if (told === 'failed') await this.emit(loc, 'status', { state: 'failed', ...end }, step);
    loc.left = told;
    this.wakeAll(loc);
    const stop = AbortSignal.any([loc.grant.signal, this.leaving.signal]);
    for (;;) {
      await othersLeft(journal, runId, loc, stop);
      if (await this.erasedRun(loc, true)) return;
      const row = await readExec(journal, runId);
      if (!row || row.holderHoldId !== rec.hold) return;
      if (row.outcome === 'completed' || row.outcome === 'canceled') {
        // What the other call did is written to the log first, as this one's (`writeMissingTail`); its status with the clear.
        if (row.outcome === 'completed' && !(await writeMissingTail(journal, runId, true))) return;
        loc.next = ((await lastRunEvent(journal, runId))?.seq ?? 0) + 1;
        const final = this.eventOf(loc, 'status', { state: row.outcome, ...(row.outcome === 'canceled' ? await canceledEnd(journal, runId) : {}) }, step);
        if (await this.finish(loc, rec, row.outcome, final)) this.appended(loc, final);
        return;
      }
      if (row.outcome === 'failed') {
        const o = told === 'failed' ? undefined : await readRunOutcome(journal, runId);
        if (o?.status === 'failed') await this.emit(loc, 'status', { state: 'failed', error: failureDataOf(o) }, step);
        await this.finish(loc, rec, 'failed');
        return;
      }
      if (stop.aborted || told === 'completed' || (await runWaits(journal, runId))) {
        loc.lost = !stop.aborted;
        await this.finish(loc, rec, 'released');
        return;
      }
      const recorded = await this.recordEnding(loc, rec, 'failed', end);
      if (!recorded) return;
      if (!recorded.others) { await this.finish(loc, rec, 'failed'); return; }
    }
  }

  /** Settles this execution's record for `state`; true when an ending was closed and its record cleared here. */
  /** `final`: the run's last event, written in the clear's transaction (only a clear writes it; false: not written). */
  private async finish(loc: Local, rec: ExecRecord, state: RunState, final?: RunEvent): Promise<boolean> {
    if (await this.erasedRun(loc, true)) return false;
    const row = await readExec(loc.journal, loc.runId);
    if (!row || row.holderHoldId !== rec.hold) return false;
    const s = await scopeOf(loc.journal, 'DetachedRuns.finish');
    this.stats.execWrites++;
    if (state === 'released') {
      await s.store.steps.settleExecution({ ...s.at, runId: loc.runId, holdId: rec.hold!, to: 'released' });
      return false;
    }
    if (state === 'waiting-approval' || state === 'waiting-outcome') {
      // THE PARK, in a wait's transaction ("suspend a step (a wait)", HOLDER STATE): on a person's approval, or on a
      // call's outcome — its recorded result continues the run (sweep), and the tool is asked again later. A person's
      // outcome question is re-read under the park's own row lock, so an answer that landed before the park wakes it.
      const callId = loc.awaits ? loc.awaits.toolCallId ?? loc.awaits.key : undefined;
      const park = state === 'waiting-outcome' && callId !== undefined
        ? { kind: 'outcome' as const, processId: this.liveness.id, callId, person: loc.awaits?.person === true, ...(this.opts.outcomeAskMs !== undefined ? { outcomeAskMs: this.opts.outcomeAskMs } : {}) }
        : { kind: 'approval' as const, processId: this.liveness.id };
      for (let i = 0, cur = row; i < 3 && cur.execStatus === 'running' && cur.holderHoldId === rec.hold; i++) {
        const got = await s.store.steps.suspendStep({ ...s.at, runId: loc.runId, attemptEpoch: cur.attemptEpoch, waitKey: EXEC_PARK_WAIT, park });
        if (got.outcome !== 'stale') return false;
        const again = await readExec(loc.journal, loc.runId);
        if (!again) return false;
        cur = again;
      }
      return false;
    }
    if (row.execStatus !== 'ending') {
      if (row.execStatus !== 'running') return false;
      // A record that outlived its run's ending still `running` (a 0.18 record the upgrade carried, of a run whose log
      // already ends it): its hook and notice are owed all the same, then the record is cleared. A CANCELED ending is
      // never moved to `ending` (recordEnding: the cancel record is its ending), so its record is still `running`
      // here whatever outcome the store holds (a run whose last engine step completed before the cancel): its notice
      // is owed through this same close. Any other: cleared.
      if ((row.outcome === state && (state === 'completed' || state === 'failed')) || state === 'canceled') {
        return this.closeEnding({ journal: loc.journal, runId: loc.runId, scope: rec.scope, hold: rec.hold!, endedAt: row.endedAt, end: loc.end, signal: loc.grant.signal, erased: () => this.erasedRun(loc, true), running: true }, state, final);
      }
      const cleared = await s.store.steps.settleExecution({ ...s.at, runId: loc.runId, holdId: rec.hold!, to: 'cleared', ...finalOf(final) });
      return final === undefined || cleared === 'settled';
    }
    return this.closeEnding({ journal: loc.journal, runId: loc.runId, scope: rec.scope, hold: rec.hold!, endedAt: row.endedAt, end: loc.end, signal: loc.grant.signal, erased: () => this.erasedRun(loc, true) }, state, final);
  }

  /**
   * THE ENDING'S DELIVERY ("deliver a run's completion notice"): the run's end hook (completed or failed), then its
   * notice at least once (skipped when the store holds it delivered), then THE CLEAR by this execution's hold. A hook
   * that throws, or a notice not delivered, GIVES THE ENDING BACK: the record stays `ending` with no holder and the next
   * sweep (here or elsewhere) closes the run again — at least once, never dropped. A live holder's ending is never
   * taken (the sweep takes only an ending whose holder is gone or gave it back). True when the record was cleared here.
   */
  private async closeEnding(c: { journal: Journal; runId: string; scope: string | undefined; hold: string; /** The ending this close is for, as its row named it when the close began. */ endedAt: CompletionRow['endedAt']; end?: LaunchEnd; signal: AbortSignal; erased?: () => Promise<boolean>; running?: boolean }, state: RunState, final?: RunEvent): Promise<boolean> {
    const s = await scopeOf(c.journal, 'DetachedRuns.closeEnding');
    // (A record still `running` is given back `released` and cleared by its own settle; an `ending` one by the ending's ops.)
    const giveBackEnding = () => (c.running
      ? s.store.steps.settleExecution({ ...s.at, runId: c.runId, holdId: c.hold, to: 'released' })
      : s.store.endings.giveBackEnding({ ...s.at, runId: c.runId, holdId: c.hold }));
    if (c.end && (state === 'completed' || state === 'failed')) {
      try {
        await c.end(state, c.signal);
      } catch (e) {
        if (c.erased && (await c.erased())) return false;
        // A REFUSAL THAT IS FINAL (a background task's wake on a thread being deleted or gone, which never comes back): given
        // back, the next sweep would take the ending and be refused again, for ever. The record is PARKED straight from
        // its ending instead, by this execution's hold (a holder that lost the row changes nothing), and said once.
        const gone = threadNeverLive(e);
        if (gone) {
          const why = String(gone.message).split('\n')[0]!.trim();
          const reason = `${NOT_CONTINUED}${why}`;
          const parked = c.running
            ? (await s.store.steps.settleExecution({ ...s.at, runId: c.runId, holdId: c.hold, to: { parked: reason } })) === 'settled'
            : (await s.store.endings.parkEnding({ ...s.at, runId: c.runId, holdId: c.hold, reason })) === 'parked';
          if (parked) console.warn(`@gnldev/durable: the ending of '${c.runId}' was not done (${gone.name}): run '${c.runId}' could not be continued here: ${why} (parked; see \`gnl pending\`)`);
          return false;
        }
        console.warn(`@gnldev/durable: the ending of '${c.runId}' was not done (ended again by the next sweep):`, e);
        await giveBackEnding();
        return false;
      }
    }
    let delivered = false;
    // THE ENDING being delivered is the one this close began with (`c.endedAt`): it gives the notice its id and the
    // delivered mark below its condition. Its hook has run since, and the run may have been started again, or ended again:
    // what the row holds now is then another ending, whose id and whose mark this notice must not take.
    const moment = c.endedAt ? exactTimeText(c.endedAt) : undefined;
    if (this.opts.onComplete) {
      const row = await readExec(c.journal, c.runId);
      const told = row !== undefined && row.deliveredAtMs !== null && (row.endedAt ? exactTimeText(row.endedAt) : undefined) === moment;
      if (!told) {
        try {
          await this.opts.onComplete({ id: `${c.scope ?? ''}/${c.runId}${moment === undefined ? '' : `@${moment}`}`, runId: c.runId, ...(c.scope !== undefined ? { scope: c.scope } : {}), state });
          delivered = true;
        } catch (e) {
          console.warn(`@gnldev/durable: completion notice for '${c.runId}' failed (delivered again by the next sweep):`, e);
          await giveBackEnding();
          return false;
        }
      }
    }
    // THE CLEAR (g), by this execution's hold, with the delivered mark when the notice went out here. A clear the store
    // refuses (a dropped connection) is tried again; still refused, the ending is GIVEN BACK with the delivered mark, so
    // another process's sweep closes it (this one, alive, would otherwise hold the record for as long as it lives) and
    // the notice is not delivered twice. A give-back refused as well leaves the record to this process's next sweep.
    // `final` (the run's last status) is written in the clear's own transaction, or not at all.
    const clear = async () => (c.running
      ? (await s.store.steps.settleExecution({ ...s.at, runId: c.runId, holdId: c.hold, to: 'cleared', ...finalOf(final) })) === 'settled'
      : (await s.store.endings.finishEnding({ ...s.at, runId: c.runId, holdId: c.hold, delivered, ...(c.endedAt ? { endedAt: c.endedAt } : {}), ...finalOf(final) })) === 'cleared');
    let last: unknown;
    for (const waitMs of CLEAR_RETRY_MS) {
      if (waitMs > 0) await new Promise((r) => setTimeout(r, waitMs));
      try {
        const cleared = await clear();
        return final === undefined || cleared;
      } catch (e) {
        last = e;
      }
    }
    console.warn(`@gnldev/durable: the ending of '${c.runId}' was done but its record could not be cleared (given back; the next sweep closes it):`, last);
    try {
      if (c.running) await s.store.steps.settleExecution({ ...s.at, runId: c.runId, holdId: c.hold, to: 'released' });
      else await s.store.endings.giveBackEnding({ ...s.at, runId: c.runId, holdId: c.hold, delivered });
    } catch (e) {
      console.warn(`@gnldev/durable: the ending of '${c.runId}' could not be given back either (closed by this process's next sweep):`, e);
    }
    return false;
  }

  /**
   * Whether the run was erased since this execution started (its fence, or its organization's purge).
   * Read at most every FENCE_EVERY_MS before an append, and always before the end. An erased run is
   * stopped, what this execution wrote since the erasure goes again, its record goes, and its followers
   * here end: nothing of it is written back and no completion is announced.
   */
  private async erasedRun(loc: Local, force = false): Promise<boolean> {
    if (loc.erased) return true;
    if (!force && Date.now() - loc.fenceAt < FENCE_EVERY_MS) return false;
    loc.fenceAt = Date.now();
    if (!(await runErasedSince(loc.journal, loc.runId, loc.baseline))) return false;
    loc.erased = true;
    loc.grant.revoke('lease-lost', `run '${loc.runId}' was erased`);
    loc.log.length = 0;
    // The run's events, its delivered mark and its executor record are its row's and its `run_events`', which the
    // erasure deletes with the run; an event appended after it finds no row and is refused (`lost`).
    this.wakeAll(loc);
    return true;
  }

  // ── wake-ups ────────────────────────────────────────────────────────────────────────────────────

  /** Wakes this process's readers only (a delta not yet in the store: nothing for another process to read). */
  private wakeLocal(loc: Local): void {
    for (const fn of [...loc.wake]) fn();
  }

  private wakeAll(loc: Local): void {
    for (const fn of [...loc.wake]) fn();
    for (const fn of [...(this.remoteWake.get(wakeKey(scopeOfKey(loc.key), loc.runId)) ?? [])]) fn();
  }

  private ensureSubscribed(): Promise<void> {
    if (!this.opts.signal) return Promise.resolve();
    this.subscribed ??= this.opts.signal.subscribe((k) => {
      if (k.startsWith(STOP_NUDGE)) {
        // A cancel elsewhere: the run's holder reads the record now (the nudge decides nothing itself).
        const wk = k.slice(STOP_NUDGE.length);
        for (const loc of this.local.values()) if (wakeKey(scopeOfKey(loc.key), loc.runId) === wk) void this.obeyCancel(loc, true);
        return;
      }
      for (const fn of [...(this.remoteWake.get(k) ?? [])]) fn();
    });
    return this.subscribed;
  }

  private waitForMore(key: string, scope: string | undefined, runId: string, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      const loc = this.local.get(key);
      const wk = wakeKey(scope, runId);
      const set = this.remoteWake.get(wk) ?? new Set();
      this.remoteWake.set(wk, set);
      const done = () => {
        clearTimeout(t);
        loc?.wake.delete(done);
        set.delete(done);
        if (set.size === 0) this.remoteWake.delete(wk);
        signal?.removeEventListener('abort', done);
        resolve();
      };
      // In this process the executor wakes the follower; elsewhere the signal does, or the poll.
      const t = setTimeout(done, loc ? 5_000 : (this.opts.pollMs ?? 200));
      loc?.wake.add(done);
      set.add(done);
      signal?.addEventListener('abort', done, { once: true });
    });
  }
}

/**
 * What a `canceled` status says beside its state: the reason the cancel gave, when it gave one (followed-run.ts
 * `canceledOf`). Read from the cancel's record wherever a run is closed `canceled`, never from what stopped the
 * execution: an abort, a refused start and a process that died know nothing of it.
 */
async function canceledEnd(journal: Journal, runId: string): Promise<{ reason?: unknown }> {
  const reason = (await agentRunCanceled(journal, runId))?.reason;
  return reason !== undefined ? { reason } : {};
}

/**
 * An execution's ending by its evidence: a revoked one by why it was revoked (released or its lease lost
 * → `released`: another execution continues the run; canceled → `canceled`; a time limit → `failed`) — a
 * stream that finished first is `completed` unless canceled; one not revoked by whether its stream said
 * it finished (`unfinished`: it stopped without saying so — a failure, never a success by default).
 */
function endingOf(grant: ExecutionGrant, finished: boolean): RunState | 'unfinished' {
  const why = grant.revoked;
  if (why === 'canceled') return 'canceled';
  if (finished) return 'completed';
  if (continuesElsewhere(why)) return 'released';
  if (why === 'timeout') return 'failed';
  return 'unfinished';
}

const pick = (rec: ExecRecord) => ({ runId: rec.runId, ...(rec.scope !== undefined ? { scope: rec.scope } : {}), status: rec.status, owner: rec.owner });

function scopeOfKey(key: string): string | undefined {
  const s = decodeURIComponent(key.slice(EXEC_PREFIX.length, key.indexOf('/')));
  return s === '' ? undefined : s;
}

/**
 * Where a run's last execution starts in its log (the `seq` before its `running` status) — what a reader
 * of a run that is over, or that waits on a human, reads from: that execution's events and its ending.
 */
/** Whether the execution that started after `from` has written its ending (or its question) to the log. */
async function endedSince(journal: Journal, runId: string, from: number): Promise<boolean> {
  const last = await lastRunEvent(journal, runId);
  return last !== undefined && last.seq > from && endsFollow(last, true);
}

async function lastExecutionStart(journal: Journal, runId: string): Promise<number> {
  // Backwards from the end, a page at a time (one store read each). A pause (a question, a call's outcome) that
  // is NOT the log's last event ends an execution too: what follows it without a `running` status is the ending
  // an execution wrote with nothing to run (a run canceled while it waited, executeBody), and a reader that read
  // from before the pause would stop at the question (`untilPause`) and never read that ending.
  let lastSeq: number | undefined;
  for (let before: number | undefined; ;) {
    const page = await readRunEventsBack(journal, runId, before, 64);
    for (const ev of page) {
      const state = ev.kind === 'status' ? (ev.data as { state?: string }).state : undefined;
      if (state === 'running') return ev.seq - 1;
      if (lastSeq !== undefined && (state === 'waiting-approval' || state === 'waiting-outcome')) return ev.seq;
      lastSeq ??= ev.seq;
    }
    if (page.length < 64) return 0;
    before = page[page.length - 1]!.seq;
  }
}

/**
 * The run that made this one, as its owner record says (erasure-fence.ts `lineage`). An unreadable record
 * gives the executor no lineage of its own; the run's engine still reads its parent's fence (it is given
 * the parent with its arguments), and refuses the run when it is gone.
 */
async function recordedParent(journal: Journal, runId: string): Promise<string | undefined> {
  const input = await readRunInput(journal, runId).catch(unlessPortMissing(undefined));
  return typeof input?.parentRunId === 'string' ? input.parentRunId : undefined;
}

/** A final event as the store's clear takes it (`finalEvent`), none when there is none. */
function finalOf(ev: RunEvent | undefined): { finalEvent?: { seq: number; event: { kind: string; data?: unknown; step: number } } } {
  return ev === undefined ? {} : { finalEvent: { seq: ev.seq, event: { kind: ev.kind, ...(ev.data !== undefined ? { data: ev.data } : {}), step: ev.step } } };
}

/**
 * THE MISSING TAIL OF A COMPLETED RUN'S LOG, written from what the run recorded, before `completed` is published: a
 * pending event write that failed after the engine recorded the ending leaves the log without the run's last events,
 * and a follower told `completed` would never read what the run produced. A log that holds the stream's `finish`
 * carries the whole run: nothing is written. Otherwise the first step whose `step-finish` the log lacks is produced
 * again (`step-retry`: a reader discards what it holds of it and after it; `attempt`: as an execution of its own, with its
 * `running`), then each recorded step from there — its
 * text (the returned one, when an output processor changed it), its calls and their recorded results, its finish — and the run's `finish`. Read from the store's records only:
 * nothing of the run is executed again (no model call, no tool call). A write that finds its number taken stops it
 * (another writer owns the log now), and only that answers false.
 */
async function writeMissingTail(journal: Journal, runId: string, attempt = false): Promise<boolean> {
  const events: RunEvent[] = [];
  for (let after = 0; ;) {
    const page = await readRunEvents(journal, runId, after);
    if (page.length === 0) break;
    events.push(...page);
    after = page[page.length - 1]!.seq;
  }
  // The steps the log holds whole: a step-retry drops what it holds from its step on. So does an earlier execution's failure
  // or question: its `finish` is not the run's, and the step it stopped at went on without the log.
  const finishedSteps = new Set<number>();
  let finished = false;
  const dropFrom = (step: number): void => { finished = false; for (const k of [...finishedSteps]) if (k >= step) finishedSteps.delete(k); };
  for (const e of events) {
    if (e.kind === 'step-retry') dropFrom((e.data as { step: number }).step);
    else if (endsFollow(e, true) && (e.data as { state?: unknown }).state !== 'completed') dropFrom(Math.max(-1, ...finishedSteps));
    else if (e.kind === 'finish') finished = true;
    else if (e.kind === 'step-finish' && e.step >= 0) finishedSteps.add(e.step);
  }
  if (finished) return true;
  let from = 0;
  while (finishedSteps.has(from)) from++;
  const entries = await withStoreEntries(journal, runId, []);
  // A step is recorded in the form of the path that ran it (durable-model `asGenerateRecord`): a streamed step's parts are
  // read as the content it generated, so its text and tool calls are in the tail whichever path recorded them.
  const models = entries.filter((e) => e.kind === 'model').map((e) => asGenerateRecord(decodeStepRecord(e.value)) as { content?: any[]; finishReason?: unknown; usage?: unknown } | undefined);
  if (models.length <= from) return true; // nothing recorded past what the log holds
  const results = new Map<string, { output: unknown } | { error: unknown }>();
  for (const e of entries) {
    if (e.kind !== 'tool') continue;
    const v = decodeStepRecord(e.value) as { status?: unknown; output?: unknown; error?: unknown; resolvedToolCallIds?: string[] } | undefined;
    if (v?.status === undefined || !ANSWERED.has(v.status as string) && v.status !== 'failed') continue;
    const id = e.key.slice(e.key.lastIndexOf(':') + 1);
    for (const tc of v.resolvedToolCallIds ?? [id]) results.set(tc, v.status === 'failed' ? { error: v.error } : { output: v.output });
  }
  let seq = events.length ? events[events.length - 1]!.seq : 0;
  const put = async (kind: string, data: unknown, step: number): Promise<boolean> =>
    appendRunEvent(journal, runId, { v: RUN_EVENT_VERSION, seq: ++seq, kind, data, step, at: Date.now() });
  if (events.length && !(await put('step-retry', { step: from }, from))) return false;
  if (attempt && !(await put('status', { state: 'running' }, from))) return false;
  // WHAT THE RUN RETURNED, when an output processor changed what the model wrote: the log then carries the returned text alone, with
  // the last step, and no step's own text (what the processors removed would be read here, by whoever may follow the run).
  const s = await scopeOf(journal, 'DetachedRuns');
  const returned = await s.store.reads.readRunOutput({ ...s.at, runId });
  const say = async (step: number, i: number | string, text: string): Promise<boolean> => {
    const id = `tail-${step}-${i}`;
    return (await put('text-start', { id }, step)) && (await put('text', { id, text }, step)) && (await put('text-end', { id }, step));
  };
  let last: { finishReason?: unknown; usage?: unknown } | undefined;
  for (let step = from; step < models.length; step++) {
    const m = models[step] ?? {};
    last = m;
    if (!(await put('step-start', {}, step))) return false;
    if (returned !== undefined && returned !== '' && step === models.length - 1 && !(await say(step, 'returned', returned))) return false;
    for (const [i, c] of (Array.isArray(m.content) ? m.content : []).entries()) {
      if (c?.type === 'text' && typeof c.text === 'string') {
        if (returned === undefined && !(await say(step, i, c.text))) return false;
      } else if (c?.type === 'tool-call') {
        let input: unknown = c.input;
        if (typeof input === 'string') { try { input = JSON.parse(input); } catch { /* kept as recorded */ } }
        if (!(await put('tool-call', { toolCallId: c.toolCallId, toolName: c.toolName, input }, step))) return false;
        const got = results.get(c.toolCallId);
        const call = { toolCallId: c.toolCallId, toolName: c.toolName, input };
        if (got && 'output' in got && !(await put('tool-result', { ...call, output: got.output }, step))) return false;
        if (got && 'error' in got && !(await put('tool-error', { ...call, error: errorData(got.error) }, step))) return false;
      }
    }
    if (!(await put('step-finish', { finishReason: reasonOf(m.finishReason), usage: usageOf(m.usage) }, step))) return false;
  }
  return put('finish', { finishReason: reasonOf(last?.finishReason), totalUsage: usageOf(last?.usage) }, models.length - 1);
}

/**
 * WHETHER THE RUN WENT ON WITHOUT ITS LOG, and what its reader is told then. A run executes with a log only when it executes
 * detached; a direct call on the same run (`resumeRun`, `runDurable`, `streamDurable`) records what it does and how the
 * run ended, and writes no event. THE RECORD IS THE TRUTH: a log that ends with an earlier failure or question answered
 * `failed` for a completed run on every door that reads it, for good. Asked where a reader would stop: at `ending`, the last
 * event of the log as it read it, or (absent) where the log says nothing more.
 *
 * `level`: the log says what the record says. `read`: the log holds more now, read it again. `wait`: the run is being
 * executed. An event: the ending to tell instead, which the log does not hold (a run that failed or waits may be started
 * again at any moment, and an event written here could take that execution's first number). A run that COMPLETED is
 * executed no more, so what it did is written to its log as one more execution, once, and every reader reads the same.
 */
async function recordPastLog(journal: Journal, runId: string, ending: RunEvent | undefined): Promise<'level' | 'read' | 'wait' | RunEvent> {
  // The row first: a run's last status is in its log when its row says nobody executes it.
  const row = await readExec(journal, runId);
  if (!row) return 'level';
  const last = await lastRunEvent(journal, runId);
  if (ending && last && last.seq > ending.seq) return 'read';
  const canceled = row.outcome === 'canceled';
  if (row.execStatus !== null && !(row.execStatus === 'parked' && canceled)) {
    // An execution that told its failure while another call works on the run (`goesOnElsewhere`): the run has not ended.
    if (row.execStatus === 'running' && row.outcome === 'running' && last?.kind === 'status' && (last.data as { state?: unknown }).state === 'failed') return 'wait';
    return row.execStatus !== 'parked' && last !== undefined && (row.eventsFromSeq ?? 0) >= last.seq ? 'wait' : 'level';
  }
  if (row.outcome === null) return 'level';
  const target = runTargetOf((await runOwnerOf(journal as RawJournal, runId) as { record?: unknown }).record);
  if (target !== undefined && target.kind !== 'agent') return 'level'; // no agent's run: what it did is not in model steps
  const told = last && endsFollow(last, true) ? last.data as { state: RunState; interrupts?: ReadonlyArray<{ toolCallId?: unknown }> } : undefined;
  const tell = (data: { state: RunState; [k: string]: unknown }): RunEvent => ({ v: RUN_EVENT_VERSION, seq: last?.seq ?? 0, kind: 'status', data, step: -1, at: Date.now() });
  if (row.outcome === 'completed') {
    if (told?.state === 'completed') return 'level';
    if (!(await writeMissingTail(journal, runId, true))) return 'wait'; // another reader writes it now
    const at = (await lastRunEvent(journal, runId))?.seq ?? 0;
    await appendRunEvent(journal, runId, { v: RUN_EVENT_VERSION, seq: at + 1, kind: 'status', data: { state: 'completed' }, step: -1, at: Date.now() });
    return 'read';
  }
  if (canceled) return told?.state === 'canceled' ? 'level' : tell({ state: 'canceled', ...(await canceledEnd(journal, runId)) });
  if (row.outcome === 'failed') {
    // One failure or two: the log's `failed` is written after its ending is recorded, so a record that ended later is another.
    if (told?.state === 'failed' && !(row.endedAt && displayMillis(row.endedAt) > last!.at)) return 'level';
    const o = await readRunOutcome(journal, runId);
    if (o?.status !== 'failed') return 'wait'; // started again since
    return tell({ state: 'failed', error: failureDataOf(o) });
  }
  const asked = (await withStoreEntries(journal, runId, []))
    .filter((e) => e.kind !== 'model' && (decodeStepRecord(e.value) as { status?: unknown } | undefined)?.status === 'suspended')
    .flatMap((e) => surfacedInterrupts((decodeStepRecord(e.value) as { output?: { __gnl_suspend?: unknown } }).output?.__gnl_suspend));
  if (!asked.length) return 'wait';
  const ids = (l: ReadonlyArray<{ toolCallId?: unknown }> | undefined) => (l ?? []).map((i) => String(i.toolCallId)).sort().join(' ');
  return told?.state === 'waiting-approval' && ids(told.interrupts) === ids(asked) ? 'level' : tell({ state: 'waiting-approval', interrupts: asked });
}

/** A recorded step's finish reason as the stream gives it (a provider's `{ unified, raw }` read as its unified name). */
const reasonOf = (r: unknown): unknown => (r && typeof r === 'object' && 'unified' in r ? (r as { unified: unknown }).unified : r);
/** A recorded step's usage as the stream gives it (a provider's `{ total }` counts read as their totals). */
const usageOf = (u: unknown): unknown => {
  if (!u || typeof u !== 'object') return u;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(u as Record<string, unknown>)) out[k] = v && typeof v === 'object' && 'total' in v ? (v as { total: unknown }).total : v;
  if (typeof out.totalTokens !== 'number' && typeof out.inputTokens === 'number' && typeof out.outputTokens === 'number') out.totalTokens = out.inputTokens + out.outputTokens;
  return out;
};

/** Resolves when a run's stream has ended (its steps settle then), bounded: a stuck stream is not waited for forever. */
async function quiesced(result: { steps?: unknown }): Promise<void> {
  await Promise.race([Promise.resolve(result.steps).catch(() => undefined), new Promise((r) => setTimeout(r, 30_000).unref?.())]);
}

/** A `RunSignal` over a Postgres process session's LISTEN/NOTIFY (process-liveness.ts). */
export function pgRunSignal(session: { notify(channel: string, payload: string): Promise<void>; listen(channel: string, fn: (p: string) => void): Promise<void> }): RunSignal {
  return {
    notify: (k) => session.notify('gnl_run_events', k),
    subscribe: (fn) => session.listen('gnl_run_events', fn),
  };
}

/** A fresh run id for a caller that names none. */
export const newRunId = (): string => randomUUID();

/** The `tool-attempt` events a run's log holds, as `<toolCallId>\u0000<attempt>` (X5: a continuation writes a missing one). */
async function loggedAttempts(journal: Journal, runId: string): Promise<Set<string>> {
  const out = new Set<string>();
  for (let after = 0; ;) {
    const page = await readRunEvents(journal, runId, after, 1_000);
    for (const ev of page) {
      const d = ev.data as { toolCallId?: unknown; attempt?: unknown } | undefined;
      if (ev.kind === 'tool-attempt' && typeof d?.toolCallId === 'string') out.add(`${d.toolCallId}\u0000${String(d.attempt)}`);
    }
    if (page.length < 1_000) return out;
    after = page[page.length - 1]!.seq;
  }
}

