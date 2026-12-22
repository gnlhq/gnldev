// @gnldev/durable/storage — Greenfield persistence contracts.
// TYPED store ports + an explicit capability matrix + composite storage, instead of "a single generic journal".
// PRESERVED moat: RunJournal = append-only journal (replay/time-travel). Other concerns are connected to
// whichever store fits best (composite), as needed. Contracts (pagination/cursor, mandatory CAS) are baked in from day one.
//
// NOTE: this file contains ONLY the INTERFACE + pure helpers (NO storage implementation) → the @gnldev/durable
// core stays thin; concrete impls (in-memory/sqlite/postgres-storage) implement these ports.

import type { Journal, JournalEntry, RunSummary, JournalReader, RunStatus, JournalBatch } from './journal.js';
import { assertJournalGuarantees } from './journal.js';
import { linkJournalBridge } from './bundled-store.js';
import type { RunOrder } from './run-cursor.js';
import { VectorOwnerConflictError, AdoptionConflictError, VectorFilterError, VectorDimensionError } from './errors.js';
import { assertOwnerId, isWellFormed, OwnerIdError } from './owned-name.js';
import { ORG_KEY_PREFIX, isOrganizationKey, parseOrganizationKey } from './organization.js';
import { withBirth } from './run-identity.js';
import { MEMORY_PARTITION, VECTOR_PARTITION, VECTOR_ALL_PARTITIONS, isStorage, markWorkOf, portOf } from './contract/storage.js';
import type { RunJournal, MemoryPartitionOption, MessageAppend, VectorItem, VectorDeleteWhere, VectorPartitionOption, VectorAllPartitionsOption, VectorStore, WorkRecord, CreatedRecord, CapabilityMatrix, Storage, StoreName } from './contract/storage.js';
export { MEMORY_PARTITION, VECTOR_PARTITION, VECTOR_ALL_PARTITIONS, isStorage, markWorkOf, storageOfWork, CapabilityError, requireCapability, portOf, storageOf } from './contract/storage.js';
export type { Page, ListQuery, RunJournal, ThreadRecord, MessageRecord, Observation, RecallOptions, MemoryPartitionOption, MessageAppend, MemoryStore, VectorDoc, VectorItem, VectorMatch, VectorQueryOptions, VectorDeleteWhere, VectorPartitionOption, VectorAllPartitionsOption, VectorStore, ReadyEntry, ReadyHolder, ReadyTake, ReadyHeld, ReadyItem, CreatedRecord, WorkRecord, LogRecord, WorkStore, CacheStore, MetaStore, CapabilityLevel, CapabilityMatrix, Storage, AdoptIntoOrgResult, StoreName } from './contract/storage.js';

// ── 2) MemoryStore = derived/queryable conversation artifacts (NOT replay state) ──

/**
 * Whose thread a thread RECORD names: its `resourceId`, or nobody. A thread a run started with no
 * resource is indexed with `resourceId: ''` (the column is NOT NULL) so it is listed; '' names nobody,
 * exactly as no record does, so ownership reads the same as before the entry existed.
 * @internal — storage plumbing: reads a stored thread record.
 */
export function threadRecordOwner(rec: { resourceId?: string } | undefined): string | undefined {
  return rec?.resourceId || undefined;
}
export type MemoryPartition = { kind: 'root' } | { kind: 'org'; prefix: string };

/**
 * A root-scope caller named a thread in the organizations' reserved space. Thrown by a root-scope
 * `AgentMemory`, and answered `400 thread_id_reserved` on every door through `requestRefusal`
 * (errors.ts): such an id is an
 * organization's physical thread id, and a root caller that could use it would read that thread, or
 * write a thread INTO that organization's partition.
 */
export class ReservedThreadIdError extends Error {
  constructor(readonly threadId: string) {
    super(
      `@gnldev/durable: thread id '${threadId}' starts with '${ORG_KEY_PREFIX}', the space organizations' threads live in, ` +
        'and this memory is the root scope\'s, which cannot name them. Use a thread id that does not start with ' +
        `'${ORG_KEY_PREFIX}'; to work inside an organization, build the memory over withOrgStorage(storage, orgId). ` +
        'A thread 0.9 let the root create under that name was placed by the upgrade from 0.18 (`gnl upgrade`): kept at the root as \'legacy-<id>\', or the organization\'s when it wrote the owner record.',
    );
    this.name = 'ReservedThreadIdError';
  }
}
/** Refuses a thread id a root-scope caller may not name. See `ReservedThreadIdError`. */
export function assertRootThreadId(threadId: string): string {
  if (isOrganizationKey(threadId)) throw new ReservedThreadIdError(threadId);
  return threadId;
}

/**
 * P1.5 metadata filter matcher shared by in-memory/sqlite/postgres-storage's
 * `MemoryStore.recall` (previously three independent copies of a plain exact-equality matcher — unified
 * here so the operator set can't drift between adapters). ALL top-level fields in `filter` must match
 * (AND). A bare value is sugar for `$eq`: `{lang: 'tr'}` === `{lang: {$eq: 'tr'}}`.
 * Operators: $eq, $ne, $gt, $gte, $lt, $lte, $in, $nin (a common filter-operator subset — the two extra
 * operators some other implementations have beyond this, $contains/$exists, are deferred; not table-stakes per the P1.5 audit finding).
 */
export function matchFilter(meta: Record<string, unknown> | undefined, filter: Record<string, unknown>): boolean {
  if (!meta) return false;
  return Object.entries(filter).every(([field, spec]) => {
    const val = meta[field];
    if (spec !== null && typeof spec === 'object' && !Array.isArray(spec)) {
      return Object.entries(spec as Record<string, unknown>).every(([op, target]) => matchFilterOp(val, op, target));
    }
    return val === spec;
  });
}

function matchFilterOp(val: unknown, op: string, target: unknown): boolean {
  switch (op) {
    case '$eq': return val === target;
    case '$ne': return val !== target;
    case '$gt': return comparable(val, target) && (val as any) > (target as any);
    case '$gte': return comparable(val, target) && (val as any) >= (target as any);
    case '$lt': return comparable(val, target) && (val as any) < (target as any);
    case '$lte': return comparable(val, target) && (val as any) <= (target as any);
    case '$in': return Array.isArray(target) && target.includes(val);
    case '$nin': return Array.isArray(target) && !target.includes(val);
    default: return false; // unknown operator → fail closed (never silently treated as a pass-through match)
  }
}
// $gt/$gte/$lt/$lte only make sense between values of the SAME orderable type (number/string) — a type
// mismatch (e.g. comparing a string field against a number target) is a non-match, not a coerced compare.
function comparable(a: unknown, b: unknown): boolean {
  return (typeof a === 'number' || typeof a === 'string') && typeof a === typeof b;
}

/**
 * A batch either assigns every position or supplies every position — never both.
 *
 * Mixing them was measured losing rows INSIDE the all-or-nothing transaction: with `[{seq:2}, {}, {}]`
 * the store computed `next = MAX(seq)+1 = 2`, the explicit row also claimed 2, and one of them was
 * dropped — five rows expected, four stored. That is a partially persisted batch, which is exactly the
 * shape this whole design exists to make impossible. There is no legitimate caller for a mixed batch:
 * `AgentMemory.append` supplies none, `cloneThread` and transcript import supply all.
 *
 * Returns true when the store must assign positions.
 */
export function assertUniformSeq(threadId: string, rows: MessageAppend[]): boolean {
  const explicit = rows.reduce((n, r) => n + (r.seq === undefined ? 0 : 1), 0);
  if (explicit !== 0 && explicit !== rows.length) {
    throw new Error(`appendMessages(${threadId}): a batch must either supply 'seq' on every row or on `
      + `none — got ${explicit} of ${rows.length}. Mixing them makes the store assign a position a row `
      + `in the same batch already claims, and one of the two is lost.`);
  }
  return explicit === 0;
}

/**
 * The scope ids working memory is stored under, one namespace per scope, so no thread id can name a
 * person's working memory.
 *
 * Thread-scoped working memory used to live under the bare thread id and a person's under
 * `res:<resourceId>`. A caller who picked the thread id `res:u-ayse` (an anonymous caller, or any
 * thread-scoped agent on the same storage) read Ayse's working memory into its system prompt and could
 * write it through `updateWorkingMemory`. The two prefixes below cannot collide: every thread's key
 * begins `thread:`, every person's `resource:`.
 *
 * `MemoryStore.deleteThread` removes `workingMemoryScope.thread(id)`; a person's goes with
 * `eraseSubject`, through `deleteWorkingMemory(workingMemoryScope.resource(id))`.
 */
export const workingMemoryScope = {
  thread: (threadId: string): string => `thread:${threadId}`,
  resource: (resourceId: string): string => `resource:${resourceId}`,
} as const;

/**
 * Where 0.6.0 kept working memory: a person's under `res:<resourceId>`, a thread's under its bare id
 * (inside an organization both carry the `org:<id>:` prefix, which `withOrgStorage` adds). 0.7 no
 * longer reads these keys, so a record left there is a person's data nothing shows and nothing
 * erased — until `eraseSubject` and `MemoryStore.deleteThread` removed it too. The upgrade from 0.18
 * (`gnl upgrade`, step `legacy-working-memory`) moves it to the store's working memory of the same scope.
 *
 * `thread` answers `undefined` for an id whose bare key is ambiguous: one that begins with a working-
 * memory prefix (`thread:`, `resource:`, `res:`), after an organization prefix if there is one. In 0.6
 * the thread `res:u-ayse` and the person `u-ayse` shared one key, and the thread `resource:u-ayse`
 * would now name Ayse's 0.7 record; deleting such a thread must not delete a person's working memory.
 */
export const legacyWorkingMemoryScope = {
  thread: (threadId: string): string | undefined => {
    const bare = parseOrganizationKey(threadId)?.rest ?? threadId;
    return /^(thread|resource|res):/.test(bare) ? undefined : threadId;
  },
  resource: (resourceId: string): string => `res:${resourceId}`,
} as const;

/**
 * The metadata key that marks a vector as an observation of observational memory (@gnldev/memory
 * writes the observation's id under it). @gnldev/rag's document cleanup leaves such a record alone
 * when it sits at a document's raw id — one name, owned here, instead of a literal in each package.
 */
export const OBSERVATION_VECTOR_KEY = 'obsId';

/**
 * The metadata key that names the document a vector is a chunk of (@gnldev/rag's `chunkDocuments`
 * writes the document's id under it). Every store in this repository indexes it, so finding one
 * document's records costs a lookup, not a scan of the table: `ingestDocuments` lists a document after
 * each write, and a scan made re-indexing N documents cost N × the table (measured, SQLite, 8000 rows:
 * 99% of an ingest was that scan).
 */
export const VECTOR_DOCUMENT_KEY = '__gnlDoc';

/**
 * The document a record belongs to, as a store indexes it: the `VECTOR_DOCUMENT_KEY` value when it is
 * a string every store holds unchanged. Anything else is "no document" — such a record is never found
 * through the index, and a filter naming such a value is read by scanning (see `vectorFilterDocument`).
 */
export function vectorDocumentOf(metadata: Record<string, unknown> | undefined): string | undefined {
  const d = metadata?.[VECTOR_DOCUMENT_KEY];
  return typeof d === 'string' && isWellFormed(d) && !d.includes('\u0000') ? d : undefined;
}

/**
 * The document a metadata filter names, when the index can answer it: the filter's
 * `VECTOR_DOCUMENT_KEY` value, under the same rule as `vectorDocumentOf`. A store narrows to the
 * index's rows for it and still applies the whole filter (`vectorMetadataMatches`) to them, so the
 * index only ever removes rows the filter would remove.
 */
export function vectorFilterDocument(filter: Record<string, unknown> | undefined): string | undefined {
  return filter && Object.prototype.hasOwnProperty.call(filter, VECTOR_DOCUMENT_KEY) ? vectorDocumentOf(filter) : undefined;
}

/**
 * THE VECTOR FILTER RULE. A filter value is a scalar — a string, a number, a boolean or `null` — compared
 * by `===`, or `undefined`, which means "the record has no such key". An array, an object or a function
 * is refused (`VectorFilterError`): equality on a structured value is not one thing across stores
 * (measured: `{ tags: ['a'] }` matched by containment on pgvector and matched nothing on the other six),
 * so no store may answer it its own way. Asked by `vectorQueryScope` and `vectorDeletePlan`, which every
 * store runs on entry — the refusal comes before anything is read or removed, from one place.
 */
export function assertVectorFilter(filter: Record<string, unknown> | undefined): void {
  if (!filter) return;
  for (const [key, v] of Object.entries(filter)) {
    if (v === null || v === undefined || typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') continue;
    throw new VectorFilterError(
      `@gnldev/durable: vector filter key '${key}' holds ${Array.isArray(v) ? 'an array' : typeof v === 'object' ? 'an object' : `a ${typeof v}`}; a filter value is a string, ` +
        'number, boolean, null (each compared by ===) or undefined (the key is absent). Equality on a structured value is not ' +
        'defined across stores, so it is refused rather than answered differently by each. Filter on a scalar key instead ' +
        '(store one scalar per tag, e.g. `tag_a: true`).',
      { key },
    );
  }
}

/** The metadata narrowing of `filter` on a query or a delete: every key equals (`===`), as in @gnldev/rag. */
export function vectorMetadataMatches(metadata: Record<string, unknown> | undefined, filter: Record<string, unknown> | undefined): boolean {
  if (!filter) return true;
  const m = metadata ?? {};
  return Object.entries(filter).every(([k, v]) => m[k] === v);
}

/**
 * THE VECTOR RANKING RULE: most similar first, and equal scores by id (code-unit order), so a query
 * answers in one order on every store and a replay reads the same documents in the same places. topK is
 * cut after that order (`topK <= 0` is nothing). Every store that ranks in code ranks through it; a store
 * that ranks in SQL orders by its distance, then by `id` — the kit holds them to the same answer.
 */
export function compareVectorMatches(a: { id: string; score: number }, b: { id: string; score: number }): number {
  return b.score - a.score || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}
/** `matches` in the ranking order (`compareVectorMatches`), cut to `topK`. Sorts in place. */
export function rankVectorMatches<T extends { id: string; score: number }>(matches: T[], topK: number): T[] {
  return matches.sort(compareVectorMatches).slice(0, Math.max(0, topK));
}

/**
 * THE VECTOR LENGTH RULE. A store holds vectors of one length: a vector of another is refused where it
 * is written, and so is a query of another — `VectorDimensionError`, before anything is written or read.
 * Measured before: six of seven stores stored it, and every later query of the shelf then failed. The
 * batch's own consistency is checked by `vectorWriteBatch`; `stored` is the length of what the store
 * already holds (`undefined` when it holds nothing, so the first write sets it).
 */
export function assertVectorDimension(stored: number | undefined, got: number, what: 'write' | 'query'): void {
  if (stored === undefined || stored === got) return;
  throw new VectorDimensionError(
    `@gnldev/durable: a ${got}-dimension vector ${what === 'write' ? 'cannot be written to' : 'cannot query'} a vector store that holds ${stored}-dimension vectors. ` +
      (what === 'write' ? 'Nothing of the batch was written. ' : '') +
      'Embed with the model the store was filled with, or use another store (or table) for the other model.',
    { expected: stored, got },
  );
}

/*
 * THE VECTOR WRITE RULE. Every store — the three in this package and the three in @gnldev/rag — runs
 * the same functions below, and one contract test (vector-store-contract.test.ts) feeds them all the
 * same input. Each store used to carry its own copy of these checks, and the copies disagreed: one
 * batch naming the same id under two owners was the second owner's document in memory, the first
 * owner's in Postgres, and a refused half-written batch in SQLite.
 */

type VectorLabels = { id: string; namespace?: unknown; owner?: unknown; shared?: unknown };

/**
 * The batch a store may write, checked before anything is written, so a refused batch leaves no half:
 *
 * - `shared` is `true`, `false` or absent. The SQL stores read any truthy `shared` as shared and the
 *   others only `true`, so `shared: "false"` from a JSON form was a private document in one store and
 *   everyone's in the next.
 * - `owner` is an id an end user can carry — the one owner-id rule, `ownerIdProblem`.
 * - `namespace` is a non-empty string or absent. `''` is refused: the Postgres stores compare
 *   labels with `COALESCE(namespace, '')`, where it is the un-namespaced partition.
 * - `id`, `owner` and `namespace` hold no lone surrogate: Postgres stores one as U+FFFD, so two
 *   owners became one there and stayed two in memory.
 * - The same id twice in one batch is one document: under the same labels the last copy wins, under
 *   different ones the batch is refused (`VectorOwnerConflictError`) — the same takeover as a second
 *   upsert, only in one call.
 *
 * Returns the batch with repeated ids collapsed to their last copy. The stored documents are then
 * checked with `assertSameVectorOwner`, by the store that can read them.
 */
export function vectorWriteBatch<T extends VectorLabels>(items: readonly T[]): T[] {
  const byId = new Map<string, T>();
  let length: number | undefined;
  for (const it of items) {
    // One length per batch (the store's own length is its to check, `assertVectorDimension`), and a
    // vector is a non-empty list of finite numbers: a NaN in it scores NaN against every query.
    const e = (it as { embedding?: unknown }).embedding;
    if (e !== undefined) {
      if (!Array.isArray(e) || e.length === 0 || !e.every((x) => typeof x === 'number' && Number.isFinite(x))) {
        throw new TypeError(`@gnldev/durable: document '${String(it.id)}': 'embedding' must be a non-empty array of finite numbers`);
      }
      assertVectorDimension(length, e.length, 'write');
      length = e.length;
    }
    // A NUL is refused too: Postgres text cannot hold one, so the same id stored in memory or SQLite
    // failed there — half-way through a batch, after earlier documents' old chunks were deleted.
    if (typeof it.id !== 'string' || it.id === '' || !isWellFormed(it.id) || it.id.includes('\u0000')) {
      throw new TypeError(`@gnldev/durable: a document id must be a non-empty, well-formed string without NUL — got ${JSON.stringify(it.id)}`);
    }
    if (it.shared !== undefined && it.shared !== true && it.shared !== false) {
      throw new TypeError(`@gnldev/durable: document '${it.id}': 'shared' must be true, false or absent — got ${JSON.stringify(it.shared)}`);
    }
    if (it.owner !== undefined) {
      assertOwnerId(it.owner, `document '${it.id}': 'owner'`);
      if (!isWellFormed(it.owner)) throw new OwnerIdError('lone surrogate', `document '${it.id}': 'owner'`);
    }
    if (it.namespace !== undefined && (typeof it.namespace !== 'string' || it.namespace === '' || !isWellFormed(it.namespace))) {
      throw new TypeError(`@gnldev/durable: document '${it.id}': 'namespace' must be a non-empty, well-formed string or absent — got ${JSON.stringify(it.namespace)}`);
    }
    assertRootVectorNames({ namespace: it.namespace, ids: [it.id], [VECTOR_PARTITION]: (it as VectorPartitionOption)[VECTOR_PARTITION] });
    const before = byId.get(it.id);
    if (before) assertSameVectorOwner(before, it);
    byId.delete(it.id); // re-inserted, so the survivor sits where its last copy was
    byId.set(it.id, it);
  }
  return [...byId.values()];
}

/**
 * What an in-memory store keeps: a copy, as the SQL stores keep one — a caller changing its item
 * after the upsert (its text, its metadata, its `owner`) changes nothing stored.
 */
export function vectorItemCopy(it: VectorItem): VectorItem {
  // The grant (`VECTOR_PARTITION`) is the call's, not the document's: stored, it would come back on a
  // match the root could re-upsert as an organization's.
  const { [VECTOR_PARTITION]: _grant, ...doc } = it as VectorItem & VectorPartitionOption;
  return { ...doc, embedding: [...it.embedding], ...(it.metadata ? { metadata: structuredClone(it.metadata) } : {}) };
}

/**
 * An upsert updates a document; it does not move it to another owner, label or partition. The one
 * rule every store applies before writing over an existing id.
 * @internal — storage adapter plumbing.
 */
export function assertSameVectorOwner(
  existing: { namespace?: unknown; owner?: unknown; shared?: unknown } | undefined,
  incoming: VectorLabels,
): void {
  if (!existing) return;
  const same = (existing.namespace ?? undefined) === incoming.namespace
    && (existing.owner ?? undefined) === incoming.owner
    && !!existing.shared === !!incoming.shared;
  if (!same) {
    throw new VectorOwnerConflictError(
      `@gnldev/durable: document '${incoming.id}' already exists with a different owner or label — an upsert updates a ` +
        'document, it does not hand it to someone else. Use another id, or delete the document first.',
      { id: incoming.id },
    );
  }
}

/**
 * `visibleTo: SHARED_ONLY` narrows to the general shelf alone — what a caller whose identity was lost
 * (`unknown`, run-identity.ts) may read. It is the empty string: no document may be owned by ''
 * (vectorWriteBatch), so every store's existing `owner = visibleTo` test answers false for it.
 */
export const SHARED_ONLY = '';

/**
 * The narrowing a store applies to a query, as it should pass it on — `none` when nothing can match.
 * A `visibleTo` or `namespace` holding a lone surrogate names nobody (no document can carry one,
 * `vectorWriteBatch`), but Postgres would compare it as U+FFFD and answer with someone else's
 * documents; so it reads here as what it means in every store: the general shelf, or nothing.
 * @internal — storage adapter plumbing.
 */
export function vectorQueryScope(opts: ({ namespace?: string; visibleTo?: string; filter?: Record<string, unknown> } & VectorPartitionOption & VectorAllPartitionsOption) | undefined): { namespace?: string; visibleTo?: string; none: boolean; outsideOrganizations: boolean } {
  if (opts) assertRootVectorNames(opts);
  assertVectorFilter(opts?.filter); // the filter rule, on entry, for every store
  // No namespace is the ROOT's partition (ADR-0001), unless the caller holds the code-only grant.
  const out: { namespace?: string; visibleTo?: string; none: boolean; outsideOrganizations: boolean } = {
    none: false, outsideOrganizations: opts?.namespace === undefined && opts?.[VECTOR_ALL_PARTITIONS] !== true,
  };
  if (opts?.namespace !== undefined) {
    out.namespace = opts.namespace;
    if (!isWellFormed(opts.namespace)) out.none = true;
  }
  if (opts?.visibleTo !== undefined) out.visibleTo = isWellFormed(opts.visibleTo) ? opts.visibleTo : SHARED_ONLY;
  return out;
}

/**
 * The one reading of `VectorQueryOptions.visibleTo`, shared by every implementation that filters in code.
 * @internal — storage adapter plumbing.
 */
export function visibleToSubject(doc: { owner?: string; shared?: boolean }, visibleTo: string | undefined): boolean {
  return visibleTo === undefined || doc.shared === true || (doc.owner !== undefined && doc.owner === visibleTo);
}

/**
 * What a `delete` may touch, the same in every store — or `null` when it touches nothing. No condition
 * (`{}`, `{ ids: [] }`, `{ filter: {} }`) removes nothing: an empty filter matched EVERY document in
 * one store and was a SQL syntax error in another. A condition holding a lone surrogate names no
 * document either, where Postgres would compare it as U+FFFD: erasing user `u\uD800` must not delete
 * `u\uFFFD`'s documents.
 */
export function vectorDeletePlan(where: VectorDeleteWhere): VectorDeleteWhere | null {
  assertRootVectorNames(where);
  assertVectorFilter(where.filter); // the filter rule, before anything is removed, for every store
  const ids = where.ids?.filter((id) => typeof id === 'string' && isWellFormed(id));
  if (ids !== undefined && ids.length === 0) return null;
  if (where.owner !== undefined && !isWellFormed(where.owner)) return null;
  if (where.namespace !== undefined && !isWellFormed(where.namespace)) return null;
  // Outside every organization and inside one names no document. With another namespace the flag
  // already holds, so the plan drops it and the store sees a plain namespace.
  // No namespace is the ROOT's partition (ADR-0001): `outsideOrganizations` unless the caller holds
  // the code-only grant to reach every organization too (`VECTOR_ALL_PARTITIONS`).
  const outside = where.outsideOrganizations === true
    || (where.namespace === undefined && (where as VectorAllPartitionsOption)[VECTOR_ALL_PARTITIONS] !== true);
  if (outside && vectorInOrganization(where.namespace)) return null;
  const filter = where.filter !== undefined && Object.keys(where.filter).length > 0 ? where.filter : undefined;
  // `outsideOrganizations` narrows and never selects: `{ outsideOrganizations: true }` alone would be
  // every document of every organization-less person.
  if (ids === undefined && where.owner === undefined && where.namespace === undefined && filter === undefined) return null;
  return {
    ...(ids ? { ids } : {}),
    ...(where.owner !== undefined ? { owner: where.owner } : {}),
    ...(where.namespace !== undefined ? { namespace: where.namespace } : {}),
    ...(outside && where.namespace === undefined ? { outsideOrganizations: true } : {}),
    ...(filter ? { filter } : {}),
  };
}

/*
 * WHICH DOCUMENTS ARE AN ORGANIZATION'S. `withOrgStorage` writes acme's documents under the namespace
 * `org:acme` (`orgPrefix` without its colon), so a namespace that starts `org:` is an organization's —
 * the same reading `purgeResource` gives a run id. Written once for the stores that filter in code
 * (`vectorInOrganization`) and once for the stores that filter in SQL (the fragment below); the
 * contract test holds the six stores to one answer. The rule is `isOrganizationKey`'s (organization.ts).
 */

/** Is this an organization's namespace? No namespace is nobody's organization. */
export function vectorInOrganization(namespace: string | null | undefined): boolean {
  return typeof namespace === 'string' && isOrganizationKey(namespace);
}

/**
 * Refuses a vector store that has not declared `rootOutsideOrganizations`, before anything is touched.
 * Asked where organizations' documents would enter a store (an organization's write, `withOrgStorage`
 * or an organization's observational memory) and where the root deletes outside organizations
 * (erasure, ingest): a store that does not keep root calls outside organizations would show the root
 * an organization's documents, or delete another organization's person.
 */
export function assertRootOutsideOrganizations(vectors: Pick<VectorStore, 'rootOutsideOrganizations'>, who: string, orElse?: string): void {
  if (vectors.rootOutsideOrganizations === true) return;
  throw new Error(
    `${who}: the vector store does not declare rootOutsideOrganizations, so a root call without a namespace could reach ` +
      "organizations' documents. Nothing was written or deleted. Make its query and delete without a namespace skip " +
      '`org:` namespaces (run vectorQueryScope(opts) and vectorDeletePlan(where) and apply their `outsideOrganizations`), ' +
      'then add `readonly rootOutsideOrganizations = true`.' + (orElse ? ` ${orElse}` : ''),
  );
}

/**
 * A root-scope vector call named a namespace or an id in the organizations' reserved space (`org:`).
 * Such a namespace is an organization's partition (`withOrgStorage` writes acme's documents under
 * `org:acme`, ids `org:acme:<id>`), and a root caller that could name it would write, replace, read or
 * delete that organization's documents. Thrown by every bundled store, before anything is touched.
 */
export class ReservedVectorNameError extends Error {
  /** `orgId`: the call was organization `orgId`'s view, not the root scope's. */
  constructor(readonly what: 'namespace' | 'id', readonly value: string, readonly orgId?: string) {
    super(
      orgId === undefined
        ? `@gnldev/durable: vector ${what} '${value}' starts with '${ORG_KEY_PREFIX}', the space organizations' documents live in, ` +
          'and this call is the root scope\'s, which cannot name them. Use a namespace (or id) that does not start with ' +
          `'${ORG_KEY_PREFIX}'; to work inside an organization, use withOrgStorage(storage, orgId).vectors.`
        : `@gnldev/durable: vector ${what} '${value}' starts with '${ORG_KEY_PREFIX}', the space organizations' documents live in, ` +
          `and this call is organization '${orgId}''s view, which reaches its own documents alone and names none of that space. ` +
          `Use a namespace (or id) that does not start with '${ORG_KEY_PREFIX}'; the view's documents are already '${orgId}''s.`,
    );
    this.name = 'ReservedVectorNameError';
  }
}

/**
 * THE ROOT-SCOPE NAMING RULE for vectors — `assertRootThreadId`'s twin, on the reading
 * `isOrganizationKey` owns. A call carrying an organization's grant (`VECTOR_PARTITION`) may name that
 * partition and ids under it, nothing else in the reserved space; a call without one names none of it.
 * Run by `vectorWriteBatch` (each item), `vectorQueryScope` and `vectorDeletePlan`, so every store
 * that runs the vector write rule refuses the same calls.
 * @internal — storage adapter plumbing.
 */
export function assertRootVectorNames(call: { namespace?: unknown; ids?: readonly unknown[] } & VectorPartitionOption): void {
  const granted = call[VECTOR_PARTITION];
  const ns = call.namespace;
  if (typeof ns === 'string' && isOrganizationKey(ns) && ns !== granted) throw new ReservedVectorNameError('namespace', ns);
  for (const id of call.ids ?? []) {
    if (typeof id === 'string' && isOrganizationKey(id) && !(granted !== undefined && id.startsWith(`${granted}:`))) {
      throw new ReservedVectorNameError('id', id);
    }
  }
}

/**
 * `outsideOrganizations` for a `namespace` column, in SQLite and Postgres alike. `substring`, not `LIKE`:
 * SQLite's LIKE ignores ASCII case, so `ORG:x` would be an organization there and nowhere else. (Not
 * `substr` or `left`: pg-mem has neither.) `NULL` is spelled out because a comparison with it is never true.
 */
export const VECTOR_OUTSIDE_ORGANIZATIONS_SQL = `(namespace IS NULL OR substring(namespace, 1, ${ORG_KEY_PREFIX.length}) <> '${ORG_KEY_PREFIX}')`;

/**
 * Which stored documents a delete plan (`vectorDeletePlan`) takes: every given condition must hold.
 * The one reading for the stores that delete in code; the SQL stores spell the same conditions.
 */
export function vectorDeleteMatcher(
  w: VectorDeleteWhere,
): (doc: { id: string; namespace?: string; owner?: string; metadata?: Record<string, unknown> }) => boolean {
  const ids = w.ids ? new Set(w.ids) : undefined;
  return (doc) => (!ids || ids.has(doc.id))
    && (w.owner === undefined || doc.owner === w.owner)
    && (w.namespace === undefined || doc.namespace === w.namespace)
    && (w.outsideOrganizations !== true || !vectorInOrganization(doc.namespace))
    && vectorMetadataMatches(doc.metadata, w.filter);
}

/**
 * The id a document adopted into an organization gets: the id `withOrgStorage` stores it under, so the
 * organization's next upsert of the same id updates it instead of adding a second one. The SQL stores
 * spell the same thing as `ns || ':' || id`; the contract test holds them to it.
 */
export const orgVectorId = (ns: string, id: string): string => `${ns}:${id}`;

/**
 * An adoption would give a legacy (un-namespaced) document an id another document already has — the
 * organization wrote the same id itself before the upgrade. Refused before anything moves, in every
 * store: renaming it anyway gave the organization two documents under one id in memory, and a raw
 * UNIQUE violation in SQL. The operator decides which copy stays.
 */
export function vectorAdoptCollision(id: string): VectorOwnerConflictError {
  return new VectorOwnerConflictError(
    `@gnldev/durable: adoptIntoOrg would store the un-namespaced document '${id}' under an id that is already taken. ` +
      'Delete or rename one of the two copies, then adopt again. Nothing was moved.',
    { id },
  );
}

/**
 * THE RANK RULE of a ready set (`WorkStore.appendReady`), written here and nowhere else: a store reads
 * `floor` (the lowest rank ready now, `undefined` when none is) and `top` (its namespace's highest,
 * `undefined` when it has none) in its namespace's turn, and ranks the entry with this. A store that ranks
 * inside ONE statement — so the turn is that statement's, not a lock held across round trips — takes the
 * same rule in its engine's words: `readyRankSql` (Postgres, MySQL), `readyRankExpr` (MongoDB).
 */
export function readyRank(floor: number | undefined, top: number | undefined, step: number | undefined): number {
  return Math.max(floor ?? 0, (top ?? 0) + readyStep(step));
}
/**
 * The rank rule for a namespace's entries appended together (`WorkStore.appendMany`), in their order: the
 * first by `readyRank`, each next by `readyRank` over the one before — which already stands at or above
 * `floor`, so it is that one plus its own step. What `appendReady` one after another gives them.
 */
export function readyRanks(floor: number | undefined, top: number | undefined, steps: ReadonlyArray<number | undefined>): number[] {
  const out: number[] = [];
  for (const s of steps) out.push((top = readyRank(floor, top, s)));
  return out;
}
/** Each of `readyRanks`' ranks above the first one — what a store that ranks the first in its engine adds to it (MongoDB). */
export function readyRunOffsets(steps: ReadonlyArray<number | undefined>): number[] {
  const first = readyRanks(undefined, undefined, steps.slice(0, 1))[0] ?? 0;
  return readyRanks(undefined, undefined, steps).map((r) => r - first);
}
/** `appendReady`'s answer as a fact: `true`/`false`, or `undefined` when the store does not say ("may have existed"). */
export function oneExisted(r: string | CreatedRecord | void): boolean | undefined {
  return typeof r === 'object' && r !== null && typeof r.existed === 'boolean' ? r.existed : undefined;
}
/** `appendMany`'s answer per record: one `true`/`false` each, or `undefined` for each when the store does not say. */
export function manyExisted(r: void | readonly boolean[], records: readonly { ns: string; id: string }[]): Array<boolean | undefined> {
  return Array.isArray(r) && r.length === records.length && r.every((x) => typeof x === 'boolean') ? [...r] : records.map(() => undefined);
}
/**
 * The report of `appendMany` from what the write knew about each record `planAppendMany` kept: `existedOf`
 * answers for one of those (by its `(ns, id)` key). A repeat inside the call is `true`.
 */
export function reportMany(records: readonly WorkRecord[], existedOf: (key: string) => boolean): boolean[] {
  const seen = new Set<string>();
  return records.map((r) => {
    const key = `${r.ns}\u0000${r.id}`;
    if (seen.has(key)) return true;
    seen.add(key);
    return existedOf(key);
  });
}
/** `WorkStore.appendMany`'s records, read once for every store (`planAppendMany`). */
export interface AppendManyPlan {
  /** Each `(ns, id)` once, the first the call names. */
  records: WorkRecord[];
  /** The entries' set and `now` — one of each per call — or `undefined` when no record has an entry. */
  ready?: { set: string; now: number };
  /** The entries in call order, an id once (the first the call names). */
  entries: Array<{ ns: string; id: string; kind: string; notBefore: number; step: number }>;
  /** The namespaces the entries are in. */
  lanes: string[];
}
/**
 * What every store's `appendMany` writes, before it writes anything: a repeated record or entry counts once
 * (the first), and a call naming two sets or two times is refused — its entries are ranked in one turn, at
 * one `now`. Steps are checked (`readyStep`).
 */
export function planAppendMany(records: readonly WorkRecord[]): AppendManyPlan {
  if (!Array.isArray(records)) throw new TypeError('@gnldev/durable: appendMany takes an array of records');
  const seen = new Set<string>();
  const ids = new Set<string>();
  const lanes = new Set<string>();
  const plan: AppendManyPlan = { records: [], entries: [], lanes: [] };
  for (const r of records) {
    const key = `${r.ns}\u0000${r.id}`;
    if (!seen.has(key)) { seen.add(key); plan.records.push(r); }
    const e = r.entry;
    if (e === undefined) continue;
    plan.ready ??= { set: e.set, now: e.now };
    if (e.set !== plan.ready.set || e.now !== plan.ready.now) {
      throw new TypeError(`@gnldev/durable: appendMany ranks its entries in one set at one time — got set '${e.set}' at ${e.now} beside '${plan.ready.set}' at ${plan.ready.now}`);
    }
    const step = readyStep(e.step);
    if (ids.has(r.id)) continue;
    ids.add(r.id);
    lanes.add(r.ns);
    plan.entries.push({ ns: r.ns, id: r.id, kind: e.kind, notBefore: e.notBefore, step });
  }
  plan.lanes = [...lanes];
  return plan;
}
/**
 * The entries of `plan` to write, in call order, ranked (`readyRanks`) from the turn's inputs: `floor` of
 * the set, each namespace's `top`, and the ids that already have an entry (left as they are, and given no
 * rank). Each namespace is ranked in its own turn, so `floor` is the set's without the call's entries —
 * as if the call's namespaces were appended at once.
 */
export function rankAppendMany(plan: AppendManyPlan, floor: number | undefined, tops: ReadonlyMap<string, number | undefined>, has: ReadonlySet<string>) {
  const fresh = plan.entries.filter((x) => !has.has(x.id));
  const lanes = new Map<string, typeof fresh>();
  for (const x of fresh) { const l = lanes.get(x.ns); if (l) l.push(x); else lanes.set(x.ns, [x]); }
  const rank = new Map<string, number>();
  for (const [ns, lane] of lanes) readyRanks(floor, tops.get(ns), lane.map((x) => x.step)).forEach((r, i) => rank.set(lane[i]!.id, r));
  return fresh.map((x) => ({ ns: x.ns, id: x.id, kind: x.kind, notBefore: x.notBefore, rank: rank.get(x.id)! }));
}
/** `appendMany`'s rows in parts a SQL statement takes: at most 1 000 rows (6 000 of a statement's 65 535 parameters at 6 a row). */
export function manyRows<T>(xs: readonly T[]): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < xs.length; i += 1000) out.push(xs.slice(i, i + 1000));
  return out;
}
/** `($1, $2), ($3, $4), …`: `rows` groups of `width` numbered placeholders, each with its cast from `casts`. */
export function valuesSql(rows: number, width: number, casts: readonly string[] = []): string {
  return Array.from({ length: rows }, (_, i) => `(${Array.from({ length: width }, (_, k) => `$${i * width + k + 1}${casts[k] ?? ''}`).join(', ')})`).join(', ');
}
/** A ready entry's step, checked: a positive finite number (default 1). */
export function readyStep(step: number | undefined): number {
  const s = step ?? 1;
  if (!Number.isFinite(s) || s <= 0) throw new TypeError(`@gnldev/durable: a ready entry's step must be a positive number, got ${String(step)}`);
  return s;
}
/** `readyRank` as a SQL expression over three SQL expressions (`NULL` floor or top = `undefined`); the step checked by `readyStep`. */
export function readyRankSql(floor: string, top: string, step: string): string {
  return `GREATEST(COALESCE(${floor}, 0), COALESCE(${top}, 0) + ${step})`;
}
/** `readyRank` as a MongoDB aggregation expression (`null` floor or top = `undefined`); a double, as `rnk` holds (int arithmetic stays int). */
export function readyRankExpr(floor: unknown, top: unknown, step: number): Record<string, unknown> {
  return { $toDouble: { $max: [{ $ifNull: [floor, 0] }, { $add: [{ $ifNull: [top, 0] }, step] }] } };
}

/**
 * Where a record sits in its work log: `seq` is assigned by the store (see `WorkStore.list` for when)
 * and only grows within a namespace; `seq` 0 means "not numbered yet", and `list` hands out no such
 * record. `ts` and `id` only break ties the numbering never produces; the triple is unique because
 * `id` is.
 */
export interface LogPosition {
  seq: number;
  ts: number;
  id: string;
}

const LOG_CURSOR = /^w1:(\d+):(-?\d+):([\s\S]*)$/;

/**
 * How many unnumbered records one `WorkStore.list` numbers (SQL), at least. A backlog larger
 * than this — the first read of a log written entirely by 0.9 — is numbered over successive reads,
 * oldest first; a record not numbered yet is not listed yet, and cannot be passed over for it.
 */
export const NUMBER_BATCH = 1000;

/** The opaque `nextCursor` of `WorkStore.list`: the position of the last record handed out. */
export function encodeLogCursor(p: LogPosition): string {
  return `w1:${p.seq}:${p.ts}:${p.id}`;
}

/**
 * The position a `WorkStore.list` cursor names, or `undefined` for "from the head" — which is also
 * what a cursor this store never issued means (a 0.9 row offset such as `'300'`). Reading an offset
 * as a position would skip or repeat an arbitrary stretch of the log; restarting cannot skip.
 */
export function decodeLogCursor(cursor: string | undefined): LogPosition | undefined {
  const m = cursor ? LOG_CURSOR.exec(cursor) : null;
  return m ? { seq: Number(m[1]), ts: Number(m[2]), id: m[3]! } : undefined;
}

/**
 * THE ADOPTION RULE FOR A WORK-STORE KEY — one rule, applied by every store's `adoptIntoOrg`.
 *
 * A read position (a consumer's or the queue's cursor: a value this store issued as `nextCursor`, or
 * `''`, the events package's "from the head") is NEVER carried into the organization. The log it points
 * into moves with the adoption and is RENUMBERED after the organization's own records, so the root
 * position names the wrong record there: carried, it overwrote the organization's own cursor (in-memory,
 * Redis — measured: 10 of 10 pending organization jobs stranded behind it) or collided with it (SQLite,
 * Postgres — the whole adoption refused on a raw UNIQUE error). Not carried, the organization keeps its
 * own position, and every moved record lands after it; with none, its consumers read from the head and
 * skip finished records by their markers — one re-scan, nothing runs twice.
 *
 * Any OTHER root key the organization already holds refuses the adoption before anything moves: that
 * is somebody's data, and neither copy may silently win.
 */
export function workKeyAdoption(rootValue: unknown, orgHasKey: boolean): 'move' | 'reset-position' | 'collision' {
  if (typeof rootValue === 'string' && (rootValue === '' || decodeLogCursor(rootValue) !== undefined)) return 'reset-position';
  return orgHasKey ? 'collision' : 'move';
}

/** The refusal for a work-store key both the root and the organization hold — see `workKeyAdoption`. */
export function workKeyAdoptCollision(orgKey: string): AdoptionConflictError {
  return new AdoptionConflictError(
    `@gnldev/durable: adoptIntoOrg would move a work-store key onto '${orgKey}', which the organization already holds. `
      + 'Delete one of the two (they are not a read position, so neither can be dropped for you), then adopt again. Nothing was moved.',
    { orgId: parseOrganizationKey(orgKey)?.orgId ?? '', keys: [orgKey], count: 1 },
  );
}

/** Orders two log positions: sequence, then producer time, then id (the order unnumbered records are numbered in). */
export function compareLogPosition(a: LogPosition, b: LogPosition): number {
  return a.seq - b.seq || a.ts - b.ts || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

/** The store behind a `toJournal` bridge (not enumerable: it is the bridge's identity, never copied onto a wrapper). */
export const JOURNAL_SOURCE = Symbol.for('@gnldev/durable.journalSource');

export function toJournal(source: RunJournal | Storage): Journal & JournalReader {
  const runs: RunJournal = portOf(source, 'runs', 'toJournal');
  // A store is handed in here: one without a guarantee is refused, naming it (journal.ts JOURNAL_GUARANTEES).
  assertJournalGuarantees(runs, 'toJournal (storage.runs)');
  // K34: what it returns can no longer be read or written by key; the counters, the clock and the reads stay.
  const j: Journal & JournalReader = {
    incrBy: (k, f) => runs.incrBy(k, f),
    getCounters: (k) => runs.getCounters(k),
    now: () => runs.now(),
    readRun: (runId) => runs.readRun(runId),
    listRuns: async () => (await runs.listRuns({ limit: 1_000_000_000 })).items,
    // P0.3: RunJournal.listRuns is MANDATORY (unlike the optional methods forwarded in the loop below)
    // → this bridge is unconditional. Delegates straight through — every RunJournal (in-memory/sqlite/
    // postgres) already implements the filter+pagination contract itself (see each adapter's
    // listRuns), so there's nothing extra to do here beyond exposing it under the paged capability name.
    listRunsPaged: (q) => runs.listRuns(q),
  };
  // The accelerators (journal.ts: optional) a store offers are forwarded when it has them; the
  // guarantees are bridged above, unconditionally. Dropping one here once made studio's organization
  // deletion, retention and the CAS paths fall back silently.
  const anyJ = j as unknown as Record<string, unknown>;
  const anyRuns = runs as unknown as Record<string, unknown>;
  // P1.6b: applyBatch/getMany/countRunsByStatus forwarded the SAME way — SqliteRunJournal/PgRunJournal
  // expose them as EXTRA (non-RunJournal-interface) methods; without this they'd be
  // silently dropped here exactly like the other optional methods were before the bug fix above.
  for (const m of ['readRunStats', 'countRunsByStatus', 'countRuns', 'listRunsChangedSince', 'processLiveness']) {
    if (typeof anyRuns[m] === 'function') anyJ[m] = (...args: unknown[]) => (anyRuns[m] as (...a: unknown[]) => unknown).call(runs, ...args);
  }
  // The port's markers (an organization view's `ORG_SCOPE` and `ORG_PARENT`) go along too. This bridge
  // built a fresh object and dropped them, so a door's `{ storage }` org view read as the root: the
  // provider-facing idempotency key lost its `org:<id>:` part (two organizations charging one order id
  // handed the provider the same key) and an organization purge's fence was never consulted.
  for (const s of Object.getOwnPropertySymbols(runs)) {
    const d = Object.getOwnPropertyDescriptor(runs, s);
    if (d?.enumerable) Object.defineProperty(j, s, d);
  }
  // Which store this journal is: a bridge is made per call, so its identity says nothing (executors.ts).
  Object.defineProperty(j, JOURNAL_SOURCE, { value: (runs as unknown as Record<symbol, unknown>)[JOURNAL_SOURCE] ?? runs, enumerable: false });
  // THE STRUCTURAL LINK (B1; 2.3a THE HANDLES): a made object of its own with its source's port (when it has one).
  linkJournalBridge(j, source);
  return withBirth(j);
}

