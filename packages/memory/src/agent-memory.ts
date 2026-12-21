// @gnldev/memory — rich agent memory, durable twist. AgentMemory implements `Memory` (compatible with run.ts)
// + a rich `loadContext` hook. Its threads, messages, working memory and observations are the store's conversation
// tables (design §3b), reached through the store port of `storage.runs` (its organization, its person binding):
//   • the thread's record is the store's `threads` row ONLY: a run's admission writes its owner, the run's write-ahead
//     its title under the run's fence, so nothing a run does after an erasure can bring the person's thread back;
//   • a run on the same store appends the turn itself (`STORE_KEPT`), in its own transactions.
// loadContext runs BEFORE persistInput, so the whole context freezes into `:input` = replayable.
import { cosineSimilarity } from 'ai';
import { requireCapability, observationEmbedding, workingMemoryScope, OM_VECTOR_SOURCE, OBSERVATION_VECTOR_KEY } from '@gnldev/durable';
import { conversationStoreOf, builderStep, STORE_KEPT, type ConversationStore, type StoreKept } from '@gnldev/durable';
import { threadOwnerOf, toJournal, purgeThread, orgStorageScopeOf, orgPrefix, orgVectorId, vectorWriteBatch, VECTOR_PARTITION, assertRootThreadId, assertRootOutsideOrganizations, type Memory } from '@gnldev/durable';
import { PROVENANCE_RECENT_CAP, messagePreview } from '@gnldev/durable';
import type { Storage, RunJournal, MessageRecord, ThreadRecord, RecallOptions, MemoryContextProvenance, RecalledMessageRef } from '@gnldev/durable';
import { messageText, hasNorm, type Embed } from './keys.js';
import { deepMerge } from './deep-merge.js';
import { createWorkingMemoryTool, renderWorkingMemorySystem, type WorkingMemoryConfig } from './working-memory.js';
import { observeCall, reflectCall, approxTokens, resolveModel, type ObservationalMemoryConfig, type Observation, type OmRecallMatch } from './observational.js';
import { refuseUnknownNames } from '@gnldev/options';
import { MEMORY_CONFIG_NAMES, refuseMemoryBagNames, GET_MESSAGES_NAMES, LOAD_CONTEXT_NAMES, RECALL_OBSERVATIONS_NAMES, CREATE_THREAD_NAMES, UPDATE_THREAD_NAMES, CLONE_THREAD_NAMES, DELETE_THREAD_NAMES, COMPACT_NAMES, GET_MESSAGES_PAGE_NAMES } from './option-names.js';

export type { ThreadRecord, RecallOptions };

export interface MemoryConfig {
  /** Storage (provides RunJournal + MemoryStore). memory capability is required. */
  storage: Storage;
  embed?: Embed;
  /** The last N messages, always included. */
  recentN?: number;
  /**
   * P1.5 flows end-to-end into `store.recall` on every query-driven
   * `getMessages`/`loadContext` call (see `getMessages` below — `{...this.recallDefaults, scope, resourceId}`).
   * `topK`/`threshold`/`scope` were already honored; `messageRange` (expand each hit with before/after
   * neighbors by seq, deduped) and `filter` (now `$eq`/`$ne`/`$gt`/`$gte`/`$lt`/`$lte`/`$in`/`$nin`
   * operators, not just bare-value equality — see `@gnldev/durable`'s `matchFilter`) are now honored by
   * every first-party MemoryStore adapter (in-memory/sqlite/postgres). No default changed here.
   */
  recall?: RecallOptions;
  workingMemory?: WorkingMemoryConfig;
  observationalMemory?: ObservationalMemoryConfig;
  /** Generates a thread title from the first user message (opt.; e.g. via LLM). */
  generateTitle?: (firstUserText: string) => Promise<string | undefined>;
}

export interface LoadedContext {
  messages: any[];
  system?: string;
  tools?: Record<string, any>;
  /** Memory-debugging read model: where each injected piece came from (see @gnldev/durable MemoryContextProvenance). */
  provenance?: MemoryContextProvenance;
}

/** THE TRIGGERING RUN of a builder pass (MB20): the run whose memory load started it, and its request's root. */
type Trigger = { runId: string; requestRootId?: string };

/** What the observer's step stores: the summary WITH its block, so a builder that finds it uses that block (P5 step 2). */
interface ObserveRecord { text: string; fromSeq: number; toSeq: number; sourceSeqs: number[] }
/** What the reflector's step stores: the summary and the observations it condensed (P6). */
interface ReflectRecord { text: string; sourceIds: string[]; fromSeq?: number; toSeq?: number }

/**
 * The namespace an organization's memory writes its observation vectors under when the store is not
 * already its organization's view (see `AgentMemory.omVectorNs`). A store that is ANOTHER organization's
 * view is refused: the memory's threads are one organization's, and its observations would land in the
 * other's namespace, readable and erasable there.
 */
const namespaceNotReportedWarned = new WeakSet<object>();
function warnNamespaceNotReported(store: object): void {
  if (namespaceNotReportedWarned.has(store)) return;
  namespaceNotReportedWarned.add(store);
  console.warn(
    "@gnldev/memory: observationalMemory.omVectors.store returned matches without `namespace`, so an organization's " +
      'semantic recall cannot tell its own observation vectors from another partition\'s — it falls back to the keyword ' +
      "match over the organization's own observations. Return each match's `namespace` from `query` (the bundled stores " +
      "do), or pass the organization's view as the store: `withOrgStorage(storage, orgId).vectors`.",
  );
}

function omVectorNamespace(storage: Storage, store: unknown): string | undefined {
  if (!store) return undefined;
  const memOrg = orgStorageScopeOf(storage);
  const storeOrg = orgStorageScopeOf(store);
  if (storeOrg !== undefined && storeOrg !== memOrg) {
    throw new Error(
      `@gnldev/memory: observationalMemory.omVectors.store is organization '${storeOrg}''s vector store, but this memory is ` +
        (memOrg === undefined ? 'not an organization\'s' : `organization '${memOrg}''s`) +
        '. Pass the vector store of the storage this memory was built over.',
    );
  }
  return memOrg !== undefined && storeOrg === undefined ? orgPrefix(memOrg).slice(0, -1) : undefined;
}

/** One stored message row as today's `MessageRecord` (the store's `content` is the SDK message). */
function recordOf(threadId: string, r: { seq: number; role: string; content: unknown; text?: string; embedding?: number[]; metadata?: unknown; createdAtMs: number }): MessageRecord {
  return {
    threadId, seq: r.seq, role: r.role, message: r.content, ts: r.createdAtMs,
    ...(r.text !== undefined ? { text: r.text } : {}), ...(r.embedding !== undefined ? { embedding: r.embedding } : {}),
    ...(r.metadata !== undefined && r.metadata !== null ? { metadata: r.metadata as Record<string, unknown> } : {}),
  };
}

let idCounter = 0;
function genId(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${(idCounter++).toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

/**
 * Implements ALL of @gnldev/durable's `Memory`, optional methods included (`Required<Memory>`).
 * Declared rather than assumed, and `Required` because a plain `implements Memory` accepts a missing
 * optional method — so renaming `truncateMessagesAfter` here would compile and silently take the
 * capability away from every consumer that feature-detects it (Studio answered 501 for exactly that).
 */
export class AgentMemory implements Required<Memory> {
  /** Storage (shared by tests/cli). */
  readonly storage: Storage;
  protected runs: RunJournal;
  /** The run appends this memory's turn in its own transactions when it runs on the same store (`STORE_KEPT`). */
  readonly [STORE_KEPT]: StoreKept;
  protected embed?: Embed;
  protected recentN: number;
  protected recallDefaults: RecallOptions;
  protected wm?: WorkingMemoryConfig;
  protected om?: ObservationalMemoryConfig;
  protected titleGen?: (firstUserText: string) => Promise<string | undefined>;

  /** What this memory was built with — `forOrganization` builds the same memory over another storage. */
  private readonly config: MemoryConfig;

  constructor(config: MemoryConfig) {
    refuseUnknownNames('AgentMemory', config, MEMORY_CONFIG_NAMES);
    refuseMemoryBagNames('AgentMemory', config);
    requireCapability(config.storage, 'memory');
    this.config = config;
    this.storage = config.storage;
    this.runs = config.storage.runs;
    this[STORE_KEPT] = { journal: toJournal(this.runs), rows: (messages) => this.rowsOf(messages as any[]) };
    this.embed = config.embed;
    this.recentN = config.recentN ?? 6;
    this.recallDefaults = { topK: 3, threshold: 0, messageRange: 0, scope: 'thread', ...config.recall };
    this.wm = config.workingMemory;
    this.om = config.observationalMemory;
    this.titleGen = config.generateTitle;
    this.omVectorNs = omVectorNamespace(config.storage, this.om?.omVectors?.store);
    this.rootScope = orgStorageScopeOf(config.storage) === undefined;
  }

  /**
   * The same memory — same options, same embed, same title generator — over `view`, an organization's
   * view of the storage it was built over (`Memory.forOrganization`, called by @gnldev/durable's
   * `scopeConfigToOrg`). What lets `createGnl({ storage, memory: new AgentMemory({ storage }) })` serve a
   * deployment that binds requests to organizations: each organization's threads, recall and working
   * memory live in its own partition, and the developer changes nothing.
   *
   * `undefined` (the config is then refused, naming `memoryFactory`) when:
   * - this memory was built over a storage other than `root`: its threads live where the organization
   *   boundary does not reach, and quietly moving them under the config's storage would be a guess;
   * - it is already an organization's (its storage is a view): scoping it again would nest partitions;
   * - it is a SUBCLASS: its constructor may take other arguments or keep its own storage-bound state, so
   *   rebuilding it as a plain AgentMemory would drop what the subclass adds. A subclass that can be
   *   rebuilt overrides this method.
   */
  forOrganization(view: Storage, root: Storage): Memory | undefined {
    if (this.storage !== root || !this.rootScope) return undefined;
    if (Object.getPrototypeOf(this) !== AgentMemory.prototype) return undefined;
    return new AgentMemory({ ...this.config, storage: view });
  }

  /**
   * Whether this memory is the ROOT scope's — built over the root storage rather than an
   * organization's view. The root store physically holds every organization's threads as
   * `org:<id>:<threadId>`, so a root memory that accepted such an id would read that organization's
   * thread by name, or create one inside its partition. Every method that takes a thread id passes it
   * through `scoped` first. An organization's memory needs no check: its view prefixes every id.
   */
  private readonly rootScope: boolean;
  private scoped(threadId: string): string {
    return this.rootScope ? assertRootThreadId(threadId) : threadId;
  }

  /**
   * The namespace this memory labels its observation vectors with itself: its organization's, when it
   * is an organization's memory and `omVectors.store` is not that organization's view (a view sets the
   * namespace and the id on its own). `undefined` otherwise.
   */
  private omVectorNs: string | undefined;

  /** The store's conversation tables in this memory's scope. */
  protected conv(where: string): Promise<ConversationStore> {
    return conversationStoreOf(this.runs, `AgentMemory.${where}`);
  }

  protected async allMessages(threadId: string): Promise<MessageRecord[]> {
    const c = await this.conv('getMessages');
    return (await c.messages.readMessages({ ...c.at, threadId })).map((r) => recordOf(threadId, r));
  }

  /**
   * The rows of `messages` as the store writes them: the SDK message whole as the content, its role, its text, and the
   * embedding computed HERE, before any transaction (see `append`).
   */
  protected async rowsOf(messages: readonly any[]): Promise<Array<{ role: string; content: unknown; text?: string; embedding?: number[]; metadata?: unknown }>> {
    const rows: Array<{ role: string; content: unknown; text?: string; embedding?: number[]; metadata?: unknown }> = [];
    for (const message of messages) {
      const text = messageText(message);
      const embedding = text && this.embed ? await this.embed(text) : undefined;
      rows.push({
        role: typeof message?.role === 'string' && message.role !== '' ? message.role : 'user', content: message ?? null,
        ...(text ? { text } : {}), ...(embedding ? { embedding } : {}),
        ...(message?.metadata !== undefined && message?.metadata !== null ? { metadata: message.metadata } : {}),
      });
    }
    return rows;
  }

  /**
   * The store assigns `seq`. This method must NOT.
   *
   * It used to open with `const existing = await this.allMessages(threadId); let seq = existing.length`
   * — read the whole thread, take its length as the next position, write there. Two runs answering one
   * thread both read the same length, both claimed the same positions, and the adapters' `(threadId,
   * seq)` CAS silently discarded the loser. Measured against real Postgres: a third of all messages
   * gone, and when the drop covered only PART of a batch it left a tool-call with no tool-result,
   * which fails later turns on that thread at the provider until it slides out of the memory window
   * (measured: 5 consecutive failures with the default `chat` preset).
   *
   * Deleting the read also deletes a quadratic: `allMessages` is `getMessages(limit: HUGE)`, i.e. a
   * COUNT plus a full-history SELECT, and it ran twice per turn on a thread that only grows. Measured
   * at saturation, this method got 1.44x faster, and the cost of an append stopped scaling with depth
   * (0.75ms -> 1.67ms across 14..400 messages became a flat 0.37ms). Roughly 85% of that came from
   * removing this read, not from the batching around it.
   *
   * Embedding still happens HERE, before the store call, and that placement is load-bearing: the store
   * takes a per-thread lock for the duration of its transaction, and a remote embedding provider inside
   * that lock would hold it for the length of a network round trip per message. Measured with a 200ms
   * provider: 8 concurrent writers went from 44ms to 1624ms when the embed sat inside the lock.
   */
  async append(threadId: string, messages: any[]): Promise<void> {
    this.scoped(threadId);
    const rows = await this.rowsOf(messages);
    const c = await this.conv('append');
    await c.messages.append({ ...c.at, threadId, messages: rows });
  }

  /**
   * A recalled `tool-call` must arrive with the `tool-result` that answers it, or not arrive at all.
   *
   * Recall selects one message at a time, by embedding similarity, and a `tool` message has no text to
   * embed — `messageText` returns undefined for a pure `tool-result`, so it never becomes a candidate.
   * An assistant message that carries TEXT AND a tool call does have text, so it can be elected alone.
   * Real providers emit that shape constantly ("Let me look that up" plus the call). The result is a
   * prompt holding a call nothing answers, which the AI SDK refuses to send —
   * `MissingToolResultsError`, seen by the caller as `HTTP 400 "Tool result is missing for tool call"`.
   * No concurrency, no crash, one caller: the same provider-level failure as the concurrent-append
   * defect, reached from the opposite direction.
   *
   * REPAIR FIRST, DROP SECOND. The answer is almost always the very next message in the thread, so
   * fetching it costs one read and keeps the memory that recall judged relevant. Only when it cannot be
   * found — truncated, or the run died between the call and its result — is the message dropped, which
   * loses a memory but can never produce a prompt the provider rejects.
   *
   * Calls already answered inside the recent window need nothing: the window is appended after these,
   * so the pair is intact in the final prompt.
   */
  protected async pairRecalledToolCalls(
    injected: MessageRecord[],
    recent: MessageRecord[],
  ): Promise<{ injected: MessageRecord[]; dropped: MessageRecord[] }> {
    /** Tags a row with why it was left out, so provenance can say more than "it is not here". */
    const mark = (r: MessageRecord, reason: 'unanswered-tool-call' | 'duplicate-tool-call-id') =>
      ({ ...r, reason } as MessageRecord & { reason: string });
    const callIds = (m: any): string[] =>
      (Array.isArray(m?.content) ? m.content : [])
        .filter((p: any) => p?.type === 'tool-call').map((p: any) => String(p.toolCallId));
    const resultIds = (m: any): string[] =>
      (Array.isArray(m?.content) ? m.content : [])
        .filter((p: any) => p?.type === 'tool-result').map((p: any) => String(p.toolCallId));

    if (!injected.some((r) => callIds(r.message).length > 0)) return { injected, dropped: [] };

    const answered = new Set<string>();
    for (const m of [...injected, ...recent]) for (const id of resultIds(m.message)) answered.add(id);

    // ONE read per THREAD, not one per candidate. `allMessages` used to sit inside the loop below, so
    // a `topK` of 5 unanswered hits cost five full-thread reads on top of the one `composeTrack1`
    // already did — measured at 30ms on an 800-message thread, which is more than double what removing
    // the read from `append` saved in the same change. A Map rather than a single hoisted read because
    // resource-scoped recall returns rows from OTHER threads, and one hoist would read the wrong one.
    const threads = new Map<string, MessageRecord[]>();
    const readThread = async (tid: string): Promise<MessageRecord[]> => {
      let rows = threads.get(tid);
      if (!rows) { rows = await this.allMessages(tid); threads.set(tid, rows); }
      return rows;
    };

    const out: MessageRecord[] = [];
    const dropped: MessageRecord[] = [];
    // Deduplicate on BOTH sides. A thread that took a stale-marker retry (see F7 in the durability
    // risk audit) holds the same turn twice, at different `seq`, so recall can elect BOTH copies and
    // the `${threadId}:${seq}` dedupe above cannot see it — measured: `topK: 3` put `tc-1` in the
    // prompt as two calls AND two results, before any repair ran. Two blocks sharing a `toolCallId`
    // are not a valid prompt whichever way they got there.
    const seenCall = new Set<string>();
    const seenResult = new Set<string>();
    const claim = (set: Set<string>, ids: string[]) =>
      ids.length > 0 && ids.every((id) => !set.has(id)) && (ids.forEach((id) => set.add(id)), true);

    for (const r of injected) {
      const ids = callIds(r.message);
      if (ids.length === 0) {
        // Not a call. Still guard the result side: a duplicated turn can put the same answer twice.
        const rIds = resultIds(r.message);
        if (rIds.length > 0 && !claim(seenResult, rIds)) { dropped.push(mark(r, 'duplicate-tool-call-id')); continue; }
        out.push(r);
        continue;
      }
      if (!claim(seenCall, ids)) { dropped.push(mark(r, 'duplicate-tool-call-id')); continue; }

      const missing = ids.filter((id) => !answered.has(id));
      if (missing.length === 0) { out.push(r); continue; }

      // NEAREST-AFTER, not first-anywhere. When the same id appears twice, taking the earliest result
      // can hand the model the answer to a DIFFERENT call — a wrong answer is worse than a refused
      // prompt. Searching forward from the call is safe because a batch is written atomically and
      // contiguously under the per-thread lock, so a result never precedes its own call unless a
      // caller placed it there with explicit `seq`, which is that caller's own contract.
      const rows = await readThread(r.threadId);
      const repair: MessageRecord[] = [];
      for (const id of missing) {
        const hit = rows.find((m) => m.seq > r.seq && resultIds(m.message).includes(id));
        if (hit) repair.push(hit);
      }
      const found = new Set(repair.flatMap((m) => resultIds(m.message)));
      if (!missing.every((id) => found.has(id))) { dropped.push(mark(r, 'unanswered-tool-call')); continue; }

      const fresh = repair.filter((m) => claim(seenResult, resultIds(m.message)));
      out.push(r, ...fresh);
      for (const id of found) answered.add(id);
    }
    return { injected: out, dropped };
  }

  /**
   * THE WINDOW RULE — the one owner of what a prompt window may hold. Every path that builds one
   * (`recentN`, `getMessages`, `loadContext`, the recall path's recent part, the observational tail)
   * goes through here, so providers' pairing law lives in one place:
   *
   *   1. A window never OPENS on a tool result whose call is outside it.
   *   2. A window never CONTAINS a tool call whose result is outside it.
   *
   * Providers answer 400 (`MissingToolResultsError`) to either, and the same frozen head is re-sent on
   * every retry and resume, so a thread that holds one stays broken until someone erases it.
   *
   * (1) is repaired by pulling the call in: the result is worth nothing without it and the call is one
   * message away, so the window can be a few rows longer than asked, never shorter. `observedSeq` is a
   * high-water mark compaction advances by count or token budget, and a recent-N cut is by count; neither
   * knows what a turn is.
   *
   * (2) is repaired by leaving the unanswered call out (the rest of its message, and every other row,
   * stays). A call nobody answered mid-history is a turn that died, or an approval that was never
   * granted before the user wrote again; the model cannot use it and the provider refuses it. It is
   * reported in `dropped` with the reason `unanswered-tool-call`, never silently.
   *
   * ONE EXCEPTION, by design: a call at the very END of the thread (nothing after it but tool results) is
   * not a broken turn but a PENDING one — a run suspended on an approval or a tool still in flight. It
   * is kept; the run that owns it resumes it, and the next user message that arrives after it turns it
   * into case (2).
   */
  protected applyWindowRule(all: MessageRecord[], afterSeq: number): { window: MessageRecord[]; dropped: MessageRecord[] } {
    const idsIn = (m: any, type: string): string[] =>
      (Array.isArray(m?.content) ? m.content : [])
        .filter((p: any) => p?.type === type).map((p: any) => String(p.toolCallId));

    let window = all.filter((m) => m.seq > afterSeq);
    if (window.length === 0) return { window, dropped: [] };

    // (1) no result without its call
    const shown = new Set(window.flatMap((m) => idsIn(m.message, 'tool-call')));
    const orphans = new Set(window.flatMap((m) => idsIn(m.message, 'tool-result')).filter((id) => !shown.has(id)));
    if (orphans.size > 0) {
      // The call sits before the cut. Take the earliest one that is needed and start there.
      let start = afterSeq;
      for (const m of all) {
        if (m.seq > afterSeq) break;
        if (idsIn(m.message, 'tool-call').some((id) => orphans.has(id))) { start = m.seq - 1; break; }
      }
      window = all.filter((m) => m.seq > start);
    }

    // (2) no call without its result — except the pending turn at the end of the thread
    const answered = new Set(window.flatMap((m) => idsIn(m.message, 'tool-result')));
    let tail = all.length - 1;
    while (tail >= 0 && all[tail]!.role === 'tool') tail--;
    const pendingSeq = tail >= 0 && all[tail]!.role === 'assistant' ? all[tail]!.seq : undefined;
    if (window.every((m) => m.seq === pendingSeq || idsIn(m.message, 'tool-call').every((id) => answered.has(id)))) {
      return { window, dropped: [] };
    }
    const kept: MessageRecord[] = [];
    const dropped: MessageRecord[] = [];
    for (const m of window) {
      const unanswered = m.seq === pendingSeq ? [] : idsIn(m.message, 'tool-call').filter((id) => !answered.has(id));
      if (unanswered.length === 0) { kept.push(m); continue; }
      const content = (m.message as any).content.filter((p: any) => !(p?.type === 'tool-call' && unanswered.includes(String(p.toolCallId))));
      dropped.push({ ...m, reason: 'unanswered-tool-call' } as MessageRecord & { reason: string });
      if (content.length > 0) kept.push({ ...m, message: { ...(m.message as any), content } });
    }
    return { window: kept, dropped };
  }

  /** The last `recentN` messages, under the window rule — the window is never shorter than `recentN` for (1), may lose a dead call for (2). */
  protected recentWindow(all: MessageRecord[]): MessageRecord[] {
    return this.recentWindowWithDrops(all).window;
  }

  protected recentWindowWithDrops(all: MessageRecord[]): { window: MessageRecord[]; dropped: MessageRecord[] } {
    return this.applyWindowRule(all, all.length <= this.recentN ? -1 : all[all.length - this.recentN - 1]!.seq);
  }

  /**
   * `append`, but at most once for a given `batchKey` — present only when the store can write the
   * batch identity in the same transaction as the rows. Absent stores leave run.ts on its marker.
   *
   * Embedding still happens before the store call, for the reason given on `append`: the store holds a
   * per-thread lock across its transaction, and a remote embedding provider inside it would hold that
   * lock for a network round trip per message.
   */
  async appendOnce(threadId: string, messages: any[], batchKey: string): Promise<boolean> {
    this.scoped(threadId);
    const rows = await this.rowsOf(messages);
    const c = await this.conv('appendOnce');
    return (await c.messages.append({ ...c.at, threadId, messages: rows, batchKey })).outcome === 'stored';
  }

  /**
   * `Memory.retract`: the rows `appendOnce` wrote under `batchKey`, and its record — through the store's
   * `retractBatch`. Called by a run whose deletion landed while it was appending (@gnldev/durable's
   * erasure-fence.ts). A store without `retractBatch` keeps them; every bundled store has it.
   */
  async retract(threadId: string, batchKey: string): Promise<void> {
    this.scoped(threadId);
    const c = await this.conv('retract');
    await c.messages.retractBatch({ ...c.at, threadId, batchKey });
  }

  /** Track 1: last N + query-based topK recall. */
  async getMessages(threadId: string, opts?: { query?: string; resourceId?: string; scope?: 'thread' | 'resource' }): Promise<any[]> {
    refuseUnknownNames('getMessages', opts, GET_MESSAGES_NAMES);
    this.scoped(threadId);
    return (await this.composeTrack1(threadId, opts)).messages;
  }

  /**
   * Track 1 with PROVENANCE: the shared core of getMessages and loadContext's non-OM branch.
   * Behavior of `messages` is byte-for-byte the old getMessages; `recalled`/`recentCount` are the
   * new read-model — which records semantic recall injected (hits with their similarity, range
   * neighbors unscored — see MessageRecord.score) vs how many came from the recent window.
   */
  /** MessageRecord → provenance ref. Preview: stored text first; when the message is STRUCTURAL
      (tool-call/tool-result — no text parts), the shared messagePreview renders it structurally
      instead of leaving an empty "—" row. */
  protected static toRef(r: MessageRecord): RecalledMessageRef {
    const textual = (r.text ?? messageText(r.message) ?? '').replace(/\s+/g, ' ').trim().slice(0, 120);
    return {
      threadId: r.threadId,
      seq: r.seq,
      role: r.role,
      preview: textual || messagePreview(r.message),
      ...(r.score !== undefined ? { score: r.score } : {}),
    };
  }

  protected async composeTrack1(
    threadId: string,
    opts?: { query?: string; resourceId?: string; scope?: 'thread' | 'resource' },
  ): Promise<{ messages: any[]; recalled: RecalledMessageRef[]; recent: RecalledMessageRef[]; recentCount: number; dropped?: RecalledMessageRef[]; droppedCount?: number }> {
    const all = await this.allMessages(threadId);
    const { window: recent, dropped: windowDropped } = this.recentWindowWithDrops(all);
    const droppedRefs = (rows: MessageRecord[]) => rows.length
      ? rows.slice(0, PROVENANCE_RECENT_CAP).map((r) => ({ ...AgentMemory.toRef(r), reason: (r as MessageRecord & { reason?: string }).reason as any }))
      : undefined;
    // The "it all fits in the recent window, so there is nothing left to recall" short-circuit is
    // sound for thread scope and WRONG for resource scope: `all` is THIS thread's history, while a
    // resource-scoped recall reaches the user's OTHER threads. Applying it to both meant cross-thread
    // recall never fired on a new conversation — exactly the turns it exists for. With the shipped
    // `assistant` preset (recentN: 8) that silently disabled the feature for the first four exchanges.
    const effectiveScope = opts?.scope ?? this.recallDefaults.scope;
    const fitsInWindow = all.length <= this.recentN && effectiveScope !== 'resource';
    if (!opts?.query || !this.embed || fitsInWindow) {
      const window = recent;
      return {
        messages: window.map((e) => e.message),
        recalled: [],
        recent: window.slice(-PROVENANCE_RECENT_CAP).map((e) => AgentMemory.toRef(e)),
        recentCount: window.length,
        dropped: droppedRefs(windowDropped),
        droppedCount: windowDropped.length || undefined,
      };
    }
    const qEmb = await this.embed(opts.query);
    const c = await this.conv('recall');
    const recalled: MessageRecord[] = await c.memory.portRecall({
      ...c.at, threadId, embedding: qEmb,
      opts: { ...this.recallDefaults, scope: opts.scope ?? this.recallDefaults.scope, ...(opts.resourceId !== undefined ? { resourceId: opts.resourceId } : {}) },
    }) as MessageRecord[];
    const recentSeqs = new Set(recent.map((e) => e.seq));
    const deduped = recalled.filter((r) => !(r.threadId === threadId && recentSeqs.has(r.seq)));
    const paired = await this.pairRecalledToolCalls(deduped, recent);
    // A row recall chose but pairing pulled in is marked `origin: 'repair'` so the inspector can tell
    // it from a similarity hit; a row pairing left out goes to `dropped`, never to `recalled`.
    const chosen = new Set(deduped.map((r) => `${r.threadId}:${r.seq}`));
    return {
      messages: [...paired.injected.map((r) => r.message), ...recent.map((e) => e.message)],
      recalled: paired.injected.map((r) => {
        const ref = AgentMemory.toRef(r);
        return chosen.has(`${r.threadId}:${r.seq}`) ? ref : { ...ref, origin: 'repair' as const };
      }),
      dropped: droppedRefs([...paired.dropped, ...windowDropped]),
      droppedCount: paired.dropped.length + windowDropped.length || undefined,
      recent: recent.slice(-PROVENANCE_RECENT_CAP).map((e) => AgentMemory.toRef(e)),
      recentCount: recent.length,
    };
  }

  /**
   * FLOW-10: truncate a thread's message history at `afterIndex` — the message AT `afterIndex` is
   * KEPT, everything AFTER it is permanently deleted from the store. Delegates to the (optional)
   * `MemoryStore.deleteMessagesAfter(threadId, afterSeq)` port method, converting the caller-facing
   * INDEX to the store's `seq`.
   *
   * INDEX BASE: `afterIndex` indexes into the SAME array `getMessages(threadId)` (no `opts`) would
   * return — i.e. exactly what Studio's `GET /threads/:id/messages` route shows (it calls
   * `resolvedMemory.getMessages(threadId)` with no query, see `packages/studio/src/server.ts`). Note
   * this is NOT always the thread's full history: per `getMessages` above, when the thread has more
   * than `recentN` messages, the no-query path returns only the LAST `recentN` — `afterIndex` is
   * relative to that same (possibly windowed) list, matching what a Studio user actually sees.
   *
   * `afterIndex === -1` is a special sentinel meaning "clear this thread's entire message history"
   * (from the very first message, seq 0 onward) — NOT just the displayed window's start. This bypasses
   * the windowed-index mapping above entirely (maps straight to the store's "afterSeq < min seq ⇒
   * removes all" boundary).
   *
   * Any other out-of-range `afterIndex` (< -1, or >= the displayed list's length) is a no-op: returns
   * `0`, mirroring the port's own "afterSeq >= max seq → 0" boundary contract, rather than throwing.
   *
   * Never `null` any more: the store's conversation tables always truncate (`null` meant a memory store without
   * `deleteMessagesAfter`).
   *
   * Observational memory is brought back in line with the cut (`forgetObservedAfter`). It used to be
   * left alone, and the cost was not only a stale summary: the observed-up-to cursor stayed past the
   * cut, the store hands the next messages the freed positions, and the next turn landed BELOW the
   * cursor — so it never reached the model. Measured through Studio's route: a 4-message thread
   * observed to seq 3, truncated after index 0, then a new user turn: the context held only the old
   * observation.
   */
  async truncateMessagesAfter(threadId: string, afterIndex: number): Promise<number | null> {
    this.scoped(threadId);
    // The store's positions start at 1, so 0 is "before the first message": the whole thread.
    let cut = 0;
    if (afterIndex !== -1) {
      if (!Number.isInteger(afterIndex) || afterIndex < -1) return 0;
      const all = await this.allMessages(threadId);
      const displayed = this.recentWindow(all);
      if (afterIndex >= displayed.length) return 0;
      cut = displayed[afterIndex]!.seq;
    }
    // The store's truncation (P11) also takes, in its own transaction, every observation that summarises a deleted
    // message and the observer's and reflector's steps over them, gives back what a dropped reflection condensed, and
    // moves the observed-up-to position back, so the next turn's messages reach the model.
    const c = await this.conv('truncateMessagesAfter');
    return c.memory.truncateAfterSeq({ ...c.at, threadId, afterSeq: cut });
  }

  /**
   * `Memory.getMessagesPage`: the thread's messages newest first, a page at a time, from the store's `messages` (§9f
   * item 3): `before` the previous page's `nextBefore`, `limit` default 50.
   */
  async getMessagesPage(threadId: string, opts: { before?: number; limit?: number } = {}): Promise<{ items: Array<{ seq: number; role: string; message: unknown; ts: number }>; nextBefore?: number }> {
    refuseUnknownNames('getMessagesPage', opts, GET_MESSAGES_PAGE_NAMES);
    this.scoped(threadId);
    const c = await this.conv('getMessagesPage');
    const page = await c.memory.getMessagesPage({
      ...c.at, threadId, ...(opts.before !== undefined ? { before: opts.before } : {}), ...(opts.limit !== undefined ? { limit: opts.limit } : {}),
    });
    return {
      items: page.items.map((r) => ({ seq: r.seq, role: r.role, message: r.message, ts: r.ts })),
      ...(page.nextBefore !== undefined ? { nextBefore: page.nextBefore } : {}),
    };
  }

  /**
   * `Memory.truncateMessagesAfterSeq`: the message numbered `afterSeq` is kept, every later one goes (`0` clears the
   * thread), by the store's truncation (P11) — the same cut `truncateMessagesAfter` makes, named by the message's number.
   */
  async truncateMessagesAfterSeq(threadId: string, afterSeq: number): Promise<number | null> {
    this.scoped(threadId);
    if (!Number.isSafeInteger(afterSeq) || afterSeq < 0) {
      throw new TypeError(`@gnldev/memory: truncateMessagesAfterSeq('${threadId}', ${String(afterSeq)}): afterSeq is a message's number, a whole number from 0; nothing was deleted.`);
    }
    const c = await this.conv('truncateMessagesAfterSeq');
    return c.memory.truncateAfterSeq({ ...c.at, threadId, afterSeq });
  }

  /** Rich context hook (run.ts feature-detects it). */
  async loadContext(threadId: string, opts: { query?: string; resourceId?: string; incoming?: any[]; titleIncoming?: any[]; runId?: string; requestRootId?: string }): Promise<LoadedContext> {
    refuseUnknownNames('loadContext', opts, LOAD_CONTEXT_NAMES);
    this.scoped(threadId);
    // THE TRIGGERING RUN (MB20): a run passes itself, so a builder pass this load starts counts on it.
    const trigger: Trigger | undefined = opts.runId ? { runId: opts.runId, ...(opts.requestRootId ? { requestRootId: opts.requestRootId } : {}) } : undefined;
    // The thread's record is the store's `threads` row, and nothing here writes one: a run's admission wrote its owner
    // and the run's write-ahead writes its title under the run's fence. Writing it here, after admission, re-created an
    // erased person's thread — owner and title — when the erasure landed between the two.
    // A title-generating model sees the input chain's OUTPUT (`titleIncoming`), so a redactor's masking reaches it; its
    // title replaces the cut one only on a live row (a thread deleted meanwhile refuses it).
    if (this.titleGen) {
      const fu = (opts.titleIncoming ?? opts.incoming ?? []).find((m: any) => m?.role === 'user');
      const firstText = fu ? messageText(fu) : undefined;
      if (firstText) {
        const c = await this.conv('loadContext');
        const rec = await c.memory.getThread({ ...c.at, threadId });
        if (rec && !rec.title) {
          void Promise.resolve(this.titleGen(firstText))
            .then((t) => { const s = (t ?? '').trim(); return s ? this.updateThread(threadId, { title: s.slice(0, 80) }) : undefined; })
            .catch(() => {});
        }
      }
    }
    let messages: any[];
    const provenance: MemoryContextProvenance = { recalled: [], recentCount: 0 };
    if (this.om?.enabled) {
      if (this.om.buffering) {
        if (this.om.onCompact && (await this.needsCompaction(threadId))) await (trigger ? this.om.onCompact(threadId, trigger) : this.om.onCompact(threadId));
      } else {
        await this.compactIfNeeded(threadId, trigger);
      }
      const obs = (await this.observations(threadId)).filter((o) => !o.condensed);
      const observedSeq = await this.observedSeq(threadId);
      const { window: unobservedRecs, dropped: unobservedDropped } = this.applyWindowRule(await this.allMessages(threadId), observedSeq);
      const unobserved = unobservedRecs.map((m) => m.message);
      messages = obs.length
        ? [{ role: 'system', content: `# Observations\n${obs.map((o) => o.text).join('\n')}` }, ...unobserved]
        : unobserved;
      provenance.recentCount = unobserved.length;
      provenance.recent = unobservedRecs.slice(-PROVENANCE_RECENT_CAP).map((m) => AgentMemory.toRef(m));
      provenance.observationCount = obs.length;
      if (unobservedDropped.length) {
        provenance.droppedCount = unobservedDropped.length;
        provenance.dropped = unobservedDropped.slice(0, PROVENANCE_RECENT_CAP).map((r) => ({ ...AgentMemory.toRef(r), reason: 'unanswered-tool-call' as const }));
      }
    } else {
      const t1 = await this.composeTrack1(threadId, { query: opts.query, resourceId: opts.resourceId });
      messages = t1.messages;
      provenance.recalled = t1.recalled;
      provenance.recent = t1.recent;
      provenance.recentCount = t1.recentCount;
      // Forward the pairing outcome too. Assembling provenance field-by-field here is what let the
      // first version of these fields exist in `composeTrack1` and never reach a caller.
      if (t1.droppedCount) { provenance.droppedCount = t1.droppedCount; provenance.dropped = t1.dropped; }
    }
    const out: LoadedContext = { messages, provenance };
    if (this.wm) {
      out.system = renderWorkingMemorySystem(await this.readWM(threadId, opts.resourceId), this.wm);
      if (out.system) provenance.workingMemoryChars = out.system.length;
      if (!this.wm.readOnly) {
        out.tools = createWorkingMemoryTool({ apply: (patch) => this.applyWorkingMemoryUpdate(threadId, patch, opts.resourceId), schema: this.wm.schema });
      }
    }
    return out;
  }

  // ── Track 4: observational memory (the thread's builder steps on the store, §3b P5, P6) ─────────
  /** The thread's observed-up-to position (`threads.om_observed_seq`; 0: nothing observed, positions start at 1). */
  protected async observedSeq(threadId: string): Promise<number> {
    const c = await this.conv('observedSeq');
    return (await c.memory.omState({ ...c.at, threadId }))?.observedSeq ?? 0;
  }

  /**
   * The observation builder (P5). Each round reads the thread's counters, takes the oldest unobserved messages down to
   * half the threshold as the block, and runs the observer as the thread's step `observe:<n>`: a stored answer is used
   * with ITS block and no call is made; the call's spend counts on the triggering run. The observation is committed with
   * both counters moved only while they still hold what this round read; otherwise (another builder, a truncation) the
   * round reads again. A triggering run past its limit, canceled or gone makes no call: the pass stops with the
   * positions where they are and the next turn's pass tries again (the turn is never failed by it).
   */
  protected async compactIfNeeded(threadId: string, trigger?: Trigger): Promise<void> {
    if (!this.om?.enabled) return;
    const obsCfg = this.om.observation ?? {};
    const tokenMode = obsCfg.tokenThreshold != null;
    const threshold = tokenMode ? obsCfg.tokenThreshold! : (obsCfg.messageThreshold ?? 30);
    const keepBudget = Math.floor(threshold / 2);
    const tok = this.om.countTokens ?? approxTokens;
    const sizeOf = (m: MessageRecord) => (tokenMode ? tok(messageText(m.message) ?? '') : 1);
    const c = await this.conv('compact');

    for (let guard = 0; guard < 50; guard++) {
      const st = await c.memory.omState({ ...c.at, threadId });
      if (!st) return; // no thread record: nothing of it to observe
      const all = await this.allMessages(threadId);
      const unobserved = all.filter((m) => m.seq > st.observedSeq);
      const total = unobserved.reduce((n, m) => n + sizeOf(m), 0);
      if (total <= threshold) break;
      const n = st.observeSeq;
      let remaining = total;
      const block: MessageRecord[] = [];
      for (const m of unobserved) {
        if (remaining <= keepBudget) break;
        block.push(m);
        remaining -= sizeOf(m);
      }
      if (!block.length) block.push(unobserved[0]!);
      const blockTokens = block.reduce((k, m) => k + tok(messageText(m.message) ?? ''), 0);
      const step = await builderStep<ObserveRecord>(this.runs, {
        threadId, builder: 'observe', n, ...(trigger ? { trigger } : {}),
        call: async () => {
          const result = await observeCall(resolveModel(this.om!.observerModel, blockTokens), block.map((m) => m.message));
          // The block runs from the position after the one read (`:p + 1`) to its last message (P5 step 3).
          return { record: { text: result.text, fromSeq: st.observedSeq + 1, toSeq: block[block.length - 1]!.seq, sourceSeqs: block.map((m) => m.seq) }, result };
        },
      });
      if (step.outcome === 'skipped') return;
      if (step.outcome === 'moved') continue;
      const rec = step.record;
      const committed = await c.memory.commitObservation({ ...c.at, threadId, n, fromSeq: rec.fromSeq, toSeq: rec.toSeq, text: rec.text, sourceSeqs: rec.sourceSeqs });
      if (committed === 'moved') continue;
      const newObs: Observation = { id: `obs-${n}`, text: rec.text, createdAt: Date.now(), sourceIds: rec.sourceSeqs.map(String), level: 0, fromSeq: rec.fromSeq, toSeq: rec.toSeq, threadId };
      // D4-om opt-in vector indexing — no-op when omVectors isn't configured.
      await this.indexObservationVector(threadId, 0, n, newObs);
      if ((await this.reflectIfNeeded(threadId, trigger)) === 'skipped') return;
    }
  }

  /**
   * Public compaction — callable from an async buffering worker. `trigger`: the run `onCompact` named (MB20), so the
   * builders' spend counts on it; absent, a pass with no run checks no limit and counts on no run.
   */
  async compact(threadId: string, trigger?: { runId?: string; requestRootId?: string }): Promise<void> {
    refuseUnknownNames('compact', trigger, COMPACT_NAMES);
    this.scoped(threadId);
    return this.compactIfNeeded(threadId, trigger?.runId ? { runId: trigger.runId, ...(trigger.requestRootId ? { requestRootId: trigger.requestRootId } : {}) } : undefined);
  }

  /** Without making an LLM call: has the threshold been exceeded (buffering decision). */
  protected async needsCompaction(threadId: string): Promise<boolean> {
    if (!this.om?.enabled) return false;
    const obsCfg = this.om.observation ?? {};
    const tokenMode = obsCfg.tokenThreshold != null;
    const threshold = tokenMode ? obsCfg.tokenThreshold! : (obsCfg.messageThreshold ?? 30);
    const tok = this.om.countTokens ?? approxTokens;
    const observedSeq = await this.observedSeq(threadId);
    const unobserved = (await this.allMessages(threadId)).filter((m) => m.seq > observedSeq);
    const total = tokenMode ? unobserved.reduce((n, m) => n + tok(messageText(m.message) ?? ''), 0) : unobserved.length;
    return total > threshold;
  }

  /**
   * The reflection (P6): over the threshold of active observations, the reflector runs as the thread's step
   * `reflect:<m>` (a stored answer is used, no call), and the level-1 row is committed with `om_reflect_seq` moved and the
   * observations it read condensed, only while the counter still holds what was read; otherwise read again.
   * `'skipped'`: the triggering run's limit, cancel or deletion stopped the call.
   */
  protected async reflectIfNeeded(threadId: string, trigger?: Trigger): Promise<'skipped' | undefined> {
    const obsThreshold = this.om?.reflection?.observationThreshold ?? 40;
    const c = await this.conv('reflect');
    for (let guard = 0; guard < 50; guard++) {
      const st = await c.memory.omState({ ...c.at, threadId });
      if (!st) return undefined;
      const active = (await this.observations(threadId)).filter((o) => !o.condensed);
      if (active.length <= obsThreshold) return undefined;
      const m = st.reflectSeq;
      // A reflect-level observation still covers a real source range — the min/max over the ranges of the observations
      // it condenses. Range-less (pre-P2) inputs are skipped so a partial mix never fabricates a bogus range.
      const ranged = active.filter((o) => o.fromSeq != null && o.toSeq != null);
      const range = ranged.length ? { fromSeq: Math.min(...ranged.map((o) => o.fromSeq!)), toSeq: Math.max(...ranged.map((o) => o.toSeq!)) } : {};
      const step = await builderStep<ReflectRecord>(this.runs, {
        threadId, builder: 'reflect', n: m, ...(trigger ? { trigger } : {}),
        call: async () => {
          const result = await reflectCall(this.om!.reflectionModel ?? this.om!.observerModel, active);
          return { record: { text: result.text, sourceIds: active.map((o) => o.id), ...range }, result };
        },
      });
      if (step.outcome === 'skipped') return 'skipped';
      if (step.outcome === 'moved') continue;
      const rec = step.record;
      const committed = await c.memory.commitReflection({
        ...c.at, threadId, m, text: rec.text, sourceIds: rec.sourceIds,
        ...(rec.fromSeq !== undefined && rec.toSeq !== undefined ? { fromSeq: rec.fromSeq, toSeq: rec.toSeq } : {}),
      });
      if (committed === 'moved') continue;
      const newObs: Observation = {
        id: `obs-r${m}`, text: rec.text, createdAt: Date.now(), sourceIds: rec.sourceIds, level: 1,
        ...(rec.fromSeq !== undefined && rec.toSeq !== undefined ? { fromSeq: rec.fromSeq, toSeq: rec.toSeq, threadId } : {}),
      };
      // D4-om opt-in vector indexing — no-op when omVectors isn't configured.
      await this.indexObservationVector(threadId, 1, m, newObs);
      return undefined;
    }
    return undefined;
  }

  protected async observations(threadId: string): Promise<Observation[]> {
    const c = await this.conv('getObservations');
    return c.memory.getObservations({ ...c.at, threadId }) as Promise<Observation[]>;
  }
  protected async putObservations(threadId: string, observations: Observation[]): Promise<void> {
    const c = await this.conv('putObservations');
    await c.memory.putObservations({ ...c.at, threadId, observations });
  }

  /**
   * D4-om opt-in vector indexing of a freshly (re)computed observation
   * (called right after `compactIfNeeded`'s observe step [level 0] and `reflectIfNeeded`'s reflect step
   * [level 1] — see both above). No-op if `om.omVectors` isn't configured (the v1 keyword path in
   * `recallObservations` stays the only retrieval mode).
   *
   * EXACTLY-ONCE / idempotency: the embed call is memoized on the store as the THREAD's step
   * (`observationEmbedding`: the thread-owned `steps` row `proc:vec:<level>:<seqKey>`, IN5) — never under a
   * pseudo-run, which the run-id grammar refuses (`om:` is a reserved family) — so a replay that re-enters
   * this seq (e.g. the "durable twist" cross-instance-replay scenario tested above) does NOT re-embed (no
   * duplicate embedding cost/non-determinism). The vector id handed to
   * `store.upsert` is DETERMINISTIC (`om:<threadId>:<level>:<seqKey>`, stable across re-compactions of the
   * SAME observation) so even if `upsert` itself ran twice (e.g. a crash between the memoized embed
   * completing and the upsert landing, then a retry) it OVERWRITES the same row rather than creating a
   * duplicate. Compaction as a whole is already only memoized at the coarser observe/reflect-text level,
   * not specifically for indexing — but that's fine BY CONSTRUCTION here: memoized compute + a
   * deterministic-id upsert is idempotent without any extra CAS/dedup machinery, so there's nothing
   * further to journal.
   */
  protected async indexObservationVector(threadId: string, level: 0 | 1, seqKey: number, o: Observation): Promise<void> {
    const ov = this.om?.omVectors;
    if (!ov) return;
    const ns = this.omVectorNs;
    // The vector's id, stable across re-compactions of the same observation (not a run id).
    const id = `om:${threadId}:${level}:${seqKey}`;
    const embedding = await observationEmbedding(this.runs, threadId, level, seqKey, async () => (await ov.embed([o.text]))[0]!);
    // An observation is the model's summary of what the person said, so it is THEIRS: labelled with
    // the thread's owner (the ONE answer, `threadOwnerOf`), which is what `eraseSubject` deletes by.
    // Written ownerless it survived every erasure. A staff or ownerless thread has no end user to
    // label it with: its observations stay unlabelled, which no end user's query is answered from.
    const owner = (await threadOwnerOf(toJournal(this.runs), this as unknown as Memory, threadId)).owner;
    // The one vector write rule every store runs — here too, since `omVectors.store` may be any
    // structural store that does not run it.
    // An organization's observations enter the root store only if it keeps them from the root (ADR-0001).
    if (ns) assertRootOutsideOrganizations(ov.store, '@gnldev/memory: observationalMemory.omVectors.store');
    const [item] = vectorWriteBatch([{
      id: ns ? orgVectorId(ns, id) : id,
      text: o.text,
      embedding: embedding!,
      // The organization's grant (`VECTOR_PARTITION`): the store is the ROOT's, which refuses an
      // `org:` namespace from a call that does not carry one.
      ...(ns ? { namespace: ns, [VECTOR_PARTITION]: ns } : {}),
      ...(owner !== undefined ? { owner } : {}),
      metadata: { source: OM_VECTOR_SOURCE, threadId, level, fromSeq: o.fromSeq, toSeq: o.toSeq, [OBSERVATION_VECTOR_KEY]: o.id },
    }]);
    await ov.store.upsert([item!]);
  }

  /**
   * P2-memory — OM retrieval mode, v1 (scoped): case-insensitive substring/keyword
   * match over a thread's stored observations (NO vector index — see observational.ts's module header for
   * the honest follow-up). Returns each match with its source `range` (only present when the observation
   * carries `fromSeq`/`toSeq`/`threadId` — pre-P2 records won't). Empty/blank query → `[]`.
   */
  async recallObservations(threadId: string, query: string): Promise<OmRecallMatch[]> {
    this.scoped(threadId);
    const q = query.trim().toLowerCase();
    if (!q) return [];
    const obs: Observation[] = await this.observations(threadId);
    return obs
      .filter((o) => o.text.toLowerCase().includes(q))
      .map((o) => ({
        ...o,
        range: o.fromSeq != null && o.toSeq != null && o.threadId ? { threadId: o.threadId, fromSeq: o.fromSeq, toSeq: o.toSeq } : undefined,
      }));
  }

  /**
   * D4-om — OM retrieval mode, vector-indexed: embeds `query` via the
   * SAME `omVectors.embed` used at indexing time, vector-searches `omVectors.store`, and maps hits back to
   * their stored `Observation` (via the `obsId` carried in each vector's metadata — see
   * `indexObservationVector`), returning them WITH their source `range` exactly like v1's
   * `recallObservations`. FALLS BACK to the v1 keyword/substring match when `om.omVectors` isn't
   * configured — no behavior change for existing callers who never set it up.
   *
   * Thread scoping: the `@gnldev/durable` `VectorStore` port's `query(embedding, topK)` has no metadata
   * filter parameter (see `omVectors.store`'s doc in observational.ts), so `{threadId}` narrowing can't be
   * pushed down to the store — this OVERFETCHES (`max(topK×20, 100)`) and filters by
   * `metadata.threadId === threadId` client-side before slicing to `topK`. Fine for the scoped v1 (small
   * corpora, same spirit as `expandObservation`'s documented O(thread) scan below); a real filter
   * push-down on the VectorStore port would be the natural follow-up if this becomes a hot path.
   *
   * A hit whose `obsId` no longer resolves to a stored observation (e.g. condensed/removed since
   * indexing) is silently skipped rather than fabricating a partial match.
   */
  async recallObservationsSemantic(threadId: string, query: string, opts?: { topK?: number; threshold?: number }): Promise<OmRecallMatch[]> {
    refuseUnknownNames('recallObservationsSemantic', opts, RECALL_OBSERVATIONS_NAMES);
    this.scoped(threadId);
    const q = query.trim();
    if (!q) return [];
    if (!this.om?.omVectors) return this.recallObservations(threadId, query); // v1 fallback (documented — no behavior change)
    const topK = opts?.topK ?? 5;
    const threshold = opts?.threshold ?? 0;
    const [qEmbedding] = await this.om.omVectors.embed([q]);
    const overfetch = Math.max(topK * 20, 100);
    const hits = await this.om.omVectors.store.query(qEmbedding!, overfetch, ...(this.omVectorNs ? [{ namespace: this.omVectorNs, [VECTOR_PARTITION]: this.omVectorNs }] : []));
    // An organization's memory over a store that is not the organization's view labels its vectors with
    // its namespace and asks for that namespace back — so a hit that reports none means the store does
    // not echo `namespace` (a structural custom store), not "another organization's". Filtering on it
    // would answer [] with the observations right there; the keyword match reads the organization's own
    // observations, so it answers instead, and the store is named once.
    if (this.omVectorNs !== undefined && hits.length > 0 && hits.every((h) => h.namespace === undefined)) {
      warnNamespaceNotReported(this.om.omVectors.store);
      return this.recallObservations(threadId, query);
    }
    const obsById = new Map((await this.observations(threadId)).map((o) => [o.id, o as Observation]));
    // The namespace check is the partition: a root memory's query is not narrowed (the port cannot ask
    // for "no namespace"), so an organization's vector for a thread of the same bare id, carrying the
    // same per-thread `obsId`, would rank here and answer with the root's unrelated observation. ADR-0001:
    // in the root scope, every organization's rows are hidden. A view strips the namespace it applied,
    // so an organization's own hits read `undefined` against its `undefined` label.
    const scoped = hits
      .filter((h) => h.namespace === this.omVectorNs && h.metadata?.threadId === threadId && h.score >= threshold)
      .sort((a, b) => b.score - a.score)
      .slice(0, topK);
    const out: OmRecallMatch[] = [];
    for (const h of scoped) {
      const o = obsById.get(h.metadata?.[OBSERVATION_VECTOR_KEY] as string);
      if (!o) continue;
      out.push({ ...o, range: o.fromSeq != null && o.toSeq != null && o.threadId ? { threadId: o.threadId, fromSeq: o.fromSeq, toSeq: o.toSeq } : undefined });
    }
    return out;
  }

  /**
   * Expand an observation's source range back into the raw messages it was distilled from (inclusive
   * `seq` bounds, ascending order). v1 cost note: the MemoryStore port has no per-thread seq-range read —
   * only a paginated full listing (`getMessages(threadId, {limit, cursor})`, see @gnldev/durable's
   * storage.ts) — so this filters the thread's FULL message list client-side: O(thread size), not
   * O(range size). Fine for the scoped v1; a real seq-range read on MemoryStore would be the natural
   * follow-up if this becomes a hot path on long threads.
   */
  async expandObservation(threadId: string, fromSeq: number, toSeq: number): Promise<unknown[]> {
    this.scoped(threadId);
    const all = await this.allMessages(threadId);
    return all.filter((m) => m.seq >= fromSeq && m.seq <= toSeq).map((m) => m.message);
  }

  // ── Track 2: schema working memory ──────────────────────────────────────────
  /**
   * Thread and person live in disjoint key namespaces (`workingMemoryScope`). The person's key used to
   * be `res:<id>` next to the bare thread id, so a thread named `res:u-ayse` read and wrote Ayse's.
   */
  protected wmKey(threadId: string, resourceId?: string): string {
    return this.wm?.scope === 'resource' && resourceId ? workingMemoryScope.resource(resourceId) : workingMemoryScope.thread(threadId);
  }
  protected async readWM(threadId: string, resourceId?: string): Promise<Record<string, unknown>> {
    const c = await this.conv('getWorkingMemory');
    const v = await c.memory.getWorkingMemory({ ...c.at, key: this.wmKey(threadId, resourceId) });
    return v && typeof v === 'object' ? (v as Record<string, unknown>) : {};
  }

  /**
   * P2-memory per-scopeId promise-chain mutex. `applyWorkingMemoryUpdate` does a
   * read-merge-write with `await`s in between — two CONCURRENT calls for the same scope (two live WM tool
   * calls racing in-process, e.g. parallel tool-calls in one step or two overlapping runs on one thread)
   * could interleave and lose one update (classic read-modify-write race). This map holds, per scopeId,
   * a promise chain: each call awaits the previous link before running its own critical section, so
   * concurrent updates to the SAME scope serialize; different scopeIds have independent chains and never
   * wait on each other. Each entry is GC'd once its chain drains (see the `.finally` below) — no unbounded
   * Map growth across the process lifetime.
   *
   * HONEST LIMIT: this is IN-PROCESS ONLY. It does nothing for two separate processes/instances updating
   * the same scope at the same time — that race is already partially mitigated by the durable WM tool path
   * (`createWorkingMemoryTool` marks the tool `idempotent: true` in working-memory.ts, so a *replayed*
   * update from the SAME run doesn't double-apply), but a true cross-process compare-and-swap on working
   * memory would need storage-level CAS support (MemoryStore has none today — `setWorkingMemory` is a
   * plain overwrite). Not silently claimed solved here; a real cross-process fix is future work.
   */
  private wmLocks = new Map<string, Promise<void>>();
  private withWmLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prior = this.wmLocks.get(key) ?? Promise.resolve();
    const run = prior.then(fn, fn); // run after prior settles, regardless of prior's own outcome
    const tail = run.then(() => undefined, () => undefined); // chain link must never reject (or the queue stalls)
    this.wmLocks.set(key, tail);
    tail.finally(() => {
      if (this.wmLocks.get(key) === tail) this.wmLocks.delete(key); // GC: only if nobody chained after us
    });
    return run;
  }

  async applyWorkingMemoryUpdate(threadId: string, patch: any, resourceId?: string): Promise<Record<string, unknown>> {
    this.scoped(threadId);
    const key = this.wmKey(threadId, resourceId);
    // The store's update is a merge retried on a lost race (P7), so two processes lose no update; the lock keeps one
    // process's own updates from spending those retries on each other.
    const scope = this.wm?.scope === 'resource' && resourceId ? { kind: 'subject' as const, id: resourceId } : { kind: 'thread' as const, id: threadId };
    return this.withWmLock(key, async () => {
      const c = await this.conv('applyWorkingMemoryUpdate');
      return (await c.memory.updateWorkingMemory({
        ...c.at, scope, merge: (cur) => deepMerge(cur && typeof cur === 'object' ? (cur as Record<string, unknown>) : {}, patch),
      })) as Record<string, unknown>;
    });
  }
  /** The THREAD's working memory — never a person's, whatever the thread is called. */
  async getWorkingMemory(threadId: string): Promise<string | undefined> {
    this.scoped(threadId);
    const c = await this.conv('getWorkingMemory');
    const data = await c.memory.getWorkingMemory({ ...c.at, key: workingMemoryScope.thread(threadId) });
    if (data === undefined || data === null) return undefined;
    return typeof data === 'string' ? data : JSON.stringify(data);
  }
  async setWorkingMemory(threadId: string, value: string): Promise<void> {
    this.scoped(threadId);
    const c = await this.conv('setWorkingMemory');
    await c.memory.setWorkingMemory({ ...c.at, key: workingMemoryScope.thread(threadId), data: value });
  }

  // ── Track 3: thread + resource management ─────────────────────────────────────
  // The thread's record is the store's `threads` row (design §3b.1): one record, one owner rule, the same rows a run's
  // admission, the erasure and the thread purge read and write.
  async getThreadResource(threadId: string): Promise<string | undefined> {
    this.scoped(threadId);
    const c = await this.conv('getThreadResource');
    return c.memory.getThreadResource({ ...c.at, threadId });
  }
  /**
   * A thread created by the developer, outside any run, through the store's thread record: its owner is decided as a
   * run's admission decides it — `resourceId` names the person whose thread it is, `''` names nobody. A thread that
   * already exists keeps its owner; the title and metadata given are written over it, as before.
   */
  async createThread(input: { id?: string; resourceId: string; title?: string; metadata?: Record<string, unknown> }): Promise<ThreadRecord> {
    refuseUnknownNames('createThread', input, CREATE_THREAD_NAMES);
    const id = this.scoped(input.id ?? genId('th'));
    const c = await this.conv('createThread');
    const caller = input.resourceId ? { kind: 'user' as const, id: input.resourceId } : { kind: 'unknown' as const };
    const out = await c.memory.createThread({
      ...c.at, threadId: id, caller, ...(input.title !== undefined ? { title: input.title } : {}), ...(input.metadata !== undefined ? { metadata: input.metadata } : {}),
    });
    if (out.created || (input.title === undefined && input.metadata === undefined)) return out.record as ThreadRecord;
    return this.updateThread(id, { ...(input.title !== undefined ? { title: input.title } : {}), ...(input.metadata !== undefined ? { metadata: input.metadata } : {}) });
  }
  async getThreadById(threadId: string): Promise<ThreadRecord | undefined> {
    this.scoped(threadId);
    const c = await this.conv('getThreadById');
    return c.memory.getThread({ ...c.at, threadId }) as Promise<ThreadRecord | undefined>;
  }
  /** Newest conversation first (createdAt DESC) — the thread-list contract Studio's sidebar renders as-is. */
  async listThreads(opts: { resourceId: string }): Promise<ThreadRecord[]> {
    // '' names nobody: it is not a user whose list would be the ownerless threads.
    if (!opts.resourceId) return [];
    const c = await this.conv('listThreads');
    return ((await c.memory.listThreads({ ...c.at, resourceId: opts.resourceId })) as ThreadRecord[])
      .sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id));
  }
  /** All threads (studio global) — same createdAt DESC contract as listThreads, independent of adapter order. */
  async listAllThreads(): Promise<ThreadRecord[]> {
    const c = await this.conv('listAllThreads');
    return ((await c.memory.listAllThreads({ ...c.at })) as ThreadRecord[])
      .sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id));
  }
  async updateThread(threadId: string, patch: { title?: string; metadata?: Record<string, unknown> }): Promise<ThreadRecord> {
    refuseUnknownNames('updateThread', patch, UPDATE_THREAD_NAMES);
    this.scoped(threadId);
    const c = await this.conv('updateThread');
    return c.memory.updateThread({
      ...c.at, threadId, ...(patch.title !== undefined ? { title: patch.title } : {}), ...(patch.metadata !== undefined ? { metadata: patch.metadata } : {}),
    }) as Promise<ThreadRecord>;
  }
  /**
   * Delete a thread WITH ITS RUNS, and everything else it owns — `purgeThread` in @gnldev/durable, the
   * one plan its model makes: the runs on the thread (their children, forks and rollovers on it too),
   * its journal state (observer summaries, idempotency window), its observation vectors, this store's
   * rows, and its owner record last. Until 0.11 it took this store's rows and nothing else: the runs —
   * prompts, tool arguments, a pending approval — and the observer's summaries stayed (measured, C+
   * step C). Refuses, deleting nothing, while a run on the thread is in flight (`ThreadRunsInFlightError`):
   * cancel it, or pass `allowInFlight: true` for a run whose worker is gone.
   */
  async deleteThread(threadId: string, opts: { allowInFlight?: boolean } = {}): Promise<void> {
    refuseUnknownNames('deleteThread', opts, DELETE_THREAD_NAMES);
    this.scoped(threadId);
    const ov = this.om?.omVectors;
    const ns = this.omVectorNs;
    // Its observation vectors, in the namespace this memory wrote them under (an organization's view
    // adds its own; a root store holding an organization's documents takes the namespace and its grant).
    if (ov && typeof ov.store.delete !== 'function') {
      throw new Error(
        `@gnldev/memory: deleteThread('${threadId}') was not done: observationalMemory.omVectors.store cannot delete, so the thread's ` +
          'observations — the model\'s summary of the conversation — would outlive it. Give the store a `delete` (every @gnldev/durable vector store has one).',
      );
    }
    const vectors = ov
      ? { delete: (where: Parameters<NonNullable<typeof ov.store.delete>>[0]) => ov.store.delete!({ ...where, ...(ns ? { namespace: ns, [VECTOR_PARTITION]: ns } : {}) }) }
      : undefined;
    // The legacy memory store's rows of the thread too, where a storage still has one (a thread written before the
    // upgrade carried it): the store's own rows go with the thread's purge.
    await purgeThread(toJournal(this.runs), threadId, {
      ...(this.storage.memory ? { memory: this.storage.memory } : {}),
      ...(vectors ? { vectors } : {}),
      ...(opts.allowInFlight ? { allowInFlight: true } : {}),
    });
  }
  /**
   * COPY a thread (messages, working memory, observations) into a new thread: the store's resumable copy (P12) — the
   * new thread's record names the source as its parent; a thread that names a person is copied only to that person.
   */
  async cloneThread(srcThreadId: string, opts: { newThreadId?: string; resourceId?: string } = {}): Promise<ThreadRecord> {
    refuseUnknownNames('cloneThread', opts, CLONE_THREAD_NAMES);
    this.scoped(srcThreadId);
    if (opts.newThreadId !== undefined) this.scoped(opts.newThreadId);
    const c = await this.conv('cloneThread');
    const out = await c.memory.cloneThread({
      ...c.at, srcThreadId, newThreadId: opts.newThreadId ?? genId('th'), ...(opts.resourceId !== undefined ? { resourceId: opts.resourceId } : {}),
    });
    return out.record as ThreadRecord;
  }
}
