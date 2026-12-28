// Journal: the single substrate of durability. Append-only key→value storage.
// The core uses this in-memory; the SQLite/Postgres adapters implement the same interface.

import { storeGetCounters, storeIncrBy } from './store-handles.js';
import type { PlannedSideRecords } from './durable-tool.js';
import { storeClockOf } from './liveness.js';
import { STORE_GUARANTEES, type StoreGuarantee } from './store/contract-names.js';
import type { Guard } from './guard.js';
import type { RunLimits } from './limits.js';
import type { Processor } from './processor.js';
import type { RunJournal } from './storage.js';
import { inMemoryStore, linkBundled } from './bundled-store.js';
import { stableStringify } from './hash.js';
import { copyValue } from './serialize.js';
import { pageRunsFromArray, compareRunKey, type RunOrder } from './run-cursor.js';
import { isVersionedKey, upgradeFormat } from './format.js';
import { runRecordKey, RECORD_KEY_RE, REPLAYED_SEGMENT_RE, leafSuffix, composeRunId, RUN_KEYED_FAMILIES } from './run-id-grammar.js';
import { PROCESS_LOCAL } from './process-liveness.js';
import { withBirth } from './run-identity.js';
import { storeIsRunRecorded, storeRunReplay, withStoreEntries, withStoreStats, runPageWithStore, countRunsWithStore, runChangesWithStore, countRunsByStatusWithStore } from './store-run-view.js';
import { STORE_LINK, foreignCopyRefusal, madeKindOf, portOfGiven, registerMade } from './store/link.js';

/**
 * A call that this record answered, with its run: a tool-call id is unique only inside one run's step
 * (call-identity.ts), so "was it answered for ME" needs both (`sameCall`). `resolvedToolCallIds` stays
 * written beside it (every reader of the bare ids — time-travel, compensation — keeps working); an entry
 * there with no `resolvedBy` twin is a record of an older version and proves no ownership.
 */
export interface ResolvedBy { runId: string; toolCallId: string }

/** A person's "it did not run" for one attempt of a call (declareInDoubtNotDone): `attempts` is the attempt it answers. */
export interface DeclaredNotDone { attempts: number; by: string; at: number; note?: string }
/** A person's answer kept as history on a record written over the call it answered (`answers`, AC3). */
export type KeptAnswer = DeclaredNotDone & { answer: 'not-done' };

export type ToolJournalRecord = (
  // ToolName — carried so loop detection (checkToolLoop) can match SUCCEEDED records by
  // tool. Optional: absent from old records → checks that require a toolName match (which only run
  // WHEN limits.loopDetection IS ON) simply treat those records as "a different tool" (harmless, breaks the streak).
  //
  // `resolvedToolCallIds` — every REAL
  // AI SDK toolCallId that has been SERVED this record's output (the winner that produced it, plus any
  // later toolCallId that consumed it via the exactly-once/dedup fast paths — same-turn duplicates,
  // the documented duplicate-toolCallId pattern, or a repeat call that a custom `idempotencyKey` collapses onto the same key). In
  // 'call' mode this is always exactly `[toolCallId]` (the key IS the toolCallId, no other id can ever
  // land here). In 'args' mode it's the ONLY way to know which toolCallId(s) a record resolves when the
  // dedupe key was derived from a custom `idempotencyKey` function — that function lives in the tool
  // definition, not the journal, so reconstructState (pure, journal-only) cannot recompute it (see
  // time-travel.ts). Optional: absent from records written before this field existed → reconstructState
  // falls back to its previous (best-effort) hash-recompute matching for those.
  // `input` — the tool's RAW arguments, stored ONLY for tools that declare
  // a `compensate` hook (opt-in journal cost): the unwind needs the original args (e.g. which
  // reservation to release), and the hash alone can't reproduce them. Absent on other/older records →
  // compensateRun falls back to recovering args from the model steps' tool-call parts.
  // `sideRecords`: the dedup side records this success writes (durable-tool PlannedSideRecords), kept on it so a
  // reader of the record writes any a killed writer left out (completeSideRecords). `sideRecordsDue: true`:
  // recorded outside the engine over a record that planned none (one 0.18 wrote) — the run plans them from the
  // tool when it next reads the record.
  // `overruledAnswer`: a person's "it did not run" for the attempt this success is the own report of (a body
  // that finished after it was answered) — the report is the truth; the answer is kept as history.
  // `attempts`: how many attempts the call took (an `idempotent` tool is attempted again inside its step).
  // `priorFailure`: the failure an answer from outside the engine (a person's "it happened", recover() asked from gnl
  // pending) recorded this success over — what a model step that already received the failure was told. A later
  // recorded step that consumed it keeps that story (R31, U1): the call answers with this error there.
  | { status: 'succeeded'; output: unknown; argsHash?: string; toolName?: string; input?: unknown; resolvedToolCallIds?: string[]; resolvedBy?: ResolvedBy[]; sideRecords?: PlannedSideRecords; sideRecordsDue?: true; overruledAnswer?: DeclaredNotDone & { answer: 'not-done' }; attempts?: number; priorFailure?: { error: string } }
  // `toolName` on the NON-success statuses too. A denial is the entry an auditor
  // most needs to identify — a human refused a tool — and it used to be the one carrying the least:
  // the key holds the toolCallId, the output holds `{__denied, reason}`, and the name appeared
  // nowhere, so answering "what was refused" meant correlating with the model step. 'suspended' got
  // away with it only because its sentinel repeats the name inside the output. Stamped at the single
  // choke point (writeToolTerminal) rather than per call site, so a new terminal path cannot forget.
  // Inert for loop detection: applyToolOutcomeToChain reads toolName only for succeeded/reflected.
  | { status: 'denied'; output: unknown; toolName?: string; resolvedToolCallIds?: string[]; resolvedBy?: ResolvedBy[] }
  // The duplicate policy's `skip`: the call was NOT executed because the same work was already done, and the output says so
  // to the model. Nobody refused it, so it is not 'denied'. Everything else is as for 'denied': terminal, replayed as it is,
  // no effect and no count of its own, never counted into the loop chain.
  | { status: 'skipped'; output: unknown; toolName?: string; resolvedToolCallIds?: string[]; resolvedBy?: ResolvedBy[] }
  // The call was NOT executed; instead a
  // "reconsider" nudge was returned to the model as this call's tool result (see limits.ts / durable-tool.ts).
  // Terminal like 'denied' (time-travel treats it as resolved: status !== suspended/running), and the
  // nudge output must replay IDENTICALLY on resume → hence a journaled terminal record, not a transient.
  // argsHash/toolName are stamped like on 'succeeded' — seedFromHistory needs them to re-arm the chain's
  // `reflected` flag on the MATCHING chain after an internal-state loss (match-only, see limits.ts).
  | { status: 'reflected'; output: unknown; argsHash?: string; toolName?: string; resolvedToolCallIds?: string[]; resolvedBy?: ResolvedBy[] }
  // The tool answered `refused(value)` — "nothing was done in this call" (call-outcome.ts: the rule). The
  // answer to ITS OWN call only: replayed for that call (a resume), and no window reads it — the work key
  // it was reached under was given back, so it holds no effect. Terminal for time-travel, like 'denied'.
  | { status: 'refused'; output: unknown; argsHash?: string; toolName?: string; resolvedToolCallIds?: string[]; resolvedBy?: ResolvedBy[] }
  // `attempts` — set when the question was asked over a 'failed' or stale 'running' attempt: the counter
  // of that attempt, kept so the approved resume continues it (maxRetries) and meets the crash ladder
  // (recover) instead of starting as a first call. Absent: the question came before the call ever ran.
  | { status: 'suspended'; output: unknown; toolName?: string; attempts?: number; declaredNotDone?: DeclaredNotDone }
  // Attempts — the number of FAILED attempts made so far for this key (to enforce the
  // retry limit). Optional: absent from old records → durable-tool.ts assumes 1.
  // `sideEffect` — whether this failed call was a SIDE-EFFECT tool (its execute was
  // actually invoked and may have posted an effect). A failed side-effect ATTEMPT counts toward
  // maxToolCalls (see limits.ts recordToolOutcome/seedFromHistory); a failed read-only tool does not.
  // Stored so seedFromHistory can reconstruct the SAME count from the journal on a first-encounter scan.
  // Optional: absent from old records → treated as not-a-side-effect (harmless, the pre-C3 behavior).
  // `didNotRun`: a side-effecting call's PLAIN failure — the body threw ToolDidNotRunError, or recover() said the
  // effect did not happen. Without it a side-effecting failure is an unknown outcome (the throw may have come
  // after the effect): the outcome ladder decides, and `declaredNotDone` is a person's answer to it. With it,
  // the failure means what `failed` meant in 0.18: met again, the call is a new attempt within maxRetries
  // (recover() asked first).
  // `sideRecords`: what a success of this attempt writes (durable-tool PlannedSideRecords), kept from its claim.
  | { status: 'failed'; error: string; attempts?: number; sideEffect?: boolean; toolName?: string; didNotRun?: boolean; declaredNotDone?: DeclaredNotDone; sideRecords?: PlannedSideRecords }
  // M4: atomic claim marker (execute in-flight). `attempts` counts how many times this key has been
  // claimed — it survives a stale-claim TAKEOVER so a crash loop ("it ran but died before writing")
  // is bounded by the same maxRetries ladder as 'failed'. Without it every takeover stamped a fresh
  // marker and the counter reset, so a wedged worker re-ran the tool once per restart, forever.
  // Optional: absent from old records → durable-tool.ts assumes 1, like 'failed'.
  // `claimTtlMs`: how long this claim stays live — the threshold its writer holds it by (the tool's
  // own, from `claimTtlMs` / `timeoutMs`). Every other reader judges the claim by it, so a reader
  // that does not know the tool (run.ts hasRunProbe) cannot call a live claim stale. Absent from old
  // records → the reader's own threshold, as before.
  // `declaredNotDone`: a person's answer to the outcome question of a stale claim — "its effect did not
  // happen" — for the attempt it names (`attempts`). The next attempt is then a new one; an answer about one
  // attempt never answers another (declareInDoubtNotDone, durable-tool owesOutcomeQuestion).
  // `sideRecords`: the dedup side records a success of this attempt writes (durable-tool PlannedSideRecords),
  // planned at the claim — so whoever settles the call (a person's answer included) writes them.
  // `concludedDead`: the engine refused the call with the outcome-unknown error over this claim, having judged the
  // attempt gone (durable-tool `concludeDead`) — written so every reader judges it dead from then on (AC7), until the
  // holder renews the claim unchanged otherwise: the renewal writes the stamp without it (attempt.ts `renew`, AG1).
  | { status: 'running'; startedAt: number; attempts?: number; toolName?: string; claimTtlMs?: number; declaredNotDone?: DeclaredNotDone; sideRecords?: PlannedSideRecords; concludedDead?: { at: number } }
) & {
  /**
   * Set on a delegation's success (`agent_<name>`, a network target): the call handed work to a child
   * run and did none itself. Limits count the child's calls, not the hand-over — the same work run
   * directly would show only the child's calls (limits.ts recordToolOutcome/seedFromHistory).
   */
  delegation?: true;
  /**
   * Set on a SHADOW copy written under `${runId}:tool:` for a record whose authoritative key is not
   * run-scoped — today only the `cross-run` idempotency window (`xrun:args-…`). Holds that key.
   *
   * The shadow exists because a run with nothing under its own prefix has no history: `readRun` misses
   * the step, `listRuns` cannot derive 'suspended', and Studio's approval inbox shows nothing to click
   * while the run sits waiting for a decision. It is NOT authoritative — the exactly-once read always
   * uses the real key — and nothing consults it to decide whether to execute.
   *
   * It must be invisible to a SINGLE RUN'S UNWIND. A cross-run record is shared: other runs may depend
   * on the action, which is why the record was kept out of the run's key space in the first place.
   * `compensateRun` therefore skips anything carrying this field — without that, mirroring a succeeded
   * record made one run's rollback refund a charge another run was still relying on.
   */
  mirrorOf?: string;
  /**
   * The call that EXECUTED it, on a window record (`runKeys.toolWindowOf`: request, thread, cross-run):
   * which run, and which of that run's calls. The record is the window's — every call under it dedups
   * against it — but the action was this one call's. On a REQUEST-window record that call's mirror is
   * what its run unwinds (compensateRun), counts (limits seed) and erases (purgeRun). On a thread /
   * cross-run record it is what tells a run's unwind report "this run executed the shared action"
   * from "this run answered from another run's" (compensateRun reports both, unwinds neither). A
   * mirror written for a deduplicated call carries the same stamp and is told apart by its own
   * toolCallId — three calls, one execution, one unwind (measured: keyed by run alone, all three
   * mirrors were unwound). Records written before 0.17.2 carry it on request-window records only.
   */
  ranBy?: { runId: string; toolCallId: string };
  /**
   * The call's idempotency key — what the tool's body, `recover()` and `lookup()` are handed, and what
   * `compensateRun` asks the provider about. Decided once, by the call's first record, and carried by
   * every record written over it (durable-tool.ts idempotencyKeyOf); never derived again. Absent from
   * records written before it was kept here.
   */
  idempotencyKey?: string;
  /**
   * Set on a result an OPERATOR declared (`declareInDoubtDone`, `gnl pending`): the call's effect was
   * in doubt and a person said it happened. Who, when, and what they noted — the declaration is the
   * record of it.
   */
  declaredBy?: { by: string; at: number; note?: string };
  /**
   * THE PERSON'S ANSWERS THIS CALL WAS GIVEN, kept as history (Q2, T1, AC3): a person's "it did not run" for an earlier
   * attempt (`declaredNotDone` while it is the record's own attempt), carried by every record written over the call
   * after it — the next attempt's claim, its success, its failure, a question. Who, when, over which attempt count.
   * Never read to decide anything: the record's own `declaredNotDone` is the answer for its attempt.
   */
  answers?: KeptAnswer[];
};

/**
 * Whether a run's tool entry is the mirror of a request-window record that THIS call executed
 * (`ranBy`). The one predicate the unwind, the limits seed and the erasure read — `suffix` is the
 * entry's key after `${runId}:tool:`, which for a mirror is the call's toolCallId.
 */
export function executedHere(record: { mirrorOf?: string; ranBy?: { runId: string; toolCallId: string } } | undefined, runId: string, suffix: string): boolean {
  return typeof record?.mirrorOf === 'string' && runKeys.isToolRequest(record.mirrorOf) &&
    record.ranBy?.runId === runId && record.ranBy.toolCallId === suffix;
}

/**
 * The guarantees a journal store gives — each one a promise the engine keeps on top of it, none of them
 * derivable from the others: an atomic claim (exactly-once), a compare-and-set (a lock or an attempt
 * taken over once), an atomic batch and exact counters (a limit's seat, a run's metrics counted once),
 * prefix listing and deletion (erasure that reaches every record), and the store's own clock (a
 * takeover judged the same on every machine). A store without one of them cannot keep those promises,
 * so it is refused where it is handed in (`assertJournalGuarantees`), naming what is missing — never
 * run with a weaker fallback.
 */
/**
 * The guarantees the engine builds on a store (A24: the new contract's, design §9f item 8): an atomic claim, a
 * compare-and-set, an atomic batch, exact counters and the store's own clock. No removed key method is named.
 */
export const JOURNAL_GUARANTEES: readonly StoreGuarantee[] = STORE_GUARANTEES;
export type JournalGuarantee = StoreGuarantee;

/**
 * The guarantees `store` does not provide (A23). A store the store layer made (a bundled store, its handles and views)
 * keeps every one in its own operations: `[]`. Anything else has no store port, so none is kept: every one is missing.
 */
export function missingGuarantees(store: object): JournalGuarantee[] {
  if (madeKindOf(store) !== undefined) return [];
  return [...STORE_GUARANTEES];
}

/** Refuses a store that lacks a guarantee (see `JOURNAL_GUARANTEES`). `where` names the entry point for the message. */
export function assertJournalGuarantees(store: object, where: string): void {
  const missing = missingGuarantees(store);
  if (missing.length) {
    // Made by another copy of the package: nothing is missing, the copies differ — say so (still refused).
    const foreign = foreignCopyRefusal(store, where);
    if (foreign !== undefined) throw new TypeError(foreign);
    throw new TypeError(
      `@gnldev/durable: ${where} was handed a store without ${missing.map((m) => `\`${m}\``).join(', ')} — ` +
        'each is a guarantee the engine builds a promise on (exactly-once, a lock taken once, exact counters, complete erasure, one clock), ' +
        'and none can be emulated safely. Pass a bundled store (e.g. `new SqliteStorage(\'gnl.db\')`), or implement the store port and run it through `storageConformance` from @gnldev/durable/testing.',
    );
  }
}

// ── Typed key schema ────────────────────────────────────────────────────
// The journal key format is a CONTRACT: RECORD_KEY_RE + the adapters + time-travel all read by it.
// Use these builders instead of hand-rolled template strings → a single source of truth, the format changes in one place.

/**
 * Both `toolByArgs` and `toolCrossRun` embed `toolName` VERBATIM into a key
 * that is later parsed by matching the LITERAL `:tool:`/`:model:` substrings (RECORD_KEY_RE) — a
 * toolName containing ':' could fabricate a fake `:tool:`/`:model:` boundary and corrupt the runId
 * parse (toolByArgs) or accidentally masquerade as run-scoped (toolCrossRun, which relies on NOT
 * containing that pattern to stay invisible — see toolCrossRun below). Guarded identically in both builders.
 */
function assertNoColonInToolName(toolName: string): void {
  if (toolName.includes(':')) {
    throw new Error(`@gnldev/durable: tool name '${toolName}' must not contain ':' — it would break the journal key schema (see runKeys.toolByArgs/toolCrossRun in journal.ts)`);
  }
}

/**
 * The runId of a sub-agent run, derived from its PARENT.
 *
 * A toolCallId is unique within one completion, NOT across runs — so the original `agent:${toolCallId}`
 * meant two unrelated parents whose provider minted the same id shared one nested run, and the second
 * read the first's answer as its own. Naming the parent removes that.
 *
 * This MUST stay a pure function of (parentRunId, toolCallId): limits.ts (`sumSubRuns`, fan-out cost
 * inheritance) and retention.ts (purge cascade) do not observe the child being created — they
 * RE-DERIVE its id from the parent's tool entries. Anything else here (an idempotencyKey, say) is
 * unreproducible there, and in the 'cross-run' window the idempotencyKey drops the runId entirely,
 * which is the very collision this exists to prevent.
 *
 * `parentRunId` is undefined only on a bare AI SDK loop with no durableTool wrapper; there the raw
 * ToolCallId is all there is and its uniqueness is the caller's to guarantee. That is also the LEGACY
 * shape, so both derivation sites check it as a fallback for journals written before this change.
 */
export function nestedAgentRunId(
  parentRunId: string | undefined,
  toolCallId: string,
  prefix: 'agent' | 'wf' = 'agent',
): string {
  return composeRunId(prefix, parentRunId, toolCallId);
}

/**
 * The runs a BACKGROUND tool call makes (types.ts `background`): its task, which executes the body, and
 * the continuation that wakes the agent with the result. Pure functions of (parentRunId, toolCallId),
 * like `nestedAgentRunId`: the erasure model re-derives them from the parent's tool records
 * (model.ts `RUN_DEPENDENTS.children`), so it never has to be told they exist.
 */
export const deferredTaskRunId = (parentRunId: string, toolCallId: string): string => composeRunId('task', parentRunId, toolCallId);
export const deferredContinuationRunId = (parentRunId: string, toolCallId: string): string => composeRunId('cont', parentRunId, toolCallId);

export const runKeys = {
  /** Run input (prompt/messages/system) — invisible to RECORD_KEY_RE. */
  input: (runId: string) => runRecordKey(runId, 'input'),
  /** LLM step record (deterministic replay). step: a number; may come as a string in fork copies. */
  model: (runId: string, step: number | string) => runRecordKey(runId, 'model', String(step)),
  /** Tool call record (exactly-once; the key is the AI SDK toolCallId). */
  tool: (runId: string, toolCallId: string) => runRecordKey(runId, 'tool', toolCallId),
  /**
   * The journal key is NOT the
   * toolCallId, but a `hash` derived from the tool arguments (or the user's `idempotencyKey`).
   * To PRESERVE the `${runId}:tool:${toolCallId}` format CONTRACT (RECORD_KEY_RE + the adapters +
   * time-travel), the dedupeId has NO ':' INSIDE it (an 'args-' prefix, joined with dashes) →
   * RECORD_KEY_RE parses it unchanged without corrupting the runId. Even if the model produces a
   * NEW toolCallId with the SAME arguments (the documented duplicate-toolCallId pattern), it still lands on the SAME key → a
   * single execution (used by durable-tool.ts).
   */
  toolByArgs: (runId: string, toolName: string, hash: string) => {
    assertNoColonInToolName(toolName);
    return runRecordKey(runId, 'tool', `args-${toolName}-${hash}`);
  },
  /**
   * Like `toolByArgs`, but WITHOUT a
   * `${runId}:` prefix — the dedup window SPANS RUNS instead of being scoped to one. Because the key
   * does NOT contain the `:tool:`/`:model:` pattern, it is INVISIBLE to `RECORD_KEY_RE` (and therefore
   * to the reader/time-travel/forkRun) — INTENTIONAL: this record isn't part of any single run's
   * timeline. `withOrg` still prefixes it like every other key (`get`/`put`/`putIfAbsent` prefix
   * UNCONDITIONALLY, no runId-shaped pattern assumed) → organization isolation is preserved
   * AUTOMATICALLY. Cleanup: since it's NOT runId-scoped, run-retention/sweep does NOT touch it —
   * purge explicitly via `purgeCrossRunClaims(storage, { orgId? })` (retention.ts). Since 0.19 the claim is a
   * row of the store's window (this key is its 0.18 spelling, read by `gnl upgrade`): no journal key deletes it, only
   * `purgeCrossRunClaims` does.
   */
  toolCrossRun: (toolName: string, hash: string) => {
    assertNoColonInToolName(toolName);
    return `xrun:args-${toolName}-${hash}`;
  },
  /**
   * Whose a `toolCrossRun` record is: `{ resourceId? }`, first write wins, written when the record is
   * claimed. A companion rather than a field, because the record itself is rewritten whole at every
   * status change. Under `xrun:` so the same purge takes both, and not under `xrun:args-` so a
   * listing of a tool's claims does not list it.
   */
  toolCrossRunOwner: (toolName: string, hash: string) => {
    assertNoColonInToolName(toolName);
    return `xrun:owner-${toolName}-${hash}`;
  },
  /**
   * FAZ-3 `idempotencyWindow: 'thread'` — like `toolCrossRun` (invisible to RECORD_KEY_RE, mirrored
   * under the run via mirrorUnderRun, org-prefixed automatically by withOrg) but carrying the
   * threadId, which is the structural fix for xrun's immortal-key problem: `purgeThread` sweeps
   * `xthr:<threadId>:` and the thread's dedup state dies WITH the thread. The thread-scoped
   * duplicate MARKER (durable-tool's dup guard, `scope: 'thread'`) shares this prefix for the same
   * reason — one sweep reclaims both families. FAZ-6's semantic records (`sem-*`) and their
   * "Different work" tombstones (`semtomb-*`, see semantic-dup.ts) live here too: FOUR families,
   * one purgeThread sweep, one lifecycle — the thread's dedup state dies with the thread.
   */
  /**
   * The REQUEST idempotency window ('run', the default): the record a call's arguments (or business key)
   * resolve to for the whole request — the run the request started and every sub-agent under it. It
   * lives outside every run's key space, like `toolCrossRun`/`toolThread`: it is the request's, not a
   * step of whichever run happened to execute it. That run stamps `ranBy` and keeps a mirror
   * (`mirrorOf`), which is how the run's timeline, its unwind and its erasure find it.
   */
  toolRequest: (requestRunId: string, toolName: string, hash: string) => {
    assertNoColonInToolName(toolName);
    return `${runKeys.toolRequestPrefix(requestRunId)}${toolName}-${hash}`;
  },
  /** Every request-window record of one request (`toolRequest`) — `args-` closes the prefix, so run 'a'
   *  never reaches run 'a:b''s. */
  toolRequestPrefix: (requestRunId: string) => RUN_KEYED_FAMILIES['request-window'].prefix(requestRunId),
  /** Whether a key is a request-window record (`toolRequest`). */
  isToolRequest: (key: string) => key.startsWith('xreq:'),
  /**
   * Which idempotency WINDOW a tool call's record key belongs to — `undefined` for a run's own key
   * (`<runId>:tool:…`). The one reading of the three window families (`toolRequest`, `toolThread`,
   * `toolCrossRun`): who signs an execution (`ranBy`, durable-tool.ts) and what a single run's unwind
   * may touch (compensation.ts) both decide on it.
   */
  toolWindowOf: (key: string): 'request' | 'thread' | 'cross-run' | undefined =>
    key.startsWith('xreq:') ? 'request' : key.startsWith('xthr:') ? 'thread' : key.startsWith('xrun:') ? 'cross-run' : undefined,
  /** The same request-window record, in another request's window (a fork is a request of its own). */
  toolRequestIn: (key: string, requestRunId: string): string | undefined => {
    const m = /^xreq:.*:(args-[^:]*)$/.exec(key);
    return m ? `xreq:${requestRunId}:${m[1]}` : undefined;
  },
  toolThread: (threadId: string, toolName: string, hash: string) => {
    assertThreadId(threadId);
    assertNoColonInToolName(toolName);
    return `xthr:${threadId}:args-${toolName}-${hash}`;
  },
  /**
   * Where the LATE REPORTS of a call are kept (call-outcome.ts): beside the call's record, derived from
   * the record's key alone — so every reader of the record finds them, whichever run or call reaches it
   * (a window's record is reached by many), and the deletion that takes the record takes them.
   *  - a run's call `<runId>:tool:<suffix>` → `<runId>:proc:late-<suffix>` (under the run);
   *  - a window's record `xreq:<request>:` / `xthr:<thread>:` / `xrun:` + `args-<tool>-<hash>` → the same
   *    family with `late-` for `args-`: the request's deletion (`toolRequestLatePrefix`), the thread's
   *    and the cross-run purge each take it, and a listing of a window's `args-` records never lists it.
   */
  lateOf: (recordKey: string): string => {
    // A window's record read in an organization's space from the root (`org:<id>:xrun:…`, an organization nobody
    // registered: pending-work.ts) keeps its reports in the same space — where that organization's view wrote them.
    const space = /^(?:org:[^:]+:)*/.exec(recordKey)![0];
    const rest = recordKey.slice(space.length);
    if (/^(xreq|xthr|xrun):/.test(rest)) {
      // A tool name holds no ':', so the LAST ':args-' (or the leading 'xrun:args-') is the family's boundary.
      const i = rest.lastIndexOf(':args-');
      if (i >= 0) return `${space}${rest.slice(0, i)}:late-${rest.slice(i + ':args-'.length)}`;
    }
    const t = recordKey.lastIndexOf(':tool:');
    if (t > 0) return runKeys.proc(recordKey.slice(0, t), `late-${recordKey.slice(t + ':tool:'.length)}`);
    throw new Error(`@gnldev/durable: '${recordKey}' is not a tool call's record`);
  },
  /** The late reports of every request-window record of one request (`lateOf` of `toolRequest`). */
  toolRequestLatePrefix: (requestRunId: string) => RUN_KEYED_FAMILIES['request-window-late'].prefix(requestRunId),
  /**
   * The spec a BACKGROUND call's launcher recorded (deferred.ts `TaskSpec`), under the run that made the
   * call: its presence is what makes `<runId>`'s call `<toolCallId>` a background call, whose effect and
   * outcome are its task's (`deferredTaskRunId`), not the launcher's answer.
   */
  taskSpec: (parentRunId: string, toolCallId: string) => runRecordKey(parentRunId, 'task-spec', toolCallId),
  /** Non-deterministic processor step — invisible to RECORD_KEY_RE. */
  proc: (runId: string, name: string) => runRecordKey(runId, 'proc', name),  /**
   * Memory-context provenance (`:memctx` — invisible to RECORD_KEY_RE, and the `${runId}:` purge
   * prefix covers it). Written ONCE per run next to `:input` (first attempt wins, same freeze
   * semantics): the frozen input says WHAT the model saw, this record says WHERE each part came from
   * recall hits with similarity, recent-window count, OM observations, WM injection, and the
   * echo-trim/incoming counts run.ts adds. Read by studio's GET /runs/:id/memory-context.
   */
  memoryContext: (runId: string) => runRecordKey(runId, 'memctx'),
  /**
   * The run's `limits` (RunLimits — plain serializable numbers/strings/booleans) frozen at run
   * start. `limits` is a runtime RunOptions value, not part of AgentConfig, so `resumeRun`/the CLI
   * `resume` command have no source to re-supply it — a resumed run would silently lose
   * maxCost/maxTokens/loopDetection/taintedSideEffects/sideEffectDuplicates. Persisting it here lets
   * resume recover it when the caller doesn't pass `limits`. Outside the `:model:`/`:tool:` pattern →
   * invisible to RECORD_KEY_RE (like input/proc/cfgModel), doesn't affect step counting. */
  cfgLimits: (runId: string) => runRecordKey(runId, 'cfg', 'limits'),
  /**
   * A person's answer to a question (`ApprovalRecord`), as 0.18 spelled it. The engine no longer reads or writes this
   * key: a question and its answer are the store's (`askPerson`, `answerQuestion`, `readAnswers`); this spelling is
   * read by `gnl upgrade` (store/upgrade/questions.ts). Outside the `:model:`/`:tool:` pattern → invisible to
   * RECORD_KEY_RE.
   */
  approval: (runId: string, toolCallId: string) => runRecordKey(runId, 'approval', toolCallId),
  /**
   * How the run ENDED. Written once at each terminal boundary — 'completed' on the success path,
   * 'failed' when the run threw — and OVERWRITTEN (a plain put, not a claim) so a resume that finally
   * succeeds clears an earlier failure rather than carrying it forever.
   *
   * Suffix-anchored like `:input`, which is what keeps runIdOfKey able to claim it safely, and outside
   * the `:model:`/`:tool:` pattern → invisible to RECORD_KEY_RE, so replay and time-travel are
   * unaffected. Purged with the run by the `${runId}:` prefix.
   */
  outcome: (runId: string) => runRecordKey(runId, 'outcome'),
  /**
   * The output the run RETURNED when output processors changed it: `{ text }`, written at completion
   * by run.ts (generate and stream paths) through `recordRunOutput`, read by `runScoreSample`. The
   * journal's model records keep what the MODEL said; this keeps what the CALLER got, so every runner
   * that scores the run (an agent's `scorers`, `scoreRun`, Studio's rescore) scores that, and a
   * redactor's input never reaches a judge. Absent when no `processOutput` hook changed the text —
   * the returned text is then its last model step's. Suffix-anchored and outside the `:model:`/`:tool:`
   * pattern like `:memctx` → invisible to RECORD_KEY_RE; purged with the run by the `${runId}:` prefix.
   */
  output: (runId: string) => runRecordKey(runId, 'output'),
} as const;

/**
 * Is this write the run's outcome record, and does it say the run failed?
 *
 * Adapters index `failed` as a COLUMN rather than filtering on the serialized value, because the
 * obvious shortcut — `WHERE value LIKE '%failed%'` — matches any run whose error MESSAGE happens to
 * contain the word, which for a failure record is close to all of them.
 *
 * Returns null for every other key, so a caller can use it as "is this an outcome write at all".
 */
export function outcomeStatusOf(key: string, value: unknown): 'running' | 'failed' | 'canceled' | 'completed' | null {
  if (!key.endsWith(leafSuffix('outcome'))) return null;
  // The key suffix alone is not proof: `appendLog(journal, ns, payload, 'outcome')` writes
  // `${ns}:outcome` with a caller's payload. Only the engine's own record — whose status is exactly
  // one of the four lifecycle values — is treated as an outcome.
  const status = (value as { status?: unknown } | null)?.status;
  return status === 'failed' || status === 'completed' || status === 'running' || status === 'canceled' ? status : null;
}


/** Atomic claim on a key-value journal (0.18's `putIfAbsent`; the old conformance kit's). `true` if this call created the key. */
export async function claim(journal: { putIfAbsent(key: string, value: unknown): Promise<boolean> }, key: string, value: unknown): Promise<boolean> {
  return journal.putIfAbsent(key, value);
}

/**
 * One attempt of a call, as it ended — the run event `tool-attempt`. `attempt` is 1-based; `error` (the text the
 * journal holds, after the error processors) only on an attempt that failed.
 */
export interface ToolAttempt {
  toolCallId: string; toolName: string; attempt: number; error?: { message: string };
  /** An attempt a kill cut off (its record still 'running' when the process died): it wrote no outcome (Y4). */
  interrupted?: true;
  /**
   * Said by a continuation about an attempt an earlier process recorded (X5): written only when the log does not hold
   * that attempt's event already — a process killed between an attempt's record and its event lost the event.
   * Never in the event itself. @internal
   */
  reconcile?: true;
}

/** Context of a durable run: journal, run, optional policy and approvals. */
import type { RunIdentity } from './identity-types.js';
import type { ErasureBaseline } from './erasure-fence.js';
import { refuseUnknownNames } from '@gnldev/options';
import { COUNT_RUNS_NAMES, LIST_RUNS_CHANGED_NAMES } from './option-names.js';
import type { Journal, JournalBatch, JournalEntryKind, JournalEntry, RunStatus, RunSummary } from './contract/journal.js';
import type { RunOutcomeRecord } from './contract/store-shapes.js';
export type { RunOutcomeRecord } from './contract/store-shapes.js';
export type { Journal, JournalBatch, JournalEntryKind, JournalEntry, RunStatus, RunSummary } from './contract/journal.js';

export interface DurableCtx {
  /**
   * Set by callers that have NO approvals channel — `withIdempotency` runs outside runDurable, and the
   * toolCallId it names is a fresh one on every attempt, so `approvals[id] = true` could never have
   * been pre-supplied. Refusal messages use it to avoid naming a remedy the caller cannot reach.
   */
  noApprovals?: boolean;
  /**
   * The run had COMPLETED when this attempt entered it (its recorded outcome): a re-entry replays an ending,
   * it does not re-decide it. A side-effecting call's failure (unknown outcome, or said not to have run) is answered with its
   * recorded error — what the model was told before the run completed — and never asked about or run again. @internal
   */
  replaysCompletedRun?: boolean;
  /**
   * The run's last attempt had not ended when this one entered it (its recorded outcome reads 'running': it
   * suspended, waits, or its process died). Only then may a success's side records be missing — a writer killed
   * between the two — so only then does a replayed success check them (one read each; a run that ended cleanly
   * replays at no extra cost). @internal
   */
  replaysUnendedRun?: boolean;
  /**
   * The run had FAILED when this attempt entered it, and the entry does not re-open a failed run on an open outcome
   * question (`runDurable` and what is built on it: `resumeRun`, `gnl resume`, a job's `ctx.run`). A call that would
   * ask the outcome question ends the attempt with SideEffectRetryBlockedError instead, and the run stays failed —
   * what 0.18 did on these entries; the executor (REST) parks the run on the question as before. @internal
   */
  replaysFailedRun?: boolean;
  /**
   * R31's read of the run, cached for this continuation: which calls a later recorded model step already consumed
   * (durable-tool `consumedByALaterStep`). One read of the run's entries per continuation, however many failed calls
   * ask. @internal
   */
  laterSteps?: Promise<((toolCallId: string) => boolean) | undefined>;
  /**
   * Every attempt of a call, as it ends (Q6: an `idempotent` tool is attempted again inside its step, and each attempt
   * is visible): set by the executor, which writes it to the run's event log as `tool-attempt`. @internal
   */
  onToolAttempt?: (attempt: ToolAttempt) => void;
  /**
   * Calls of this continuation that succeeded after more than one attempt, read from their records: the next model
   * step is told so (run.ts `withAttemptNote`), beside the result, never in it. @internal
   */
  attemptLog?: Array<{ toolCallId: string; toolName?: string; attempts: number }>;
  journal: Journal;
  runId: string;
  /**
   * REPLAY-DISCLOSURE collector (out-of-band): every pre-existing TERMINAL record consumed by this
   * run — the engine's honest ledger of "this tool result was NOT produced by this call". Populated
   * by consumeExistingRecord (the single choke point every read-and-return path goes through);
   * suspended records are excluded (an open question is not a replay). What happens with it is the
   * caller's POLICY: runDurable stamps it onto the result envelope and, only under
   * `replayDisclosure: 'explain'`, injects a TRANSIENT per-step note so the model can narrate the
   * "why" honestly. The list itself is never handed to the model — the permanent panel rule (the
   * model must not know work was done BEFORE deciding to call) stays intact: this fires strictly
   * AFTER the call was made and the engine already answered it from the journal.
   */
  replayLog?: Array<{ toolCallId: string; toolName?: string; status: string; origin: 'self' | 'window' }>;
  /**
   * (thread-scoped taint): the run's threadId, when the caller gave one (runDurable/
   * streamDurable pass it through). Pure infra on its own — durable-tool only USES it when
   * `limits.taintScope === 'thread'` (to write the thread taint key alongside the per-run mark).
   */
  threadId?: string;
  /**
   * WHO this run acts for — decided once at the run's start (run-identity.ts) and REQUIRED: a ctx
   * built without it does not compile. Tools receive it as `options.gnl.identity`; the owner records
   * this run writes (window owners, XID) are read from the same value.
   */
  identity: RunIdentity;
  /** Kanal etiketi ('chat' | 'api' | 'batch:<id>' | 'cron' ...) — XID origin verisine ve soru
   *  metinlerine girer ("5 dk önce, sohbetten"). Salt veri; karar okuyanın profilinden gelir. */
  channel?: string;
  guard?: Guard;
  /** require-approval decisions: toolCallId → whether approved (passed on resume). */
  approvals?: Record<string, boolean>;
  /**
   * What each recorded yes in `approvals` COVERS: `'approve'` — an authorised person's yes, which answers a
   * confirm question too; `'confirm'` — the requester's consent only, which does not answer an approve
   * question (the gate then asks that second question). Absent for an id: a row from before this was
   * recorded, read as `'approve'`. @internal
   */
  approvalGrants?: Record<string, 'confirm' | 'approve'>;
  /** WHO answers this call's `approvals` (the engine's `Answerer`); a delegation hands it down to its child run. @internal */
  answerer?: import('./approval-authority.js').Answerer;
  /**
   * Replay determinism mode (M2). 'lenient' (default): on drift, only warns, returns the recorded output.
   * 'strict': throws `DivergenceError` if tool-args drift is detected during replay.
   */
  replay?: 'strict' | 'lenient';
  /**
   * A door that already knows what the repeated identity is (the MCP door: an idempotency key the client sent) says
   * the lenient replay-divergence signal itself: called INSTEAD of the general `divergence` line when a recorded
   * tool call comes back with different args. 'strict' still throws. The engine does not look at the tool call id. @internal
   */
  onArgsDivergence?: () => void;
  /**
   * C2 (optional): replay snapshot (key→value) populated via `readRun` at the start of the run.
   * Reduces hot replay reads (model/tool) to a single SQL query → 1 round-trip instead of N on Postgres.
   * Consume-once: a key is dropped once served, the next read goes to the real journal
   * (concurrency/new writes are always read from the live journal).
   */
  replayCache?: Map<string, unknown>;
  /**
   * The run's call rows as one read took them on resume (`loadReplayCalls`), by provider call id: a replayed call whose
   * row is settled for good is answered from here instead of one point read per call. Consume-once, as `replayCache`;
   * a row in any other state is read live. @internal
   */
  replayCalls?: Map<string, import('./store/tool-calls/types.js').CallRow>;
  /** W1 (opt-in): per-run cost ceiling + loop detection. If not given, no check runs. */
  limits?: RunLimits;
  /**
   * H10b (opt-in production mode): 'strict' → every tool MUST DECLARE ITS SIDE-EFFECT INTENT
   * (at least one of idempotent | sideEffect | recover). An undeclared tool is caught with a clear
   * error AT THE START of the run (not surprised mid-run) — ends the "developer forgot to mark it" class of bug.
   */
  toolPolicy?: 'strict' | 'strict-critical';
  /**
   * K1 (internal — set by runDurable/streamDurable): because the AI SDK's `executeTools` swallows
   * errors THROWN from tool.execute and converts them to 'tool-error', throwing block errors inside
   * the loop (SideEffectRetryBlocked/RetryLimit/RunBusy) PIERCES the protection: the run doesn't stop,
   * the model sees the error text and may produce a NEW toolCallId with the SAME arguments → a fresh
   * key → a duplicate side effect. While true, durable-tool returns a `__gnl_blocked` sentinel instead
   * of throwing (same mechanism as limits' `__gnl_limit_exceeded` pattern): composeStopWhen stops the
   * loop, runDurableInner converts the sentinel into a properly typed error and throws it. Behavior is
   * UNCHANGED for direct durableTool users (MCP server, manual wrapping): throw.
   */
  blockedAsSentinel?: boolean;
  /**
   * What this attempt read at its entry about its deletion (erasure-fence.ts): every later check of
   * the attempt compares against it. Set by runDurable/streamDurable. @internal
   */
  erasure?: ErasureBaseline;
  /** The developer's sentence for a repeat question (`createGnl({ questionText })`); see question-text.ts. */
  questionText?: import('./question-text.js').QuestionTextHook;
  /** Y1 (opt-in): default tool execute timeout (ms) — tool.timeoutMs overrides per tool. */
  toolTimeoutMs?: number;
  /** Y3 (opt-in): default 'running' claim staleness threshold (ms) — tool.claimTtlMs overrides per tool. */
  claimTtlMs?: number;
  /**
   * AUDIT TASK (opt-in): a processor chain that runs AFTER tool execute (prompt-injection flagging,
   * redaction). Only processors defining `processToolResult` are applied in sequence; the transformed
   * output is written to the journal as 'succeeded' (see processor.ts processToolResult, durable-tool.ts).
   */
  toolResultProcessors?: Processor[];
}

/**
 * Replay-aware get: a record of the run's replay snapshot, served once (consume-once) and dropped from it; undefined
 * otherwise. The live record is the store's row, which the caller reads itself (no key is read from the journal).
 */
export async function ctxGet<T = unknown>(ctx: DurableCtx, key: string): Promise<T | undefined> {
  const cache = ctx.replayCache;
  if (cache && cache.has(key)) {
    const v = cache.get(key);
    cache.delete(key);
    // H13: both the replay-cache path and the journal path go through the SAME format gate (single choke point).
    return isVersionedKey(key) ? upgradeFormat(v as T, key) : (v as T);
  }
  return undefined;
}

/**
 * C2: load the replay snapshot at the start of a run (if the journal supports `readRun`). On the
 * first run there are no entries → returns `undefined` (no cache). On resume, fetches all model/tool entries in one query.
 */
export const REPLAY_CACHE_MAX_BYTES = 32 * 1024 * 1024; // 32MB — H8c default threshold

export async function loadReplayCache(
  journal: Journal,
  runId: string,
  opts: { maxBytes?: number } = {},
): Promise<Map<string, unknown> | undefined> {
  // The run's entries are the store's (`reads.readRun` → `steps.readRun`); a journal with no store port is refused (StorePortMissingError).
  const replay = await storeRunReplay(journal, runId);
  // H8c RAM guardrail: the run's size is measured before it is pulled into memory.
  try {
    const st = await replay.stats();
    const cap = opts.maxBytes ?? REPLAY_CACHE_MAX_BYTES;
    if (st.bytes > cap) {
      console.warn(
        `@gnldev/durable: '${runId}' journal ~${Math.round(st.bytes / 1048576)}MB > replay-cache threshold ` +
          `(${Math.round(cap / 1048576)}MB) — bulk cache is skipped (point-read replay). ` +
          `For long-lived runs, epoch handover via rolloverRun is recommended.`,
      );
      return undefined; // no snapshot: each step is read from the store's row → same correctness, bounded memory
    }
  } catch {
    // stats failed → normal path (behavior unchanged)
  }
  try {
    const entries = await replay.entries();
    if (entries.length === 0) return undefined;
    const m = new Map<string, unknown>();
    for (const e of entries) m.set(e.key, e.value);
    return m;
  } catch {
    return undefined;
  }
}

/** One run as a change feed hands it out: its summary and when it last changed (`gnl_runs.updated_at`). */
export type RunChange = RunSummary & {
  /** Epoch ms of the run's last write, as the WRITING process's clock read it. */
  updatedAt: number;
};

/** Journal read surface (timeline / time-travel / studio). */
export interface JournalReader {
  /**
   * Every run. A run is named by any ONE of its records: a `:model:`/`:tool:` entry (`RECORD_KEY_RE`),
   * its stamped `:input` (`runIdOfKey`), or its outcome record (`outcomeStatusOf` not null) — the only
   * record of a run canceled before it started, and the first one a run writes. A journal that lists
   * runs by the first two alone never lists such a run: its status, its count and its retention go with
   * it (`@gnldev/durable/testing` R1, R3). Status: `summarizeRun(runId, readRun(runId), outcomeRecord)`.
   */
  listRuns(): Promise<RunSummary[]>;
  /**
   * ORDERING CONTRACT: records come back in the order they were FIRST written; an overwrite (a tool
   * record going `running` → `succeeded`) keeps its place. A position the store assigns as it writes —
   * not a clock: Sqlite and Postgres number each new row (`gnl_run_journal.ord`, from one counter or
   * sequence for the store), the in-memory journal keeps insertion order. Read in this order:
   * reconstructState (Studio's /state and /diff, the CLI, chat history), forkRun's prefix, rollover's
   * carried conversation, compensation's reverse unwind, the loop chain limits.ts seeds, a2a's final
   * answer. It used to be `ORDER BY created_at, key` with `created_at` in the writer's milliseconds, and
   * that is not write order (H7, measured on Sqlite and Postgres): records written in one millisecond
   * came back by key — `model:10` before `model:2`, every tool after every step, so compensation undid
   * a charge before the reservation made after it — and a worker whose clock was behind put a resumed
   * run's later steps first. Rows a store holds from before its position existed (position 0 on Sqlite
   * and Postgres) come first, in the `(created_at, key)` order they always had: same-millisecond ties
   * among them stay as ambiguous as they were. `seq` is the position in the returned array.
   *
   * The engine reads it too to tell whether a FAILED call's own model step is still the open one (R31: once a
   * later step is recorded, the failure is history). A journal the engine runs on without `readRun` cannot tell,
   * so it fails closed: a failed call is never attempted again there, and is answered with its recorded error — an
   * `idempotent` tool's attempts cut by a kill between them end there too, instead of going on to `maxRetries`. A
   * store gains the new attempt of a call whose step is still open (a reply cut before delivery, a job's retry of
   * an unfinished step) by implementing it.
   */
  readRun(runId: string): Promise<JournalEntry[]>;
  /**
   * H8c (optional): CHEAP statistics for a run (COUNT + SUM(length(value)) — without transferring data).
   * loadReplayCache uses this for threshold checking: it checks the ledger's size before pulling it
   * fully into RAM; if over the threshold, the bulk cache is SKIPPED (replay falls back to
   * point-reads — same correctness, bounded memory).
   */
  readRunStats?(runId: string): Promise<{ entries: number; bytes: number }>;
  /**
   * P1.6b (optional): push-down status aggregate — `{ completed: n, suspended: m, ... }` computed by the
   * ENGINE (SQL `GROUP BY status` over the indexed gnl_runs summary), NOT by materializing every run
   * summary in the caller. Studio's /metrics uses this to get total/byStatus in O(distinct statuses)
   * instead of listRuns()'s O(all runs). Deliberately a reader capability (derived data, no write-path
   * bookkeeping → cannot drift, unlike status-transition counters would). Adapters without a cheap
   * aggregate (e.g. a pure-KV backend) simply leave it undefined — callers fall back to listRuns.
   */
  countRunsByStatus?(): Promise<Record<string, number>>;
  /**
   * (optional) How many runs there are — the same rows `listRuns()` returns, counted by the engine
   * (`SELECT COUNT(*)`), never listed. `runIdPrefix` counts only runs whose id starts with it — the
   * range an organization's view passes down (`withOrg`), read from the run id's index.
   *
   * Exists for the usage total (`getOrgUsage`): its run count was `listRuns().length`, which on the
   * 1M-run store the C+ audit measured read every run with their `:input` blobs — 17–18 s, 3.7 GB of
   * temp files — to produce one number. Unlike `countRunsByStatus` it takes the prefix, so a scoped view
   * CAN bridge it without leaking other organizations' counts; a journal written before it leaves it
   * undefined and callers count by listing, as before.
   */
  countRuns?(q?: { runIdPrefix?: string }): Promise<number>;
  /**
   * (optional) THE CHANGE FEED: runs ordered by when they last changed — `(updated_at, run_id)`
   * ascending — starting after `cursor`, or at `opts.since` (epoch ms, inclusive) when no cursor is given,
   * or at the beginning. At most `opts.limit` (default 200) per call. `nextCursor` names the last run
   * handed out (absent on an empty page); a page shorter than `limit` means the feed is caught up for
   * now — more rows can arrive later, which is why the cursor is still handed back.
   *
   * Every write to a run moves its `updated_at` (each journal entry, a tool record changing status, the
   * outcome), so a reader polling this sees step progress and status flips without reading every run.
   * What it does NOT see: a run DELETED (its row is gone). And `updated_at` is the writer's clock, set
   * inside a transaction that can commit after a reader has already passed that value — a consumer that
   * must not miss a change re-reads a fixed window behind its position (see Studio's GET /events).
   *
   * `runIdPrefix` narrows to runs whose id starts with it (an organization's range); a journal that
   * cannot filter by it may ignore it, and the scoped views check every row themselves.
   */
  listRunsChangedSince?(cursor?: string, opts?: { limit?: number; since?: number; runIdPrefix?: string }): Promise<{ items: RunChange[]; nextCursor?: string }>;
  /**
   * P0.3 a PAGINATED + FILTERED sibling of `listRuns()`
   * above. The array method stays exactly as-is (used EVERYWHERE — studio, budget.ts, toJournal's own
   * array bridge — turning it paginated would be a breaking change to every caller); this is an
   * ADDITIVE capability for consumers (server's GET /runs) that want a real page + filters instead of
   * materializing every run.
   * FILTER SEMANTICS (must match exactly, so a filtered page and an unfiltered scan never disagree):
   * `status` matches `summarizeRun`'s derivation — 'suspended' iff the run has ANY tool record with
   *     status:'suspended', else 'completed'.
   * `agent` matches the SAME `RunSummary.agent` field `listRuns()` already surfaces (from the run's
   *     invisible `:input` entry) — an exact string match.
   * Filtering MUST happen BEFORE pagination slicing (never filter-after-slice — that silently drops
   * items off a page and desyncs `nextCursor` from what the caller thinks they've seen).
   * NOTE (import-cycle avoidance): the query/page shapes below are a structural MIRROR of storage.ts's
   * `ListQuery`/`Page<T>` (same fields) rather than an import — storage.ts already imports
   * Journal/JournalReader/RunSummary FROM this file, so importing back would create a cycle. Any
   * RunJournal (storage.ts) satisfies this signature structurally via its own `listRuns(q)` — see
   * storage.ts's `toJournal()` bridge, which delegates this straight through.
   * OPTIONAL: a bare custom JournalReader that only implements the legacy array `listRuns()` simply
   * leaves this undefined — callers fall back to the array + in-memory filter/slice path.
   */
  listRunsPaged?(q?: {
    limit?: number;
    cursor?: string;
    status?: RunStatus;
    /**
     * Any of these statuses. The set of every status but 'completed' is what the approval inbox and the
     * usage total ask for, and Sqlite and Postgres answer it from the `gnl_runs_open` partial index —
     * reading those runs only. Same filter-before-slice contract as `status`; with both, both apply.
     */
    statuses?: readonly RunStatus[];
    agent?: string;
    /** WHOSE runs — matches `RunSummary.resourceId`; same filter-before-slice contract as `agent`. */
    resourceId?: string;
    /**
     * WHICH JOB — an EXACT match against `RunSummary.workKey` (never a prefix: `invoice-4` must not
     * answer for `invoice-4471`, or an operator's "show me this job" quietly becomes "show me this
     * family"). Same filter-before-slice contract as `agent`/`resourceId`.
     *
     * Not a uniqueness lookup, even though a workKey names one unit of work: the same key can appear
     * on several runs (`#<n>` reruns, or two scopes that happen to share a name), so this answers
     * with a page, like every other filter here.
     */
    workKey?: string;
    /** Only runs no other run started (`RunSummary.parentRunId` absent). Same filter-before-slice contract. */
    topLevel?: boolean;
    /** WHICH THREAD — matches `RunSummary.threadId` exactly; same filter-before-slice contract as `resourceId`. */
    threadId?: string;
    /** Runs whose id starts with this (see `ListQuery.runIdPrefix`); same filter-before-slice contract. */
    runIdPrefix?: string;
    /** `'desc'` lists newest first; default `'asc'`. See `ListQuery.order`. */
    order?: RunOrder;
  }): Promise<{ items: RunSummary[]; nextCursor?: string }>;
}

export type RunListQuery = {
  limit?: number;
  cursor?: string;
  status?: RunStatus;
  statuses?: readonly RunStatus[];
  agent?: string;
  resourceId?: string;
  workKey?: string;
  topLevel?: boolean;
  threadId?: string;
  runIdPrefix?: string;
  order?: RunOrder;
};

/**
 * Every run a journal lists for one filter (a person, a thread), walking `listRunsPaged` to its end —
 * on Sqlite and Postgres an index read of the placed rows plus the unplaced ones, elsewhere the
 * listing's own filter. `undefined` for a journal that cannot list runs by page. A failed page is
 * THROWN, never read as "no more runs": the callers are an erasure and an ownership question, and an
 * empty answer there is a person's data reported gone, or a thread reported new.
 * @internal
 */
export async function listRunsWhere(journal: Journal, q: { resourceId?: string; threadId?: string }): Promise<RunSummary[] | undefined> {
  const paged = (journal as Partial<JournalReader>).listRunsPaged;
  if (typeof paged !== 'function') return undefined;
  const out: RunSummary[] = [];
  let cursor: string | undefined;
  do {
    const page = await paged.call(journal, { ...q, limit: 200, ...(cursor ? { cursor } : {}) });
    // Kept only when the summary itself says so: a journal written to an older listing contract — one
    // that knew no `threadId` filter, a third party's — answers with every run, and taken as given that
    // made every run "on the thread" (the gate refused a stranger on a new thread; an erasure kept the
    // person's own). The filter is a speed-up the journal may offer, not the rule.
    out.push(...page.items.filter((r) => (q.resourceId === undefined || r.resourceId === q.resourceId) && (q.threadId === undefined || r.threadId === q.threadId)));
    cursor = page.nextCursor;
  } while (cursor);
  return out;
}

/**
 * Whether the run is RECORDED, steps or none: it has a frozen `:input` or a recorded outcome — the two
 * records, beside the steps, that put a run in `listRuns`. `readRun` answers only the steps, so a run that
 * died before its first model step (the provider refused the first call) reads as an empty list there while
 * it is listed; "not found" for such a run hid exactly the one an operator opens to see why it failed.
 * Reads through whatever view the journal is (a subject view hides another user's records, so a run that is
 * not theirs is "not recorded" to them, same as one that does not exist).
 */
export async function isRunRecorded(journal: object, runId: string): Promise<boolean> {
  // The run's row, its frozen input and its outcome live on the store, so the store answers; a journal with no store
  // port is refused (StorePortMissingError), never answered "not recorded".
  return storeIsRunRecorded(journal, runId);
}

/**
 * Read EVERY run as an array, from a view whose `listRuns` may return either shape.
 *
 * `JournalReader.listRuns()` is declared as an array, but every first-party adapter's RunJournal
 * (`storage.runs`) returns a `Page` — and `journal: new SqliteStorage(...).runs` is what the README's
 * own quickstart teaches. `toJournal()` bridges the two, but only a host that passes `storage` gets it;
 * A host that passes `journal` directly hands the raw Page shape to every array-assuming caller.
 *
 * Walking `nextCursor` matters: a single page is capped, so treating `page.items` as "all runs" quietly
 * undercounts — which for a usage/quota caller means a budget that never trips.
 */
export async function listRunsArray(
  view: { listRuns: (q?: RunListQuery) => Promise<unknown> },
): Promise<RunSummary[]> {
  const first: unknown = await view.listRuns();
  if (Array.isArray(first)) return first as RunSummary[];
  let page = first as { items?: RunSummary[]; nextCursor?: string } | undefined;
  const items: RunSummary[] = [...(page?.items ?? [])];
  let cursor = page?.nextCursor;
  const seen = new Set<string>();
  while (cursor && !seen.has(cursor)) {
    seen.add(cursor); // a backend that returns a fixed cursor must not spin forever
    const next: unknown = await view.listRuns({ cursor });
    page = Array.isArray(next) ? { items: next as RunSummary[], nextCursor: undefined } : (next as { items?: RunSummary[]; nextCursor?: string });
    items.push(...(page?.items ?? []));
    cursor = page?.nextCursor;
  }
  return items;
}

/**
 * Accept a journal in EITHER shape and present the `JournalReader` contract: an array `listRuns()`
 * plus a real `listRunsPaged()`.
 *
 * This exists because the two shapes are indistinguishable by structure — a RunJournal and a bare
 * legacy JournalReader both have `listRuns` and neither has `listRunsPaged` — so the only honest test
 * is to call it and look at what comes back. Hence the per-call check rather than a guess at
 * construction. A journal that ALREADY has `listRunsPaged` (e.g. `toJournal`'s output) is returned
 * untouched.
 *
 * A Proxy rather than a spread or `Object.create`: adapters hold private state, and `this` must stay
 * bound to the original instance or a `#field` access throws.
 */
export function asReaderJournal<T extends object>(journal: T): T {
  const j = journal as unknown as { listRuns?: (q?: RunListQuery) => Promise<unknown>; listRunsPaged?: unknown };
  if (typeof j.listRuns !== 'function' || typeof j.listRunsPaged === 'function') return journal;
  const proxy = new Proxy(journal, {
    get(target, prop, receiver) {
      // The store's link is read through unbound (a non-configurable property: the Proxy hands back the same value).
      if (prop === STORE_LINK) return Reflect.get(target, prop, target);
      if (prop === 'listRuns') return () => listRunsArray(j as { listRuns: (q?: RunListQuery) => Promise<unknown> });
      if (prop === 'listRunsPaged') {
        return async (q?: RunListQuery) => {
          // A RunJournal applies the filters itself and hands back a real page; a legacy array reader
          // ignores the query, so the same semantics are applied here instead.
          const res: unknown = await j.listRuns!(q);
          return Array.isArray(res) ? pageRunsFromArray(res as RunSummary[], q) : (res as { items: RunSummary[]; nextCursor?: string });
        };
      }
      const v = Reflect.get(target, prop, receiver);
      return typeof v === 'function' ? v.bind(target) : v;
    },
    has(target, prop) {
      return prop === 'listRunsPaged' || Reflect.has(target, prop);
    },
  });
  // A store's handle (`storage.runs`) stays the store's: the view is a made object with its source's port, so an
  // operator function reads and writes the store's rows through it (store/link.ts).
  const made = madeKindOf(journal);
  if (made) registerMade(proxy, portOfGiven(journal, 'asReaderJournal'), { kind: 'reader' });
  return proxy;
}

/**
 * The journal an operator function (`compensateRun`, `sweepRuns`, `purgeRun`, `createRetentionSweeper`,
 * `recordRunUsage`) accepts: the older journal, or the port every storage hands out — `storage.runs`, whose
 * `listRuns` returns a page where the older journal's returns an array. One type for all of them, so the
 * documented `compensateRun(id, { journal: storage.runs })` compiles and no operator function is left behind.
 */
export type OperatorJournal = (Journal & Partial<JournalReader>) | RunJournal;

/** An operator function's journal, normalized ONCE at its entry to the one shape its body reads (`asReaderJournal`). */
export function operatorJournal(journal: OperatorJournal): Journal & Partial<JournalReader> {
  return asReaderJournal(journal as object) as Journal & Partial<JournalReader>;
}


/**
 * A caller-supplied id is about to become a key SEGMENT — refuse the two words that would turn the
 * whole key into a run record.
 *
 * The rule lives here because 0.18's key parse made it a rule (`RECORD_KEY_RE`, which `runRecordOf` still reads for
 * an entry's key): its regex claims any key with a `:model:` or `:tool:` segment, whatever namespace it started in. So an id named 'model'
 * does not merely look odd, it renames its own keyspace:
 *
 *   mem:model:working      → { runId: 'mem',  kind: 'model' }   — a run called 'mem'
 *   xthr:model:sem-pay-x   → { runId: 'xthr', kind: 'model' }   — a run called 'xthr'
 *
 * and the next sweep purges that "run" by prefix, which is EVERY thread's memory, or EVERY thread's
 * dedup state. Measured on both: two unrelated threads plus one poisoned id, one `sweepRuns`, and
 * `listKeys('')` came back empty — `purged: ['mem']`, `purged: ['xthr']`, three entries deleted each
 * time.
 *
 * Colons in the id itself are fine and stay supported; only a SEGMENT equal to 'model' or 'tool' is
 * refused, since that is the only shape the regex above can claim.
 */
export function assertThreadId(threadId: string, what = 'thread id'): void {
  if (REPLAYED_SEGMENT_RE.test(threadId)) {
    throw new Error(
      `@gnldev/durable: ${what} '${threadId}' would collide with the journal's key schema — ` +
      `a ':'-delimited segment named 'model' or 'tool' reads as a run record (see RECORD_KEY_RE in run-id-grammar.ts)`,
    );
  }
}

/**
 * Which run does this key belong to — INDEPENDENT of whether it is a replayable journal entry.
 *
 * `RECORD_KEY_RE` answers a narrower question: is this a `:model:`/`:tool:` record, the two kinds
 * ReadRun/reconstructState/time-travel replay. Every OTHER run-scoped key (`:input`, `:proc:`,
 * `:memctx`, `:cfg:`, `:approval:`) is deliberately invisible to it, so those must NEVER gain a `kind`.
 *
 * But "not a journal entry" is not the same as "not part of a run", and the adapters conflated the
 * two: they derived the run index from RECORD_KEY_RE alone, so a run that died before its first
 * model step — an upstream 401, a guard rejection, a limit tripped at step 0 — wrote only `:input`
 * and a claim marker and therefore produced NO run row at all. It was invisible to `listRuns`, to
 * `gnl runs`, and (the part that actually costs something) to `sweepRuns`: the prompt it had already
 * persisted sat outside every retention window, indefinitely.
 *
 * DELIBERATELY NARROW, and the narrowness is the safety property. This function's answer feeds the
 * run index, and sweepRuns purges an indexed run by `${runId}:` PREFIX — so a key wrongly claimed for
 * A run means DELETING a namespace that was never one.
 *
 * The key text alone cannot decide this, which cost a round to learn. `<runId>:proc:<name>` was
 * rejected early because `mem:<threadId>:messages` shares its shape. The two-segment families looked
 * unambiguous and were not: `appendLog(journal, ns, payload, id)` writes `${ns}:${id}` with a
 * CALLER-SUPPLIED id, so an audit entry logged as `id: 'input'` produced `__audit__:input` — read as a
 * run called `__audit__`, whose next retention sweep deleted the entire audit namespace. Measured, not
 * imagined; see early-failure-visibility.test.ts.
 *
 * So the record corroborates the key. A run's frozen input is a VERSIONED journal record — see
 * IsVersionedKey, which has always counted `:input` as one — and stampFormat gives every versioned
 * record a `_v`. Nothing else written under some `<x>:input` key carries it. That is a property of the
 * format rather than a guess about naming, which is what makes it safe to purge on.
 *
 * The two replayable kinds need no corroboration: `:model:`/`:tool:` are the adapters' own index
 * domain already, and `RECORD_KEY_RE` has always claimed exactly those.
 *
 * `:input` is also the one that is always there — run.ts writes it unconditionally, before the first
 * model call, for every run — so nothing is lost by refusing to guess from any other family.
 *
 * Greedy prefix, matching RECORD_KEY_RE's own convention, so a runId containing ':' resolves the
 * same way in both.
 */
export function runIdOfKey(key: string, value?: unknown): string | null {
  const withTail = RECORD_KEY_RE.exec(key);
  if (withTail) return withTail[1]!;
  const input = leafSuffix('input');
  return key.endsWith(input) && isVersionedRecord(value) ? key.slice(0, key.length - input.length) : null;
}

/**
 * WHO AND WHERE a run is, as its `:input` record says: the person (`''` when it names nobody) and the
 * thread (`null` when it has none). The one derivation behind Sqlite's and Postgres's relation columns
 * (`gnl_runs.resource_id`, `gnl_runs.thread_id`) — the same fields, read the same way, as the summary
 * `listRuns` builds from that record (a truthy string), so a column can never place a run where the
 * listing's own filter (`matchesRunFilter`) would not find it.
 */
export interface RunRelations { resourceId: string; threadId: string | null }
export function relationsOfInput(input: unknown): RunRelations {
  const v = (typeof input === 'object' && input !== null ? input : {}) as { resourceId?: unknown; threadId?: unknown };
  return {
    resourceId: typeof v.resourceId === 'string' ? v.resourceId : '',
    threadId: typeof v.threadId === 'string' && v.threadId !== '' ? v.threadId : null,
  };
}

/**
 * The relation columns a WRITE places: only a run's own `:input` record (versioned, the same proof
 * `runIdOfKey` asks for — the write that registers the run). `undefined` for every other write. An
 * adapter calls it inside the transaction that writes the record, so the row and its columns land
 * together, and the loser of a `putIfAbsent` places nothing.
 */
export function runRelationsOf(key: string, value: unknown): (RunRelations & { runId: string }) | undefined {
  // The run `runIdOfKey` registers, and only when this key IS that run's `:input`: `r9:tool:call:input`
  // is a tool record of r9, not the input of a run `r9:tool:call` (it once made Postgres list one).
  const runId = runIdOfKey(key, value);
  if (runId === null || key !== runRecordKey(runId, 'input')) return undefined;
  return { runId, ...relationsOfInput(value) };
}

/**
 * What a record is to a run: THE attribution rule, which every store's run listing, run counters, change
 * feed and retention age follow, and the conformance suite's reference reads.
 *  - `<run>:model:…` / `<run>:tool:…` (`RECORD_KEY_RE`): an entry of the run — a step, a tool call;
 *  - `<run>:input` carrying stampFormat's `_v` (`runIdOfKey`): the run's frozen input — registers it;
 *  - `<run>:outcome` holding one of the four lifecycle statuses (`outcomeStatusOf`): its outcome — the
 *    write-ahead 'running' may be a run's first record, so it registers the run too.
 * `null` for every other key: it may live under a run's prefix (`:lock`, `:proc:`, `:memctx`), but it
 * neither makes a run nor changes what one reports. A run is the set of its records; with none left it
 * is no run.
 *
 * It was spelled out by hand in each place that needed it (the SQL adapters' run-row derivation, the
 * in-memory listing and change feed, the conformance reference) — one rule, kept in step by care.
 */
export type RunRecord =
  | { runId: string; role: 'model' | 'tool' | 'input' }
  | { runId: string; role: 'outcome'; outcome: 'running' | 'failed' | 'canceled' | 'completed' };
export function runRecordOf(key: string, value: unknown): RunRecord | null {
  const m = RECORD_KEY_RE.exec(key);
  if (m) return { runId: m[1]!, role: m[2] as JournalEntryKind };
  const input = runIdOfKey(key, value);
  if (input !== null) return { runId: input, role: 'input' };
  const outcome = outcomeStatusOf(key, value);
  if (outcome !== null) return { runId: key.slice(0, -leafSuffix('outcome').length), role: 'outcome', outcome };
  return null;
}

export const isOwnerRecordKey = (key: string): boolean => /thread:[\s\S]*:owner$/.test(key);

/** The person an owner record names, or `undefined` for one that names nobody (staff, legacy, unknown). */
export function ownerOfRecord(value: unknown): string | undefined {
  const r = (typeof value === 'object' && value !== null ? value : {}) as { resourceId?: unknown };
  return typeof r.resourceId === 'string' && r.resourceId !== '' ? r.resourceId : undefined;
}

/**
 * The owner column a write gives a key (`gnl_run_journal.owner`):
 *  - `null` for any key that is not an owner record;
 *  - the person, for a record that names one;
 *  - `''` for a record STAFF claimed — no one, and nothing but an operator moves it;
 *  - `null` again for a record that names nobody and is not staff's (a legacy `{ at }`, an `unknown`
 *    one): `threadOwnerOf` may still upgrade it to the person a memory names, so it is not placed —
 *    every lookup reads it and decides from the record, as for a row written before the column.
 * NULL is therefore always "decide from the record", never "nobody".
 */
export function ownerColumnOf(key: string, value: unknown): string | null {
  if (!isOwnerRecordKey(key)) return null;
  const owner = ownerOfRecord(value);
  if (owner !== undefined) return owner;
  return (value as { ownerKind?: unknown } | null | undefined)?.ownerKind === 'staff' ? '' : null;
}

/** Carries stampFormat's version marker → written by the journal itself, not by a caller's payload. */
export function isVersionedRecord(value: unknown): boolean {
  return typeof value === 'object' && value !== null && '_v' in (value as Record<string, unknown>);
}

/**
 * The ONE status rule, as data: the first entry that holds names the status, and a run none of them
 * holds is 'completed'. `deriveRunStatus` reads it, and so does the SQL the Sqlite and Postgres adapters
 * write into `gnl_runs.status` (`runStatusCaseSql`) — one table, not a TypeScript copy and two SQL
 * copies, because four separate copies of `suspended ? 'suspended' : 'completed'` is exactly how a
 * third value silently became a second value in three of them.
 *
 * A RUN THAT ENDED READS ITS ENDING, whatever still waits: 'suspended' is derived from tool records, and those outlive the
 * ending. A run canceled while it waited on a human would keep advertising an approval that can never be applied, and a
 * failed one whose sub-agent still waits would be missing from the list where people look for failures. A failed run
 * started again records 'running' first, so it reads 'suspended' when it waits again.
 *
 * 'running' is the write-ahead half: a run that recorded a start and never recorded an end has NOT
 * completed — saying 'completed' there was the lie the vocabulary used to force. A journal with NO
 * outcome at all (written before outcomes existed) still reads 'completed', exactly as it always did.
 * @internal — deriveRunStatus and the SQL adapters.
 */
export const RUN_STATUS_PRECEDENCE: ReadonlyArray<{ status: RunStatus; when: 'outcome' | 'suspended' }> = [
  { status: 'canceled', when: 'outcome' },
  { status: 'failed', when: 'outcome' },
  { status: 'completed', when: 'outcome' },
  { status: 'suspended', when: 'suspended' },
  { status: 'running', when: 'outcome' },
];

export function deriveRunStatus(suspended: boolean, outcome?: Pick<RunOutcomeRecord, 'status'> | null): RunStatus {
  for (const r of RUN_STATUS_PRECEDENCE) if (r.when === 'suspended' ? suspended : outcome?.status === r.status) return r.status;
  return 'completed';
}

/**
 * A run's status from the two things it depends on: how many of its tool records are suspended (a
 * counter that goes up and down) and its recorded outcome. What the Sqlite and Postgres adapters store
 * in `gnl_runs.status`, written with those two in the same statement. Both inputs are kept, not the
 * status alone: a run whose question is answered goes on under the outcome it had.
 * @internal — the SQL adapters.
 */
export function runStatusOf(suspendedCount: number, outcome: 'running' | 'failed' | 'canceled' | null): RunStatus {
  return deriveRunStatus(suspendedCount > 0, outcome ? { status: outcome } : null);
}

/**
 * Derive a summary from a run's entries.
 *
 * `outcome` is optional and separate because it is NOT an entry — it lives in the invisible `:outcome`
 * key, exactly like threadId lives in `:input`. Callers that have it pass it; callers that do not get
 * the pre-outcome behaviour, which is what every already-written run needs.
 */
export function summarizeRun(
  runId: string,
  entries: JournalEntry[],
  outcome?: Pick<RunOutcomeRecord, 'status'> | null,
): RunSummary {
  let modelSteps = 0;
  let toolCalls = 0;
  let suspended = false;
  for (const e of entries) {
    if (e.kind === 'model') modelSteps++;
    else {
      toolCalls++;
      if ((e.value as ToolJournalRecord | undefined)?.status === 'suspended') suspended = true;
    }
  }
  return { runId, status: deriveRunStatus(suspended, outcome), modelSteps, toolCalls };
}

/**
 * In-memory journal for test/dev. To simulate a real crash, it's enough to keep the same instance
 * alive across two calls (in real prod, SQLite/Postgres make this durable).
 */
export class InMemoryJournal implements Journal, JournalReader {
  constructor() {
    // Only this process can reach it: `DetachedRuns` may judge every other process id dead here.
    Object.defineProperty(this, PROCESS_LOCAL, { value: true, enumerable: true });
    withBirth(this);
    // B1 (PL29, S1): it carries the in-memory port (bundled-store.ts), opened on first use. B18 (6.12 K20): its members
    // are the kept ones (the reads, the counters, the clock), each the store's; it holds no key.
    linkBundled(this, inMemoryStore(), false, { kind: 'journal' });
  }

  /** The store's clock (one clock for every worker of this store). */
  async now(): Promise<number> {
    return (await storeClockOf(this)) ?? Date.now();
  }

  /** See `Journal.incrBy`: the store's `counters` rows. */
  async incrBy(key: string, fields: Record<string, number>): Promise<Record<string, number>> {
    return storeIncrBy(this, key, fields);
  }

  async getCounters(key: string): Promise<Record<string, number> | undefined> {
    return storeGetCounters(this, key);
  }

  async countRunsByStatus(): Promise<Record<string, number>> {
    return countRunsByStatusWithStore(this);
  }

  async readRunStats(runId: string): Promise<{ entries: number; bytes: number }> {
    return withStoreStats(this, runId, { entries: 0, bytes: 0 });
  }

  /** A run's entries: the store's (store-run-view.ts). */
  async readRun(runId: string): Promise<JournalEntry[]> {
    return withStoreEntries(this, runId, []);
  }

  /** Every run: the run list (`listRunsPaged`) walked whole. */
  async listRuns(): Promise<RunSummary[]> {
    return (await this.listRunsPaged({ limit: Number.MAX_SAFE_INTEGER - 2 })).items;
  }

  /** See `JournalReader.listRunsPaged`: the store's run list, paged with the cursor every run listing hands out. */
  async listRunsPaged(q?: RunListQuery): Promise<{ items: RunSummary[]; nextCursor?: string }> {
    return runPageWithStore(this, q);
  }

  /** See `JournalReader.countRuns`. */
  async countRuns(q?: { runIdPrefix?: string }): Promise<number> {
    refuseUnknownNames('countRuns', q, COUNT_RUNS_NAMES);
    return countRunsWithStore(this, q);
  }

  /** See `JournalReader.listRunsChangedSince`. */
  async listRunsChangedSince(cursor?: string, opts?: { limit?: number; since?: number; runIdPrefix?: string }): Promise<{ items: RunChange[]; nextCursor?: string }> {
    refuseUnknownNames('listRunsChangedSince', opts, LIST_RUNS_CHANGED_NAMES);
    return runChangesWithStore(this, cursor, opts);
  }
}
