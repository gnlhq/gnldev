// `@gnldev/durable/records-store` — INTERNAL subpath (plan 2.1 rule 2: the store layer is exported when a wiring package
// needs it). It hands `@gnldev/evals`, `@gnldev/optimizer`, `@gnldev/lab` and Studio the whole-record operations of the
// store a handle belongs to: `ext_records` rows by (namespace, key), a person's records, an agent's saved scenarios, a
// run's score memos and a thread's owner (a plain read). The structural link (store/link.ts) is read here, in
// `durable`; a hand-made or copied object has no port and is refused at once with the one named error.
//
// Every call is resolved first (store-scope.ts): the opened store, and the `via` and organization of the given's own
// restriction. An unbound port is the root scope, organization ''.
import { portOfGiven } from './store/link.js';
import { scopeOf } from './store-scope.js';
import type { RecordLabels, StoredRecord } from './store/owners/types.js';

export type { RecordLabels, StoredRecord } from './store/owners/types.js';

/** A person's record, as `store.system.listPersonRecords` returns it. */
export interface PersonRecordRow<T = unknown> { readonly subjectId: string; readonly namespace: string; readonly key: string; readonly value: T }

/**
 * The record operations of the store behind `given` (a store, a handle, a journal or a view), or the named no-port
 * refusal. @internal — plumbing between the lab, the optimizer, the evals and the store, not a host API.
 */
export interface RecordsStore {
  /** A plain put of one whole record (`labels` file it under a run, a thread or a person for their deletion). */
  putRecord(namespace: string, key: string, value: unknown, labels?: RecordLabels): Promise<void>;
  /** The first-wins insert: `inserted`, or `existed` (the standing record is kept). */
  appendRecord(namespace: string, key: string, value: unknown, labels?: RecordLabels): Promise<'inserted' | 'existed'>;
  getRecord<T = unknown>(namespace: string, key: string): Promise<StoredRecord<T> | undefined>;
  /** A namespace's records in `record_key` byte order, optionally one key range. */
  listRecords<T = unknown>(namespace: string, keyPrefix?: string): Promise<StoredRecord<T>[]>;
  deleteRecord(namespace: string, key: string): Promise<boolean>;
  putPersonRecord(subjectId: string, namespace: string, key: string, value: unknown): Promise<void>;
  getPersonRecord<T = unknown>(subjectId: string, namespace: string, key: string): Promise<T | undefined>;
  deletePersonRecord(subjectId: string, namespace: string, key: string): Promise<boolean>;
  /** One namespace's records across persons, optionally one key range (`record_key` byte order). */
  listPersonRecords<T = unknown>(namespace: string, keyPrefix?: string): Promise<PersonRecordRow<T>[]>;
  /** A run's score memos by scorer name. */
  readScoreMemos(runId: string): Promise<{ scorer: string; v: unknown }[]>;
  /**
   * The labels a record about a run carries so that the run's purge and its person's erasure reach it: the run's id, its
   * family root and its owner person, each as the run's own row says (never from a request). A run with no row: its id only.
   */
  labelsOfRun(runId: string): Promise<RecordLabels>;
  /** Whose a thread is, by a plain read: it never writes (no backfill from a memory). */
  readThreadOwner(threadId: string): Promise<{ exists: boolean; owner?: string; staffClaimed?: boolean }>;
}

export function recordsOf(given: unknown, where: string): RecordsStore {
  portOfGiven(given, where); // refuses a hand-made object now, not at the first call
  return {
    async putRecord(namespace, key, value, labels) { const s = await scopeOf(given, where); await s.store.owners.putRecord({ ...s.at, namespace, key, value, ...(labels ?? {}) }); },
    async appendRecord(namespace, key, value, labels) { const s = await scopeOf(given, where); return s.store.owners.appendRecord({ ...s.at, namespace, key, value, ...(labels ?? {}) }); },
    async getRecord<T>(namespace: string, key: string) { const s = await scopeOf(given, where); return s.store.owners.getRecord<T>({ ...s.at, namespace, key }); },
    async listRecords<T>(namespace: string, keyPrefix?: string) { const s = await scopeOf(given, where); return s.store.owners.listRecords<T>({ ...s.at, namespace, ...(keyPrefix !== undefined ? { keyPrefix } : {}) }); },
    async deleteRecord(namespace, key) { const s = await scopeOf(given, where); return s.store.owners.deleteRecord({ ...s.at, namespace, key }); },
    async putPersonRecord(subjectId, namespace, key, value) { const s = await scopeOf(given, where); await s.store.system.putPersonRecord({ ...s.at, subjectId, namespace, key, value }); },
    async getPersonRecord<T>(subjectId: string, namespace: string, key: string) { const s = await scopeOf(given, where); return s.store.system.getPersonRecord<T>({ ...s.at, subjectId, namespace, key }); },
    async deletePersonRecord(subjectId, namespace, key) { const s = await scopeOf(given, where); return s.store.system.deletePersonRecord({ ...s.at, subjectId, namespace, key }); },
    async listPersonRecords<T>(namespace: string, keyPrefix?: string) { const s = await scopeOf(given, where); return s.store.system.listPersonRecords<T>({ ...s.at, namespace, ...(keyPrefix !== undefined ? { keyPrefix } : {}) }); },
    async readScoreMemos(runId) { const s = await scopeOf(given, where); return s.store.records.readScoreMemos({ ...s.at, runId }); },
    async labelsOfRun(runId) {
      const s = await scopeOf(given, where);
      return { runId, ...((await s.store.reads.runLabels({ ...s.at, runId })) ?? {}) };
    },
    async readThreadOwner(threadId) { const s = await scopeOf(given, where); return { ...(await s.store.memory.threadOwnership({ ...s.at, threadId })) }; },
  };
}
