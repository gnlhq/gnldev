// @gnldev/durable error types. Separate file: imported by both journal and durable-tool/run-lock.

/**
 * Non-determinism detected during replay: the argsHash of a succeeded tool record doesn't match
 * the hash of the new input produced by the model during replay. Thrown in `replay:'strict'` mode.
 */
export class DivergenceError extends Error {
  constructor(
    message: string,
    public readonly detail: { key: string; expected?: string; actual: string },
  ) {
    super(message);
    this.name = 'DivergenceError';
  }
}

/**
 * A step of a workflow run called its own run (`run`, `runResumable`, `gnl.runWorkflow` with the run's own id). The inner call would come to the
 * step that makes it, still unfinished, and run the steps beside it a second time, so it is refused before anything is read or
 * written; the step fails with this. To run other steps inside a step, nest a workflow (`asStep`) or give the inner run its own id.
 */
export class RunInsideItselfError extends Error {
  readonly code = 'run_inside_itself' as const;
  constructor(readonly runId: string) {
    super(`@gnldev/durable: a step of workflow run '${runId.slice(0, 80)}' called the run it belongs to; nothing was run. Nest a workflow in the step (asStep), or give the inner run another runId.`);
    this.name = 'RunInsideItselfError';
  }
}

/**
 * The same runId is being run by another process/concurrent call (run-level lock held, or a tool
 * execute in-flight). Thrown by opt-in concurrency control.
 */
export class RunBusyError extends Error {
  /**
   * The run that was busy, and whether this caller was refused AT LOCK ACQUISITION (it never got in).
   * Set by the lock sites — the one place that knows both. A unit that counts attempts (a job, a fire)
   * reads them together (`attemptEndOf`): only its OWN run refused at its lock is a deferral.
   */
  readonly runId?: string;
  readonly atLockAcquisition?: boolean;
  /** A workflow answer (`resume`) given to the run while it worked: these waits' answers are kept, and the call that works goes on with them. */
  readonly answersKept?: readonly string[];
  constructor(message: string, refusal?: { runId: string; atLockAcquisition: true }) {
    super(message);
    this.name = 'RunBusyError';
    if (refusal) { this.runId = refusal.runId; this.atLockAcquisition = true; }
  }
}

/**
 * A refusal, in the three parts that make one teachable.
 *
 * Taken from rustc, whose diagnostics are never two parts: what already happened (past tense, because
 * it has), why that matters and what it costs, and a line to copy. Ours stopped at the first —
 * `run 'x' is locked by another process` is accurate, unactionable, and reads as breakage even when it
 * is the protection doing its job.
 *
 * ONE formatter rather than three hand-built strings, for the same reason `formatProtections` is one
 * function: the shape is what a reader learns, and a shape maintained in several places is a shape
 * that means something slightly different in each. The indentation is part of it — an error body is
 * often dumped into a log line, and the two-space limbs are what keep it readable there.
 */
export function teachingError(parts: { error: string; note: string; help: string }): string {
  const wrap = (label: string, body: string): string =>
    `\n  ${label}: ${body.split('\n').map((l, i) => (i === 0 ? l : `        ${l.trim()}`)).join('\n')}`;
  return `${parts.error}${wrap('note', parts.note)}${wrap('help', parts.help)}`;
}

/**
 * The `run_busy` sentence, in one place, because it is thrown from four.
 *
 * WHAT THE NOTE HAS TO SAY, and why it is the whole point of this rewrite: a 409 reads as "something
 * broke", and the honest reading here is usually the opposite — one run is doing the work and a
 * duplicate was declined, which is what the lock was asked to do. A caller who cannot tell those apart
 * writes a retry loop around a lock, and a retry loop around a lock is how a transient collision turns
 * into a stampede.
 *
 * WHICH WORD THE HELP USES, now that there are two. The gate still hangs on the runId — that is what
 * the lock is keyed by, and it always will be — but the caller who reads this usually did not choose
 * one: they named the work and the engine derived `run1_<digest>` from that name (§8 of
 * docs/RUNID-WORKKEY-HEYET-KARARI.md). Telling them to "use a different runId" would be advice about
 * a field they never filled in. So the help speaks the axis the caller actually holds — one workKey
 * is one job — and names the raw surface in a parenthesis, because `runDurable`/`resumeRun` callers
 * genuinely do hold the id and the sentence has to stay true for them too.
 *
 * The ERROR line keeps the id and only the id, per the same section's three-line rule: an error
 * string is the most casually logged field there is, and a workKey is free text a caller chose.
 */
export function runBusyMessage(what: string): string {
  return teachingError({
    error: `@gnldev/durable: ${what}`,
    note:
      'the second run was NOT started — nothing ran twice, and no partial work was left behind.\n' +
      'If you meant to run one thing once, this is the normal outcome and not an error to\n' +
      'retry around: the first run is still going and will produce the answer.',
    help:
      'To follow the run that IS live, use its id — responses carry it as `X-Gnl-Run-Id`.\n' +
      'To start genuinely different work, give it a different NAME: one workKey is one job,\n' +
      'so two jobs sent under one workKey are one job as far as this gate is concerned.\n' +
      'On the raw surface the id IS the name — there, pass a different runId.',
  });
}

/**
 * A `failed` record for a side-effectful (non-idempotent) tool is NOT automatically
 * RETRIED unless the user explicitly grants permission via `approvals[toolCallId]=true` (closes off
 * the double side-effect risk — e.g. double charging). Unmarked tools never throw this error (backward compatible).
 */
export class SideEffectRetryBlockedError extends Error {
  constructor(
    message: string,
    public readonly detail: { key: string; attempts: number },
  ) {
    super(message);
    this.name = 'SideEffectRetryBlockedError';
  }
}

/**
 * A tool's `failed` record reached the `maxRetries` limit → left permanently failed
 * instead of an infinite automatic retry loop (the record stays 'failed' in the journal, not retried again).
 */
export class RetryLimitExceededError extends Error {
  constructor(
    message: string,
    public readonly detail: { key: string; attempts: number; maxRetries: number },
    /** The call's recorded final failure, when it has one (`cause`): what the last attempt answered. */
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = 'RetryLimitExceededError';
  }
}

/**
 * Thrown BY A TOOL'S BODY to say "I did not run": nothing external was done (a request refused before it was
 * sent, a precondition that failed). For a side-effecting tool this is the one failure that is NOT an
 * unknown outcome: it reaches the model as a plain failure, nobody is asked whether its effect happened, and
 * reading it again gives the same failure. Any other throw of a side-effecting body may have come after the
 * effect, so the outcome ladder decides (recover(), `idempotent`, otherwise a person — OutcomeUnknownError).
 *
 * It speaks for the body that MAKES it, so make it where you throw it. One that comes to a body out of another tool, an agent or a
 * workflow it called is that one's word: when nothing of this body's own effect can have happened, say so yourself (`cause` keeps the other).
 */
export class ToolDidNotRunError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'ToolDidNotRunError';
    // The body at work now (body-scope.ts), by its registered symbols: this module imports nothing.
    const body = (globalThis as unknown as Record<symbol, { getStore(): unknown } | undefined>)[Symbol.for('@gnldev/durable.bodies')]?.getStore();
    if (body !== undefined) Object.defineProperty(this, Symbol.for('@gnldev/durable.madeIn'), { value: body, enumerable: false });
  }
}

/**
 * AN APPROVED CALL WHOSE DUPLICATE MARKER (or cross-channel id) KEPT MOVING UNDER IT (K12-39, K12-40 D2). An approval that stands
 * for a twin the person was shown takes that twin's marker over before the body runs, by compare-and-set; a lost one reads the
 * marker again and judges whoever holds it now. Each move needs another writer (another approved call, a renewal), so the
 * re-reads are bounded; past `rounds` the call stops BEFORE its body, its claim given back. Nothing ran: the same call may be
 * tried again, and is judged again against whoever holds the marker then. Not reachable under normal load.
 */
export class DuplicateMarkerContendedError extends Error {
  readonly code = DRAIN_ERROR_CODES.DuplicateMarkerContendedError;
  readonly detail: { toolName: string; record: 'duplicate marker' | 'cross-channel id'; rounds: number };
  constructor(toolName: string, record: 'duplicate marker' | 'cross-channel id', rounds: number) {
    super(`@gnldev/durable: the ${record} of '${toolName}' kept changing under this call (${rounds} re-reads) and could not be taken over — the call did not run`);
    this.name = 'DuplicateMarkerContendedError';
    this.detail = { toolName, record, rounds };
  }
}

/**
 * A call's outcome is UNKNOWN, and the run waits for it (`waiting-outcome`) — it is not failed. Two cases:
 *
 *  - THE OUTCOME QUESTION: a side-effecting call whose process died mid-body (a stale 'running' record),
 *    or whose body threw (anything but ToolDidNotRunError; a tool time limit too), with no `recover()` that
 *    answers and no `idempotent: true`. gnl cannot tell "died before the effect"
 *    from "died after it", so a person answers — `declareInDoubtDone` / `declareInDoubtNotDone` (`gnl
 *    pending`). An approval does not answer it. `attempts` is the attempt asked about.
 *  - THE CEILING: the call reached `maxRetries` while its last attempts never reported, and the tool can
 *    still report (a `recover()` hook, or `idempotent: true` — the key it carried, so a late attempt's
 *    result stands). An attempt cut off from the store can still land the effect after this.
 *
 * Either way the run continues from the call's recorded result when one arrives — a late attempt's, a
 * later recover()'s, or an operator's. A `RetryLimitExceededError` too: no attempt is started by it.
 */
export class OutcomeUnknownError extends RetryLimitExceededError {
  /** `person`: the outcome question of a call whose process died mid-body — answered by a person, not by the tool. */
  constructor(message: string, detail: { key: string; attempts: number; maxRetries: number; person?: true; toolCallId?: string; toolName?: string }) {
    super(message, detail);
    this.name = 'OutcomeUnknownError';
  }
}

/**
 * (Task 3 — suite-consistency guard, `assertSuiteConsistent`/`createGnl({ checkSuiteConsistency })`):
 * an INSTALLED sibling @gnldev/* package's version differs from @gnldev/durable's own — a project that
 * bypassed the package manager's caret range (--force/overrides/manual node_modules edits) ended up
 * with an incompatible suite. Thrown only when `onMismatch: 'throw'` was requested (default is 'warn' —
 * see suite-consistency.ts).
 */
export class SuiteVersionMismatchError extends Error {
  constructor(
    message: string,
    public readonly detail: { durableVersion: string; mismatches: { pkg: string; version: string }[] },
  ) {
    super(message);
    this.name = 'SuiteVersionMismatchError';
  }
}

/**
 * A runId owns one conversation (see run.ts's frozen-input hardening): the caller re-used a runId
 * that already froze its `:input` under a DIFFERENT threadId. Thrown BEFORE any journal write for the
 * new attempt — see `assertThreadOwnership` in run.ts, which is called before `runStarted`/
 * `resolveApprovals` for exactly this reason: a run/thread mismatch is the caller's mistake, not a
 * running attempt, so it must not flip a possibly-already-'completed' run to 'failed' (see
 * `outcome.ts`'s `NOT_A_RUN_FAILURE`) and must not journal an approval decision for a call that was
 * never evaluated.
 */
export class RunThreadMismatchError extends Error {
  constructor(
    message: string,
    public readonly detail: { runId: string; startedForThread: string; requestedThread: string },
  ) {
    super(message);
    this.name = 'RunThreadMismatchError';
  }
}

/**
 * FAZ-4 (critical profile) — the SAME runId arrived with DIFFERENT content than the input frozen at
 * run start (fingerprint mismatch). Same family as RunThreadMismatchError: a caller mistake with no
 * resolution path for THIS runId+content pair → 409 without `resumable`. Exemption at the check
 * site: an approval addressed to a toolCallId whose journal record is genuinely 'suspended' (the
 * Chat approval re-POST legitimately carries a grown message history). PII-free: hashes only.
 */
export class RunInputMismatchError extends Error {
  constructor(
    message: string,
    public readonly detail: { runId: string; expectedHash: string; actualHash: string },
  ) {
    super(message);
    this.name = 'RunInputMismatchError';
  }
}

/**
 * FAZ-4 (critical profile) — the runId was started by one actor and re-used by ANOTHER (`actor`
 * bound into the frozen input, first-wins). No actor on either side = no check (an auth-less profile
 * has no protection here — documented, not silent).
 */
/**
 * A request named a SUBJECT and a THREAD that belong to different people.
 *
 * `@gnldev/server` already refuses this at the edge (`threadOwnershipDenied`, 403) — but the edge is
 * one of several ways in. chat-adapter, agui and batch reach the engine directly, and there the only
 * thing a thread id had to be was a string: whoever sent it got that conversation's history loaded
 * into the model's prompt, and this turn appended to it. The check therefore lives with the memory
 * load rather than with any one route.
 *
 * SILENT WHEN EITHER SIDE IS UNKNOWN, deliberately: a first turn creates the thread and has no owner
 * yet, and a caller that names no subject is the operator case the whole ownership rule exempts.
 * Refusing an unknown owner would refuse every new conversation.
 */
export class ThreadOwnerMismatchError extends Error {
  constructor(
    message: string,
    public readonly detail: { threadId: string; owner: string; requested: string },
  ) {
    super(message);
    this.name = 'ThreadOwnerMismatchError';
  }
}

/**
 * An upsert would have replaced a document with one of a different owner, label or partition. A
 * document id is not a claim anyone can make: ids came from one global space, so a second user (or a
 * second organization, or anyone writing `shared: true`) upserting the same id silently took the
 * document over. The detail names the id, never the owner.
 */
export class VectorOwnerConflictError extends Error {
  readonly code = 'vector_owner_conflict';
  constructor(message: string, public readonly detail: { id: string }) {
    super(message);
    this.name = 'VectorOwnerConflictError';
  }
}

/**
 * A vector query or delete named a metadata filter value the stores cannot compare alike: an array, an
 * object, a function. Equality on a structured value is not one thing across stores — measured, the
 * same filter `{ tags: ['a'] }` matched by containment on pgvector and matched nothing on the other six
 * stores — so it is refused on every store, at the query and at the delete, before anything is read or
 * removed. A `TypeError`: the caller's filter is the mistake. `detail.key` names the filter key.
 */
export class VectorFilterError extends TypeError {
  readonly code = 'vector_filter_invalid';
  constructor(message: string, public readonly detail: { key: string }) {
    super(message);
    this.name = 'VectorFilterError';
  }
}

/**
 * A vector of another length than the store's: refused where it is written (nothing of the batch is),
 * and as a query. Measured before: six of seven stores accepted it, and every later query of the shelf
 * failed. `detail.expected` is the store's length, `detail.got` the one handed in.
 */
export class VectorDimensionError extends TypeError {
  readonly code = 'vector_dimension_mismatch';
  constructor(message: string, public readonly detail: { expected: number; got: number }) {
    super(message);
    this.name = 'VectorDimensionError';
  }
}

/**
 * `adoptIntoOrg` would have put a root entry on an id the organization already holds — a thread's owner
 * record, a run, a thread, a working memory, a meta or work-store key. Adoption never replaces what the
 * organization holds (an owner record least of all), so it refuses BEFORE anything moves, the same on
 * every store. `keys` names the organization ids that collide (at most `ADOPTION_CONFLICT_LIST`, in
 * order), `count` how many there are. Counters are summed and content-addressed cache entries are kept,
 * never reported here (adoption.ts).
 */
export class AdoptionConflictError extends Error {
  readonly code = 'adoption_conflict';
  constructor(message: string, public readonly detail: { orgId: string; keys: string[]; count: number }) {
    super(message);
    this.name = 'AdoptionConflictError';
  }
}

/**
 * An operator's `adoptIntoOrg` (`gnl adopt-org`) refused because the root holds work in progress the adoption would
 * split (design §7e, AD1; B14b): a person being erased, a live deletion intent, a thread being deleted or built (an
 * erasure or a deletion must reach every row it started on), or a job, batch item, lease or slot that would stay at the
 * root while its run moves (a later take would birth the run again at the root and run its calls twice). Nothing was
 * written. `detail` names the first blocking row; finish (or cancel) that work, then adopt again.
 */
export class AdoptionBlockedError extends Error {
  readonly code = 'adoption_blocked';
  constructor(message: string, public readonly detail: { orgId: string; table: string; key: string; reason: string }) {
    super(message);
    this.name = 'AdoptionBlockedError';
  }
}

/**
 * A conversation store that cannot be split by organization was handed to a deployment that serves
 * organizations — a `memory` OBJECT with no `forOrganization` (a hand-written `Memory`), one built over a
 * different storage than the config's, or a config with no `storage` to split.
 *
 * Thrown by `scopeConfigToOrg` (org-storage.ts), the one place a config becomes an organization's, and by
 * `assertMemorySplitsByOrganization`, which asks the same question at a door's construction. Every door
 * therefore refuses the same mistake with the same error: a 500 `memory_not_splittable` on the wire
 * (`requestRefusal`) — the deployment is misconfigured, the caller did nothing wrong. Serving the turn
 * instead would either drop the memory without a word or share one set of threads across organizations.
 */
export class MemoryNotSplittableError extends Error {
  readonly code = 'memory_not_splittable' as const;
  constructor(message: string) {
    super(message);
    this.name = 'MemoryNotSplittableError';
  }
}

/**
 * A `cross-run` dedup record — keyed by a business key such as an order id — was reached by a user it
 * does not belong to. It is refused: neither the recorded output (it is someone else's result) nor a
 * second execution (the key promises one). The detail names the tool, never the owner.
 */
export class IdempotencyOwnerMismatchError extends Error {
  readonly code = 'idempotency_owner_mismatch';
  constructor(
    message: string,
    public readonly detail: { toolName: string; ownerRecordStatus?: string },
  ) {
    super(message);
    this.name = 'IdempotencyOwnerMismatchError';
  }
}

export class RunActorMismatchError extends Error {
  constructor(
    message: string,
    public readonly detail: { runId: string; ownerActor: string; requestedActor: string },
  ) {
    super(message);
    this.name = 'RunActorMismatchError';
  }
}

/**
 * A DERIVED run (`run1_<digest>`) was addressed by somebody other than the person it belongs to.
 *
 * The sibling of `RunActorMismatchError`, and deliberately not the same error: `actor` is the opaque
 * caller identity a `critical` deployment opts into, while this one is about the SUBJECT the run was
 * born under (`resourceId`) and it is never opt-in. Inside `run1_` the id is a hash of a scope and a
 * name, so an id is no longer something only its owner could know — anyone who can compute the digest
 * can spell it. Unguessability was never the defence here (§11 says so out loud); this check is.
 *
 * WHY THE ENGINE AND NOT THE EDGE (§6, condition 2b). `@gnldev/server` has an ownership gate, and it
 * is one of several doors: chat-adapter, agui, batch, the CLI and every embedded host reach the
 * engine directly, and an embedded deployment has no HTTP layer at all. The scenario that made this
 * blocking is quiet rather than dramatic — a `workScope: 'org'` declared where `'resource'` was meant
 * hands two tenants ONE digest, so tenant B's call replays tenant A's answer and every gate upstream
 * sees a perfectly ordinary request for an id that exists.
 *
 * SCOPED TO `run1_`, on purpose. A raw runId keeps today's behaviour byte for byte: it is a name the
 * caller chose, and hosts legitimately hand one run between workers under their own rules. What
 * changes inside the derived namespace is that the engine minted the id, so the engine is the one
 * that knows who it was minted for.
 *
 * Family rule: 409 WITHOUT `resumable` — no retry clears it — and, like its siblings, it must NOT
 * count as the victim's run failing (`outcome.ts`'s `NOT_A_RUN_FAILURE`): a refused stranger may not
 * rewrite a finished run's history to 'failed'.
 */
/**
 * An operation that needs an existing run — a cancel, an unwind, a score — named one that does not exist
 * (run-identity.ts `existingRun`). Nothing was written. A door answers it as `runNotFound`, like a run
 * that is someone else's.
 */
export class RunNotFoundError extends Error {
  readonly code = VISIBILITY_ERROR_CODES.runNotFound;
  /**
   * `orgScoped: false` says the journal the call was given is the root one. A run started under an organization
   * lives under that organization's prefix, so on the root journal it reads as absent — the message then names the
   * way in. It is the same text whether or not such a run exists somewhere (no lookup, so no existence oracle), and
   * it is left out when the caller did not say or the journal already is an organization's (it would point the
   * wrong way).
   */
  constructor(readonly runId: string, opts: { orgScoped?: boolean } = {}) {
    super(
      `@gnldev/durable: run '${runId.slice(0, 80)}' does not exist — this operation continues a run and does not begin one.` +
        (opts.orgScoped === false
          ? " If the run was started under an organization (a request with an orgId), it lives under that organization: pass `withOrg(journal, orgId)` instead of the root journal."
          : ''),
    );
    this.name = 'RunNotFoundError';
  }
}

export class RunOwnerMismatchError extends Error {
  constructor(
    message: string,
    public readonly detail: { runId: string; owner: string; requested: string },
  ) {
    super(message);
    this.name = 'RunOwnerMismatchError';
  }
}

/**
 * The model's answer did not finish: it ended without saying so (a cut between the provider and this process), or it
 * ended with finishReason 'error' and no error of its own (`how: 'error'`). Or every call that worked on the run left it, and the
 * one that failed could not hand its error to the last (`how: 'left'`, outcome.ts `failRunOnStore`).
 * What came before is not the step's answer, so nothing complete is recorded for it, and the
 * same runId calls the model again (a tool call already journaled replays instead of being re-planned).
 * `code` is the wire code — `upstreamFailure` reads it, on the thrown error and on one read back.
 */
export class RunUnfinishedError extends Error {
  readonly code = 'run_unfinished';
  constructor(runId: string, step: number, cause?: unknown, how: 'stream' | 'answer' | 'error' | 'left' = 'stream') {
    super(how === 'left' ? `run '${runId}': the calls that worked on it are gone and none of them ended it; the one that failed has told its own caller why` : how === 'error' ? `run '${runId}': the model ended its answer with finishReason 'error' and gave no error (step ${step})` : `run '${runId}': the model's ${how} was cut at step ${step} — it ended without saying it finished${cause === undefined ? '' : ` (${String((cause as Error | null)?.message ?? cause)})`}`, cause === undefined ? undefined : { cause });
    this.name = 'RunUnfinishedError';
  }
}

/**
 * A run whose record says it was born with limits, and whose limits cannot be read (the record is damaged, or
 * written by something that is not this engine). The run is refused, never continued without them: a limit that
 * cannot be stated is not a limit that can be held (decision K-2). Nothing was run and nothing was written;
 * the record is the operator's to repair. It carries `code: 'run_limits_unreadable'` (500 in the wire map).
 */
export class RunLimitsUnreadableError extends Error {
  readonly code = REQUEST_ERROR_CODES.runLimitsUnreadable;
  constructor(
    public readonly runId: string,
    public readonly reason: string,
  ) {
    super(`@gnldev/durable: run '${runId}' was born with limits that cannot be read (${reason}) — it is not continued without them. Repair the run's limits (its \`run_details\` row in the store) or end the run.`);
    this.name = 'RunLimitsUnreadableError';
  }
}

/**
 * A limit whose value is not a limit (a string, NaN, Infinity, zero, a negative number, a fraction where a count
 * belongs), refused where it entered — before anything was written, so a run's record is exactly as it was
 * (decision K-2, K2-12; limit-values.ts). The caller's request is wrong: 400 with `code: 'invalid_limits'`.
 */
export class InvalidLimitsError extends Error {
  readonly code = REQUEST_ERROR_CODES.invalidLimits;
  constructor(
    public readonly where: string,
    public readonly reason: string,
  ) {
    super(`@gnldev/durable: ${where}: ${reason}. A limit is a finite number above 0 (a count — maxToolCalls, maxSteps, loopDetection.maxRepeats — a whole number).`);
    this.name = 'InvalidLimitsError';
  }
}

/**
 * A network run's record kept changing while a call's tightening of its limits was being written: the compare-and-set
 * was refused 65 times in a row (registry.ts `heldNetworkLimits`). Nothing ran and the record keeps the limits it
 * had. Transient — another process is writing the same record: 503 with `Retry-After`, the same request succeeds
 * (decision K-2, K2-28).
 */
export class LimitsRecordContendedError extends Error {
  readonly code = DRAIN_ERROR_CODES.LimitsRecordContendedError;
  constructor(
    public readonly runId: string,
    public readonly attempts: number,
  ) {
    super(`@gnldev/durable: network run '${runId}': its record kept changing while its limits were being recorded (refused ${attempts} times) — nothing ran; retry the same request`);
    this.name = 'LimitsRecordContendedError';
  }
}

/**
 * The runId was retention-swept (its digest-keyed tombstone, run-tombstone.ts) and a repeat arrived AFTER the
 * dedup window died with the run. Re-running it silently would repeat the side effects the swept journal used
 * to dedup, so every profile refuses (`tombstonePolicy: 'ignore'` runs a raw id once more, on purpose; an id
 * derived from a workKey is new work under a new workKey). Retention should still outlast the client retry
 * horizon: the tombstone refuses, it does not replay the answer.
 */
export class RunSweptError extends Error {
  readonly code = 'run_swept';
  constructor(
    message: string,
    /**
     * `workKeyHash`/`workScope` come off the TOMBSTONE, which is all the storage side has left: the
     * swept run's workKey text is gone on purpose (§10.3), so the refusal can say "this id used to
     * name a job, in a resource scope" without resurrecting the name. The caller's OWN workKey is
     * echoed back into this detail from the REQUEST — by the HTTP surfaces, in packages #3/#5, since
     * they are the ones holding it. A late retry therefore reads its own name plus a hash it can
     * match against a log line, and the deletion still stands.
     */
    public readonly detail: { runId: string; sweptAt?: number; workKeyHash?: string; workScope?: 'resource' | 'org' },
  ) {
    super(message);
    this.name = 'RunSweptError';
  }
}

/**
 * K1: maps the class name of the three "blocked" errors above → the snake_case error code sent to
 * the client. The SINGLE source of truth — @gnldev/server (sse.ts), @gnldev/agui (route.ts) and
 * @gnldev/studio (server.ts) all use this same map here (previously each package had its own copy that
 * needed to stay in sync).
 */
/**
 * FAZ-4 K9: the caller-conflict family's SINGLE code map — server, chat-adapter AND agui all consume
 * this one export (a literal copy per consumer is exactly the drift that left agui unmapped in the
 * first cut). Same contract for every member: 409 WITHOUT `resumable` (the id/content/actor is what
 * needs fixing; no retry clears it).
 */
/** Batch: bir batchId bir plan taşır — onaylanan plan ile gelen items uyuşmuyor (run.ts strictInput'un batch hali). */
export class BatchPlanMismatchError extends Error {
  readonly detail: { batchId: string; expectedToken?: string; actualToken: string };
  constructor(message: string, detail: { batchId: string; expectedToken?: string; actualToken: string }) {
    super(message);
    this.name = 'BatchPlanMismatchError';
    this.detail = detail;
  }
}

/**
 * A runId re-used for a different target than the one it was started for: agent `a`'s runId sent to
 * agent `b`, workflow `x`'s to workflow `y`, a workflow's, network's or batch item's to an agent.
 * The run's journal is the first target's; answering from it under another name returned that
 * target's result as the second one's (measured: 200 and agent `a`'s text from `/agents/b/run`), and
 * an agent attempt on a workflow's id proceeded on an empty request. Refused only to a caller who may
 * act on the run — a stranger meets the owner refusal and learns no target. 409, no `resumable`.
 */
export class RunTargetMismatchError extends Error {
  constructor(
    message: string,
    public readonly detail: { runId: string; startedFor: { kind: string; name?: string }; requested: { kind: string; name?: string } },
  ) {
    super(message);
    this.name = 'RunTargetMismatchError';
  }
}

/**
 * A thread was asked to be deleted while a run on it is still writing — refused, nothing deleted.
 *
 * A thread delete takes the thread's runs (C+ step C). Pulling a run's records out from under it while
 * it executes lets it write its answer into the deleted thread afterwards (the thread comes back, holding
 * the tail of the conversation) and lets a step whose claim was deleted run its effect a second time.
 * `runIds` names them: cancel each (`cancelAgentRun`) and delete again, or pass `allowInFlight: true`
 * for runs you know are abandoned. A SUSPENDED run is not in flight — it goes with the thread.
 */
export class ThreadRunsInFlightError extends Error {
  constructor(
    public readonly threadId: string,
    public readonly runIds: string[],
  ) {
    super(teachingError({
      error: `thread '${threadId}' was not deleted: ${runIds.length} run(s) on it are still in flight (${runIds.slice(0, 3).join(', ')}${runIds.length > 3 ? ', …' : ''})`,
      note: "deleting a thread takes its runs; a run still executing would write its answer into the deleted thread, and a step whose claim was deleted could run its effect again",
      help: "cancel them (`cancelAgentRun(journal, runId)`) and delete again, or pass `{ allowInFlight: true }` if their workers are gone",
    }));
    this.name = 'ThreadRunsInFlightError';
  }
}

/**
 * An approval named a tool call by the PROVIDER's id (`call_0`), and more than one question of the run
 * waits under that id (two steps, or two sub-agents, each answered with `call_0`). Which one the person
 * meant is not guessable: nothing is written, and the answer names the candidates — approve one of them
 * by its GNL id (the `toolCallId` of the interrupt).
 */
export class AmbiguousApprovalKeyError extends Error {
  constructor(
    public readonly detail: { runId: string; key: string; candidates: string[] },
  ) {
    super(teachingError({
      error: `the approval for '${detail.key}' is ambiguous: ${detail.candidates.length} open questions of run '${detail.runId}' carry that provider id (${detail.candidates.join(', ')})`,
      note: 'a provider may reuse a tool-call id from one model answer to the next, so its own id does not say which question a yes belongs to; nothing was recorded',
      help: "answer with the interrupt's own `toolCallId` (the GNL id), one per question",
    }));
    this.name = 'AmbiguousApprovalKeyError';
  }
}

/**
 * A yes to an APPROVE question from somebody who may not give it (approval-authority.ts): the requester's
 * own yes on a permission question, or a yes the developer's `approvers` rule refused. Nothing was
 * recorded and nothing ran — the question stays open for an authorised person. Answered 403 on every door,
 * code `approval_not_permitted` (`requestRefusal`).
 */
export class ApprovalNotPermittedError extends Error {
  readonly code = APPROVAL_ERROR_CODES.ApprovalNotPermittedError;
  constructor(
    public readonly detail: { runId: string; toolCallId: string; toolName?: string; answeredAs: 'staff' | 'requester'; rule?: 'approvers' },
  ) {
    super(teachingError({
      error: `the yes for '${detail.toolName ?? detail.toolCallId}' (run '${detail.runId}') was refused: this question needs an authorised person's approval${detail.rule ? ", and the `approvers` rule did not name this answerer" : `, and it came from the ${detail.answeredAs === 'requester' ? 'person the work is for' : 'answerer'}`}`,
      note: 'a question asked with approve is permission, not consent: the person who asked for the work cannot grant it to themselves; nothing was recorded and nothing ran, the question is still open',
      help: detail.answeredAs === 'requester' && !detail.rule
        ? 'answer it as staff (an operator token, or the application server). From your own code: pass `caller: STAFF` (not just `resourceId`); name who may approve with the `approvers` option of createGnl. A no is always accepted.'
        : 'name who may approve with the `approvers` option of createGnl (fourEyes() is the ready-made rule). A no is always accepted.',
    }));
    this.name = 'ApprovalNotPermittedError';
  }
}

const CALLER_CONFLICT_BY_NAME = {
  RunThreadMismatchError: 'run_thread_mismatch',
  RunTargetMismatchError: 'run_target_mismatch',
  RunInputMismatchError: 'run_input_mismatch',
  RunActorMismatchError: 'run_actor_mismatch',
  RunOwnerMismatchError: 'run_owner_mismatch',
  ThreadOwnerMismatchError: 'thread_owner_mismatch',
  RunSweptError: 'run_swept',
  BatchPlanMismatchError: 'batch_plan_mismatch',
  AmbiguousApprovalKeyError: 'approval_key_ambiguous',
} as const;
/** A code `callerConflictCode` can return — the closed set above, not any string. */
export type CallerConflictCode = (typeof CALLER_CONFLICT_BY_NAME)[keyof typeof CALLER_CONFLICT_BY_NAME];
// Known names read as their exact code; any other name reads as `undefined`, which is what it is at
// runtime. The map used to be `Record<string, string>`, so a misspelled name compiled as a string.
export const CALLER_CONFLICT_CODES: typeof CALLER_CONFLICT_BY_NAME & { readonly [errorName: string]: CallerConflictCode | undefined } = CALLER_CONFLICT_BY_NAME;

/**
 * The `detail` fields that name a party the CALLER IS NOT — never serialised back to that caller.
 *
 * The edge gates already hold this line and say why: `ownershipDenied`'s comment in @gnldev/server —
 * "The message names neither the real owner nor whether the run exists — a caller guessing ids would
 * otherwise learn both from the refusal." The typed conflicts above carry the same answer in a field,
 * and four of the eight name somebody else. Measured on 0.6.0: `POST /workflows/:name/run` naming a
 * stranger's `threadId` answered 409 with `"owner":"u-ayse"` in the body — the id-guessing oracle the
 * gates were written to close, reopened one layer down. (The two agent routes call the edge gate and
 * answer a 403 that names nothing; the workflow route does not call it, which is why the engine's
 * error is what the caller sees there.)
 *
 * HERE and not in each host: `CALLER_CONFLICT_CODES` sits here for exactly this reason, and its
 * consumers are @gnldev/server, @gnldev/studio, @gnldev/chat-adapter and @gnldev/agui — a redaction
 * list copied per consumer is the drift that left one route unmapped the last time.
 *
 * What SURVIVES is the caller's own input: the id it named, the subject it claimed, the hashes. A
 * refusal must stay actionable — telling someone only "no" is how a typed error decays back into a
 * sentence to be parsed.
 *
 * `startedForThread` is NOT in the list, and the reason is a measurement rather than a reading. It
 * was, for one run of the suite, and `blocked-errors.test.ts` went red: there the caller re-uses its
 * OWN runId on a second thread, so `startedForThread` is that caller's own earlier input and the
 * refusal is only useful if it says which two collided. `owner`/`ownerActor` never have that
 * reading — the words mean "the party you are not".
 */
export const FOREIGN_PARTY_DETAIL_FIELDS: readonly string[] = ['owner', 'ownerActor'];

/** `detail`, with every field naming a party the caller is not removed. Safe to return over HTTP. */
export function publicConflictDetail(detail: unknown): unknown {
  if (!detail || typeof detail !== 'object' || Array.isArray(detail)) return detail;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(detail as Record<string, unknown>)) {
    if (!FOREIGN_PARTY_DETAIL_FIELDS.includes(k)) out[k] = v;
  }
  return out;
}

/**
 * THE answer for a run this caller may not reach: one that does not exist, or one that is someone
 * else's. ONE answer for both, because two answers are an existence oracle — measured on the REST door
 * before this existed: a stranger naming another user's run got 403 "belongs to a different
 * resourceId", and naming an engine-begun id nobody had made got 409 `run_owner_mismatch` "there is no
 * such run for this caller", so the 403 said "this one exists". The read routes already answered both
 * with a 404 (the client library says so: "a 404 means no such run, or not yours"); this is that 404,
 * spelled once for every door — a door's own gate (`decideDoorRunAccess` says `deny`) and the engine's
 * refusals (`callerConflictAnswer` below) both render it.
 *
 * It names nothing — not the owner, not whether there is one, not even the id: the same bytes for every
 * id, so a body compared across two ids (one real, one invented) cannot differ either.
 */
export const VISIBILITY_ERROR_CODES = {
  runNotFound: 'run_not_found',
} as const;

/** The wire answer for a run this caller may not reach — see `VISIBILITY_ERROR_CODES`. */
export function runNotFound(): { status: 404; body: { error: string; code: 'run_not_found' } } {
  return { status: 404, body: { error: 'run not found', code: VISIBILITY_ERROR_CODES.runNotFound } };
}

/**
 * The caller-conflict codes that mean "this RUN is not yours": answered as `runNotFound`, never as
 * themselves. `run_owner_mismatch` covers both an existing run of another subject (`admitRun`, the
 * derived-owner check) and a composed id nobody has made (`admitRunId`, at the birth); `run_actor_mismatch` is
 * an existing run another actor began. `thread_owner_mismatch` is about a conversation, not a run, and
 * keeps its own answer.
 */
const NOT_YOUR_RUN_CODES: readonly CallerConflictCode[] = ['run_owner_mismatch', 'run_actor_mismatch'];

/** `detail`, with the caller's own name for the work put back (it sent it; see @gnldev/server `withWorkKey`). */
function withDeclaredWorkKey(detail: unknown, workKey: string | undefined): unknown {
  if (workKey === undefined) return detail;
  return detail && typeof detail === 'object' ? { ...(detail as Record<string, unknown>), workKey } : { workKey };
}

/**
 * A caller-conflict error as every door answers it — THE one mapping from the engine's refusal to a
 * door's response. `status` and `body` are what goes on the wire; `code`, `error` and `detail` are the
 * engine's own reading (for a door that speaks another protocol, and for the refusal record);
 * `ownership` says the door records it as an ownership refusal.
 *
 * `hidden`: a refusal that says "this run is not yours" is answered exactly as a run that is not there
 * (`runNotFound`) — status, code, sentence, no `detail` — so a door that renders `body` cannot tell a
 * stranger which of the two it was. Every other member keeps its 409 and its detail (with every foreign
 * party removed), because there the caller is mistaken about its OWN work and needs to know how.
 */
export function callerConflictAnswer(err: unknown, workKey?: string): {
  code: CallerConflictCode;
  error: string;
  detail: unknown;
  ownership: boolean;
  hidden: boolean;
  status: number;
  body: { error: string; code: string; detail?: unknown };
} | undefined {
  const code = callerConflictCode(err);
  if (!code) return undefined;
  const e = err as { message?: unknown; detail?: unknown };
  const error = typeof e.message === 'string' ? e.message : String(err);
  const detail = publicConflictDetail(e.detail);
  const ownership = OWNERSHIP_CONFLICT_CODES.includes(code);
  if (NOT_YOUR_RUN_CODES.includes(code)) {
    const nf = runNotFound();
    return { code, error, detail, ownership, hidden: true, status: nf.status, body: nf.body };
  }
  return { code, error, detail, ownership, hidden: false, status: WIRE_ERROR_STATUS[code] ?? 409, body: { error, code, detail: withDeclaredWorkKey(detail, workKey) } };
}

/** Name-matched like blockedErrorCode below (dist/src class-identity resilience). */
export function callerConflictCode(err: unknown): CallerConflictCode | undefined {
  const name = (err as { name?: unknown } | null | undefined)?.name;
  return typeof name === 'string' ? CALLER_CONFLICT_CODES[name] : undefined;
}

/**
 * The caller-conflict codes that are an OWNERSHIP refusal: the run or thread belongs to someone else.
 * The rest of the family (a runId reused for another thread or input, a swept run) is a caller mistake
 * about its own work. A door reporting a request's outcome (@gnldev/auth `markRefusal`) reads this, so
 * every door classifies the same 409 the same way.
 */
export const OWNERSHIP_CONFLICT_CODES: readonly CallerConflictCode[] = ['run_owner_mismatch', 'run_actor_mismatch', 'thread_owner_mismatch'];

const BLOCKED_BY_NAME = {
  SideEffectRetryBlockedError: 'side_effect_retry_blocked',
  RetryLimitExceededError: 'retry_limit_exceeded',
  OutcomeUnknownError: 'outcome_unknown',
  RunBusyError: 'run_busy',
  // A stream whose model step another call of the same run answered first (attempt.ts): the run goes on there.
  AttemptLost: 'run_busy',
  // FAZ-1: @gnldev/workflow's side-effect claim refusal (StepRetryBlockedError, workflow.ts). Matched
  // by NAME here (blockedErrorCode works via err.name) — workflow stays zero-dependency, and a blocked
  // workflow step surfacing through runWorkflow → server/agui/studio still renders a typed code
  // instead of falling through to the generic 400.
  StepRetryBlockedError: 'step_retry_blocked',
  // A detached run whose takeover failed waits for an operator (detached.ts `notContinuedEnding`): what its
  // follower is told instead of an end with no answer. Not a class — the reader's ending carries the name.
  RunNotContinuedError: 'run_not_continued',
} as const;
/** A code `blockedErrorCode` can return. */
export type BlockedErrorCode = (typeof BLOCKED_BY_NAME)[keyof typeof BLOCKED_BY_NAME];
export const BLOCKED_ERROR_CODES: typeof BLOCKED_BY_NAME & { readonly [errorName: string]: BlockedErrorCode | undefined } = BLOCKED_BY_NAME;

/**
 * Returns the blocked error code for the given error (if any). Works via `err?.name` (NOT
 * instanceof) — to be resilient since class identity can differ across dist/src build boundaries
 * (in the same spirit as the existing `instanceof X || name === 'X'` pattern in
 * packages/server/src/index.ts). Returns undefined if there's no match.
 */
export function blockedErrorCode(err: unknown): BlockedErrorCode | undefined {
  const name = (err as { name?: unknown } | null | undefined)?.name;
  return typeof name === 'string' ? BLOCKED_ERROR_CODES[name] : undefined;
}

/**
 * The code of the refusal that stopped a run at a call (durable-tool.ts `blockedOrThrow`), by its error's name: a blocked call, or
 * a run undone or canceled while it worked. A name this version does not know (another version's worker wrote it) is a failure of
 * the run: read as `run_busy`, it told its caller to send the same request again, for ever.
 */
export function blockedCodeOf(name: string): BlockedErrorCode | (typeof FINISHED_ERROR_CODES)[keyof typeof FINISHED_ERROR_CODES] | typeof RUN_ERROR_CODES.RunFailed {
  if (name === 'RunCanceledError' || name === 'CompensatedRunError') return FINISHED_ERROR_CODES[name];
  return blockedErrorCode({ name }) ?? RUN_ERROR_CODES.RunFailed;
}

/**
 * What an upstream failure should look like to the caller.
 *
 * Everything the taxonomy above recognises is OURS — a limit we enforced, a lock we held, a retry we
 * refused. A failure from the model provider matches none of them, so it fell through to a generic
 * 400: measured on a live rig, a free endpoint answering 429 arrived at the caller as
 * `400 {"error":"Failed after 3 attempts. Last error: Too Many Requests"}`. 400 means "your request
 * was malformed", the request was fine, and a client with retry logic reads 400 as "never retry" —
 * exactly backwards from what a 429 is asking for.
 *
 * Duck-typed on purpose. These errors come from the AI SDK, which this package does not and should
 * not depend on; matching on `name` and reading `statusCode` keeps the taxonomy free of that edge and
 * works for any provider that follows the same shape.
 */
/**
 * The four provider codes above (plus `run_unfinished`, the executor's own upstream reading), as an ENUMERABLE value rather than only a union in the interface below.
 *
 * A union type vanishes at compile time, so `scripts/check-error-pages.mjs` — which reads BUILT
 * modules on purpose — could not see this family at all. Measured: all four were on the wire with no
 * page under `docs/errors/`, and nothing said so, while the two families that happen to be maps had
 * been fully covered since the day the check was written. That is not a fact about how important
 * these codes are; it is a fact about which ones the check could enumerate.
 *
 * Keyed by the situation, not by an error class, because that is what this family is: `upstreamFailure`
 * classifies a duck-typed provider error, and no single class name maps to a code here.
 */
export const UPSTREAM_ERROR_CODES = {
  rateLimited: 'upstream_rate_limited',
  unauthorized: 'upstream_unauthorized',
  unavailable: 'upstream_unavailable',
  timeout: 'upstream_timeout',
  /**
   * The run's stream ended without saying it finished and nothing (cancel, release, timeout) stopped it:
   * the engine's own reading (`RunUnfinishedError` from the recorder, or detached.ts), not a provider error
   * it was handed. Upstream because the cut happened between the model and the run, never in the caller's
   * request.
   */
  unfinished: 'run_unfinished',
} as const;

/**
 * The two codes a run that stopped at a limit ends with: `RunLimitExceededError` (a `limits`
 * ceiling met) and `ToolLoopDetectedError` (one tool, the same arguments, no progress), both thrown
 * by this engine (`limits.ts`). Both are `resumable`: raise the ceiling or fix the cause and re-drive
 * the SAME runId.
 *
 * WHY HERE AND NOT IN @gnldev/server. They used to sit in server's `EDGE_ERROR_CODES`, and
 * @gnldev/agui depended on @gnldev/server only to read them. ADR-0002 point 0: a door package works
 * without any other door package. So the codes live with the errors that produce them, in the one
 * package every door already depends on.
 */
export const LIMIT_ERROR_CODES = {
  runLimitExceeded: 'run_limit_exceeded',
  toolLoopDetected: 'tool_loop_detected',
} as const;

/**
 * A request named an id its scope may not name — `ReservedThreadIdError` (storage.ts), thrown by a
 * root-scope `AgentMemory` for a thread id under `org:`. 400: the caller's input needs changing; no
 * retry clears it.
 *
 * WHY A MAP AND A RENDERER HERE. The code used to be spelled at one door (@gnldev/server's
 * `EDGE_ERROR_CODES`, with its own copy of the `org:` test in front of the memory), and every other
 * door met the error as whatever its catch-all said: Studio's thread reads answered 500, Studio's
 * PATCH/DELETE and the chat and AG-UI routes 400 with no `code`. The error is thrown here, in the
 * package every door depends on, so the code and its status live with it (ADR-0002 point 0, as for
 * `LIMIT_ERROR_CODES`) and each door renders `requestRefusal(e)` in one line.
 */
export const RESERVED_ID_ERROR_CODES = {
  ReservedThreadIdError: 'thread_id_reserved',
} as const;

/**
 * An operator's `adoptIntoOrg` (`gnl adopt-org`) refused because the organization already holds ids the
 * root would move onto (`AdoptionConflictError`). 409 when a door ever carries it: the data needs a
 * decision; no retry clears it.
 */
export const ADOPTION_ERROR_CODES = {
  AdoptionConflictError: 'adoption_conflict',
  AdoptionBlockedError: 'adoption_blocked',
} as const;

/** A yes the answerer may not give (`ApprovalNotPermittedError`, approval-authority.ts): 403, on every door. */
export const APPROVAL_ERROR_CODES = {
  ApprovalNotPermittedError: 'approval_not_permitted',
} as const;

/** A request whose shape is wrong before anything reads its fields (request-body.ts readJsonObject). */
export const REQUEST_ERROR_CODES = {
  invalidJson: 'invalid_json',
  callerSystemMessage: 'caller_system_message',
  /** A reader's cursor (`Last-Event-ID`, `?after=`, `after`) that is not one a run's stream gave (`InvalidCursorError`, run-events.ts). */
  invalidCursor: 'invalid_cursor',
  /**
   * The deployment's conversation store cannot be split for the organization this request was bound to
   * (`MemoryNotSplittableError`, org-storage.ts): 500 — the host's config needs `memoryFactory`.
   */
  memoryNotSplittable: 'memory_not_splittable',
  /** The limits recorded with a run cannot be read (`RunLimitsUnreadableError`, recorded-protections.ts): 500 — the run's record is the operator's to repair. */
  runLimitsUnreadable: 'run_limits_unreadable',
  /** A limit whose value is not a limit (`InvalidLimitsError`, limit-values.ts): 400 — refused before anything is written. */
  invalidLimits: 'invalid_limits',
  /**
   * A detached run's ending the store refused to record (run.ts `endingGated`, detached.ts): the run ends `failed` with
   * this code instead of publishing an ending the store does not hold. 500 — the store's failure, not the caller's.
   */
  runEndingNotRecorded: 'run_ending_not_recorded',
} as const;

/**
 * What an END USER is told when `MemoryNotSplittableError` refuses their request. The fix sentence the
 * error's own `message` carries (`memoryFactory`, ...) is for the operator and goes to the server log
 * (`scopeConfigToOrg`, `splitMemoryForOrganization`); a caller cannot act on a configuration fix, and
 * handing it one tells an outsider how the deployment is built.
 */
export const MEMORY_NOT_SPLITTABLE_PUBLIC_MESSAGE =
  'the conversation store of this deployment is not set up to serve this request; the operator can find the reason in the server log';

/**
 * A process shutting down refused a new run (`DrainingError`, detached.ts): 503 with `Retry-After`.
 * The request is correct and this process is leaving — the load balancer's cue to send it elsewhere.
 */
export const DRAIN_ERROR_CODES = {
  DrainingError: 'draining',
  /**
   * This process lost its liveness session and holds no new one yet (`LivenessUnavailableError`,
   * process-liveness.ts): it cannot tell a live holder from a dead one, so it refuses rather than guess.
   * 503 with `Retry-After`, for the same reason as `draining`: the request is correct, ask again.
   */
  LivenessUnavailableError: 'liveness_unavailable',
  /**
   * An approved call whose duplicate marker (or cross-channel id) kept moving under it stopped before its body
   * (`DuplicateMarkerContendedError`, K12-40 D2): nothing ran. 503 with `Retry-After`, for the same reason: ask again.
   */
  DuplicateMarkerContendedError: 'duplicate_marker_contended',
  /**
   * A network run's record kept changing while a call's tightening of its limits was being recorded
   * (`LimitsRecordContendedError`, registry.ts `heldNetworkLimits`): 503 with `Retry-After`, the request is correct
   * and another process is writing the same record; ask again.
   */
  LimitsRecordContendedError: 'limits_record_contended',
} as const;

/**
 * A store an earlier release created, whose `run-tombstones` upgrade step has not run (`UpgradeRequiredError`,
 * run-tombstone.ts): no run is born on it until an operator runs `gnl upgrade`. 503 — the request is correct and the
 * store is not served YET, as for a draining process, but the way out is an operator's, not a retry's (no `Retry-After`).
 */
export const UPGRADE_ERROR_CODES = { UpgradeRequiredError: 'upgrade_required' } as const;

export class UpgradeRequiredError extends Error {
  readonly code = UPGRADE_ERROR_CODES.UpgradeRequiredError;
  constructor(message: string) {
    super(message);
    this.name = 'UpgradeRequiredError';
  }
}

/** Seconds a refused caller is told to wait before it asks again (another process answers by then). */
const DRAINING_RETRY_AFTER_S = 1;

/**
 * The answer every door gives a request the ENGINE refused before any work: a reserved thread id
 * (`ReservedThreadIdError`) or a system message the caller sent (`CallerSystemMessageError`, thrown by
 * `run()`/`stream()` for a call that came through a door — request-body.ts) or a reader's cursor that is
 * not one (`InvalidCursorError`) — 400, for what it
 * carried; or a process that is shutting down (`DrainingError`) or has lost its liveness session
 * (`LivenessUnavailableError`) or found a network run's record contended while its limits were recorded (`LimitsRecordContendedError`) — 503 and `Retry-After`, for where it arrived; or a deployment whose
 * conversation store cannot be split by organization (`MemoryNotSplittableError`) — 500, because the
 * fix is the host's config, not the request. Name-matched like `blockedErrorCode`, so it reads an error from any copy of the package.
 * A door renders `body` with `status` and sets `headers`.
 */
export function requestRefusal(err: unknown):
  | { status: 400; body: { error: string; code: 'thread_id_reserved' | 'caller_system_message' | 'invalid_cursor' | 'invalid_limits'; detail?: { threadId: string } }; headers?: undefined }
  | { status: 503; body: { error: string; code: (typeof DRAIN_ERROR_CODES)[keyof typeof DRAIN_ERROR_CODES] }; headers: { 'Retry-After': string } }
  | { status: 503; body: { error: string; code: (typeof UPGRADE_ERROR_CODES)[keyof typeof UPGRADE_ERROR_CODES] }; headers?: undefined }
  | { status: 403; body: { error: string; code: (typeof APPROVAL_ERROR_CODES)[keyof typeof APPROVAL_ERROR_CODES]; detail?: unknown }; headers?: undefined }
  | { status: 500; body: { error: string; code: typeof REQUEST_ERROR_CODES.memoryNotSplittable }; headers?: undefined }
  | undefined {
  const e = err as { name?: unknown; message?: unknown; threadId?: unknown } | null | undefined;
  if (e?.name === 'MemoryNotSplittableError') return { status: 500, body: { error: MEMORY_NOT_SPLITTABLE_PUBLIC_MESSAGE, code: REQUEST_ERROR_CODES.memoryNotSplittable } };
  if (e?.name === 'UpgradeRequiredError') return { status: 503, body: { error: String(e.message), code: UPGRADE_ERROR_CODES.UpgradeRequiredError } };
  // The store itself is due an upgrade (0.18's tables, or a format older than this version reads): the same answer, as
  // 0.18 gave it. A store written by a LATER version is not an upgrade's to fix: not answered here.
  const format = err as { found?: unknown; expected?: unknown } | null | undefined;
  if (e?.name === 'StoreUpgradeRequiredError'
    || (e?.name === 'StoreFormatError' && typeof format?.expected === 'number' && (typeof format.found !== 'number' || format.found < format.expected))) {
    return { status: 503, body: { error: String(e.message), code: UPGRADE_ERROR_CODES.UpgradeRequiredError } };
  }
  if (e?.name === 'DrainingError' || e?.name === 'LivenessUnavailableError' || e?.name === 'DuplicateMarkerContendedError' || e?.name === 'LimitsRecordContendedError') {
    const code = DRAIN_ERROR_CODES[e.name as keyof typeof DRAIN_ERROR_CODES];
    return { status: 503, body: { error: String(e.message), code }, headers: { 'Retry-After': String(DRAINING_RETRY_AFTER_S) } };
  }
  if (e?.name === 'ApprovalNotPermittedError') {
    const d = (err as { detail?: { toolCallId?: unknown; toolName?: unknown } }).detail;
    return { status: 403, body: { error: String(e.message), code: APPROVAL_ERROR_CODES.ApprovalNotPermittedError, detail: { toolCallId: d?.toolCallId, ...(d?.toolName !== undefined ? { toolName: d.toolName } : {}) } } };
  }
  if (e?.name === 'CallerSystemMessageError') return { status: 400, body: { error: String(e.message), code: REQUEST_ERROR_CODES.callerSystemMessage } };
  if (e?.name === 'InvalidLimitsError') return { status: 400, body: { error: String(e.message), code: REQUEST_ERROR_CODES.invalidLimits } };
  if (e?.name === 'InvalidCursorError') return { status: 400, body: { error: String(e.message), code: REQUEST_ERROR_CODES.invalidCursor } };
  if (e?.name !== 'ReservedThreadIdError') return undefined;
  return {
    status: 400,
    body: { error: String(e.message), code: RESERVED_ID_ERROR_CODES.ReservedThreadIdError, detail: { threadId: String(e.threadId) } },
  };
}

export interface UpstreamFailure {
  /** HTTP status to answer the CALLER with — never the upstream's status verbatim (see below). */
  status: 429 | 502 | 504;
  code: (typeof UPSTREAM_ERROR_CODES)[keyof typeof UPSTREAM_ERROR_CODES];
  /** Seconds to wait, when the upstream said so. Rendered as `Retry-After` by the HTTP layer. */
  retryAfter?: number;
  /** The upstream's own status, when it had one — for logs and for the error body, not for the wire. */
  upstreamStatus?: number;
  /**
   * The URL the provider call went to — origin and path only (never a query, which is where some providers
   * keep the key). The one clue a `404 Not Found` carries: `…/v1/responses` on a host that only serves
   * `…/v1/chat/completions` reads as "wrong model type", and without it the message is just "Not Found".
   */
  upstreamUrl?: string;
  /** A short excerpt of the provider's response body, secrets masked — see `safeUpstreamBody`. */
  upstreamBody?: string;
  /**
   * The model that failed and its provider, as the model itself names them (`modelId`, `provider`). A URL often
   * carries neither (`…/v1/responses`), and on a `model: [a, b]` chain it is the only way to tell which of the
   * two answered 404. Configuration, not user input, so it is shown in production too. See `withUpstreamModel`.
   */
  upstreamModel?: string;
  upstreamProvider?: string;
}

/**
 * A provider failure carrying WHICH model raised it: whoever called the model knows and nobody downstream does (a
 * chain's proxy only names the candidate that is serving). Returns a copy — same prototype, same own properties —
 * rather than writing onto the error it was given: that object belongs to the caller's model (a test fixture, a
 * shared error value) and is not this engine's to annotate. First mark wins, so the chain's own candidate is not
 * overwritten by the wrapper around it. An error the taxonomy does not know as a provider failure comes back as it
 * is.
 */
export function withUpstreamModel<E>(err: E, model: { modelId?: unknown; provider?: unknown }): E {
  if (!err || typeof err !== 'object' || !upstreamFailure(err)) return err;
  if ('upstreamModel' in err || 'upstreamProvider' in err) return err;
  const marks: PropertyDescriptorMap = {};
  if (typeof model.modelId === 'string' && model.modelId) marks.upstreamModel = { value: model.modelId.slice(0, 200), configurable: true, writable: true };
  if (typeof model.provider === 'string' && model.provider) marks.upstreamProvider = { value: model.provider.slice(0, 200), configurable: true, writable: true };
  return Object.create(Object.getPrototypeOf(err), { ...Object.getOwnPropertyDescriptors(err), ...marks }) as E;
}

/**
 * A provider URL as it may be shown and stored: origin + path. The query goes (Gemini-style `?key=`), so
 * does userinfo and the fragment. Anything that does not parse as an http(s) URL is dropped, not echoed.
 */
export function safeUpstreamUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || raw === '' || raw.length > 2048) return undefined;
  try {
    const u = new URL(raw);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return undefined;
    return `${u.origin}${u.pathname}`;
  } catch {
    return undefined;
  }
}

// What a labelled secret is called in a header, a JSON body, an environment variable, a query or a connection string.
const SECRET_LABEL = String.raw`(?:(?:api|access|private|secret|account|shared|service|subscription|encryption|signing)[ _-]?(?:access[ _-]?)?key(?:[ _-]?id)?|(?:client[ _-]?)?secret|(?:access|refresh|id|auth|session|bearer|bot)?[ _-]?token|authorization|auth|password|passwd|passphrase|pwd|credentials?|cookie)`;
// The word after a label that is the sentence going on ("password: must be …", "Authorization: Bearer …"), not a secret.
const PLAIN_WORD = String.raw`(?!(?:must|should|is|was|are|not|no|cannot|can|expected|required|invalid|missing|undefined|null|none|wrong|incorrect|expired|revoked|unknown|unauthorized|denied|failed|string|number|boolean|value|field|the|this|your|please|bearer|basic|header|auth|authentication|authorization|token|scheme|realm|credentials?)(?![A-Za-z0-9_-]))`;
const SECRETS: ReadonlyArray<readonly [RegExp, string]> = [
  [/-----BEGIN [A-Z ]{0,40}PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]{0,40}PRIVATE KEY-----|$)/g, '[redacted]'],
  // user:password@ of a URL or a connection string (the user stays); a bare token in an http(s) URL's place for both.
  [/(\b[a-z][a-z0-9+.-]{0,30}:\/\/[^\s:@/"'<>]{0,200}):[^\s/"'<>]{1,500}@/gi, '$1:[redacted]@'],
  [/(\bhttps?:\/\/)[^\s:@/"'<>]{8,500}@/gi, '$1[redacted]@'],
  [/([?&](?:key|sig|signature|code|x-amz-(?:signature|credential|security-token)|(?:api|access|auth|client)[_-]?(?:key|token|secret)|token|secret|password)=)[^&#\s"'<>]+/gi, '$1[redacted]'],
  [new RegExp(String.raw`\b(Bearer|Basic)\s+${PLAIN_WORD}[A-Za-z0-9._~+/=-]{6,}`, 'gi'), '$1 [redacted]'],
  // Keys known by how they begin, wherever they stand.
  [/(?<![A-Za-z0-9])(?:sk|gsk|xai|nvapi|pplx|tvly|whsec|glpat|dop_v1|lsv2|github_pat|gh[opusr]|xox[abeoprs]|xapp)[-_][A-Za-z0-9_-]{8,}/g, '[redacted]'],
  // These begin plain names too (`pk_users_email`, a constraint): a key of theirs has a digit or a capital in it.
  [/(?<![A-Za-z0-9])(?:pk|rk|hf|r8|fw|csk|npm)[-_](?=[a-z_-]{0,100}[A-Z0-9])[A-Za-z0-9_-]{8,}/g, '[redacted]'],
  [/(?<![A-Za-z0-9])(?:AIza[A-Za-z0-9_-]{20,}|(?:AKIA|ASIA)[A-Z0-9]{12,}|ya29\.[A-Za-z0-9._-]{10,}|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]*)?)/g, '[redacted]'],
  // A labelled one: a quoted value whole, a bare one to its end; then a key named in a sentence ("Incorrect API key provided: …").
  [new RegExp(String.raw`(${SECRET_LABEL}\\?["']?\s{0,3}[:=]\s{0,3}(\\?["']))(?:(?!\2)[^\r\n]){1,2000}(?=\2)`, 'gi'), '$1[redacted]'],
  [new RegExp(String.raw`(${SECRET_LABEL}\\?["']?\s{0,3}[:=]\s{0,3}\\?["']?)${PLAIN_WORD}[^"'\\\s,;}&]{4,}`, 'gi'), '$1[redacted]'],
  [/(\b(?:api|access|secret|private|license)[ _-]?key(?: provided| used| given| is)?:?\s{1,3}["'`]?)(?=[A-Za-z_-]{0,100}\d)[A-Za-z0-9_-]{12,}/gi, '$1[redacted]'],
];
/**
 * THE ONE MASK for text that may carry a credential and leaves the process: an error's message (a provider quotes the key it
 * refused, a driver its connection string), its stack, a response body. The secret goes, the rest of the text stays: it is
 * what a developer reads. What it knows: bearer and basic credentials, keys of the common prefixes (`sk-`, `ghp_`, `AIza…`,
 * `AKIA…`), JWTs, private key blocks, the password of a URL or connection string, a key in a query, and a value after its
 * label (`api_key: …`, `password=…`). A secret with neither a known form nor a label passes. Masking twice changes nothing.
 */
export function maskSecrets(text: string): string {
  let t = text;
  for (const [re, by] of SECRETS) t = t.replace(re, by);
  return t;
}

/** What an error says, as a door answers with it: its message through `maskSecrets`. */
export function errorTextOf(err: unknown): string {
  return maskSecrets(String((err as { message?: unknown } | null | undefined)?.message ?? err));
}

/**
 * The first part of a provider's response body — enough to read "404 page not found" or "Incorrect API key
 * provided: sk-…1234" — as one line, at most 240 characters, with anything credential-shaped masked
 * (`maskSecrets`). A bounded, masked excerpt, not a copy: the
 * run's event log already keeps the conversation itself, so this is the same class of data, and the cap is
 * what keeps a provider that echoes the request from filling it.
 */
export function safeUpstreamBody(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  let t = raw.replace(/\s+/g, ' ').trim();
  if (!t) return undefined;
  t = maskSecrets(t);
  return t.length > 240 ? `${t.slice(0, 240)}…` : t;
}

/**
 * What a door tells the caller about the RUN an upstream failure ended, beside the failure itself: where the
 * run lives (`runId`), whether a tool call of it already completed (`effectsRan` — see `effectsRanIn`), and
 * how to ask again (`retry: 'same-runId'`: send the same runId and the run continues from its journal; a
 * completed tool call is never run again). One shape for the REST body, the SSE `error` event and any door
 * that renders the failure, so none of them restates it.
 */
export function upstreamRunHandle(runId: string, effectsRan: boolean): { runId: string; effectsRan: boolean; retry: 'same-runId' } {
  return { runId, effectsRan, retry: 'same-runId' };
}

/**
 * What a door adds to an upstream failure's wire body beyond `upstreamStatus`: the (credential-free) URL
 * always, the response excerpt everywhere but production — a deployment's own error body is a developer's
 * clue, not something to hand an end user.
 */
export function upstreamWire(up: UpstreamFailure | undefined): { upstreamUrl?: string; upstreamBody?: string; upstreamModel?: string; upstreamProvider?: string } {
  if (!up) return {};
  const prod = typeof process !== 'undefined' && process.env?.NODE_ENV === 'production';
  return {
    ...(up.upstreamModel !== undefined ? { upstreamModel: up.upstreamModel } : {}),
    ...(up.upstreamProvider !== undefined ? { upstreamProvider: up.upstreamProvider } : {}),
    ...(up.upstreamUrl !== undefined ? { upstreamUrl: up.upstreamUrl } : {}),
    ...(!prod && up.upstreamBody !== undefined ? { upstreamBody: up.upstreamBody } : {}),
  };
}

/** `AI_RetryError` wraps the failure that actually happened; the wrapper's own shape says nothing. */
function unwrapRetry(err: unknown): unknown {
  const e = err as { name?: string; lastError?: unknown; errors?: unknown[] } | null | undefined;
  if (e?.name !== 'AI_RetryError') return err;
  return e.lastError ?? (Array.isArray(e.errors) ? e.errors[e.errors.length - 1] : err) ?? err;
}

function retryAfterSeconds(headers: unknown): number | undefined {
  const h = headers as Record<string, string> | undefined;
  const raw = h?.['retry-after'] ?? h?.['Retry-After'];
  if (!raw) return undefined;
  const n = Number(raw);
  if (Number.isFinite(n) && n >= 0) return Math.ceil(n);
  const at = Date.parse(raw); // the header may be an HTTP-date instead of a delta
  return Number.isFinite(at) ? Math.max(0, Math.ceil((at - Date.now()) / 1000)) : undefined;
}

/**
 * Classifies a provider/network failure, or returns undefined when the error is not one.
 *
 * The mapping answers "whose fault is this, and what should the caller do":
 * 429 stays **429** with `Retry-After` — the one case where the caller's own backoff is the answer.
 * 401/403 becomes **502**, NOT 401. The credential that failed is the OPERATOR's; answering 401
 *   would tell the caller to fix an API key it has never seen and cannot reach.
 * a timeout becomes **504**, other 5xx and transport failures become **502** — a dependency broke,
 *   which is the definition of a bad gateway.
 * a 4xx the provider blamed on the request body (400/404/422) also becomes **502**: the request the
 *   provider rejected is the one WE built, not the one the caller sent.
 * a run that ended `run_unfinished` (its stream stopped without saying it finished, nothing stopped it)
 *   becomes **502**: the answer was cut upstream; re-driving the same runId replays what completed.
 */
export function upstreamFailure(err: unknown): UpstreamFailure | undefined {
  const e = unwrapRetry(err) as
    | { name?: string; statusCode?: number; responseHeaders?: unknown; message?: string; cause?: unknown; url?: unknown; responseBody?: unknown; upstreamModel?: unknown; upstreamProvider?: unknown }
    | null
    | undefined;
  if (!e || typeof e !== 'object') return undefined;
  const found = upstreamFailureOf(e);
  if (!found) return undefined;
  const upstreamUrl = safeUpstreamUrl(e.url);
  const upstreamBody = safeUpstreamBody(e.responseBody);
  const upstreamModel = typeof e.upstreamModel === 'string' ? e.upstreamModel : undefined;
  const upstreamProvider = typeof e.upstreamProvider === 'string' ? e.upstreamProvider : undefined;
  return {
    ...found,
    ...(upstreamUrl !== undefined ? { upstreamUrl } : {}),
    ...(upstreamBody !== undefined ? { upstreamBody } : {}),
    ...(upstreamModel !== undefined ? { upstreamModel } : {}),
    ...(upstreamProvider !== undefined ? { upstreamProvider } : {}),
  };
}

function upstreamFailureOf(e: { name?: string; statusCode?: number; responseHeaders?: unknown; message?: string; cause?: unknown }): UpstreamFailure | undefined {

  // A run that ended without finishing, read back from its ending (errorOf keeps the code).
  if ((e as { code?: unknown }).code === UPSTREAM_ERROR_CODES.unfinished) return { status: 502, code: UPSTREAM_ERROR_CODES.unfinished };
  if (e.name === 'AI_LoadAPIKeyError') return { status: 502, code: UPSTREAM_ERROR_CODES.unauthorized };

  const status = typeof e.statusCode === 'number' ? e.statusCode : undefined;
  if (status === 429) {
    const retryAfter = retryAfterSeconds(e.responseHeaders);
    return { status: 429, code: UPSTREAM_ERROR_CODES.rateLimited, upstreamStatus: 429, ...(retryAfter !== undefined ? { retryAfter } : {}) };
  }
  if (status === 401 || status === 403) return { status: 502, code: UPSTREAM_ERROR_CODES.unauthorized, upstreamStatus: status };
  if (status === 408 || status === 504) return { status: 504, code: UPSTREAM_ERROR_CODES.timeout, upstreamStatus: status };
  if (status !== undefined) return { status: 502, code: UPSTREAM_ERROR_CODES.unavailable, upstreamStatus: status };

  // No status at all: a transport failure (DNS, refused, reset) or an abort that timed out. `fetch`
  // reports these as a TypeError whose message is uninformative, so the name/cause is all there is.
  if (e.name === 'AI_APICallError') return { status: 502, code: UPSTREAM_ERROR_CODES.unavailable };
  if (e.name === 'TimeoutError') return { status: 504, code: UPSTREAM_ERROR_CODES.timeout };
  return undefined;
}

/**
 * What a person using the app may be told about a failed run, as a sentence: a thin reading of `endAnswerOf`
 * (THE one mapping, below) — not a second rule. Only an ending the framework names answers (its sentences are
 * ours and carry no deployment data), plus a step that timed out (it has no wire code). Anything else — a
 * database error, a bug in a host's tool, a provider body — returns undefined and the door keeps its mask:
 * an unknown error's text may hold a password or a hostname and never goes to an end user. A provider
 * failure is worded by the door from `endAnswerOf(...).upstream` (it has its own status/URL rules).
 */
export function endUserError(err: unknown): { code?: string; message: string } | undefined {
  const a = endAnswerOf(err);
  if (a && !a.upstream && !a.hostText) return { code: a.code, message: a.body.error };
  const named = (err as { name?: unknown } | null | undefined)?.name;
  const message = (err as { message?: unknown } | null | undefined)?.message;
  if (named === 'StepTimeoutError' && typeof message === 'string') return { message };
  return undefined;
}

/**
 * HTTP status per wire code — the single source `check:errors` binds every docs surface to.
 *
 * Until this existed the status lived in three unlinked places — the route literal, a JSDoc
 * sentence, the docs page — and drifted exactly once before it was caught: `dead_scan_busy` taught
 * 409 on two doc surfaces while its route answered 429. The route tests pin the wire behaviour to
 * these numbers; this map pins the documentation to the same ones. A new code without an entry here
 * fails the checker, which is the moment its author still knows the status.
 */
const WIRE_STATUS_BY_CODE = {
  // visibility — a run this caller may not reach, absent or someone else's: one answer (runNotFound)
  run_not_found: 404,
  // caller-conflict — all 409: something about the request needs fixing; no retry clears it.
  // run_owner_mismatch / run_actor_mismatch are the engine's codes; a door answers them as run_not_found.
  run_thread_mismatch: 409,
  run_target_mismatch: 409,
  run_input_mismatch: 409,
  run_actor_mismatch: 409,
  run_owner_mismatch: 409,
  thread_owner_mismatch: 409,
  run_swept: 409,
  batch_plan_mismatch: 409,
  approval_key_ambiguous: 409,
  // blocked — the run is waiting on a decision; the same id succeeds once it clears
  side_effect_retry_blocked: 409,
  retry_limit_exceeded: 422,
  // a call's outcome is unknown at its ceiling: the run waits and continues on its own (detached.ts)
  outcome_unknown: 409,
  run_busy: 409,
  step_retry_blocked: 409,
  run_not_continued: 409,
  // finished — the run was canceled; it never resumes (fork the completed prefix to continue the work)
  run_canceled: 409,
  // finished — the run's side effects were undone; it never resumes (start the work under a new runId)
  run_compensated: 409,
  // limit — resumable: raise the ceiling (or fix the loop) and re-drive the same runId
  run_limit_exceeded: 422,
  tool_loop_detected: 422,
  // upstream — chosen for what the caller should DO, never copied (see upstreamFailure)
  upstream_rate_limited: 429,
  upstream_unauthorized: 502,
  upstream_unavailable: 502,
  upstream_timeout: 504,
  run_unfinished: 502,
  // a run's recorded limits cannot be read: it is not continued without them; the operator repairs the record
  run_limits_unreadable: 500,
  // a limit whose value is not a limit (a string, NaN, zero, a fraction of a count): refused before anything is written; fix the request
  invalid_limits: 400,
  // a run's ending the store refused to record: the run ends failed rather than publish an ending the store does not hold
  run_ending_not_recorded: 500,
  // the run's own work failed (a tool, a workflow step, a processor's bug): the request was fine; the same runId runs it again
  run_failed: 500,
  // a step of a workflow called its own run: the workflow's code is to be changed
  run_inside_itself: 500,
  // a processor refused what the run read or wrote — resumable once the processor changed: its recorded steps are kept
  blocked_by_processor: 422,
  // reserved id — the caller named what its scope may not name; change the id
  thread_id_reserved: 400,
  // request shape — the body is not a JSON object (readJsonObject); fix the request
  invalid_json: 400,
  caller_system_message: 400,
  // approval authority — a yes the answerer may not give (approval-authority.ts); answer as an authorised person, or no
  approval_not_permitted: 403,
  invalid_cursor: 400,
  // adoption — the organization already holds what the root would move onto; decide, then adopt again
  adoption_conflict: 409,
  // adoption — the root holds work in progress the adoption would split; let it finish (or cancel it), then adopt again
  adoption_blocked: 409,
  // misconfiguration — the deployment's conversation store cannot be split by organization; fix the config
  memory_not_splittable: 500,
  // drain — this process is shutting down; the same request succeeds on another one (Retry-After)
  draining: 503,
  liveness_unavailable: 503,
  duplicate_marker_contended: 503,
  // a network run's record kept changing while a tightening of its limits was recorded: transient, ask again (Retry-After)
  limits_record_contended: 503,
  // upgrade — the store was created by an earlier release and its upgrade step has not run; an operator runs `gnl upgrade`
  upgrade_required: 503,
} as const;
/** A code with a pinned HTTP status. */
export type WireErrorCode = keyof typeof WIRE_STATUS_BY_CODE;
export const WIRE_ERROR_STATUS: typeof WIRE_STATUS_BY_CODE & { readonly [code: string]: number | undefined } = WIRE_STATUS_BY_CODE;

/**
 * HOW A RUN ENDED, as the client is told — THE one mapping, from the ending (the error a run threw, or the
 * one its reader read back from the event log) to the answer every door gives. `status` and `body` are what a
 * door writes (`/run` as the response, `/stream` and AG-UI as the `error` frame's data, the chat surface as
 * the `code` in its error text); `headers` go with the response.
 *
 * Before this, each door held its own copy of the chain (limit, thread mismatch, caller conflict, blocked,
 * request refusal, upstream) and its own subset: a canceled run was a `400` with no code on `/run` and a bare
 * `done` on a stream; a run waiting for an operator had its code on `/run` only. A new ending is now one
 * entry here, and every door speaks it.
 *
 * `hidden`: the answer reads as an absent run (`runNotFound`), so a door puts no correlation header on it.
 * `ownership`: the door records it as an ownership refusal (`markRefusal`). `upstream`: the provider failure
 * it was read from, for a door that words it for a person. Undefined: no run ended with it — the error is about the request,
 * and the door answers it as that (`400` on `/run`).
 */
export interface RunEndAnswer {
  status: number;
  code: string;
  body: { error: string; code: string; [field: string]: unknown };
  headers?: Record<string, string>;
  hidden: boolean;
  ownership: boolean;
  upstream?: UpstreamFailure;
  /** The sentence in `body.error` is the host's or its database's, not gnl's: a door that speaks to a person or a stranger says its own instead. */
  hostText?: true;
}

/**
 * A run that ended by a decision: it was canceled (`RunCanceledError`, cancel.ts) or compensated. 409 — the request is fine,
 * the run is over, and nothing re-sent clears it (a canceled run never resumes; `forkRun` continues the work).
 * Name-matched like `blockedErrorCode`.
 */
export const FINISHED_ERROR_CODES = {
  RunCanceledError: 'run_canceled',
  /** Its side effects were undone (`CompensatedRunError`, compensation.ts): it never resumes either. */
  CompensatedRunError: 'run_compensated',
} as const;

/**
 * How a run's own work ended it.
 *
 * `run_failed`: with an error no other family names: a tool or a workflow step that threw, a processor's own bug, a database
 * behind them. 500 — the request was fine. The error is known for one by where it came from (`hearRunFailures`), not
 * by its name: the same `TypeError` thrown before the run began is about the request, and stays the door's to answer.
 *
 * `run_inside_itself`: a step of a workflow called its own run (`RunInsideItselfError`). 500 — the workflow's code, not the request.
 *
 * `blocked_by_processor`: a processor refused, on purpose, what the run read or wrote (processor.ts). 422 — nothing broke, and
 * the same run meets the same refusal until the processor changes. Name-matched like `blockedErrorCode`. The two retry errors
 * are the same refusal: the processor refused the answer it was last given, and no try was left (`runDurable`), or the door has
 * none to give (`ProcessorRetry` itself: a stream, `gnl.run`).
 */
export const RUN_ERROR_CODES = {
  RunFailed: 'run_failed',
  RunInsideItselfError: 'run_inside_itself',
  ProcessorTripwire: 'blocked_by_processor',
  RetryExhaustedByProcessorError: 'blocked_by_processor',
  ProcessorRetry: 'blocked_by_processor',
} as const;

const RUN_FAILURE = Symbol.for('gnl.run-failure');
/**
 * Marks an error THE ENGINE MADE from one run's record as that run's ending, for `endAnswerOf`. Returned as it is. Never an error a caller's
 * code threw: that object may be thrown again elsewhere, and is said to the call instead (run-failures.ts `runFailedWith`). @internal
 */
export function asRunFailure<E extends Error>(made: E): E {
  Object.defineProperty(made, RUN_FAILURE, { value: true, enumerable: false, configurable: true });
  return made;
}
/** Whether a run failed with `err`: the engine made it from the run's record, or the call asked in heard it (run-failures.ts, by its registered symbol: this module imports nothing). @internal */
export const isRunsOwnFailure = (err: unknown): boolean => (err !== null && typeof err === 'object' && (err as Record<symbol, unknown>)[RUN_FAILURE] === true)
  || (globalThis as unknown as Record<symbol, { getStore(): { of: ReadonlySet<unknown> } | undefined } | undefined>)[Symbol.for('@gnldev/durable.runFailures')]?.getStore()?.of.has(err) === true;

/** Seconds a client is told to wait before re-sending a request for a run another worker holds right now. */
const RUN_BUSY_RETRY_AFTER_S = 5;

export function endAnswerOf(err: unknown, workKey?: string): RunEndAnswer | undefined {
  const e = err as { name?: unknown; message?: unknown; detail?: unknown } | null | undefined;
  const error = errorTextOf(err);

  // A run-limit breach: valid request, a ceiling stopped it — raise the ceiling and re-drive the same runId.
  if (e?.name === 'RunLimitExceededError' || e?.name === 'ToolLoopDetectedError') {
    const code = e.name === 'RunLimitExceededError' ? LIMIT_ERROR_CODES.runLimitExceeded : LIMIT_ERROR_CODES.toolLoopDetected;
    return { status: WIRE_ERROR_STATUS[code]!, code, body: { error, code, detail: e.detail, resumable: true }, hidden: false, ownership: false };
  }

  // A processor refused the run on purpose. The sentence is the processor's, and may quote what it refused.
  if (e?.name === 'ProcessorTripwire' || e?.name === 'RetryExhaustedByProcessorError' || e?.name === 'ProcessorRetry') {
    const code = RUN_ERROR_CODES[e.name];
    return { status: WIRE_ERROR_STATUS[code]!, code, body: { error, code, resumable: true }, hidden: false, ownership: false, hostText: true };
  }

  // The caller's mistake about its own work (and a "not your run", answered as an absent run). Includes the
  // thread mismatch, with the foreign parties removed from its detail.
  const conflict = callerConflictAnswer(err, workKey);
  if (conflict) return { status: conflict.status, code: conflict.body.code, body: conflict.body, hidden: conflict.hidden, ownership: conflict.ownership };

  // A run waiting on a decision, or at a ceiling it cannot pass: the same id succeeds once that clears.
  const blocked = blockedErrorCode(err);
  if (blocked) {
    const status = WIRE_ERROR_STATUS[blocked]!;
    return {
      status, code: blocked,
      body: { error, code: blocked, detail: e?.detail, ...(blocked === 'retry_limit_exceeded' ? {} : { resumable: true }) },
      ...(blocked === 'run_busy' ? { headers: { 'Retry-After': String(RUN_BUSY_RETRY_AFTER_S) } } : {}),
      hidden: false, ownership: false,
    };
  }

  // A request the engine refused before any work (a reserved id, a system message the caller sent, a bad cursor) or a process that is leaving.
  const refused = requestRefusal(err);
  if (refused) return { status: refused.status, code: refused.body.code, body: refused.body, ...(refused.headers ? { headers: refused.headers } : {}), hidden: false, ownership: false };

  // The provider failed.
  const up = upstreamFailure(err);
  if (up) {
    const body = {
      error, code: up.code,
      ...(up.upstreamStatus !== undefined ? { upstreamStatus: up.upstreamStatus } : {}),
      ...upstreamWire(up),
      ...(up.retryAfter !== undefined ? { retryAfter: up.retryAfter } : {}),
    };
    return { status: up.status, code: up.code, body, ...(up.retryAfter !== undefined ? { headers: { 'Retry-After': String(up.retryAfter) } } : {}), hidden: false, ownership: false, upstream: up };
  }

  // Finished by a decision: canceled, or undone. 409 — the request is fine, the run is over; nothing re-sent clears it.
  if (e?.name === 'RunCanceledError' || e?.name === 'CompensatedRunError') {
    const code = FINISHED_ERROR_CODES[e.name];
    return { status: WIRE_ERROR_STATUS[code]!, code, body: { error, code }, hidden: false, ownership: false };
  }

  // The run's own code called the run from inside it: the sentence is gnl's, and sending the request again changes nothing.
  if (e?.name === 'RunInsideItselfError') {
    const code = RUN_ERROR_CODES.RunInsideItselfError;
    return { status: WIRE_ERROR_STATUS[code]!, code, body: { error, code }, hidden: false, ownership: false };
  }

  // The server's own failures. The two that carry their code: a run whose recorded limits cannot be read, an ending the store
  // refused. And the run's own work, whatever it threw (`isRunsOwnFailure`). A run that failed runs again under the same runId:
  // what is recorded is not done twice.
  const own = (err as { code?: unknown } | null | undefined)?.code;
  if (own === REQUEST_ERROR_CODES.runLimitsUnreadable) return { status: WIRE_ERROR_STATUS[own]!, code: own, body: { error, code: own }, hidden: false, ownership: false };
  if (own === REQUEST_ERROR_CODES.runEndingNotRecorded || isRunsOwnFailure(err)) {
    const code = own === REQUEST_ERROR_CODES.runEndingNotRecorded ? own : RUN_ERROR_CODES.RunFailed;
    return { status: WIRE_ERROR_STATUS[code]!, code, body: { error, code, resumable: true }, hidden: false, ownership: false, hostText: true };
  }
  return undefined;
}

/**
 * How a run ended, for a reader OUTSIDE the deployment (another agent over A2A): the code, status and sentence of
 * `endAnswerOf`, with no text gnl did not write — a provider's body, a host's error or a database's may hold a key, a
 * password or a hostname. Any other error says only that it is internal.
 */
export function publicEndingOf(err: unknown): { message: string; code?: string; status?: number; retryAfter?: number } {
  const a = endAnswerOf(err);
  if (!a) return { message: 'internal error' };
  const up = a.upstream;
  const message = up ? `The model provider failed${up.upstreamStatus !== undefined ? ` (HTTP ${up.upstreamStatus})` : ''}.`
    : a.code === RUN_ERROR_CODES.ProcessorTripwire ? 'A processor of this agent blocked the run, so there is no answer.'
    : a.hostText ? 'The run failed.' : a.body.error;
  return { message, code: a.code, status: a.status, ...(up?.retryAfter !== undefined ? { retryAfter: up.retryAfter } : {}) };
}

/**
 * `endAnswerOf`'s answer for a run a door can look up: a provider failure also names the run it ended,
 * whether a tool call of it already completed (`effectsRan`, read lazily — only a provider failure pays for
 * the read) and how to ask again (`upstreamRunHandle`). Any other ending is returned as it is. A door that
 * knows the run (REST, the SSE `error` event) calls this instead of restating the shape.
 */
export async function withRunHandle(answer: RunEndAnswer, runId: string, effectsRan: () => Promise<boolean>): Promise<RunEndAnswer> {
  if (!answer.upstream) return answer;
  const handle = upstreamRunHandle(runId, await effectsRan().catch(() => false));
  return { ...answer, body: { ...answer.body, ...handle } };
}
