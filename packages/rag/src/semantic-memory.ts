// SemanticMemory — the semantic-recall version of @gnldev/durable's Memory. Embeds past messages and
// stores them, with their embeddings, as the store's `messages` of its journal's store (0.18 kept one journal log per
// thread, `sem:<thread>:log`; the upgrade moves it), and a thread's working memory as the store's `working_memory` row of
// the thread (0.18: `mem:<thread>:working`); when a new turn (query) arrives, retrieves relevant OLD messages via
// vector search. Durable/replayable: the recall result falls into runDurable's input journaling (frozen on resume). A
// run on the same store writes this memory's turn itself (`STORE_KEPT`): the user's half by the write-ahead, the
// produced half in the completion's own transaction, each embedded before the transaction.
import { cosineSimilarity } from 'ai';
import { matchFilter, keptMessages, keptWorkingMemory, STORE_KEPT } from '@gnldev/durable';
import type { Memory, Journal, KeptMessages, KeptWorkingMemory, StoreKept } from '@gnldev/durable';
import type { Embed } from './vector-store.js';
import { refuseUnknownNames } from '@gnldev/options';
import { SEMANTIC_MEMORY_NAMES, SEMANTIC_GET_MESSAGES_NAMES } from './option-names.js';

export interface SemanticMemoryOptions {
  journal: Journal;
  embed: Embed;
  /** The most recent N messages always included (default 6). */
  recentN?: number;
  /** Number of relevant old messages recalled based on the query (default 3). */
  topK?: number;
}

/**
 * P1.5 the same recall knobs @gnldev/durable's `RecallOptions` exposes, wired
 * through SemanticMemory's local (journal-backed) cosine recall — `Memory.getMessages`'s `opts` is
 * structurally wider here than the base interface (bivariant method params), so this is call-compatible
 * with plain `{query}` callers.
 */
export interface SemanticGetMessagesOptions {
  query?: string;
  /** Minimum cosine similarity to be a candidate (default 0 — any positive score). */
  threshold?: number;
  /** Expand each hit with its before/after neighbors BY LOG POSITION; `n` is sugar for `{before:n,after:n}`. */
  messageRange?: number | { before: number; after: number };
  /** Metadata filter (same operator subset as `@gnldev/durable`'s `matchFilter`), applied BEFORE topK selection. */
  filter?: Record<string, unknown>;
}

interface LogEntry {
  message: any;
  text?: string;
  embedding?: number[];
  metadata?: Record<string, unknown>;
}

function normRange(r?: number | { before: number; after: number }): { before: number; after: number } {
  if (r == null) return { before: 0, after: 0 };
  return typeof r === 'number' ? { before: r, after: r } : r;
}

function messageText(m: any): string | undefined {
  if (typeof m?.content === 'string') return m.content || undefined;
  if (Array.isArray(m?.content)) {
    const t = m.content.filter((p: any) => typeof p?.text === 'string').map((p: any) => p.text).join(' ');
    return t || undefined;
  }
  return undefined;
}

const hasNorm = (v?: number[]): v is number[] => !!v && v.some((x) => x !== 0);

export class SemanticMemory implements Memory {
  readonly [STORE_KEPT]: StoreKept;
  private readonly messages: KeptMessages;
  private readonly working: KeptWorkingMemory;
  private journal: Journal;
  private embed: Embed;
  private recentN: number;
  private topK: number;

  constructor(opts: SemanticMemoryOptions) {
    refuseUnknownNames('SemanticMemory', opts, SEMANTIC_MEMORY_NAMES);
    this.journal = opts.journal;
    this.embed = opts.embed;
    this.recentN = opts.recentN ?? 6;
    this.topK = opts.topK ?? 3;
    this.messages = keptMessages(this.journal, 'SemanticMemory');
    this.working = keptWorkingMemory(this.journal, 'SemanticMemory');
    this[STORE_KEPT] = { journal: this.journal, rows: (messages) => this.rows(messages) };
  }

  /** The thread's messages in order, each with its text, embedding and metadata. */
  private async load(threadId: string): Promise<LogEntry[]> {
    return (await this.messages.read(threadId)).map((r) => ({
      message: r.content, ...(r.text !== undefined ? { text: r.text } : {}), ...(r.embedding !== undefined ? { embedding: r.embedding } : {}),
      ...(r.metadata !== undefined && r.metadata !== null ? { metadata: r.metadata as Record<string, unknown> } : {}),
    }));
  }

  /** The stored rows of `messages`: each embedded here, before any transaction (a remote embedder never holds the thread's lock). */
  private async rows(messages: readonly any[]) {
    const out = [];
    for (const message of messages) {
      const text = messageText(message);
      const embedding = text ? await this.embed(text) : undefined;
      const role = typeof message?.role === 'string' && message.role !== '' ? message.role : 'user';
      out.push({ role, content: message ?? null, ...(text !== undefined ? { text } : {}), ...(embedding !== undefined ? { embedding } : {}), ...(message?.metadata !== undefined && message?.metadata !== null ? { metadata: message.metadata } : {}) });
    }
    return out;
  }

  async getMessages(threadId: string, opts?: SemanticGetMessagesOptions): Promise<any[]> {
    refuseUnknownNames('getMessages', opts, SEMANTIC_GET_MESSAGES_NAMES);
    const log = await this.load(threadId);
    if (log.length <= this.recentN) return log.map((e) => e.message);
    const recentStart = log.length - this.recentN;
    const recent = log.slice(recentStart);

    if (!opts?.query) return recent.map((e) => e.message);
    const q = await this.embed(opts.query);
    if (!hasNorm(q)) return recent.map((e) => e.message);

    // P1.5 threshold + filter apply BEFORE topK slicing (a filtered-out /
    // below-threshold candidate must not consume a topK slot) — same order as MemoryStore.recall.
    const threshold = opts.threshold ?? 0;
    let scored = log
      .map((e, i) => ({ i, e, score: hasNorm(e.embedding) ? cosineSimilarity(q, e.embedding!) : -1 }))
      .filter((s) => s.i < recentStart) // candidates come from the OLDER portion only (unchanged from before P1.5)
      .filter((s) => s.score > 0 && s.score >= threshold);
    if (opts.filter) scored = scored.filter((s) => matchFilter(s.e.metadata, opts.filter!));
    scored.sort((a, b) => b.score - a.score);
    const hits = scored.slice(0, this.topK);

    // messageRange: expand each hit with its before/after neighbors BY LOG POSITION, dedup overlapping
    // windows, exclude anything already covered by `recent` (avoid duplicating a message twice).
    const range = normRange(opts.messageRange);
    const picked = new Map<number, LogEntry>();
    for (const h of hits) {
      const lo = Math.max(0, h.i - range.before);
      const hi = Math.min(log.length - 1, h.i + range.after);
      for (let idx = lo; idx <= hi && idx < recentStart; idx++) picked.set(idx, log[idx]!);
    }
    const recalled = [...picked.entries()].sort((a, b) => a[0] - b[0]).map(([, e]) => e.message);

    return [...recalled, ...recent.map((e) => e.message)];
  }

  /** Embeds first, then appends at the thread's end in one store transaction; `batchKey` names it (first wins). */
  async append(threadId: string, messages: any[], batchKey?: string): Promise<void> {
    await this.messages.append(threadId, await this.rows(messages), batchKey);
  }

  /** `Memory.retract`: the rows appended under `batchKey` (a deleted run's turn — see @gnldev/durable's erasure-fence.ts). */
  async retract(threadId: string, batchKey: string): Promise<void> {
    await this.messages.retract(threadId, batchKey);
  }

  // The thread's working memory is the store's row of the thread's scope (`keptWorkingMemory`, the same row BasicMemory
  // and AgentMemory keep). The thread id is checked there (`assertThreadId`), as `memKey` checked it: a reserved id such
  // as 'model' is refused, not written. Writing needs the thread `live` in the store (a run on it opened it).
  async getWorkingMemory(threadId: string): Promise<string | undefined> {
    return this.working.get(threadId);
  }
  async setWorkingMemory(threadId: string, value: string): Promise<void> {
    await this.working.set(threadId, value);
  }
}
