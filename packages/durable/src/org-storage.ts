/**
 * Organization scoping for the WHOLE `Storage` port (6.12 K24, K25): `withOrgStorage(storage, o)` is the store bound to
 * organization `o` — each handle the store's own, its rows written and read with `org_id = o` (B18). The `org:<id>:`
 * key-prefix wrapper is gone: a storage the store layer did not make is refused, never wrapped.
 */
import { orgStoreHandle } from './store-handles.js';

/** A linked store's vectors handle for organization `orgId`, marked as that organization's (`orgStorageScopeOf`). */
function orgVectorsHandle(storage: Storage, orgId: string): VectorStore | undefined {
  const h = orgStoreHandle(storage, 'vectors');
  if (h) Object.defineProperty(h, STORAGE_SCOPE, { value: orgId, enumerable: false });
  return h;
}

/**
 * A linked store's work handle for organization `orgId`, marked as that organization's (`orgStorageScopeOf`), as 0.18's
 * was: the queue's own refusals of an organization's work store (`enqueue`, `listAllJobs`) read the mark and name the
 * root storage, before any store call.
 */
function orgWorkHandle(storage: Storage, orgId: string): WorkStore | undefined {
  const h = orgStoreHandle(storage, 'work') as unknown as WorkStore | undefined;
  if (h) Object.defineProperty(h, STORAGE_SCOPE, { value: orgId, enumerable: false });
  return h;
}
import { orgCacheHandle } from './store-cache.js';
import { ORG_SCOPE, orgPrefix, orgScopeOf, withOrg } from './organization.js';
import { toJournal, orgVectorId, VECTOR_PARTITION, assertRootOutsideOrganizations } from './storage.js';
import { asReaderJournal, type Journal, type JournalReader } from './journal.js';
import { withBirth } from './run-identity.js';
import { MemoryNotSplittableError } from './errors.js';
import type { Memory } from './memory.js';
import type { CreateGnlConfig } from './registry.js';
import { refuseConfigNames } from './option-names.js';
import type { CapabilityMatrix, ListQuery, RunJournal, Storage, VectorDeleteWhere, VectorItem, VectorMatch, VectorQueryOptions, VectorStore, WorkStore } from './storage.js';
import { STORAGE_SCOPE, orgStorageScopeOf } from './contract/org-scope.js';
import { linkOrgStorage } from './bundled-store.js';
import { madeKindOf } from './store/link.js';
export { orgStorageScopeOf } from './contract/org-scope.js';


/**
 * One organization's view of an external vector store over the ROOT store (0.18's `withOrgStorage(storage, o).vectors`
 * of a hand-handed store; now `attachedVectorStore(withOrgStorage(storage, o), name)`): every write lands in the
 * organization's `org:<id>` namespace, every read and delete sees only it, and ids are the organization's own.
 */
export function orgScopedVectors(vectors: VectorStore, orgId: string): VectorStore {
  // The vector port is namespaced rather than key-prefixed, because `query` ranks: an id prefix could
  // only be applied after the store had already chosen its top K globally. See `VectorStore.query`.
  // The namespace is the prefix WITHOUT its trailing colon — `org:acme`.
  const ns = orgPrefix(orgId).slice(0, -1);
  // IDS ARE PER ORGANIZATION TOO: the store keys a document by id alone, so two organizations using the same id
  // replaced each other's document. Stored as `<ns>:<id>`, handed back as `<id>`.
  const own = (id: string) => orgVectorId(ns, id);
  const bare = (id: string) => (id.startsWith(`${ns}:`) ? id.slice(ns.length + 1) : id);
  const stripNs = (m: VectorMatch): VectorMatch => { const { namespace: _n, ...rest } = m; return { ...rest, id: bare(m.id) }; };
  const scoped: VectorStore = {
    // The caller's own `namespace` is overwritten, not merged: this wrapper is the organization boundary, and a
    // document that could choose its own namespace could choose another organization's. Each call carries the
    // organization's grant (`VECTOR_PARTITION`); documents enter only a store that keeps them from the root (ADR-0001).
    upsert: (items: VectorItem[]) => (assertRootOutsideOrganizations(vectors, `@gnldev/durable: organization '${orgId}''s vector store`), vectors).upsert(items.map((it) => ({ ...it, id: own(it.id), namespace: ns, [VECTOR_PARTITION]: ns }))),
    // `opts.namespace` is likewise ignored rather than honoured — the same reason, in the read direction.
    query: async (embedding: number[], topK: number, opts?: VectorQueryOptions) =>
      (await vectors.query(embedding, topK, { ...opts, namespace: ns, [VECTOR_PARTITION]: ns })).map(stripNs),
  };
  if (vectors.delete) scoped.delete = scopedVectorDelete(vectors, ns).delete;
  // Marked like the storage it belongs to, so `orgStorageScopeOf(vectors)` answers too (@gnldev/memory reads it).
  Object.defineProperty(scoped, STORAGE_SCOPE, { value: orgId, enumerable: false });
  return scoped;
}

/** Always inside the organization: the namespace is forced, and ids are this organization's. */
function scopedVectorDelete(vectors: Pick<VectorStore, 'delete'>, ns: string): Pick<VectorStore, 'delete'> {
  return { delete: (where: VectorDeleteWhere) => vectors.delete!({ ...where, namespace: ns, [VECTOR_PARTITION]: ns, ...(where.ids ? { ids: where.ids.map((id) => orgVectorId(ns, id)) } : {}) }) };
}

/**
 * The delete half of one organization's vector store, over the ROOT store: what `withOrgStorage` gives
 * `.vectors.delete`, for a caller that holds only the root store — `eraseSubject` with an `orgId`.
 * Without it the erasure named the owner and no namespace, and took the same id's documents in every
 * other organization.
 */
export function orgVectorDelete(vectors: Pick<VectorStore, 'delete'>, orgId: string): Pick<VectorStore, 'delete'> {
  return scopedVectorDelete(vectors, orgPrefix(orgId).slice(0, -1));
}

/**
 * Returns a `Storage` whose every port is confined to `orgId`.
 *
 * Refuses a storage that is already scoped, for the reason `withOrg` refuses a scoped journal: nesting
 * produces `org:acme:org:globex:<key>`, where the label says globex and the bytes sit inside acme —
 * so acme can read and delete them. Scope the unscoped root again instead.
 *
 * `init`, `close` and `compact` are NOT forwarded. They act on the whole store — creating tables,
 * closing the connection, vacuuming the file — and none of that is an organization's to do. An
 * organization calling `close()` on what it thinks is its own storage would take the process down for
 * every other one.
 */
export function withOrgStorage(storage: Storage, orgId: string): Storage {
  const already = orgStorageScopeOf(storage);
  if (already !== undefined) {
    throw new Error(
      `@gnldev/durable: this storage is already scoped to organization '${already}' — scoping it again ` +
      `as '${orgId}' is refused: an organization's view is made from the unscoped storage. Scope the unscoped storage instead.`,
    );
  }
  // Throws on an empty or `:`-bearing id — the single guard, shared with `withOrg`.
  orgPrefix(orgId);
  // B18 (6.12 K24): THE STORE BOUND TO THE ORGANIZATION, nothing else. A storage the store layer did not make (a
  // hand-made object, or one whose handles belong to another store) has no organization view: it is refused, never
  // wrapped by a key prefix, so no hand-made storage can read or write past an organization's rows.
  const memory = storage.memory ? orgStoreHandle(storage, 'memory') : undefined;
  const meta = orgStoreHandle(storage, 'meta');
  const vectors = storage.vectors ? orgVectorsHandle(storage, orgId) : undefined;
  const work = storage.work ? orgWorkHandle(storage, orgId) : undefined;
  const cache = storage.cache ? orgCacheHandle(storage) : undefined;
  if (madeKindOf(storage) === undefined || !meta || (storage.memory && !memory) || (storage.vectors && !vectors) || (storage.work && !work) || (storage.cache && !cache)) {
    throw new TypeError(
      `@gnldev/durable: withOrgStorage(storage, '${orgId}') was handed a storage the store did not make (a hand-made object, a wrapper, ` +
      'or one whose handles belong to another store), so it has no organization view and is refused. Pass a bundled store ' +
      '(InMemoryStorage, SqliteStorage, PostgresStorage, MysqlStorage, MongoStorage, LibsqlStorage) or a view made from one.',
    );
  }
  // The run handle: the organization's journal (`withOrg`, the store bound to the organization), with the two reader
  // members of the handle's own contract (a `Page` from `listRuns`).
  const bridged = withOrg(toJournal(storage.runs), orgId) as unknown as Record<string, unknown> & Required<Pick<JournalReader, 'readRun' | 'listRunsPaged'>>;
  const runs = withBirth({
    ...bridged,
    readRun: (runId: string) => bridged.readRun(runId),
    listRuns: (q?: ListQuery) => bridged.listRunsPaged(q as never),
  } as never) as unknown as RunJournal;
  const out: Storage = {
    name: storage.name,
    // Capabilities describe what the ENGINE can do, and scoping does not change that. Copied rather
    // than aliased so a caller mutating the returned matrix cannot reach the root storage's.
    capabilities: { ...storage.capabilities } as CapabilityMatrix,
    runs,
    meta,
    ...(memory ? { memory } : {}),
    ...(vectors ? { vectors } : {}),
    ...(work ? { work } : {}),
    ...(cache ? { cache } : {}),
    // A process's liveness is the process's, not the organization's: the root store's.
    ...(storage.processLiveness ? { processLiveness: () => storage.processLiveness!() } : {}),
  };
  // Enumerable for the same reason `withOrg`'s marker is: a scope you cannot see is a scope nobody
  // debugs. `Symbol.for` keys never appear in `Object.keys`, a spread, or `JSON.stringify`.
  Object.defineProperty(out, STORAGE_SCOPE, { value: orgId, enumerable: true, configurable: true });
  // THE STRUCTURAL LINK (B1; 2.3a THE HANDLES, PL69a): the view and its handles carry the port bound to `orgId`.
  linkOrgStorage(out, storage, orgId);
  return out;
}

/** Re-exported so a caller can ask the same question of either wrapper. */
export { ORG_SCOPE, orgScopeOf };

/**
 * A `createGnl` config confined to one organization, plus the reader over that organization's runs.
 *
 * The ONE way a door turns "this request belongs to org X" into storage: the REST API's per-org
 * registry and the chat/AG-UI routes all build their org instance here, so an org-bound turn lands
 * under the same `org:<id>:` keys whichever door it came through. A door that built its own — or none
 * — is how a chat user's history ended up in the root, invisible to REST and to their org's staff.
 *
 * A `memory` OBJECT is split here too (`memoryForOrganization`): rebuilt over the organization's view,
 * or refused with `MemoryNotSplittableError` — never passed through to be shared, never dropped.
 */
export function scopeConfigToOrg<C extends { storage?: Storage; journal?: unknown }>(
  config: C,
  orgId: string,
): { config: C; journal: Journal & JournalReader } {
  if (config.storage) {
    const storage = withOrgStorage(config.storage, orgId);
    const memory = memoryForOrganization(config, storage, orgId);
    if ('refused' in memory) throw loudRefusal(memory.refused);
    return {
      config: { ...config, storage, journal: undefined, ...(memory.split ? { memory: memory.split } : {}) },
      journal: toJournal(storage.runs) as Journal & JournalReader,
    };
  }
  const memory = memoryForOrganization(config, undefined, orgId);
  if ('refused' in memory) throw loudRefusal(memory.refused);
  const journal = withOrg(asReaderJournal(config.journal as object) as Journal, orgId) as Journal & JournalReader;
  return { config: { ...config, storage: undefined, journal }, journal };
}

/**
 * A refusal at REQUEST time: said in the server log, where the operator reads the fix (`memoryFactory`),
 * because the wire answer is generic (`requestRefusal`) — an end user cannot act on it. Returns the error
 * to throw. Construction-time refusals (`assertMemorySplitsByOrganization`) are not logged: the developer
 * who builds the door gets the error itself.
 */
function loudRefusal(err: MemoryNotSplittableError): MemoryNotSplittableError {
  console.error(`${err.name}: ${err.message}`);
  return err;
}

/**
 * The organization's own copy of a `memory` OBJECT, for a host that holds the object but no config
 * (@gnldev/studio): the same rule as `scopeConfigToOrg`, asked of the memory's own `storage` — the
 * storage it declares it was built over (`Memory.storage`). `undefined` when there is no object; throws
 * `MemoryNotSplittableError` (logged for the operator) when it cannot be split.
 */
export function splitMemoryForOrganization(memory: object | undefined | null | false, orgId: string): Memory | undefined {
  if (memory === undefined || memory === null || memory === false) return undefined;
  const root = (memory as Memory).storage;
  const split = memoryForOrganization({ ...(root ? { storage: root } : {}), memory }, root ? withOrgStorage(root, orgId) : undefined, orgId);
  if ('refused' in split) throw loudRefusal(split.refused);
  return split.split;
}

/**
 * Refuses, at a door's construction, a config whose conversation store `scopeConfigToOrg` would refuse
 * at the first organization's request — the same question, asked by the same function
 * (`memoryForOrganization`), so a door that KNOWS it serves organizations (@gnldev/server's `org`
 * option) refuses at boot with the very error every other door gives per request. Builds nothing that
 * lasts: the organization's view and its memory are made and dropped (the contract of
 * `Memory.forOrganization` is "build, do not open").
 */
export function assertMemorySplitsByOrganization(config: CreateGnlConfig): void {
  refuseConfigNames('assertMemorySplitsByOrganization', config);
  const refused = memoryRefusedUnderOrganizations(config);
  if (refused) throw refused;
}

/**
 * The refusal `scopeConfigToOrg` would throw for this config's `memory`, or `undefined` when it splits.
 * @internal — the protections banner reads it (protections.ts), so it cannot mark "on" a memory every
 * organization-bound request will refuse.
 */
export function memoryRefusedUnderOrganizations(config: { storage?: Storage; memory?: unknown }): MemoryNotSplittableError | undefined {
  const m = memoryForOrganization(config, config.storage ? withOrgStorage(config.storage, BOOT_CHECK_ORG) : undefined, BOOT_CHECK_ORG);
  return 'refused' in m ? m.refused : undefined;
}
/** The organization a construction-time check splits for. Never stored: its view is dropped unread. */
const BOOT_CHECK_ORG = 'construction-check';

/**
 * THE rule for a `memory` OBJECT under organizations — the only place that decides whether it can be
 * split, and how. Every door reaches it through `scopeConfigToOrg` (or `assertMemorySplitsByOrganization`
 * at construction), so REST, chat, AG-UI, A2A, channels and schedulers cannot read it two ways.
 *
 * - no object (`undefined`, `null`, `false`, or a `memoryFactory` — called by `createGnl` with the
 *   organization's storage): nothing to split, `split` is undefined and the config passes through;
 * - an object that can rebuild itself over the organization's view (`Memory.forOrganization`, which
 *   AgentMemory implements) and was built over the config's own `storage`: `split` is that rebuilt
 *   memory, so the organization's threads, recall and working memory live in its partition;
 * - anything else — a hand-written store, a memory over ANOTHER storage, a journal-only config — is
 *   answered with a `MemoryNotSplittableError` (returned, so the banner can read it; thrown by callers): served, it would either share one set of threads across
 *   organizations (keyed by a caller-chosen thread id) or be dropped without a word.
 *
 * Why a capability and not `instanceof AgentMemory`: durable cannot import @gnldev/memory, and the
 * question "can you be rebuilt over this storage?" is the memory's own to answer — a third-party memory
 * answers it the same way.
 */
function memoryForOrganization(
  config: { storage?: Storage; memory?: unknown },
  view: Storage | undefined,
  orgId: string,
): { split?: Memory } | { refused: MemoryNotSplittableError } {
  const memory = config.memory;
  if (memory === undefined || memory === null || memory === false) return {};
  const refuse = (why: string) => ({
    refused: new MemoryNotSplittableError(
      `@gnldev/durable: cannot give organization '${orgId}' its own conversation memory: the config's \`memory\` is ` +
        `an object that ${why}, so every organization would share one set of threads (or the memory would be ` +
        "silently off). Pass `memoryFactory` instead — it is called with each organization's storage — or `memory: false`.",
    ),
  });
  const rebuild = (memory as Memory).forOrganization;
  if (typeof rebuild !== 'function') return refuse('cannot be rebuilt over an organization\'s storage (it has no `forOrganization`)');
  if (!view || !config.storage) return refuse('needs a `storage` to split, and this config has only a `journal`');
  const split = rebuild.call(memory, view, config.storage);
  if (!split) return refuse('was built over a different storage than the config\'s `storage`');
  return { split };
}
