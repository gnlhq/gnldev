// THE KEPT HANDLE MEMBERS ON THE STORE (B18; design §9f item 2 THE HANDLES, D:7826-7879; §9g.3 (4b) THE KEPT
// `MemoryStore` PORT, D:8749-8765). A bundled store's `storage.memory` and `storage.meta`, and the developer counters
// of its `runs` (`incrBy`, `getCounters`), are served by the store's rows, in the organization the handle's own port
// names (the root handle `''`, `withOrgStorage(storage, o)`'s `o`), exactly as `storage.cache` is (store-cache.ts):
//   - `memory`: the `threads`, `messages`, `message_batches`, `working_memory` and `observations` rows (4b);
//   - `meta`: `ext_records` namespace `meta` (§7b, D:5151): `get`, `set`, `deletePrefix` (no `delete`, as today);
//   - the counters: `counters` with namespace `user` (`system.incrBy`/`getCounters`, D:8002-8009).
// So a developer's call on a handle and the engine's own reads reach the same rows, and an erasure or a purge that
// deletes the store's rows deletes what the handle wrote.
import { countRunsByStatusWithStore, countRunsWithStore, runChangesWithStore, runPageWithStore, withStoreEntries, withStoreStats } from './store-run-view.js';
import { storeClockOf } from './liveness.js';
import { orgPrefix } from './contract/organization.js';
import type { AdoptIntoOrgResult, CreatedRecord, LogRecord, ReadyEntry, WorkRecord, ListQuery, MemoryStore, MessageAppend, MessageRecord, MetaStore, Observation, Page, RecallOptions, ThreadRecord, VectorAllPartitionsOption, VectorDeleteWhere, VectorItem, VectorMatch, VectorPartitionOption, VectorQueryOptions, VectorStore } from './contract/storage.js';
import { decodeLogCursor, encodeLogCursor, planAppendMany, reportMany, VECTOR_ALL_PARTITIONS, VECTOR_PARTITION, assertSameVectorOwner, assertVectorDimension, ReservedVectorNameError, vectorDeletePlan, vectorDocumentOf, vectorMetadataMatches, vectorQueryScope, vectorWriteBatch } from './storage.js';
import { writeOrg } from './store/restriction.js';
import { VectorDimensionMismatch, VectorLabelConflictError } from './store/memory/errors.js';
import { STAFF, user } from './contract/identity.js';
import type { Journal } from './journal.js';
import { beginRunIn, type BeginRunCtx, type RunBirth, type RunLease } from './run-identity.js';
import { deserialize, serialize } from './serialize.js';
import { madeKindOf, portOfGiven } from './store/link.js';
import { memoryScopeOf, scopeOf, type StoreScope } from './store-scope.js';
import { orgView } from './store/views.js';
import type { MessageRead, ThreadRecordRead } from './store/memory/types.js';

// ── the counters ─────────────────────────────────────────────────────────────────────────────────────

/** `incrBy(key, fields)` of a bundled journal: one atomic add on the store's `counters` rows of the handle's organization. */
export async function storeIncrBy(given: object, key: string, fields: Record<string, number>): Promise<Record<string, number>> {
  const s = await scopeOf(given, 'incrBy');
  return s.store.system.incrBy({ via: s.at.via, key, fields });
}

/** `getCounters(key)` of a bundled journal: the store's `counters` rows of the key, `undefined` with none. */
export async function storeGetCounters(given: object, key: string): Promise<Record<string, number> | undefined> {
  const s = await scopeOf(given, 'getCounters');
  return s.store.system.getCounters({ via: s.at.via, key });
}

// ── the meta handle ──────────────────────────────────────────────────────────────────────────────────

const META = 'meta';

export class StoreMetaHandle implements MetaStore {
  private scope() { return scopeOf(this, 'storage.meta'); }

  async get(key: string): Promise<string | undefined> {
    const s = await this.scope();
    const r = await s.store.owners.getRecord<string>({ ...s.at, namespace: META, key });
    return r === undefined ? undefined : r.value;
  }

  async set(key: string, value: string): Promise<void> {
    const s = await this.scope();
    await s.store.owners.putRecord({ ...s.at, namespace: META, key, value });
  }

  /** Every record of the handle's organization whose key starts with `prefix` (an empty prefix deletes nothing, as the cache's). */
  async deletePrefix(prefix: string): Promise<number> {
    if (prefix === '') return 0;
    const s = await this.scope();
    let n = 0;
    for (const r of await s.store.owners.listRecords({ ...s.at, namespace: META, keyPrefix: prefix })) {
      if (await s.store.owners.deleteRecord({ ...s.at, namespace: META, key: r.key })) n++;
    }
    return n;
  }
}

// ── the memory handle (4b) ───────────────────────────────────────────────────────────────────────────

const threadOf = (r: ThreadRecordRead): ThreadRecord => ({ ...r });
const messageOf = (m: MessageRead & { score?: number }): MessageRecord => ({
  threadId: m.threadId, seq: m.seq, role: m.role, message: m.message, ts: m.ts,
  ...(m.text !== undefined ? { text: m.text } : {}),
  ...(m.embedding !== undefined ? { embedding: m.embedding } : {}),
  ...(m.metadata !== undefined ? { metadata: m.metadata } : {}),
  ...(m.score !== undefined ? { score: m.score } : {}),
});
// A row's own `seq` is kept (0.18's explicit positions): the same position with the same message again writes nothing,
// with another message it is refused naming the position (the store's `messages.append` with explicit positions).
// Without one, the store numbers the thread's messages. A row's `threadId` (the thread is the one the caller names)
// and `ts` (the store's clock) are not kept.
const inputOf = (rows: readonly MessageAppend[]) => rows.map((r) => ({
  role: r.role, content: r.message,
  ...(r.text !== undefined ? { text: r.text } : {}), ...(r.embedding !== undefined ? { embedding: r.embedding } : {}),
  ...(r.metadata !== undefined ? { metadata: r.metadata } : {}), ...(r.seq !== undefined ? { seq: r.seq } : {}),
}));

export class StoreMemoryHandle implements MemoryStore {
  private scope(): Promise<StoreScope> { return memoryScopeOf(this, 'storage.memory'); }

  /** "create, rename a thread" (§8): created with its person as owner (none: staff's), else its title and metadata replaced. */
  async upsertThread(rec: ThreadRecord): Promise<void> {
    const s = await this.scope();
    const made = await s.store.memory.createThread({ ...s.at, threadId: rec.id, caller: rec.resourceId ? user(rec.resourceId) : STAFF, ...(rec.title !== undefined ? { title: rec.title } : {}), ...(rec.metadata !== undefined ? { metadata: rec.metadata } : {}) });
    if (made.created) return;
    if ((made.record.resourceId || '') !== (rec.resourceId || '')) {
      throw new TypeError(`@gnldev/durable: storage.memory.upsertThread cannot move thread '${rec.id}' to another person: a thread's owner is fixed when it is created.`);
    }
    await s.store.memory.updateThread({ ...s.at, threadId: rec.id, title: rec.title ?? null, metadata: rec.metadata ?? null });
  }

  async getThread(id: string): Promise<ThreadRecord | undefined> {
    const s = await this.scope();
    const r = await s.store.memory.getThread({ ...s.at, threadId: id });
    return r === undefined ? undefined : threadOf(r);
  }

  async listThreads(q: { resourceId?: string } & ListQuery): Promise<Page<ThreadRecord>> {
    const s = await this.scope();
    const page = await s.store.memory.portListThreads({ ...s.at, ...(q?.resourceId !== undefined ? { resourceId: q.resourceId } : {}), ...(q?.cursor !== undefined ? { cursor: q.cursor } : {}), ...(q?.limit !== undefined ? { limit: q.limit } : {}) });
    return { items: page.items.map(threadOf), total: page.total, ...(page.nextCursor !== undefined ? { nextCursor: page.nextCursor } : {}) } as Page<ThreadRecord>;
  }

  /** "purge a thread" (§7): its messages, working memory, observations and its runs; a run in flight on it refuses. */
  async deleteThread(id: string, opts?: { allowInFlight?: boolean }): Promise<void> {
    const s = await this.scope();
    await s.store.memory.purgeThread({ ...s.at, threadId: id, ...(opts?.allowInFlight === true ? { allowInFlight: true } : {}) });
  }

  appendMessages = async (threadId: string, rows: MessageAppend[]): Promise<void> => {
    const s = await this.scope();
    if (rows.length === 0) return;
    await s.store.messages.append({ ...s.at, threadId, messages: inputOf(rows) });
  };

  appendMessagesOnce = async (threadId: string, rows: MessageAppend[], batchKey: string): Promise<boolean> => {
    const s = await this.scope();
    const r = await s.store.messages.append({ ...s.at, threadId, messages: inputOf(rows), batchKey });
    return r.outcome === 'stored';
  };

  async getMessages(threadId: string, q?: ListQuery): Promise<Page<MessageRecord>> {
    const s = await this.scope();
    const page = await s.store.memory.portGetMessages({ ...s.at, threadId, ...(q?.cursor !== undefined ? { cursor: q.cursor } : {}), ...(q?.limit !== undefined ? { limit: q.limit } : {}) });
    return { items: page.items.map(messageOf), total: page.total, ...(page.nextCursor !== undefined ? { nextCursor: page.nextCursor } : {}) } as Page<MessageRecord>;
  }

  async recall(threadId: string, queryEmbedding: number[], opts: RecallOptions): Promise<MessageRecord[]> {
    const s = await this.scope();
    return (await s.store.memory.portRecall({ ...s.at, threadId, embedding: queryEmbedding, opts })).map(messageOf);
  }

  async getWorkingMemory(scopeId: string): Promise<unknown> {
    const s = await this.scope();
    return s.store.memory.getWorkingMemory({ ...s.at, key: scopeId });
  }

  async setWorkingMemory(scopeId: string, data: unknown): Promise<void> {
    const s = await this.scope();
    await s.store.memory.setWorkingMemory({ ...s.at, key: scopeId, data });
  }

  async deleteWorkingMemory(scopeId: string): Promise<boolean> {
    const s = await this.scope();
    return s.store.memory.deleteWorkingMemory({ ...s.at, key: scopeId });
  }

  async getObservations(threadId: string): Promise<Observation[]> {
    const s = await this.scope();
    return (await s.store.memory.getObservations({ ...s.at, threadId })) as Observation[];
  }

  async putObservations(threadId: string, obs: Observation[]): Promise<void> {
    const s = await this.scope();
    await s.store.memory.putObservations({ ...s.at, threadId, observations: obs });
  }

  async deleteMessagesAfter(threadId: string, afterSeq: number): Promise<number> {
    const s = await this.scope();
    // An unknown thread deletes nothing (0), as the port's contract says; the store's own refusal is for its writers.
    return s.store.memory.truncateAfterSeq({ ...s.at, threadId, afterSeq }).catch((e: unknown) => {
      if ((e as { name?: unknown } | null)?.name === 'ThreadMissingError') return 0;
      throw e;
    });
  }

  async retractBatch(threadId: string, batchKey: string): Promise<number> {
    const s = await this.scope();
    return s.store.messages.retractBatch({ ...s.at, threadId, batchKey });
  }

  /**
   * An organization's partition (`org:<id>:`, what `withOrgStorage` names) through the root's handle: each of the
   * organization's threads, by the store's thread purge (as `deleteThread`: its messages, batches, working memory,
   * observations, its runs, its `threads` row last), counted. Refused before anything is deleted: every thread is checked
   * first, and one whose run is held, or in flight without `allowInFlight`, refuses the whole partition (as `deleteThread`
   * refuses). The organization's purge (`purgeOrganization`) deletes the rest of its rows on the store.
   */
  async deletePartition(partition: string, opts?: { allowInFlight?: boolean }): Promise<number> {
    const m = /^org:([^:]+):$/.exec(partition);
    if (!m) throw new TypeError(`@gnldev/durable: invalid memory partition '${partition}' — expected 'org:<id>:'`);
    const s = await memoryScopeOf(orgView(this, m[1]!), 'storage.memory.deletePartition');
    let n = 0;
    const allowInFlight = opts?.allowInFlight === true;
    const threads = await s.store.memory.listAllThreads({ ...s.at });
    // Refuse first, then delete (as `purgeThread`): no thread goes while another of the partition would refuse.
    for (const t of threads) await s.store.memory.refusePurgeThread({ ...s.at, threadId: t.id, ...(allowInFlight ? { allowInFlight } : {}) });
    for (const t of threads) {
      const gone = await s.store.memory.purgeThread({ ...s.at, threadId: t.id, ...(allowInFlight ? { allowInFlight } : {}) });
      n += gone.runs.length + Object.values(gone.rows).reduce((a, b) => a + b, 0);
    }
    return n;
  }
}

/**
 * The memory and meta handles of `withOrgStorage(storage, o)`: new store handles (linked with the organization's port
 * when the organization's storage is linked) when `storage` is a linked store whose handle is its own store's; else
 * undefined, and the caller keeps today's key-prefixed view (a hand-made storage).
 */
export function orgStoreHandle<K extends 'memory' | 'meta' | 'vectors' | 'work'>(storage: { readonly memory?: unknown; readonly meta?: unknown; readonly vectors?: unknown; readonly work?: unknown }, name: K): (K extends 'memory' ? StoreMemoryHandle : K extends 'meta' ? StoreMetaHandle : K extends 'vectors' ? StoreVectorHandle : StoreWorkHandle) | undefined {
  const h = storage[name];
  const Kind = name === 'memory' ? StoreMemoryHandle : name === 'meta' ? StoreMetaHandle : name === 'vectors' ? StoreVectorHandle : StoreWorkHandle;
  if (!(h instanceof Kind) || madeKindOf(storage) === undefined || madeKindOf(h) === undefined) return undefined;
  if (portOfGiven(storage, 'withOrgStorage').store !== portOfGiven(h, 'withOrgStorage').store) return undefined;
  return new Kind() as never;
}

// ── the vectors handle (§9g.3 (5) THE NAMESPACE RULE) ────────────────────────────────────────────────

const ORG_NS = /^org:([^:]+)$/;

/**
 * `storage.vectors` of a bundled store: today's `VectorStore` (R-3: its published shape unchanged) over the store's
 * `vectors` rows, in the organization the handle's port names. THE NAMESPACE RULE (D:8780-8796): a root call names a
 * namespace or none (none: every root row); an organization's handle (`withOrgStorage(storage, o).vectors`) writes its
 * rows with no namespace, reads every row of `o` and its matches carry no namespace; a root call that holds an
 * organization's grant (`[VECTOR_PARTITION]: 'org:<o>'`, the root store keeping an organization's documents) is bound
 * to `o`, its ids handed back as `org:<o>:<id>` and its matches carrying `namespace: 'org:<o>'`, as 0.18's rows did;
 * `[VECTOR_ALL_PARTITIONS]` reaches every organization (a code-only grant: a person's purge, the vector kit) from the
 * root scope alone: an organization's view that passes it is refused by the store (`StoreViewRefusedError`).
 */
export class StoreVectorHandle implements VectorStore {
  readonly rootOutsideOrganizations = true;

  /** The scope a call works in: the handle's own, or the organization its grant names. */
  private async target(namespace: string | undefined, grant: string | undefined): Promise<{ s: StoreScope; org?: string; bound: boolean }> {
    const own = writeOrg(portOfGiven(this, 'storage.vectors').restriction);
    const bound = own.kind === 'bound' && own.orgId !== '';
    const m = !bound && namespace !== undefined && namespace === grant ? ORG_NS.exec(namespace) : null;
    if (m) return { s: await memoryScopeOf(orgView(this, m[1]!), 'storage.vectors'), org: m[1]!, bound: true };
    return { s: await memoryScopeOf(this, 'storage.vectors'), bound };
  }

  /** The organization this handle is the view of; undefined: the root scope's. */
  private ownOrg(): string | undefined {
    const own = writeOrg(portOfGiven(this, 'storage.vectors').restriction);
    return own.kind === 'bound' && own.orgId !== '' ? own.orgId : undefined;
  }

  /**
   * An organization's view overwrites the caller's `namespace` (and a partition grant) with its own partition, as 0.18's
   * view did: the view's partition is the organization's own, so a call naming `org:globex` from acme's view stays in acme's space —
   * written, read and deleted there, never globex's. The root scope's call is returned as it was.
   */
  private inOwn<T extends object>(x: T): T {
    const org = this.ownOrg();
    const ids = 'id' in x || 'ids' in x;
    if (org === undefined || !('namespace' in x || VECTOR_PARTITION in x || ids)) return x;
    // An id is the organization's own, opaque, as 0.18's view kept it (`org:<o>:<id>` under its own partition): one
    // shaped `org:globex:<id>` names a document of this organization, never globex's. It is put under the view's own
    // partition for the naming rule and taken back off before the store (`ownId`).
    const own = (id: unknown) => (typeof id === 'string' && id !== '' ? `org:${org}:${id}` : id);
    const y = x as { id?: unknown; ids?: readonly unknown[] };
    return {
      ...x, namespace: `org:${org}`, [VECTOR_PARTITION]: `org:${org}`,
      ...('id' in x ? { id: own(y.id) } : {}), ...(y.ids !== undefined ? { ids: y.ids.map(own) } : {}),
    };
  }

  /** An id as the store keeps it: the partition the view (or a root grant's target) put it under, taken off. */
  private ownId(org: string | undefined): (id: string) => string {
    const p = org ?? this.ownOrg();
    return (id) => (p !== undefined && id.startsWith(`org:${p}:`) ? id.slice(`org:${p}:`.length) : id);
  }

  /** The naming rule's refusal, said as an organization's view's when this handle is one (not "the root scope's"). */
  private named<T>(fn: () => T): T {
    try {
      return fn();
    } catch (e) {
      const org = e instanceof ReservedVectorNameError && e.orgId === undefined ? this.ownOrg() : undefined;
      if (org !== undefined) throw new ReservedVectorNameError((e as ReservedVectorNameError).what, (e as ReservedVectorNameError).value, org);
      throw e;
    }
  }

  async upsert(items: VectorItem[]): Promise<void> {
    const batch = this.named(() => vectorWriteBatch(items.map((it) => this.inOwn(it))));
    if (!batch.length) return;
    // One target per batch: the items of one call share their partition (an organization's view writes them all).
    const first = batch[0] as VectorItem & VectorPartitionOption;
    const t = await this.target(first.namespace, first[VECTOR_PARTITION]);
    const strip = this.ownId(t.org);
    try {
      await t.s.store.memory.writeVectors({
        ...t.s.at,
        vectors: batch.map((it) => ({
          vectorId: strip(it.id), embedding: it.embedding, text: it.text, ...(it.metadata !== undefined ? { metadata: it.metadata } : {}),
          ...(!t.bound && it.namespace !== undefined ? { namespace: it.namespace } : {}),
          ...(it.owner !== undefined ? { subjectId: it.owner } : {}), ...(it.shared ? { shared: true } : {}),
          ...(vectorDocumentOf(it.metadata) !== undefined ? { doc: vectorDocumentOf(it.metadata)! } : {}),
        })),
      });
    } catch (e) {
      if (e instanceof VectorDimensionMismatch) assertVectorDimension(e.held, e.got, 'write');
      if (e instanceof VectorLabelConflictError) assertSameVectorOwner({ namespace: '\u0000another' }, batch[0]!);
      throw e;
    }
  }

  async query(embedding: number[], topK: number, opts?: VectorQueryOptions): Promise<VectorMatch[]> {
    opts = opts && this.inOwn(opts);
    const scope = this.named(() => vectorQueryScope(opts));
    if (scope.none) return [];
    const all = !scope.namespace && (opts as VectorAllPartitionsOption | undefined)?.[VECTOR_ALL_PARTITIONS] === true;
    const t = await this.target(scope.namespace, (opts as VectorPartitionOption | undefined)?.[VECTOR_PARTITION]);
    const filter = opts?.filter;
    assertVectorDimension(await t.s.store.memory.vectorLength({ ...t.s.at }), embedding.length, 'query');
    const hits = await t.s.store.memory.queryVectors({
      ...t.s.at, embedding, topK: Math.max(1, topK),
      ...(!t.bound && scope.namespace !== undefined ? { namespace: scope.namespace } : {}),
      ...(scope.visibleTo !== undefined ? { visibleTo: scope.visibleTo } : {}),
      ...(filter ? { match: (m: unknown) => vectorMetadataMatches(m as Record<string, unknown> | undefined, filter) } : {}),
      ...(all ? { allOrganizations: true } : {}),
    });
    return hits.slice(0, Math.max(0, topK)).map((h) => {
      const { orgId, namespace, ...rest } = h as typeof h & { orgId?: string };
      const org = t.org ?? (all && orgId ? orgId : undefined);
      if (org !== undefined) return { ...rest, id: `org:${org}:${h.id}`, namespace: `org:${org}` } as VectorMatch;
      return { ...rest, ...(!t.bound && namespace !== undefined ? { namespace } : {}) } as VectorMatch;
    });
  }

  async delete(where: VectorDeleteWhere): Promise<number> {
    where = this.inOwn(where);
    const w = this.named(() => vectorDeletePlan(where));
    if (!w) return 0;
    const all = (where as VectorAllPartitionsOption)[VECTOR_ALL_PARTITIONS] === true && w.namespace === undefined;
    const t = await this.target(w.namespace, (where as VectorPartitionOption)[VECTOR_PARTITION]);
    const strip = this.ownId(t.org);
    const filter = w.filter;
    // An organization's documents are its rows (`org_id`): its partition named alone is every row of it.
    const namespace = t.bound ? undefined : w.namespace;
    const any = w.ids !== undefined || w.owner !== undefined || namespace !== undefined || filter !== undefined;
    return t.s.store.memory.deleteVectorsWhere({
      ...t.s.at,
      ...(w.ids ? { ids: w.ids.map(strip) } : {}), ...(w.owner !== undefined ? { owner: w.owner } : {}),
      ...(namespace !== undefined ? { namespace } : {}),
      ...(filter ? { match: (m: unknown) => vectorMetadataMatches(m as Record<string, unknown> | undefined, filter) } : any ? {} : { match: () => true }),
      ...(all ? { allOrganizations: true } : {}),
    });
  }
}

// ── the work handle (design §9f item 2, D:7860-7871) ──────────────────────────────────────────────────

const workReady = new WeakMap<object, Promise<unknown>>();
/** The handle's scope, with the store's `queue` package (the work tables) created on its first use. */
async function workScopeOf(given: object, where: string): Promise<StoreScope> {
  const s = await scopeOf(given, where);
  let p = workReady.get(s.store);
  if (!p) {
    p = s.store.schema.ensurePackages(['queue']);
    workReady.set(s.store, p);
    p.catch(() => { if (workReady.get(s.store) === p) workReady.delete(s.store); });
  }
  await p;
  return s;
}

/**
 * `storage.work` of a bundled store: the members the design keeps (`append`, `list`, `read`, `appendReady`,
 * `appendMany`, `deferReady`, `dropReady`, `ackOnce`, `deleteIdPrefix`, `listNamespaces`), with 0.18's meaning, over
 * the store's `work_*` rows of the handle's organization (store/queue/work.ts). The key methods (`get`, `put`,
 * `putIfMatch`, `getMany`, `deletePrefix`) and `takeReady`/`heldReady` are gone (K34, PL74a).
 */
export class StoreWorkHandle {
  private scope() { return workScopeOf(this, 'storage.work'); }

  async append(ns: string, payload: unknown, id?: string): Promise<string> {
    const eid = id ?? `${ns}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
    const s = await this.scope();
    await s.store.queue.workAppend({ ...s.at, records: [{ ns, id: eid, payload: serialize(payload) }] });
    return eid;
  }

  async read<T = unknown>(ns: string, id: string): Promise<LogRecord<T> | undefined> {
    const s = await this.scope();
    const r = await s.store.queue.workRead({ ...s.at, ns, id });
    return r ? { id: r.id, payload: deserialize<T>(r.payload), ts: r.ts } : undefined;
  }

  async list<T = unknown>(ns: string, q?: ListQuery): Promise<Page<LogRecord<T>>> {
    const limit = q?.limit ?? 50;
    const s = await this.scope();
    const after = decodeLogCursor(q?.cursor);
    const rows = await s.store.queue.workList({ ...s.at, ns, ...(after ? { after } : {}), limit: limit + 1 });
    const more = rows.length > limit;
    if (more) rows.pop();
    const last = rows[rows.length - 1];
    return { items: rows.map((r) => ({ id: r.id, payload: deserialize<T>(r.payload), ts: r.ts })), nextCursor: more && last ? encodeLogCursor(last) : undefined };
  }

  async appendReady(ns: string, payload: unknown, id: string, e: ReadyEntry): Promise<CreatedRecord> {
    const s = await this.scope();
    const [existed] = await s.store.queue.workAppend({
      ...s.at, records: [{ ns, id, payload: serialize(payload) }],
      ready: { set: e.set, now: e.now, entries: [{ id, ns, kind: e.kind, notBefore: e.notBefore, ...(e.step !== undefined ? { step: e.step } : {}) }] },
    });
    return { id, existed: existed === true };
  }

  async appendMany(records: readonly WorkRecord[]): Promise<boolean[]> {
    const plan = planAppendMany(records);
    if (!plan.records.length) return [];
    const s = await this.scope();
    const existed = await s.store.queue.workAppend({
      ...s.at, records: plan.records.map((r) => ({ ns: r.ns, id: r.id, payload: serialize(r.payload) })),
      ...(plan.ready ? { ready: { set: plan.ready.set, now: plan.ready.now, entries: plan.entries } } : {}),
    });
    const there = new Set(plan.records.filter((_, n) => existed[n]).map((r) => `${r.ns}\u0000${r.id}`));
    return reportMany(records, (k) => there.has(k));
  }

  async deferReady(set: string, id: string, notBefore: number, hold?: string): Promise<void> {
    const s = await this.scope();
    await s.store.queue.workDeferReady({ ...s.at, set, id, notBefore, ...(hold !== undefined ? { hold } : {}) });
  }

  async dropReady(set: string, id: string): Promise<void> {
    const s = await this.scope();
    await s.store.queue.workDropReady({ ...s.at, set, id });
  }

  async ackOnce(key: string): Promise<boolean> {
    const s = await this.scope();
    return s.store.queue.workAckOnce({ ...s.at, key });
  }

  /** Every log record (and its ready entry) of the handle's organization whose id starts with `idPrefix`, literally. */
  async deleteIdPrefix(idPrefix: string): Promise<number> {
    const s = await this.scope();
    return s.store.queue.workDeleteIdPrefix({ ...s.at, prefix: idPrefix });
  }

  async listNamespaces(prefix: string, q?: ListQuery): Promise<Page<string>> {
    const limit = q?.limit ?? 50;
    const s = await this.scope();
    const names = await s.store.queue.workListNamespaces({ ...s.at, prefix, ...(q?.cursor !== undefined ? { after: q.cursor } : {}), limit: limit + 1 });
    const more = names.length > limit;
    if (more) names.pop();
    return { items: names, nextCursor: more ? names[names.length - 1] : undefined };
  }
}

/**
 * THE READY HOLD ON THE STORE (K8, PL74a): `takeReady` / `heldReady` are not members of the work handle; the queue
 * (and any taker) reaches them through `takeReadyHeld` / `reclaimReady` (ready-hold.ts), which take the handle.
 * @internal
 */
export async function workTakeReady(work: object, set: string, q: { now: number; holder: { hold: string; proc?: string; ttlMs: number }; skipKinds?: readonly string[] }): Promise<{ ns: string; id: string } | undefined> {
  const s = await workScopeOf(work, 'takeReadyHeld');
  return s.store.queue.workTakeReady({ ...s.at, set, now: q.now, holder: q.holder, ...(q.skipKinds?.length ? { skipKinds: q.skipKinds } : {}) });
}

/** @internal — the held entries of `set` on the handle's store (`reclaimReady`). */
export async function workHeldReady(work: object, set: string): Promise<Array<{ id: string; hold: string; proc?: string; at: number; ttlMs: number }>> {
  const s = await workScopeOf(work, 'reclaimReady');
  return s.store.queue.workHeldReady({ ...s.at, set });
}

// ── the runs handle (design §9f item 2: `RunJournal`'s kept members, K34) ───────────────────────────────

/**
 * `storage.runs` of a bundled store: the members the design keeps — the reads (`readRun`, `listRuns`, `readRunStats`,
 * `countRuns`, `countRunsByStatus`, `listRunsChangedSince`; A14's read operations), the developer's counters
 * (`incrBy`, `getCounters`) and the store's clock (`now`) — over the store, in the handle's organization. Its key
 * methods (`get`, `put`, `putIfAbsent`, `listKeys`, `putIfMatch`, `deletePrefix`, `applyBatch`) are gone (K34).
 * `beginRun` is the entry a package without this one starts a run through (`RunBirth`): on EVERY store, so a workflow
 * handed `storage.runs` enters its run as one handed `toJournal(storage)` does: a failed run started again reads `running`.
 */
export class StoreRunJournal implements RunBirth {
  readRun(runId: string) { return withStoreEntries(this, runId, []); }
  readRunStats(runId: string) { return withStoreStats(this, runId, { entries: 0, bytes: 0 }); }
  listRuns(q?: ListQuery & Record<string, unknown>) { return runPageWithStore(this, q as never); }
  countRuns(q?: { runIdPrefix?: string }) { return countRunsWithStore(this, q); }
  countRunsByStatus() { return countRunsByStatusWithStore(this); }
  listRunsChangedSince(cursor?: string, opts?: { limit?: number; since?: number; runIdPrefix?: string }) { return runChangesWithStore(this, cursor, opts); }
  incrBy(key: string, fields: Record<string, number>) { return storeIncrBy(this, key, fields); }
  getCounters(key: string) { return storeGetCounters(this, key); }
  async now(): Promise<number> { return (await storeClockOf(this)) ?? Date.now(); }
  beginRun(runId: string, ctx?: BeginRunCtx): Promise<RunLease> { return beginRunIn(this as unknown as Journal, runId, ctx); }
}

/**
 * `adoptIntoOrg` of a bundled store (§7e, A13's operation "adopt the root's rows into an organization", AD9): the store's
 * adoption alone, one transaction (`store.adoption.adoptRoot`); the id is checked first (`orgPrefix`).
 */
export async function adoptOnStore(storage: object, orgId: string, opts?: { dryRun?: boolean; allowUnregistered?: boolean; allowInFlight?: boolean }): Promise<AdoptIntoOrgResult> {
  orgPrefix(orgId); // refuses '' and a ':'-bearing id
  const s = await scopeOf(storage, 'adoptIntoOrg');
  const r = await s.store.adoption.adoptRoot({ via: s.at.via, orgId, dryRun: opts?.dryRun === true, ...(opts?.allowUnregistered === true ? { allowUnregistered: true } : {}), ...(opts?.allowInFlight === true ? { allowInFlight: true } : {}) });
  const extra = r as unknown as { skippedPlatformKeys?: string[]; resetPositions?: string[] };
  return { orgId, dryRun: opts?.dryRun === true, moved: { ...r.moved } as AdoptIntoOrgResult['moved'], alreadyScoped: r.alreadyScoped, skippedPlatformKeys: extra.skippedPlatformKeys ?? [], resetPositions: extra.resetPositions ?? [] };
}
