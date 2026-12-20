import type { Journal } from './journal.js';
import type { Storage } from './storage.js';
import { workingMemoryScope } from './storage.js';
import { assertThreadId } from './journal.js';
import { memoryScopeOf } from './store-scope.js';
import type { MessageInput, MessageRow, MessagesOps } from './store/messages/types.js';
import type { MemoryOps, TriggeringRun } from './store/memory/types.js';
import { newHoldId } from './liveness.js';
import { procStampFor } from './process-liveness.js';
import { usageAndCostFromModelValue } from './cost.js';
import { effectivePricingTable } from './pricing.js';
import { moneyOfUsd } from './store/steps/rules.js';

// Conversation (thread) + working memory. Journal-backed → durable & replayable by construction.
// (Rich memory like semantic recall / observational memory lives in a separate @gnldev/memory package in the future.)

/**
 * One recalled message, as provenance: WHERE it came from and WHY it was selected. `score` is present
 * only on actual similarity hits — a `messageRange` context neighbor rides along unscored. `preview`
 * is a truncated text sample (the full message is already visible in the thread itself); keeping it
 * short keeps the `:memctx` journal record small.
 */
export interface RecalledMessageRef {
  threadId: string;
  seq: number;
  role: string;
  preview: string;
  score?: number;
  /**
   * Present as `'repair'` when this row was pulled in to answer a recalled `tool-call`, rather than
   * chosen by similarity. Absent on ordinary selections.
   *
   * `score`'s absence could not carry this meaning: on this type it already means "a `messageRange`
   * context neighbor", and one field cannot mean two things. Without the distinction a repair row
   * renders in the inspector as an ordinary recall hit, which is what it looked like before this
   * existed.
   */
  origin?: 'repair';
  /** Why a `dropped` ref was left out. Absent on rows that were injected. */
  reason?: 'unanswered-tool-call' | 'duplicate-tool-call-id';
}

/**
 * "What did memory inject into this turn's context, and why" — assembled by the rich memory's
 * loadContext (recall/OM/WM breakdown) and journaled per run by runDurable/streamDurable under
 * `runKeys.memoryContext` (run.ts). This is the read-model for memory debugging: the frozen `:input`
 * says WHAT the model saw; this record says WHERE each part came from. Every field is a count or a
 * short ref — never full message bodies.
 */
export interface MemoryContextProvenance {
  /** Semantic-recall selections (hits scored, neighbors unscored). Empty when recall didn't run. */
  recalled: RecalledMessageRef[];
  /** Messages injected from the recent window (or OM's unobserved tail). */
  recentCount: number;
  /**
   * The recent-window messages THEMSELVES, as refs (capped at PROVENANCE_RECENT_CAP — `recentCount`
   * stays the true count). This is the "WHAT went to the model" half the counts alone couldn't
   * answer; absent on records written before the field existed (readers fall back to the count).
   */
  recent?: RecalledMessageRef[];
  /**
   * Selections recall made that were NOT injected, and why. A recalled message carrying a `tool-call`
   * whose `tool-result` cannot be produced is left out, because a prompt the provider refuses is worth
   * less than a lost memory — but leaving it out silently is indistinguishable from recall finding
   * nothing, and the difference matters to anyone asking why the model forgot something.
   *
   * DELIBERATELY NOT part of `recalled`. That list is consumed as "what was provably injected" — the
   * memory-off regression replay subtracts it from the prompt — so listing a message there that never
   * reached the model would have it subtract something that was never added.
   *
   * `droppedCount` is the true count; `dropped` is capped like `recent` for the same reason.
   */
  droppedCount?: number;
  dropped?: RecalledMessageRef[];
  /** OM path only: number of non-condensed observations injected as a system message. */
  observationCount?: number;
  /** Length of the working-memory system injection (absent = no WM text was injected). */
  workingMemoryChars?: number;
}

/** Ref cap for `provenance.recent` — keeps the ':memctx' record small on long windows. */
export const PROVENANCE_RECENT_CAP = 24;

/**
 * Short human preview of ANY message — the single source both provenance ref builders use (run.ts
 * legacy path + @gnldev/memory's AgentMemory.toRef; one source so the two can't drift). Plain text
 * parts win; a message whose content is STRUCTURAL (tool-call / tool-result — the "—" rows in the
 * first provenance UI) gets a structural preview instead of an empty string:
 *   `→ searchResource({"resource":"films"…})`  (assistant tool-call)
 *   `searchResource → {"hits":[…]}`            (tool result)
 */
export function messagePreview(message: any, max = 120): string {
  const clip = (s: string) => s.replace(/\s+/g, ' ').trim().slice(0, max);
  const c = message?.content;
  if (typeof c === 'string') return clip(c);
  if (!Array.isArray(c)) return '';
  const short = (v: unknown) => {
    const s = typeof v === 'string' ? v : (() => { try { return JSON.stringify(v); } catch { return String(v); } })();
    return s ?? '';
  };
  const parts: string[] = [];
  for (const p of c) {
    if (typeof p?.text === 'string' && p.text) parts.push(p.text);
    else if (p?.type === 'tool-call') parts.push(`→ ${p.toolName ?? 'tool'}(${short(p.input ?? p.args)})`);
    else if (p?.type === 'tool-result') parts.push(`${p.toolName ?? 'tool'} → ${short(p.output ?? p.result)}`);
  }
  return clip(parts.join(' '));
}

export interface Memory {
  /**
   * A thread's prior messages (AI SDK ModelMessage[]). If `opts.query` is given, semantic memory
   * implementations may recall relevant (old but similar) messages; simple memory ignores the query.
   * `resourceId`/`scope` (Phase 14): for resource-scope recall (a user's entire threads); simple memory ignores this.
   */
  getMessages(threadId: string, opts?: { query?: string; resourceId?: string; scope?: 'thread' | 'resource' }): Promise<any[]>;
  /**
   * Append new messages to a thread. `batchKey`, when given, names the append so `retract` can take it
   * back: run.ts passes the run's own marker (`mem-appended:<runId>`, `mem-user-appended:<runId>`). A
   * memory that keeps no names ignores it.
   */
  append(threadId: string, messages: any[], batchKey?: string): Promise<void>;
  /**
   * Take back what was appended under `batchKey` (`append` handed it, or `appendOnce`) — OPTIONAL.
   *
   * Called by a worker whose run was deleted while it ran, after its last write (`settleErasedRun`,
   * erasure-fence.ts): the turn it appended in the moment between its last read of the fence and the
   * deletion is the deleted run's, and only the worker knows which batch it was. A memory without it
   * keeps such a turn — nothing names it afterwards, so no later erasure finds it. BasicMemory,
   * AgentMemory (@gnldev/memory) and SemanticMemory (@gnldev/rag) implement it.
   */
  retract?(threadId: string, batchKey: string): Promise<void>;
  /**
   * Append AT MOST ONCE under `batchKey`; false means that key already landed and nothing was written.
   *
   * OPTIONAL, and where it is absent run.ts keeps its own two-phase marker — which is weaker in a way
   * worth naming: that marker is written after the append returns, so a process that dies in between
   * leaves it unset and the retry writes the whole turn again, same `toolCallId` and all. Measured
   * through the full run path: 25 rows became 50. An implementation that can write the identity in
   * the same transaction as the rows removes the window instead of narrowing it.
   */
  appendOnce?(threadId: string, messages: any[], batchKey: string): Promise<boolean>;
  /** Persistent free-text working memory (optional). */
  getWorkingMemory?(threadId: string): Promise<string | undefined>;
  setWorkingMemory?(threadId: string, value: string): Promise<void>;
  /** The resource (user) id a thread belongs to (optional; enables rich memory). */
  getThreadResource?(threadId: string): Promise<string | undefined>;
  /**
   * Open a thread as `resourceId`'s, first write wins (optional). The engine calls it before it writes a turn into a
   * memory that is not kept on the run's own store (`createGnl({ storage, memory: memoryPreset(otherStorage) })`), with
   * the owner the run's store records for the thread, so that memory's thread names its owner and that person's
   * erasure (`eraseSubject(storage, id, { memory: otherStorage })`) finds it. A thread that exists keeps its owner.
   */
  createThread?(input: { id: string; resourceId: string }): Promise<unknown>;
  /**
   * ONE resource's threads (optional).
   *
   * Takes an OBJECT, and that detail is the whole reason this is declared here. @gnldev/studio wrote
   * its own structural type for the same method as `listThreads(resourceId?: string)` and called it
   * with a bare string. AgentMemory reads `opts.resourceId`, so the argument arrived as `undefined`
   * and the store was asked for EVERY thread — measured: filtering to one user returned both users'
   * threads, silently. Nothing caught it, because a host that declares its own shape for someone
   * else's method has no one to disagree with.
   *
   * OPTIONAL like the two above: a custom `Memory` may be a thin adapter over a store with no listing
   * at all, and requiring it would break every implementation that exists. Callers that find it absent
   * answer "no conversations" rather than failing.
   */
  listThreads?(opts: { resourceId: string }): Promise<unknown[]>;
  /** EVERY thread, unfiltered — the operator/global view (optional; see `listThreads`). */
  listAllThreads?(): Promise<unknown[]>;
  /**
   * Rename a thread or change its metadata (optional). A consumer that finds it absent answers
   * "not supported" (Studio: 501).
   *
   * The thread-management methods below are declared HERE, beside `listThreads`, for the reason
   * `listThreads` is: @gnldev/studio used to keep its own copy of their shapes, and its copy said
   * `truncateMessages` where @gnldev/memory's AgentMemory says `truncateMessagesAfter`. Every
   * AgentMemory handed to Studio answered 501 on "delete messages after", and nothing could notice,
   * because each side was only checked against itself. Studio's memory type is now picked from this
   * interface and AgentMemory `implements` it, so the two cannot disagree without a compile error.
   */
  updateThread?(threadId: string, patch: { title?: string; metadata?: Record<string, unknown> }): Promise<unknown>;
  /**
   * Delete a thread WITH ITS RUNS (optional): its messages, observations, thread-scoped working memory,
   * observation vectors, journal state and owner record, and every run on it (`purgeThread`, model.ts).
   * Refuses while a run on the thread is in flight (`ThreadRunsInFlightError`) unless `allowInFlight`.
   */
  deleteThread?(threadId: string, opts?: { allowInFlight?: boolean }): Promise<void>;
  /**
   * Truncate a thread AFTER `afterIndex` (optional): the message AT `afterIndex` is kept, every message
   * after it is deleted. `afterIndex` indexes the array `getMessages(threadId)` (no `opts`) returns.
   * `-1` deletes every message; any other index outside that array removes nothing and returns `0`.
   * Returns the number of messages deleted, or `null` when the store under the memory cannot delete
   * messages at all — distinct from `0`, so a caller can answer "not supported" instead of "nothing to do".
   */
  truncateMessagesAfter?(threadId: string, afterIndex: number): Promise<number | null>;
  /**
   * A thread's messages NEWEST FIRST, a page at a time (optional). `before`: only the messages numbered below it (the
   * previous page's `nextBefore`; none: from the newest); `limit`: the page's size (default 50, a positive whole
   * number). Each item is the message whole with its number (`seq`, from 1), its role and when it was stored (`ts`,
   * epoch ms). `nextBefore` is absent on the last page; no total. A thread that does not exist answers `{ items: [] }`.
   * Studio's message view pages with it when present. The built-in `AgentMemory` has it; a memory without it works as
   * before (its `getMessages` is read whole).
   */
  getMessagesPage?(threadId: string, opts?: { before?: number; limit?: number }): Promise<{ items: Array<{ seq: number; role: string; message: unknown; ts: number }>; nextBefore?: number }>;
  /**
   * Truncate a thread AFTER the message numbered `afterSeq` (optional): that message is kept, every later one goes;
   * `0` clears the thread; a number at or past the last message removes nothing. Not a whole number from 0: a
   * `TypeError`. Returns the number of messages deleted, or `null` when the store under the memory cannot delete
   * messages. Used alone when present (Studio's cut after a message of its paged view); the built-in `AgentMemory` has it.
   */
  truncateMessagesAfterSeq?(threadId: string, afterSeq: number): Promise<number | null>;
  /**
   * Rich path (optional — provided by @gnldev/memory's AgentMemory): composes recall + working memory +
   * observational memory + the WM tool in ONE call. If defined, runDurable/streamDurable use this
   * instead of `getMessages`/`getWorkingMemory`. `provenance` (optional, additive) is the memory-side
   * half of the `:memctx` record — see MemoryContextProvenance above.
   *
   * `titleIncoming`: the rows a thread TITLE may be cut from (and a title-generating model may see) — the
   * input processors' output, so a redactor reaches the title. Absent, `incoming` is used.
   */
  loadContext?(
    threadId: string,
    opts: { query?: string; resourceId?: string; incoming?: any[]; titleIncoming?: any[]; runId?: string; requestRootId?: string },
  ): Promise<{ messages?: any[]; system?: string; tools?: Record<string, any>; provenance?: MemoryContextProvenance }>;
  /**
   * This memory, configured the same, over an organization's view of its storage — OPTIONAL; what lets
   * ONE memory object serve a deployment that binds requests to organizations.
   *
   * `scopeConfigToOrg` (the one place a config becomes an organization's) calls it with `view` =
   * `withOrgStorage(root, orgId)` and `root` = the config's `storage`. Return a NEW memory whose every
   * read and write goes through `view`, or `undefined` when this memory was not built over `root`
   * (its threads live somewhere the organization boundary does not reach). Build, do not open: it may
   * be called at a door's construction only to check that the memory splits.
   *
   * A memory without it cannot be split: under organizations it is refused (`MemoryNotSplittableError`),
   * and `memoryFactory` is the way through. AgentMemory (@gnldev/memory) implements it.
   */
  forOrganization?(view: Storage, root: Storage): Memory | undefined;
  /**
   * The storage this memory was built over, when it has one — OPTIONAL. What lets a host that holds only
   * the memory object (@gnldev/studio) ask `splitMemoryForOrganization` for an organization's copy: it
   * is the `root` that `forOrganization` is given. A memory without it cannot be split by such a host.
   */
  readonly storage?: Storage;
}

/**
 * Memory on top of the journal: messages are stored in the journal → durable via SqliteStorage, crash-resistant.
 * Give it the SAME journal as the run; this way memory is also part of durable state.
 */
/**
 * The thread id becomes a journal key segment (`mem:<threadId>:messages`), and the journal's key
 * schema gives `:model:` / `:tool:` structural meaning: `RECORD_KEY_RE` reads `<x>:model:<y>` as a
 * run named `<x>`. So a thread literally NAMED 'model' produces `mem:model:messages`, which the run
 * index reads as a run called 'mem' — and the next retention sweep deletes the ENTIRE `mem:` keyspace,
 * every thread of every user. Audit-measured: an unrelated user's messages went 1 → 0. A ':' inside
 * the id opens the same door one level deeper (`mem:x:model:5`). threadId is caller-supplied on the
 * Chat surfaces, so this is enforced here, at the single place the key is built — the same boundary
 * discipline orgId (organization.ts) and toolName (journal.ts) already get.
 */
/**
 * The leaves a `mem:` key can end in — the ONE list, exported so retention reads the same answer
 * instead of keeping its own copy.
 *
 * Retention recovers a threadId out of `mem:<threadId>:<leaf>` by matching a known leaf, because a
 * threadId may itself contain ':'. With a second hand-written copy of this list, adding a leaf here
 * and forgetting there does not fail loudly: the thread simply stops being recognised as existing,
 * and the orphan report then names a LIVE thread — with its memory sitting right there — as state
 * whose run is gone. Measured before this was shared: a thread holding `mem:th:summary` beside its
 * dedup state was reported orphaned, with `unrecognisedKeys` empty, so nothing on the report hinted
 * that a key had been skipped.
 */
export const MEM_LEAVES = ['working'] as const;
export type MemLeaf = (typeof MEM_LEAVES)[number];

/**
 * The `metadata.source` of an observational-memory vector (`@gnldev/memory`, `omVectors.store`). A
 * thread's observations go with the thread, whoever they were labelled for: one indexed while the
 * thread was anonymous carries no owner, and the person who later claimed the thread is still erased
 * with it. `eraseSubject` deletes by `{ source, threadId }`, so a document that merely mentions a
 * thread id in its metadata is not taken.
 */
export const OM_VECTOR_SOURCE = 'observational-memory';

/**
 * An observation's embedding, memoized once per observation (IN5): the thread-owned `steps` row
 * `proc:vec:<level>:<seq>` of the thread on the given's store (never a run's record: observational memory's
 * steps belong to the thread, and no pseudo-run is born for them). `compute` runs only while no row holds one;
 * two writers racing both get the first stored embedding. A thread that is not `live` (deleted, being deleted,
 * an unfinished copy) is refused with `ThreadMissingError` and nothing is stored.
 */
export async function observationEmbedding(
  given: unknown, threadId: string, level: 0 | 1, seq: number, compute: () => Promise<readonly number[]>,
): Promise<number[]> {
  const s = await memoryScopeOf(given, 'observationEmbedding');
  return s.store.memory.observationEmbedding({ ...s.at, threadId, level, seq, compute });
}

export function memKey(threadId: string, leaf: MemLeaf): string {
  // The rule itself lives beside RECORD_KEY_RE, which is what makes it a rule — and it is shared,
  // because this was NOT the only door. `mem:` was guarded here while `xthr:` was not, so a
  // deployment using threadId purely for idempotency (no BasicMemory, so this function never runs)
  // reached the same collision through the dedup keyspace. Measured: one poisoned id wiped every
  // thread's dedup state exactly as it wipes every thread's memory.
  //
  // Exported so a store that builds this key itself can build the SAME key — @gnldev/rag's
  // SemanticMemory wrote `mem:${threadId}:working` by hand, which is how it bypassed the check.
  assertThreadId(threadId);
  return `mem:${threadId}:${leaf}`;
}

/**
 * A memory whose messages ARE the store's `messages` of its journal's store (design §3b, C11: the journal-kept
 * memories `BasicMemory` and `@gnldev/rag`'s `SemanticMemory` write `messages` through P1 and P2). A run on the same
 * store appends such a memory's turn itself: the user's half by the write-ahead (`messages.writeAhead`) and the
 * produced half in the completion's own transaction (`endings.completeRun`'s `thread`), so a half lands once, a
 * fenced attempt writes nothing, and a completion racing the thread's purge is refused whole. `rows` turns the SDK
 * messages into the stored rows (an embedding computed here, before any transaction). @internal
 */
export const STORE_KEPT: unique symbol = Symbol.for('@gnldev/durable.storeKeptMemory') as never;
/** @internal */
export interface StoreKept {
  readonly journal: Journal;
  rows(messages: readonly any[]): Promise<MessageInput[]>;
}
/** @internal The store-kept side of a memory, when it has one. */
export function storeKeptOf(memory: Memory | undefined): StoreKept | undefined {
  return (memory as { [STORE_KEPT]?: StoreKept } | undefined)?.[STORE_KEPT];
}

/**
 * A journal-kept memory's messages in the store of its journal (`BasicMemory`, `@gnldev/rag`'s `SemanticMemory`): the
 * thread's rows in order, a plain append (`batchKey` first wins), and the take-back of one batch. @internal
 */
export interface KeptMessages {
  read(threadId: string): Promise<MessageRow[]>;
  append(threadId: string, rows: readonly MessageInput[], batchKey?: string): Promise<void>;
  retract(threadId: string, batchKey: string): Promise<void>;
}
/** @internal */
export function keptMessages(journal: Journal, who: string): KeptMessages {
  return {
    async read(threadId) {
      assertThreadId(threadId);
      const s = await memoryScopeOf(journal, `${who}.getMessages`);
      return s.store.messages.readMessages({ ...s.at, threadId });
    },
    async append(threadId, rows, batchKey) {
      assertThreadId(threadId);
      const s = await memoryScopeOf(journal, `${who}.append`);
      await s.store.messages.append({ ...s.at, threadId, messages: rows, ...(batchKey !== undefined ? { batchKey } : {}) });
    },
    async retract(threadId, batchKey) {
      assertThreadId(threadId);
      const s = await memoryScopeOf(journal, `${who}.retract`);
      await s.store.messages.retractBatch({ ...s.at, threadId, batchKey });
    },
  };
}

/**
 * A journal-kept memory's working memory of a THREAD in the store of its journal (`BasicMemory`, `@gnldev/rag`'s
 * `SemanticMemory`): the store's `working_memory` row of the thread's scope (`thread:<id>`), the row `AgentMemory`
 * reads and writes for a thread too (0.18 kept it as one journal value per thread, `mem:<thread>:working`; the upgrade
 * moves it). Writing needs the thread `live` in the store (a run's admission opens it), as `AgentMemory`'s does: a thread
 * the store does not hold is refused with `ThreadMissingError` and nothing is written. @internal
 */
export interface KeptWorkingMemory {
  get(threadId: string): Promise<string | undefined>;
  set(threadId: string, value: string): Promise<void>;
}
/** @internal */
export function keptWorkingMemory(journal: Journal, who: string): KeptWorkingMemory {
  return {
    async get(threadId) {
      assertThreadId(threadId);
      const s = await memoryScopeOf(journal, `${who}.getWorkingMemory`);
      const data = await s.store.memory.getWorkingMemory({ ...s.at, key: workingMemoryScope.thread(threadId) });
      if (data === undefined || data === null) return undefined;
      return typeof data === 'string' ? data : JSON.stringify(data);
    },
    async set(threadId, value) {
      assertThreadId(threadId);
      const s = await memoryScopeOf(journal, `${who}.setWorkingMemory`);
      await s.store.memory.setWorkingMemory({ ...s.at, key: workingMemoryScope.thread(threadId), data: value });
    },
  };
}

/**
 * The conversation tables of the given's store scope (its organization, its person binding), for a memory whose
 * threads, messages, working memory and observations ARE the store's (`@gnldev/memory`'s `AgentMemory`, design §3b):
 * the domains, and the `via` and organization every call spreads. A given with no store port is refused by name
 * (`StorePortMissingError`). @internal
 */
export interface ConversationStore {
  readonly memory: MemoryOps;
  readonly messages: MessagesOps;
  readonly at: { readonly via: unknown; readonly orgId?: string };
}
/** @internal */
export async function conversationStoreOf(given: unknown, where: string): Promise<ConversationStore> {
  const s = await memoryScopeOf(given, where);
  return { memory: s.store.memory, messages: s.store.messages, at: s.at };
}

/** What one observer or reflector step came to (§3b P5 step 2, P6). @internal */
export type BuilderStepOutcome<R> =
  /** The step's answer: this call's, or the one an earlier call stored (then its block is THAT answer's). */
  | { readonly outcome: 'answer'; readonly record: R }
  /** The thread's counter moved, the thread is not `live`, or another call's answer won: read again. */
  | { readonly outcome: 'moved' }
  /** No call: the triggering run's limit is reached, it is canceled, or it is gone (MB20, MB22). The positions stay. */
  | { readonly outcome: 'skipped' };

/**
 * One call of a thread's observer (`observe:<n>`) or reflector (`reflect:<m>`) as the THREAD's step on its store — never
 * under a pseudo-run, which the run-id grammar refuses. A step whose answer is already stored hands it back and checks
 * nothing (MB20). Otherwise THE LIMIT CHECK when a triggering run is given (its limits and its request's totals; a
 * canceled or deleted run makes no call, MB22), before the claim; then the claim (an answer stored meanwhile is handed
 * back with no call), the model call, and the answer as a FACT: the call's spend counted on the triggering run
 * and its request (an ended run's also on the organization's usage and the day's stats; a deleted run's on its
 * request's root), a call whose answer was not stored counted once through its late-report row. `call` returns the
 * record to store and the model's result (its usage and model priced by the store's price table). @internal
 */
export async function builderStep<R extends object>(given: unknown, p: {
  readonly threadId: string;
  readonly builder: 'observe' | 'reflect';
  readonly n: number;
  readonly trigger?: TriggeringRun;
  readonly call: () => Promise<{ readonly record: R; readonly result: unknown }>;
}): Promise<BuilderStepOutcome<R>> {
  assertThreadId(p.threadId);
  const s = await memoryScopeOf(given, `memory.${p.builder}`);
  const m = s.store.memory;
  const ref = { ...s.at, threadId: p.threadId, builder: p.builder, n: p.n } as const;
  // MB20: an answer already stored is used as it is — no limit is checked for a call that is not made.
  const stored = await m.builderStepAnswer(ref);
  if (stored) return { outcome: 'answer', record: stored.record as R };
  if (p.trigger && (await m.builderLimit({ ...s.at, trigger: p.trigger })) !== 'ok') return { outcome: 'skipped' };
  const holdId = newHoldId();
  const proc = (procStampFor(given) as { proc?: string }).proc;
  const claim = await m.claimBuilderStep({ ...ref, holdId, ...(proc !== undefined ? { processId: proc } : {}), ...(p.trigger ? { trigger: p.trigger } : {}) });
  if (claim.outcome === 'answered') return { outcome: 'answer', record: claim.record as R };
  if (claim.outcome === 'moved') return { outcome: 'moved' };
  if (claim.outcome === 'canceled') return { outcome: 'skipped' };
  const { record, result } = await p.call();
  const u = usageAndCostFromModelValue(result, { pricing: await effectivePricingTable(given as Journal) });
  const whole = (x: number) => (Number.isFinite(x) && x > 0 ? Math.trunc(x) : 0);
  const spend = u ? { inputTokens: whole(u.inputTokens), outputTokens: whole(u.outputTokens), totalTokens: whole(u.totalTokens), costUsd: moneyOfUsd(u.costUsd), model: u.modelId } : undefined;
  const a = await m.answerBuilderStep({
    ...ref, holdId, claimNo: claim.attempts, incarnation: claim.incarnation, record,
    ...(spend ? { spend } : {}), ...(p.trigger ? { trigger: p.trigger } : {}),
  });
  if (a.outcome === 'won' || a.outcome === 'own' || (a.outcome === 'run-deleted' && a.stored)) return { outcome: 'answer', record };
  return { outcome: 'moved' };
}

/** A `BasicMemory` row: the message whole as its content, its role, its text when the content is a text (the upgrade's rule). */
function basicRow(m: any): MessageInput {
  const role = typeof m?.role === 'string' && m.role !== '' ? m.role : 'user';
  return { role, content: m ?? null, ...(typeof m?.content === 'string' ? { text: m.content } : {}), ...(m?.metadata !== undefined && m?.metadata !== null ? { metadata: m.metadata } : {}) };
}

/**
 * Memory over the store of its journal: a thread's messages are the store's `messages` rows, its working memory the
 * store's `working_memory` row of the thread (0.18 kept them as journal values per thread, `mem:<thread>:messages` and
 * `mem:<thread>:working`; the upgrade moves them). Give it the SAME journal as the run, so
 * the run appends its turns in its own transactions (`STORE_KEPT`).
 */
export class BasicMemory implements Memory {
  readonly [STORE_KEPT]: StoreKept;
  private readonly messages: KeptMessages;
  private readonly working: KeptWorkingMemory;
  constructor(private readonly journal: Journal) {
    this[STORE_KEPT] = { journal, rows: async (messages) => messages.map(basicRow) };
    this.messages = keptMessages(journal, 'BasicMemory');
    this.working = keptWorkingMemory(journal, 'BasicMemory');
  }

  async getMessages(threadId: string): Promise<any[]> {
    return (await this.messages.read(threadId)).map((r) => r.content);
  }

  /** At the thread's end; `batchKey` names the append (first wins: the same key again writes nothing). */
  async append(threadId: string, messages: any[], batchKey?: string): Promise<void> {
    await this.messages.append(threadId, messages.map(basicRow), batchKey);
  }

  async retract(threadId: string, batchKey: string): Promise<void> {
    await this.messages.retract(threadId, batchKey);
  }

  /** The thread's working memory: the store's `working_memory` row of its scope (`keptWorkingMemory`). */
  async getWorkingMemory(threadId: string): Promise<string | undefined> {
    return this.working.get(threadId);
  }

  /** Needs the thread `live` in the store (a run on it opened it); otherwise `ThreadMissingError`, nothing written. */
  async setWorkingMemory(threadId: string, value: string): Promise<void> {
    await this.working.set(threadId, value);
  }

  /**
   * A resource's threads, newest first — the contract Studio's thread list renders (AgentMemory's too).
   * A thread is one with a message log; its owner and its start come from the thread's owner record.
   * Without these two methods every BasicMemory deployment showed Studio an empty thread list.
   */
  async listThreads(opts: { resourceId: string }): Promise<BasicThread[]> {
    if (!opts.resourceId) return [];
    return (await this.listAllThreads()).filter((t) => t.resourceId === opts.resourceId);
  }

  /** Every thread of this journal's store scope (the operator's view), newest first. */
  async listAllThreads(): Promise<BasicThread[]> {
    // The thread's owner and start are its `threads` row in the store (B3, C8): the owner a run's admission wrote.
    const s = await memoryScopeOf(this.journal, 'BasicMemory.listAllThreads');
    const rows = await s.store.memory.listAllThreads({ ...s.at });
    return rows.map((row): BasicThread => ({ id: row.id, ...(row.resourceId !== '' ? { resourceId: row.resourceId } : {}), createdAt: row.createdAt }))
      .sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id));
  }
}

/** A thread as BasicMemory lists it. `createdAt` is 0 when the thread has no owner record. */
export interface BasicThread {
  id: string;
  resourceId?: string;
  createdAt: number;
}
