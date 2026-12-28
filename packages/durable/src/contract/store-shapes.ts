// Moved verbatim from the engine modules (move/re-export; no behaviour change). Declarations only: the shapes the
// store's contract names (its records, its owner answer, its cost options), so `@gnldev/durable/contract`'s
// declarations reach no engine module and no third-party package. The engine modules re-export them.
import type { Caller } from './identity.js';

export interface ModelPricing {
  inputPer1M: number;
  outputPer1M: number;
  cachedInputPer1M?: number;
  /**
   * Cache WRITE rate. Without it a written token is billed at `inputPer1M`. Anthropic: 1.25x input for
   * the 5-minute TTL (the rows below), 2x for 1 hour; OpenAI GPT-5.6+: 1.25x (30 min), 2.5x (12 h).
   */
  cacheWritePer1M?: number;
}

export interface RunCostOptions {
  /** Default to use when the journal has no model id (e.g. mock). */
  modelId?: string;
  /** Custom pricing table. */
  pricing?: Record<string, ModelPricing>;
}

/**
 * THE HOLDER A SUCCESS DISPLACED (K12-44): another call's claim on the same work whose holder was dead or unknown when the
 * success landed. It may have run too: a reader can say so. Removed by a later answer that it did not run.
 */
export interface PriorHolder { runId?: string; toolCallId: string; key?: string; at: number }

export interface XidRecord {
  v: 1;
  toolName: string;
  /** Normalize kimlik alanları — soru metinleri bunu gösterir ("createOrder · tv-42"). */
  identity: Record<string, string>;
  /** Tutar alanları — kanallar-arası "amounts DIFFER" uyarısının verisi. */
  amounts: Record<string, number>;
  /** İLK tamamlanmış işin adresi (first-wins; soru/rapor hep ilkini gösterir). */
  /** `callKey`: the record of the call that completed it (X4: the call's record is the truth, this id an index of it). */
  first: { runId: string; toolCallId: string; at: number; channel?: string; callKey?: string };
  /**
   * The work is RUNNING (or its process stopped mid-flight): claimed before the effect where the id is a
   * decision (see `claimXidIn`). Read by another call as "may have run", never as nothing.
   */
  inFlight?: true;
  /** The claim TTL of the attempt holding an in-flight id: its liveness is judged by it (liveness.ts). */
  ttlMs?: number;
  /** The process holding an in-flight id (process-liveness.ts): judged by that process before the TTL. */
  proc?: string;
  /** The attempt holding an in-flight id (liveness.ts): live in the process that holds it. */
  hold?: string;
  /** An in-flight claim given back by a call that failed before its effect: stands for no record. */
  released?: true;
  /**
   * A SUCCESS RECORDED BESIDE A LIVE HOLDER (K12-43, the dup marker's K12-40 `completedBy`). An in-flight id can belong to a
   * call that is running RIGHT NOW (an approval took it over, K12-39). A success of ANOTHER call of the same business identity
   * (a person's "it ran" about a dead twin, its own late success) must not erase it, and must not be lost either: a later call
   * with the same identity and OTHER arguments reads only this id, so a completion kept on the duplicate marker alone was never
   * shown to it, and once the holder ended it ran over the completed work. So it is recorded here, and the id says both: this
   * holder is in flight, and that call completed the work. When the holder ends without succeeding, the id becomes that
   * completion (`xidCompletionOf`): never a silent re-run. A reader older than this field reads the holder in flight, as before.
   * `nonce`: this one writing of it — a writer that gives back what it wrote takes off only its own completion (K12-41).
   */
  completedBy?: XidCompletion;
  /**
   * THE HOLDER A SUCCESS DISPLACED (K12-44): this id is a success written over another call's in-flight id whose holder was
   * dead or unknown (side-success.ts). The success is the id — a reader of any version sees the work completed — and that
   * holder is kept here: its own effect may have happened too. A later answer that it did not run takes off only this.
   */
  priorHolder?: PriorHolder;
}

/** A completion recorded beside an in-flight id's holder (K12-43): the call that completed the work, and where. */
export interface XidCompletion { runId: string; toolCallId: string; key?: string; at: number; channel?: string; amounts?: Record<string, number>; nonce?: string }

/** What was recorded at a run's terminal boundary. `error` is present only on a failure. */
export interface RunOutcomeRecord {
  /**
   * 'running' is the WRITE-AHEAD half: recorded when a run STARTS, overwritten by the terminal
   * verdict when it ends. Its purpose is the crash between the two — a run SIGKILLed mid-work used
   * to read back as 'completed', because "no terminal record" and "ended fine" were the same absence.
   * A run that never said it ended now never claims it did; it stays 'running', visibly stale by its
   * `at`, until a resume finishes it or retention sweeps it.
   *
   * 'canceled' is the operator's own ending, written by `cancelAgentRun` at the moment it journals the
   * durable cancel flag. Before it, a cancel recorded NOTHING — `classifyRunError` calls
   * RunCanceledError a not-a-failure, so an in-flight run that stopped at its next model step left
   * whatever was already there, and a run canceled before it ever started read 'completed'. Deliberate
   * cancellation and success were the same answer, which is the one distinction an operator ordering a
   * cancel actually needs.
   */
  status: 'completed' | 'failed' | 'running' | 'canceled';
  at: number;
  /**
   * When the attempt that wrote this record BEGAN, on the same clock as `at` (the store's, when it has
   * one). A run's outcome is its newest attempt's: a record of an older attempt never replaces one of a
   * newer attempt, whenever it arrives. Absent on records written before this field, and on the
   * operator's cancel, which is not an attempt; those are ordered by `at` alone.
   */
  attempt?: number;
  error?: string;
  /** The failing error's class name (`err.name`, else its constructor's) — present only with `error`. */
  errorName?: string;
  /** The failing error's own `code` ('ECONNRESET'), when it carries a short identifier one. */
  errorCode?: string;
  /** The failing error's HTTP `statusCode` (a retry wrapper's: its last error's), when it carries one. */
  errorStatus?: number;
  /** A provider failure's URL (origin + path, no query) and a short secret-masked body excerpt — see `safeUpstreamUrl`/`safeUpstreamBody`. */
  errorUrl?: string;
  errorBody?: string;
  /** The model and provider that raised a provider failure (`withUpstreamModel`) — a URL often names neither. */
  errorModel?: string;
  errorProvider?: string;
}

/** The owner fields of a `<runId>:input` record. `ownerKind` marks a run born with no end user. */
export type OwnerRecord = { resourceId?: string; orgId?: string; ownerKind?: 'staff' | 'unknown' } & Record<string, unknown>;

export type RunKind = 'agent' | 'workflow' | 'network' | 'batch' | 'other';

/**
 * The answer to "does this run exist, and whose is it":
 *  - `missing`: no owner record and no rows — the run has not started (a door may start it).
 *  - `owned`: the run exists. `owner` is who it belongs to; `staff` also for a run nobody claimed and
 *    for a run whose record is missing but whose rows are present. `record` is the raw record when
 *    there is one (an agent run's frozen input), `recorded: false` when the owner was inferred.
 *  - `unreadable`: the store failed. Not knowing is not permission: every decision reads it as deny,
 *    and no birth proceeds on it.
 */
export type RunOwner =
  | { state: 'missing' }
  | { state: 'owned'; owner: Caller; kind: RunKind; recorded: boolean; record?: OwnerRecord; /** The run has started (false: a record opened ahead of its work, `pending`); absent when not read. */ admitted?: boolean; /** Carried from 0.18 and not yet entered by this version (attempt 0). */ carried?: boolean; /** The run's recorded outcome (`running`, `completed`, `failed`, `canceled`), absent when none; absent when not read. */ outcome?: string; /** A workflow run its caller stopped at a step limit; absent otherwise. */ paused?: boolean; /** The run carries a cancel; absent when it does not, and when not read. */ canceled?: boolean }
  | { state: 'unreadable'; error: unknown };

/**
 * What a run was started FOR: an agent, a workflow, a network or a batch. `name` is absent when it is
 * not known — a nameless primitive (`runNetwork` records `network: ''`, `runDurable` without an
 * `agentName`) — and then only the kind is compared.
 */
export type RunTarget = { kind: 'agent' | 'workflow' | 'network' | 'batch'; name?: string };
