// Moved verbatim from the engine modules (move/re-export; no behaviour change). Declarations only: nothing here runs, takes a lock, polls or opens a store.

export interface ProcessLiveness {
  /**
   * This process's id: written into every holder stamp it writes (`proc`). It names ONE process lifetime
   * and does not change while the process lives: a session that was cut comes back under the same id
   * (see `reconnectGraceMs`). A stamp is this process's own while it names this id.
   */
  readonly id: string;
  /**
   * How long another process must find this store's lock of a holder gone — at two looks at least this
   * far apart — before it reads that holder as dead (`judgeAlive`). A live process whose session was cut
   * (a terminated backend, a restart, a failover) takes its lock back under the same id within it, so
   * nothing it holds is taken over beside it. Unset or 0: gone is dead at once — for a lock no live
   * process can lose (a Sqlite file lock, held by the kernel for the life of the process).
   */
  readonly reconnectGraceMs?: number;
  /**
   * Aborted when this process has gone half its `reconnectGraceMs` without proving its session — counted
   * from the last proof, so a loss the process never heard of counts too: from a whole grace after that
   * proof another process may read it as dead and take over what it holds, so a tool body it started is
   * told to stop first (durable-tool passes it to `execute` as part of `abortSignal`). Aborted while the
   * session stays unproven; a fresh signal once it is proven again. Absent: the lock cannot be lost while
   * the process lives.
   */
  sessionSignal?(): AbortSignal;
  /**
   * True for the in-memory liveness: it knows only this process's own ids, so it is never installed for the
   * process — a claim's stamp is then judged as before (by its age), not as "mine, so alive".
   */
  readonly processOnly?: boolean;
  /**
   * Whether the process with `id` is alive: `true`/`false` when the store can tell, `undefined` when
   * it cannot (an id from another kind of store) — the caller then falls back to the stamp's age.
   * Throws `LivenessUnavailableError` while this process cannot ask (its own session is gone).
   */
  isAlive(id: string): Promise<boolean | undefined>;
  /**
   * Proves this process still holds its own lock. Cheap when it was proven within `maxAgeMs` on this
   * process's monotonic clock; otherwise asks the store. False: the session is gone (a partition, a
   * terminated backend) and another process may already have judged this one dead — start nothing.
   */
  confirm(maxAgeMs?: number): Promise<boolean>;
  /** Releases the lock (a graceful exit). Everything this process held reads as dead afterwards. */
  close(): Promise<void>;
}
/** A single process by nature: an id is alive while its liveness is open in this process. */
/**
 * Marks a journal whose data lives in this process only (the in-memory journal): no other process can
 * reach it, so "every id that is not mine is dead" is the truth there — and only there.
 */
export const PROCESS_LOCAL = Symbol.for('@gnldev/durable.processLocal');
/** True when `journal` (or the root an organization view wraps) is process-local. */
export function isProcessLocal(journal: unknown): boolean {
  let cur = journal as Record<symbol, unknown> | null | undefined;
  for (let i = 0; i < 8 && cur; i++) {
    if (cur[PROCESS_LOCAL] === true) return true;
    cur = cur[Symbol.for('@gnldev/durable.orgParent')] as Record<symbol, unknown> | undefined;
  }
  return false;
}
