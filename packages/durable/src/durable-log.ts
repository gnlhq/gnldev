// Phase 12 — the shared durable-log primitive (queue + events are built on top of it).
// A log line is an `ext_records` row of the store (design §7b): the namespace `ns` names its `ext_records` namespace
// (a registry name → its namespace, any other → `log:<ns>`, `sweepPlaceOf`, the same map `sweepLog` reads), the
// line's id its `record_key`, and the value is today's `{ id, payload, at }`. Appending is the store's first-wins
// insert; a consume marker is one too, in the namespace its key names.
import { refuseUnknownNames } from '@gnldev/options';
import { LIST_LOG_NAMES } from './option-names.js';
import { scopeOf } from './store-scope.js';
import { sweepPlaceOf, typedSweepOf } from './store/system/rules.js';

export interface LogItem<T = unknown> {
  id: string;
  key: string;
  payload: T;
  at?: number;
}

/** Where a log line of `ns` with id `id` is kept: its `ext_records` namespace and `record_key`. */
interface LogPlace { readonly namespace: string; readonly key: string; readonly keyPrefix: string }

/**
 * The `ext_records` parts of a log namespace (`sweepPlaceOf`). `__audit__` is the audit trail's own table, written by
 * `appendAuditLine` and read by the audit listing, and a namespace of a typed table is that table's: neither is a log.
 */
function partsOf(ns: string, where: string): ReadonlyArray<{ readonly namespace: string; readonly keyPrefix: string }> {
  if (typeof ns !== 'string' || ns === '') throw new TypeError(`@gnldev/durable: ${where} needs a non-empty namespace`);
  const typed = typedSweepOf(ns);
  if (typed) throw new TypeError(`@gnldev/durable: ${where} cannot use the namespace '${ns}': its records live in a table of their own (${typed}).`);
  const place = sweepPlaceOf(ns);
  if (place.table === 'audit_log') throw new TypeError(`@gnldev/durable: ${where} cannot use '${ns}': the audit trail is the store's audit table (appendAuditLine).`);
  return place.parts;
}

/** The place of line `id` of `ns`: the part whose key prefix the id carries (a registry name may hold several). */
function placeOf(ns: string, id: string, where: string): LogPlace {
  const part = partsOf(ns, where).find((p) => id.startsWith(p.keyPrefix) && id.length > p.keyPrefix.length);
  if (!part) {
    const want = partsOf(ns, where).map((p) => `'${p.keyPrefix}'`).join(', ');
    throw new TypeError(`@gnldev/durable: ${where}: an id of the namespace '${ns}' starts with one of ${want} and goes on; got '${id}'.`);
  }
  return { namespace: part.namespace, key: id.slice(part.keyPrefix.length), keyPrefix: part.keyPrefix };
}

/**
 * The place of a full key `<ns>:<id>` (a consume marker, a marker `sweepLog`'s `markerFor` names): a registry name
 * that contains `:` (`idem:conflict`) is matched whole, any other key is cut at its first `:`. A key with no `:` names
 * no namespace and is refused.
 */
function placeOfKey(key: string, where: string): LogPlace {
  if (typeof key !== 'string') throw new TypeError(`@gnldev/durable: ${where} needs a string key`);
  let cut = key.indexOf(':');
  for (let i = cut; i > 0; i = key.indexOf(':', i + 1)) {
    const ns = key.slice(0, i);
    const p = sweepPlaceOf(ns);
    if (p.table === 'ext_records' && !(p.parts.length === 1 && p.parts[0]!.namespace === `log:${ns}`)) { cut = i; break; }
  }
  if (cut <= 0) throw new TypeError(`@gnldev/durable: ${where}: the key '${key}' names no namespace (\`<ns>:<id>\`).`);
  return placeOf(key.slice(0, cut), key.slice(cut + 1), where);
}

/** Append an item to the log (first-write-wins → idempotent when retried with the same id). Generates an id if not given. */
export async function appendLog<T = unknown>(
  journal: unknown,
  ns: string,
  payload: T,
  id?: string,
): Promise<string> {
  const itemId = id ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  const place = placeOf(ns, itemId, 'appendLog');
  const s = await scopeOf(journal, 'appendLog');
  await s.store.owners.appendRecord({ ...s.at, namespace: place.namespace, key: place.key, value: { id: itemId, payload, at: Date.now() } });
  return itemId;
}

export interface ListLogOptions {
  /**
   * Read at most this many records, NEWEST first, instead of the whole namespace: the store's newest N rows by
   * `created_at` and key (the store's clock, ties broken by the id), returned oldest first by their `at`.
   */
  limit?: number;
}

/**
 * Return log items in a namespace, oldest first (the historical contract).
 *
 * With `opts.limit` it reads only the newest N records and returns them oldest-first among those —
 * see ListLogOptions.limit for why the whole-namespace read had to become optional.
 */
export async function listLog<T = unknown>(journal: unknown, ns: string, opts: ListLogOptions = {}): Promise<LogItem<T>[]> {
  refuseUnknownNames('listLog', opts, LIST_LOG_NAMES);
  const parts = partsOf(ns, 'listLog');
  const s = await scopeOf(journal, 'listLog');
  const limit = opts.limit !== undefined && opts.limit >= 0 ? opts.limit : undefined;
  const items: LogItem<T>[] = [];
  for (const part of parts) {
    const rows = await s.store.owners.listLog<any>({ ...s.at, namespace: part.namespace, ...(limit !== undefined ? { limit } : {}) });
    for (const r of rows) {
      const rec = r.value;
      if (rec && typeof rec === 'object' && 'payload' in rec) {
        items.push({ id: rec.id ?? `${part.keyPrefix}${r.key}`, key: `${ns}:${part.keyPrefix}${r.key}`, payload: rec.payload, at: rec.at });
      }
    }
  }
  items.sort((a, b) => (a.at ?? 0) - (b.at ?? 0));
  return limit !== undefined && items.length > limit ? items.slice(items.length - limit) : items;
}

/** How many records exist in a log namespace, without reading any of them. */
export async function countLog(journal: unknown, ns: string): Promise<number> {
  const parts = partsOf(ns, 'countLog');
  const s = await scopeOf(journal, 'countLog');
  let n = 0;
  for (const part of parts) n += await s.store.owners.countLog({ ...s.at, namespace: part.namespace });
  return n;
}

/**
 * Atomically place a marker → only the FIRST call gets `true` (exactly-once consumption).
 * Even under crash/concurrency, a marker is won exactly once: the store's first-wins insert of the record the key
 * names (`<ns>:<id>`, the namespace's `ext_records` row).
 */
export async function consumeOnce(journal: unknown, marker: string): Promise<boolean> {
  const place = placeOfKey(marker, 'consumeOnce');
  const s = await scopeOf(journal, 'consumeOnce');
  return (await s.store.owners.appendRecord({ ...s.at, namespace: place.namespace, key: place.key, value: { at: Date.now() } })) === 'inserted';
}

/**
 * Deletes the record a marker key names (`sweepLog`'s `markerFor`): 1 when one was there, else 0.
 * @internal — retention.ts.
 */
export async function deleteLogMarker(journal: unknown, marker: string): Promise<number> {
  const place = placeOfKey(marker, 'sweepLog markerFor');
  const s = await scopeOf(journal, 'sweepLog');
  return (await s.store.owners.deleteRecord({ ...s.at, namespace: place.namespace, key: place.key })) ? 1 : 0;
}
