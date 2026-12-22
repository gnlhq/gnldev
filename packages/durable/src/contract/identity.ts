// Moved verbatim from the engine modules (move/re-export; no behaviour change). Declarations only: nothing here runs, takes a lock, polls or opens a store.

/**
 * The identity TYPES — a leaf module (no imports), so the journal can name them without a cycle.
 *
 * `Caller` is the engine's own, small answer to "who is calling". A door (server, chat-adapter, agui,
 * mcp, studio, a worker) reads its request however it authenticates it and hands the engine one of
 * these three; the engine never sees a token or an auth principal. Three kinds, not two: `staff` is
 * an EXPLICIT operator/system decision, `unknown` is an identity that was lost or never given — and
 * `unknown` is closed wherever an end user's data would be served.
 */
export type UserCaller = { kind: 'user'; id: string; orgId?: string };
export type StaffCaller = { kind: 'staff'; orgId?: string };
export type UnknownCaller = { kind: 'unknown' };
export type Caller = UserCaller | StaffCaller | UnknownCaller;
/** The identity of one run: its caller, plus where it sits. */
export type RunIdentity = Caller & {
  runId: string;
  threadId?: string;
  /** The run whose model (or step) started this one, when it is a child run. */
  parentRunId?: string;
  /**
   * The run the request started — the root of a delegation tree. Set on child runs only: a sub-agent
   * does the request's work, so whatever is "once per run" for the agent run directly (an args or
   * business-key dedup window) is once per REQUEST for the tree.
   */
  requestRunId?: string;
};
/** What the engine hands a tool's `execute` as `options.gnl`. Read it with `identityOf(options)`. */
export interface GnlToolContext {
  identity: RunIdentity;
  /** The run whose model called this tool (= `identity.runId`). */
  runId: string;
  parentRunId?: string;
  /**
   * This call is running on a human's "yes" (an approval the call was waiting for, or one given ahead of
   * it). Present only as `true`: a call that needed no approval is never told it was approved. Set where
   * the engine knows it (durable-tool.ts); the idempotencyKey hook never gets it — the key of the work
   * must be the same before and after the yes.
   */
  approved?: true;
}
export const STAFF: StaffCaller = Object.freeze({ kind: 'staff' }) as StaffCaller;
export const UNKNOWN: UnknownCaller = Object.freeze({ kind: 'unknown' }) as UnknownCaller;
/** An end user, validated: a user with no id is a bug, not an anonymous caller. */
export function user(id: string, orgId?: string): UserCaller {
  if (typeof id !== 'string' || id === '') {
    throw new TypeError(`@gnldev/durable: a user caller needs a non-empty id — got ${JSON.stringify(id)}`);
  }
  return { kind: 'user', id, ...(orgId !== undefined ? { orgId } : {}) };
}
/** Staff (an operator, or the system itself), said out loud. `orgId` is where it acts, not who it is. */
export function staff(orgId?: string): StaffCaller {
  return orgId === undefined ? STAFF : { kind: 'staff', orgId };
}
