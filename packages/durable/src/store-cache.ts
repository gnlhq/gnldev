// THE CACHE HANDLE (B11; PL70a, U52 ruled: `storage.cache` keeps its key methods, served by the store's `cache` rows).
// Every bundled store's `storage.cache` is this handle: `get`/`set`/`delete`/`deletePrefix` are the system domain's
// cache operations over the store the handle's own port names (the store's handles are linked in each class's
// constructor, `linkHandles`), so `createCache(storage.cache)` and a direct call on the handle reach the same rows.
//
// The organization is the handle's port's: the root's handle writes the root scope `''`, an organization storage's
// handle (`withOrgStorage(storage, o).cache`) writes `o` (design §7b `cache`: key `(org_id, cache_key)`). A value is
// kept as today's serialized text (the codec 0.18's `gnl_cache.value` held, which the upgrade carries as it was), so
// every reader gets its own copy. The expiry is the store's clock; an expired entry is not returned and is removed by
// the maintenance pass, not by the read (CHANGELOG G1).
import { deserialize, serialize } from './serialize.js';
import { systemOf } from './system-store.js';
import { madeKindOf, portOfGiven } from './store/link.js';
import type { CacheStore } from './storage.js';

export class StoreCacheHandle implements CacheStore {
  private ops() { return systemOf(this, 'storage.cache'); }

  async get<T = unknown>(key: string): Promise<T | undefined> {
    const text = await this.ops().cacheGet({ key });
    return text === undefined ? undefined : deserialize<T>(text);
  }

  async set(key: string, value: unknown, opts?: { ttlMs?: number }): Promise<void> {
    // A lifetime already over (`ttlMs <= 0`) is written as expiring now, so the entry is never returned, as today.
    const ttl = opts?.ttlMs != null ? Math.max(0, opts.ttlMs) : undefined;
    await this.ops().cacheSet({ key, value: serialize(value), ...(ttl !== undefined ? { ttlMs: ttl } : {}) });
  }

  async delete(key: string): Promise<void> {
    await this.ops().cacheDelete({ key });
  }

  /** Every entry of the handle's organization whose key starts with `prefix` (literal; an empty prefix deletes nothing, as today). */
  async deletePrefix(prefix: string): Promise<number> {
    if (prefix === '') return 0;
    return this.ops().cacheDeletePrefix({ prefix });
  }
}

/**
 * The cache handle of `withOrgStorage(storage, o)`: a new store handle (linked with the organization's port when the
 * organization's storage is linked) when `storage` is a linked store whose cache is its own store's handle; else
 * undefined, and the caller keeps today's key-prefixed view (a composite or hand-made storage).
 */
export function orgCacheHandle(storage: { readonly cache?: CacheStore }): CacheStore | undefined {
  const cache = storage.cache;
  if (!(cache instanceof StoreCacheHandle) || madeKindOf(storage) === undefined || madeKindOf(cache) === undefined) return undefined;
  if (portOfGiven(storage, 'withOrgStorage').store !== portOfGiven(cache, 'withOrgStorage').store) return undefined;
  return new StoreCacheHandle();
}
