// AN EXTERNAL VECTOR STORE ATTACHED TO A STORAGE (B18). A `@gnldev/rag` store (Qdrant, Chroma, Weaviate, a search
// index, pgvector) holds a person's and an organization's documents outside the store's tables. 0.18 erased it when it
// was the storage's `vectors`; a bundled storage's `vectors` is now its own handle, so such a store is ATTACHED once at
// setup (`attachVectorStore(storage, qdrant)`), and from then on every `eraseSubject` and `purgeOrganization` on that
// storage reaches it: a person's documents by owner label (in her organization's namespace when one is named, else
// outside every organization), an organization's whole `org:<id>` namespace. The store's own tables stay authoritative
// for everything else: attaching changes no read, write or listing, only what an erasure reaches.
//
// THE KEY is the storage's store (its port's `store`), so the storage, its handles and every view made from them find
// the same attachments; an attachment lives as long as that store object does, in this process.
//
// EVERY PROCESS: attaching is in-process, so the store also RECORDS the attached store's name (a `store_facts` row,
// `attached_vector_store:<name>`). An erasure in a process where a recorded store is not attached fails before deleting
// anything (`VectorStoreErasureError`, `notAttached`), instead of erasing a person everywhere but there. A store given
// up on purpose is detached explicitly (`detachVectorStore`), which removes the record.
import { refuseUnknownNames } from '@gnldev/options';
import { portIfAny } from './bundled-store.js';
import { madeKindOf } from './store/link.js';
import { assertRootOutsideOrganizations, type VectorStore } from './storage.js';
import { ATTACH_VECTOR_STORE_NAMES } from './option-names.js';
import { orgScopedVectors, orgVectorDelete } from './org-storage.js';
import type { SubjectEraser } from './erase.js';

/** One store attached to a storage, under the name erasure reports use for it (`byEraser`, `VectorStoreErasureError`). */
export interface AttachedVectorStore {
  readonly name: string;
  readonly store: Pick<VectorStore, 'delete' | 'rootOutsideOrganizations'>;
}

export interface AttachVectorStoreOptions {
  /** The name erasure reports give the store (`byEraser`, `VectorStoreErasureError.store`). Default: its class name. */
  name?: string;
}

const attached = new WeakMap<object, AttachedVectorStore[]>();

/**
 * An erasure could not reach an attached vector store (unreachable, an error of its own): the erasure FAILED, named
 * here, instead of reporting a person or an organization erased while their documents stayed there. What went before it
 * stays erased; nothing after it ran and no receipt was written. Call the same erasure again once the store answers: it
 * finds the person `erasing` (the organization `purging`) and finishes.
 */
export class VectorStoreErasureError extends Error {
  override readonly name = 'VectorStoreErasureError';
  constructor(
    /** The attached store's name (`attachVectorStore`'s `name`). */
    readonly store: string,
    /** Whose documents it was erasing. */
    readonly of: { readonly subjectId: string; readonly orgId?: string } | { readonly orgId: string },
    cause: unknown,
    /**
     * `true`: the store is RECORDED as attached to this storage (in another process, or earlier) but is not attached in
     * this one, and the erasure was refused before deleting anything.
     */
    readonly notAttached: boolean = false,
  ) {
    const whose = 'subjectId' in of
      ? `person '${of.subjectId}'${of.orgId !== undefined ? ` of organization '${of.orgId}'` : ''}`
      : `organization '${of.orgId}'`;
    super(
      notAttached
        ? `@gnldev/durable: the erasure of ${whose} was refused before deleting anything: the vector store '${store}' is ` +
          'recorded as attached to this storage but is not attached in this process, so their documents there would stay. ' +
          `Call attachVectorStore(storage, <store>, { name: '${store}' }) at setup in this process ` +
          `(or detachVectorStore(storage, '${store}') if the store is given up on purpose).`
        : `@gnldev/durable: the erasure of ${whose} did not finish: the attached vector store '${store}' could not erase their ` +
          `documents (${cause instanceof Error ? cause.message : String(cause)}). What was erased before it stays erased; no ` +
          'receipt was written. Call the same erasure again once the store answers: it finishes from where it stopped.',
      { cause },
    );
  }
}

const nameOf = (store: object): string => {
  const c = (store as { constructor?: { name?: unknown } }).constructor?.name;
  return typeof c === 'string' && c !== '' && c !== 'Object' ? c : 'vectors';
};

/** The `store_facts` key prefix of an attached store's record (`attached_vector_store:<name>`). */
const RECORD_PREFIX = 'attached_vector_store:';

/**
 * Attaches an external vector store to a bundled storage, once at setup, in every process that erases: every
 * `eraseSubject(storage, …)` and `purgeOrganization(storage, …)` from then on erases the person's documents there by
 * owner and the organization's `org:<id>` namespace, and fails with `VectorStoreErasureError` when it cannot. The store
 * records the name (await the returned promise), so an erasure in a process that did not attach it fails before
 * deleting anything; `detachVectorStore` removes the record. Attaching the same store again is a no-op. Refused at once
 * (a `TypeError`, thrown before the promise): a storage the store layer did not make, an organization's view (attach to
 * the root storage: an organization's erasure reaches only its own namespace), the storage's own `vectors` (already
 * erased), a store that cannot `delete` or does not declare `rootOutsideOrganizations`, and a second store under a
 * name already taken.
 */
export function attachVectorStore(storage: object, store: Pick<VectorStore, 'delete' | 'rootOutsideOrganizations'>, opts: AttachVectorStoreOptions = {}): Promise<void> {
  refuseUnknownNames('attachVectorStore', opts, ATTACH_VECTOR_STORE_NAMES);
  const kind = madeKindOf(storage)?.kind;
  if (kind === 'org-storage') {
    throw new TypeError('@gnldev/durable: attachVectorStore was given an organization\'s storage. Attach the store to the root storage: an organization\'s erasure reaches only its own `org:<id>` namespace there.');
  }
  const port = kind === 'store' ? portIfAny(storage) : undefined;
  if (!port) {
    throw new TypeError('@gnldev/durable: attachVectorStore takes a bundled storage (SqliteStorage, PostgresStorage, MysqlStorage, MongoStorage, LibsqlStorage, InMemoryStorage), the one eraseSubject and purgeOrganization are handed.');
  }
  if (typeof store !== 'object' || store === null || typeof store.delete !== 'function') {
    throw new TypeError("@gnldev/durable: attachVectorStore was given a vector store that cannot delete, so a person's documents there could not be erased");
  }
  if (madeKindOf(store) !== undefined) {
    throw new TypeError("@gnldev/durable: attachVectorStore was given a storage's own vector store; the store erases its own documents. Attach a store outside the storage (a @gnldev/rag store).");
  }
  assertRootOutsideOrganizations(store, '@gnldev/durable: attachVectorStore');
  const name = opts.name ?? nameOf(store);
  if (typeof name !== 'string' || name === '') throw new TypeError('@gnldev/durable: attachVectorStore\'s `name` must be a non-empty string');
  const list = attached.get(port.store) ?? [];
  const same = list.find((a) => a.store === store);
  if (same === undefined && list.some((a) => a.name === name)) {
    throw new TypeError(`@gnldev/durable: attachVectorStore: a vector store named '${name}' is already attached to this storage; give this one another \`name\`.`);
  }
  if (same === undefined) attached.set(port.store, [...list, { name, store }]);
  // The record every process's erasure reads (first-wins: a name recorded already stays as it is).
  return port.store.schema.insertFactFirstWins(`${RECORD_PREFIX}${same?.name ?? name}`, { value: same?.name ?? name }).then(() => undefined);
}

/**
 * Detaches the vector store attached under `name`, on purpose: this process stops erasing it, and the store's record
 * goes, so no process's erasure asks for it any more. Its documents stay where they are. A name never attached or
 * recorded is a no-op.
 */
export async function detachVectorStore(storage: object, name: string): Promise<void> {
  if (typeof name !== 'string' || name === '') throw new TypeError('@gnldev/durable: detachVectorStore needs the attached store\'s name');
  const port = madeKindOf(storage)?.kind === 'store' ? portIfAny(storage) : undefined;
  if (!port) throw new TypeError('@gnldev/durable: detachVectorStore takes the bundled root storage the store was attached to.');
  const list = attached.get(port.store) ?? [];
  attached.set(port.store, list.filter((a) => a.name !== name));
  await port.store.schema.deleteFact(`${RECORD_PREFIX}${name}`);
}

/**
 * The vector store attached under `name`, as the storage given may use it: on the root storage the store itself; on an
 * organization's view (`withOrgStorage(storage, o)`) the store scoped to the organization, as 0.18's view's `vectors`
 * was: writes land in its `org:<o>` namespace with its own ids, reads and deletes see only it, so `purgeOrganization`
 * and an erasure with `orgId` reach what it wrote. A name not attached to the storage's store is a `TypeError`.
 */
export function attachedVectorStore(storage: object, name: string): VectorStore {
  const made = madeKindOf(storage);
  const port = made?.kind === 'store' || made?.kind === 'org-storage' ? portIfAny(storage) : undefined;
  if (!port) throw new TypeError('@gnldev/durable: attachedVectorStore takes a bundled storage or an organization\'s view of one (withOrgStorage).');
  const a = (attached.get(port.store) ?? []).find((x) => x.name === name);
  if (!a) throw new TypeError(`@gnldev/durable: no vector store named '${name}' is attached to this storage in this process; call attachVectorStore(storage, <store>, { name: '${name}' }) at setup.`);
  const store = a.store as VectorStore;
  if (made!.kind === 'store') return store;
  if (typeof store.upsert !== 'function' || typeof store.query !== 'function') {
    throw new TypeError(`@gnldev/durable: the vector store '${name}' cannot upsert and query, so it has no organization view.`);
  }
  return orgScopedVectors(store, (made as { orgId: string }).orgId);
}

/**
 * @internal — refuses an erasure, before it deletes anything, when a store RECORDED as attached to one of these storages
 * is not attached to it in this process (`VectorStoreErasureError`, `notAttached`).
 */
export async function assertRecordedAttached(of: VectorStoreErasureError['of'], ...storages: readonly unknown[]): Promise<void> {
  const seen = new Set<object>();
  for (const s of storages) {
    const port = portIfAny(s);
    if (!port || seen.has(port.store)) continue;
    seen.add(port.store);
    const here = new Set((attached.get(port.store) ?? []).map((a) => a.name));
    for (const f of await port.store.schema.readFactsWithPrefix(RECORD_PREFIX)) {
      const name = f.key.slice(RECORD_PREFIX.length);
      if (!here.has(name)) throw new VectorStoreErasureError(name, of, undefined, true);
    }
  }
}

/** @internal — the stores attached to each storage given (by its store), once each, in attach order. */
export function attachedVectorStores(...storages: readonly unknown[]): AttachedVectorStore[] {
  const out: AttachedVectorStore[] = [];
  for (const s of storages) {
    const key = portIfAny(s)?.store;
    for (const a of (key ? attached.get(key) : undefined) ?? []) if (!out.some((x) => x.store === a.store)) out.push(a);
  }
  return out;
}

/** @internal — `fn` on an attached store; any failure is that store's `VectorStoreErasureError`. */
export async function onAttached<T>(a: AttachedVectorStore, of: VectorStoreErasureError['of'], fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof VectorStoreErasureError) throw e;
    throw new VectorStoreErasureError(a.name, of, e);
  }
}

/**
 * @internal — the eraser of a vector store attached to the storage (`attachVectorStore`), run inside the
 * store's erasure as the package erasers are. A person's: their documents (`delete({ owner })`), in their
 * organization's namespace when the erasure names one, else outside every organization. An organization's: its
 * namespace (`org:<id>`, the one `withOrgStorage` writes). A failure is the store's `VectorStoreErasureError`: the
 * erasure stops there, its mark kept, and a second call finishes it.
 */
export function attachedEraser(a: AttachedVectorStore): SubjectEraser {
  const del = a.store.delete!.bind(a.store);
  return {
    name: a.name,
    erase: (owner) => onAttached(a, { subjectId: owner.resourceId, ...(owner.orgId !== undefined ? { orgId: owner.orgId } : {}) }, () => (owner.orgId === undefined
      ? del({ owner: owner.resourceId, outsideOrganizations: true })
      : orgVectorDelete({ delete: del }, owner.orgId).delete!({ owner: owner.resourceId }))),
    eraseOrganization: (orgId) => onAttached(a, { orgId }, () => orgVectorDelete({ delete: del }, orgId).delete!({ namespace: orgId })),
  };
}
