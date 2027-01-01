# @gnldev/cache

> Part of [GNL](https://github.com/gnlhq/gnldev), a full agent framework for TypeScript — works with the rest of it, or on its own.

**Cross-run content-hash cache** on top of a storage's **`cache` port** (`CacheStore`), not the run
journal. The key is run-independent (`<namespace>:<argsHash(key)>`) → a result computed in one run is
**reused in other runs**. (Within-run reuse is already journal replay; this closes the across-run gap.)

**Best-effort by design.** A cache is an accelerator, so a store error never fails the run: a failed
`get` counts as a miss, a failed `set` is a no-op, and `getOrCompute` computes anyway. Pass
`onError` if you want to see those. (`runs`/`memory` stay strict — this leniency is the cache's alone.)

## When to use it

Use it for an **expensive, repeatable computation** whose answer depends only on its input, and that several runs (or several users)
may ask for: an embedding of the same text, a retrieval for the same query, a price calculation, a slow lookup that changes rarely.
Put it where the computation happens (inside a tool, a step or a handler) and call `cache.getOrCompute(input, () => …)`.

## When you do not need it

| You need | Use instead |
|---|---|
| Not to repeat a step **inside one run** after a crash or a resume | nothing: the run's journal already replays finished steps and tool calls |
| A side effect (a charge, an email) done once | `runDurable` / `durableTool` / a `sideEffect` workflow step, **never a cache**: a cache is best-effort and can lose a value |
| A result that must never be stale or must be exact once | a database row of yours; a cached value can be missing, expired or (on a store error) recomputed |
| A conversation's or a user's memory | [@gnldev/memory](../memory/README.md) |
| Work that should happen in the background | [@gnldev/queue](../queue/README.md) |

Do not cache something that depends on who asks unless the user is part of the key: the cache key is the input you give, nothing else.

> Install: `pnpm add @gnldev/cache` — or use it from a [repo clone](https://github.com/gnlhq/gnldev): `pnpm install && pnpm -r build`.

```bash
npm i @gnldev/cache   # peer: @gnldev/durable
```

```ts
import { createCache } from '@gnldev/cache';
import { SqliteStorage } from '@gnldev/durable/sqlite';

const storage = new SqliteStorage('runs.db');
const cache = createCache(storage.cache, 'embeddings');   // the CACHE port, not storage.runs

// Same input → embed computed once; later runs read it back from the cache store.
const vec = await cache.getOrCompute({ text: 'hello' }, () => embed('hello'));
```

## API

### What your app calls

- `createCache(store: CacheStore | Storage, namespace = 'default', opts?: { onError?(op, err) }) → Cache`
  — pass the storage (its `cache` port is used) or `storage.cache`. `namespace` separates caches that share a store (a key is `<namespace>:<hash of your key>`).
  `onError(op, err)` is called with `'get'`, `'set'` or `'delete'` when the store fails (the error is then swallowed). Anything that cannot hold a value is
  refused here, not at the first call: a run journal (`storage.runs`) or an object without
  `get`/`set`/`delete` throws a `TypeError` naming what is missing, and a storage with no cache port
  throws `CapabilityError`. Best-effort covers a store that is *down*, not one that is *wrong*.
- `cache.get<T>(key) → T | undefined` — a miss is `undefined`. It counts a hit or a miss.
- `cache.set(key, value, opts?)` — stores the value. A store error is swallowed (`onError`).
- `cache.getOrCompute(key, compute, opts?) → value` — the value if cached, else runs `compute()` (sync or async), stores the result and returns it. If the store is down it still computes.
  The trailing `opts` of `set` and `getOrCompute` is `{ ttlMs? }` (`CacheSetOptions`), honoured by stores whose capability is `'ttl'`
  (SQLite, libSQL, Postgres, MySQL/MariaDB and MongoDB; `InMemory` is `'full'`).
- `cache.stats() → { hits, misses, hitRate, size }` (`CacheStats`) — **in-process** counters, not persistent: they
  reset when the process does, and `size` is only the keys *this instance* has touched, because
  `CacheStore` offers no enumeration.
- `cache.invalidate(key?) → number` — with a key, deletes that one; without, deletes every key this
  instance knows about and returns how many it deleted. For the same reason as `size`, that is **not** "clear the whole store".
- Types: `Cache`, `CacheOptions`, `CacheSetOptions`, `CacheStats`. There are no internal-only exports in this package, and nothing here is
  for an adapter author: a store adapter implements `CacheStore` from `@gnldev/durable` (`get`, `set`, `delete`, and `deletePrefix?`).

Studio's Cache view is a wrapper over these last two (`packages/studio/src/server.ts`, `StudioCache`).

`key` can be any value (hashed stably with `argsHash`). Values are wrapped as `{ v }` before storing,
which is how a cached `undefined` stays distinguishable from a miss.

## Concurrent misses (single-flight)
Callers that miss the same key at the same time share **one** `compute()`: 10 concurrent
`getOrCompute('k', embed)` calls run `embed` once and all receive its value. If that compute rejects,
every caller that joined it gets the same rejection, nothing is stored, and the next call computes again.
`stats().misses` counts computes; a caller that joined one counts as a hit. Every caller gets its own
copy — the one the store hands out, as on a hit — so what one caller does to its value no other sees. An
`invalidate(key)` drops the compute in flight: a call after it computes again, and the value the earlier
compute returns is not stored.

The guarantee is **per process** (per store object, across every `createCache` over it). The `CacheStore`
port has no atomic claim, so two processes or workers sharing one database each compute once, then read
each other's value afterwards. A slow compute is not cut short by `ttlMs`; the TTL starts when the value
is written.

## How it works
The content-hash key is independent of the run id, so the cache outlives a single run's lifetime. It's
ideal for expensive, pure computations (embed, retrieval, price calculation).

## License

Apache-2.0 — see [LICENSE](./LICENSE).
