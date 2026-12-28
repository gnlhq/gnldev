// A RUN'S FAILURE AS THIS CLIENT TELLS IT: the server's sentence, and beside it what a program needs to act on without reading
// the sentence — the code, whether asking again helps, and which run it was. One shape for a server `error` event, a refused
// `run` and a refused request.
import type { RunResult } from './types.js';

/** What every failure this client reports carries beside its message. */
export interface GnlFailure {
  /** The server's code (`docs/errors`), e.g. `run_busy`, `upstream_rate_limited`, `run_failed`. Absent when it named none. */
  readonly code?: string;
  /**
   * The same request may succeed if it is sent again, unchanged and with the same `runId`: another worker holds the run, the
   * provider or the server failed. What the run already did is read from its record, not done twice. `false` when something must change first: a limit, an
   * approval, an answer, the request itself.
   */
  readonly retryable: boolean;
  /** The run it was: send it again as `runId`. Absent when no run was reached. */
  readonly runId?: string;
  /** Seconds to wait before asking again, when the server named them. */
  readonly retryAfter?: number;
  /** The refusal's structured half: which limit was hit, which threads collided. */
  readonly detail?: unknown;
}

/**
 * The codes that clear by themselves. Every other code asks for a change first, so it is not listed: a code this client does
 * not know is not retryable.
 */
const RETRYABLE_CODES: ReadonlySet<string> = new Set([
  'run_busy', 'run_failed', 'run_unfinished', 'run_ending_not_recorded',
  'upstream_rate_limited', 'upstream_unavailable', 'upstream_timeout',
  'draining', 'liveness_unavailable', 'duplicate_marker_contended', 'limits_record_contended',
]);

/** Whether a failure clears by itself: by its code, else by the server having said when to ask again. @internal */
export const isRetryable = (code: string | undefined, retryAfter: number | undefined): boolean =>
  code !== undefined ? RETRYABLE_CODES.has(code) : retryAfter !== undefined;

/** A run that failed: `streamTo`'s `onError`, and `error` of the React hooks. Its `message` is the server's sentence. */
export class GnlRunError extends Error implements GnlFailure {
  readonly code?: string;
  readonly retryable: boolean;
  readonly runId?: string;
  readonly retryAfter?: number;
  readonly detail?: unknown;
  constructor(message: string, facts: { code?: string; runId?: string; retryAfter?: number; detail?: unknown } = {}) {
    super(message);
    this.name = 'GnlRunError';
    if (facts.code !== undefined) this.code = facts.code;
    if (facts.runId) this.runId = facts.runId;
    if (facts.retryAfter !== undefined) this.retryAfter = facts.retryAfter;
    if (facts.detail !== undefined) this.detail = facts.detail;
    this.retryable = isRetryable(facts.code, facts.retryAfter);
  }
}

/** The failure a server `error` event tells, or a result with an `error`. `runId`: the run asked for, when the server named none. @internal */
export function runErrorOf(told: Partial<RunResult> | undefined, runId?: string): GnlRunError {
  const id = told?.runId || runId;
  return new GnlRunError(String(told?.error ?? 'unknown error'), {
    ...(typeof told?.code === 'string' ? { code: told.code } : {}), ...(id ? { runId: id } : {}),
    ...(typeof told?.retryAfter === 'number' ? { retryAfter: told.retryAfter } : {}), ...(told?.detail !== undefined ? { detail: told.detail } : {}),
  });
}
