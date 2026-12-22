// The runtime's conservative answer to prompt injection. The model is a
// black box — once attacker-authorable content (an `untrusted: true` tool's output, or anything a
// processor flags) enters the conversation, there is NO sound way to know which later decision it
// influenced. So we don't pretend to: the run is marked TAINTED once, monotonically, and every
// SUBSEQUENT side-effect tool call goes through the `limits.taintedSideEffects` action ladder in
// durable-tool.ts (warn / reflect / block / suspend — the same machinery as the duplicate guard).
//
// The mark is the STORE'S (survives crash/resume — replay sees the same taint the live run saw) and
// FIRST-WINS: the recorded source is the FIRST untrusted content that entered, which is the
// earliest point after which nothing downstream can be assumed clean. Where it lives (design §8 "record a
// taint", §4.2 `run_taints`, §3 the `threads` taint columns; 0.18 kept them as journal records):
//   - the run's mark: `run_taints` slot `first` (0.18 `<runId>:proc:__gnl_taint`);
//   - "untrusted content DIRECTLY entered this run": slot `direct` (0.18 `<runId>:proc:__gnl_taint_direct`);
//   - THE THREAD'S TAINT MARK (opt-in `taintScope: 'thread'`): the thread row's `taint_*` columns (0.18
//     `thread:<t>:taint`), and its content provenance `taint_prov`/`taint_prov_overflow` (0.18 `thread:<t>:taintProv`).
// The run's rows go with the run; the thread's columns go with the thread's row (design §3).
import { argsHash } from './hash.js';
import { displayMillis } from './store/time.js';
import type { RunTaintRow } from './store/tool-calls/types.js';
import { scopeOf } from './store-scope.js';
import { birthBeforeStoreWrite } from './run-identity.js';
import type { Journal } from './journal.js';

/** Why this run is considered tainted — the FIRST untrusted content that entered the conversation. */
export interface RunTaint {
  at: number;
  /** The tool call whose output introduced untrusted content ('processor' sources may synthesize one). */
  toolCallId: string;
  toolName: string;
  /** 'tool' = an `untrusted: true` tool's output landed; 'processor' = a processor flagged content;
   *  'inherited' = carried in from a prior tainted turn on the same thread (`taintScope: 'thread'` —
   *  audit A4). The toolCallId/toolName still point at the ORIGINAL source, `reason` names the thread. */
  source: 'tool' | 'processor' | 'inherited';
  reason?: string;
}

/** PHASE 3: the provenance record. `overflow` = the hash cap was hit — visibility can no longer be
 *  proven absent, so the expiry check treats the content as permanently visible (fail toward gating). */
export interface TaintProvenance {
  hashes: string[];
  overflow?: true;
}

/** Stable content hash of one message (order-independent JSON, sha256/16 — same scheme as argsHash).
 * CONTRACT: matching relies on the Memory implementation returning appended messages structurally
 *  unchanged after JSON round-trip (both first-party memories do). */
export function taintContentHash(message: unknown): string {
  return argsHash(message);
}

/** A stored mark as this module's published shape (its time in milliseconds, as 0.18's `at`). */
const markOf = (r: RunTaintRow): RunTaint => ({
  at: displayMillis(r.at), toolCallId: r.toolCallId, toolName: r.toolName, source: r.source, ...(r.reason !== undefined ? { reason: r.reason } : {}),
});

/**
 * Marks the run tainted (idempotent, first-wins — a later call never overwrites the original source).
 * Called automatically by durable-tool.ts when an `untrusted: true` tool succeeds; EXPORTED so a
 * tool-result processor (e.g. a prompt-injection detector) can set taint DYNAMICALLY for content its
 * heuristics flag even when the tool itself wasn't declared untrusted. Never throws (advisory-write
 * discipline, same as incidents) — but the ENFORCEMENT read is on the load-bearing path.
 *
 * The store's "record a taint" (one transaction: the run's row locked, the run's `first` slot, and with `threadId`
 * the run's `direct` slot — not for an `inherited` source — and THE THREAD'S TAINT MARK, first wins). A store that
 * fails is retried, then said LOUDLY (the mark is written at the untrusted tool's invocation: throwing would kill
 * that tool itself). A run the store does not hold (no `runs` row) records nothing.
 * @internal — engine plumbing shared with the GNL door, memory and rag packages; gnl builds its argument, no host writes it.
 */
export async function markRunTainted(
  journal: Journal,
  runId: string,
  taint: Omit<RunTaint, 'at'>,
  opts?: { threadId?: string },
): Promise<void> {
  // `threadId` is passed ONLY when `limits.taintScope === 'thread'` — without the opt-in neither the thread's mark nor
  // the run's `direct` slot is written. First-wins: the thread keeps the EARLIEST source across all its runs; the
  // `direct` slot claims even when the run's own mark lost first-wins (an inherited-tainted run doing a FRESH fetch),
  // so the run's appended messages get stamped into content provenance (see run.ts).
  const s = await scopeOf(journal, 'markRunTainted');
  // A primitive's run not yet born (an untrusted tool's mark at its invocation, before the call's own first write) is
  // born now, as that write would have born it. A refused birth leaves the run unborn: the store answers `no-run`.
  await birthBeforeStoreWrite(journal, runId).catch(() => undefined);
  const out = await s.store.toolCalls.recordTaint({
    ...s.at, runId, source: taint.source, toolCallId: taint.toolCallId, toolName: taint.toolName,
    ...(taint.reason !== undefined ? { reason: taint.reason } : {}), ...(opts?.threadId !== undefined ? { threadId: opts.threadId } : {}),
  });
  // Said LOUDLY, never thrown, as a failed write (the store's `failed` already was).
  if (out.run === 'no-run') {
    console.error(`@gnldev/durable: run taint for '${runId}' was NOT recorded: the store holds no such run — the prompt-injection defense is DISARMED for it.`);
  }
}

/**
 * Carry taint across the sub-agent runId boundary, DOWN. Taint is kept per run, so a nested run (`agent:…`) starts
 * CLEAN even when its parent is tainted — a side effect inside the sub-agent would then bypass the parent's
 * `taintedSideEffects` ladder. If the parent is tainted when the child starts, the child is marked tainted BEFORE it
 * executes any tools, with the ORIGINAL provenance (the parent's source, tool and call) and a reason naming the
 * parent. Only-stricter / fail-safe: an un-tainted parent changes nothing. First-wins/idempotent, so a resume re-marks
 * harmlessly. Called by the child's own entry right after its admission (run.ts), because the store records a taint
 * only on a run it holds: 0.18 marked the child from the delegating tool before the child was born.
 * @internal — engine plumbing (run.ts).
 */
export async function inheritParentTaint(journal: Journal, parentRunId: string, childRunId: string): Promise<void> {
  const parentTaint = await readRunTaint(journal, parentRunId);
  if (!parentTaint) return;
  await markRunTainted(journal, childRunId, {
    toolCallId: parentTaint.toolCallId,
    toolName: parentTaint.toolName,
    source: parentTaint.source,
    reason: `inherited from tainted parent run '${parentRunId}'${parentTaint.reason ? `: ${parentTaint.reason}` : ''}`,
  });
}

/** The run's taint mark, if any (undefined = clean). */
export async function readRunTaint(journal: Journal, runId: string): Promise<RunTaint | undefined> {
  const s = await scopeOf(journal, 'readRunTaint');
  const r = await s.store.toolCalls.readTaint({ ...s.at, runId });
  return r ? markOf(r) : undefined;
}

/** The thread's taint mark (written only under `taintScope: 'thread'`), if any (undefined = clean). */
export async function readThreadTaint(journal: Journal, threadId: string): Promise<RunTaint | undefined> {
  const s = await scopeOf(journal, 'readThreadTaint');
  const r = await s.store.toolCalls.readThreadTaint({ ...s.at, threadId });
  return r?.mark ? markOf(r.mark) : undefined;
}

/** PHASE 3: did untrusted content DIRECTLY enter this run (vs only inherited)? The run's `direct` slot. */
export async function readDirectRunTaint(journal: Journal, runId: string): Promise<RunTaint | undefined> {
  const s = await scopeOf(journal, 'readDirectRunTaint');
  const r = await s.store.toolCalls.readTaint({ ...s.at, runId, slot: 'direct' });
  return r ? markOf(r) : undefined;
}

/** PHASE 3: the thread's content-provenance record (undefined = no directly-tainted run ever appended). */
export async function readTaintProvenance(journal: Journal, threadId: string): Promise<TaintProvenance | undefined> {
  const s = await scopeOf(journal, 'readTaintProvenance');
  const p = (await s.store.toolCalls.readThreadTaint({ ...s.at, threadId }))?.provenance;
  return p ? { hashes: [...p.hashes], ...(p.overflow ? { overflow: true as const } : {}) } : undefined;
}

/**
 * PHASE 3: merge the appended messages' content hashes into the thread's provenance record (union —
 * a thread can accumulate poison from several directly-tainted runs). The store merges it under the thread's
 * row lock, so two concurrent tainted runs on one thread never lose each other's hashes (a lost hash could
 * expire the taint EARLY — the unsafe direction); past 512 hashes the record is marked overflowed. Never throws
 * (advisory-write discipline); on final failure it is LOUD: a MISSING record is the safe side (the expiry check
 * treats it as "cannot prove absence" and keeps the taint), but a PARTIAL record — this run's hashes lost while an
 * older run's survive — can expire the taint early, so the store retries and surfaces the failure for operators.
 * A thread with no live row records nothing.
 */
export async function recordTaintProvenance(journal: Journal, threadId: string, messages: unknown[]): Promise<void> {
  if (messages.length === 0) return;
  const s = await scopeOf(journal, 'recordTaintProvenance');
  await s.store.toolCalls.mergeTaintProvenance({ ...s.at, threadId, hashes: messages.map(taintContentHash) });
}

/**
 * PHASE 3 — the expiry decision: is the thread's tainting content ABSENT from everything the model
 * still sees this run? `visibleMessages` must be the messages ACTUALLY going to the model (the loaded
 * context: recent window + recalled + incoming — run.ts passes `rest.messages` AFTER memory/processor
 * preparation), NOT a re-derived "last N" — semantic recall can pull an old poisoned message back in.
 * Returns true ONLY when expiry is provably safe; every unknown falls back to false (keep gating):
 * no/empty/overflowed provenance record → cannot prove absence → keep;
 * any system-role message in the window → memory-SYNTHESIZED content (OM observations) may carry
 *    summarized poison the hash cannot attribute → keep (over-gates callers who put system-role
 *    messages in `messages`; documented — use the `system` option);
 * any visible message hash-matches the provenance → the poison is literally on screen → keep;
 * non-empty working memory (via the lazy `getWorkingMemory` callback) → WM is not a window, a
 *    summary of the poison could hide there and we cannot tell → keep (conservative over-gating —
 *    the documented Phase 3 WM bound; no callback = the run has no WM in context, nothing to check).
 */
export async function isThreadTaintExpired(
  journal: Journal,
  threadId: string,
  visibleMessages: readonly any[],
  getWorkingMemory?: () => Promise<string | undefined>,
): Promise<boolean> {
  const prov = await readTaintProvenance(journal, threadId);
  if (!prov || prov.hashes.length === 0 || prov.overflow) return false;
  if (visibleMessages.some((m) => m?.role === 'system')) return false;
  const hashes = new Set(prov.hashes);
  if (visibleMessages.some((m) => hashes.has(taintContentHash(m)))) return false;
  if (getWorkingMemory && (await getWorkingMemory())) return false;
  return true;
}
