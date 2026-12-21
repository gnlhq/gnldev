// Greenfield storage contracts — the SAME suite runs against both InMemoryStorage and SqliteStorage
// → concrete proof of "portability" (every storage satisfies the same contract). + composite/capability verification.
import { describe, it, expect } from 'vitest';
import { InMemoryStorage, requireCapability, CapabilityError, toJournal, JOURNAL_GUARANTEES } from '../src/index.js';
import { seedModelStep } from './store-seed.js';
import { SqliteStorage } from '../src/sqlite-storage.js';
import { memoryConformance } from './memory-conformance.js';
import type { Storage, MessageRecord, ThreadRecord } from '../src/index.js';

const msg = (threadId: string, seq: number, text: string, embedding?: number[]): MessageRecord => ({
  threadId, seq, role: 'user', text, embedding, ts: seq, message: { role: 'user', content: text },
});
const thread = (id: string, resourceId: string, updatedAt: number): ThreadRecord => ({
  id, resourceId, createdAt: updatedAt, updatedAt,
});

// Storage matrix. exactCas=false: the storage can't model CAS's boolean return in the test environment
// (pg-mem's `ON CONFLICT DO NOTHING RETURNING` returns a row/rowCount=1 even on conflict — a pg-mem
// limitation; the code is correct for real Postgres, same pattern as PostgresJournal, verified in the
// docker integration).
// The data-level invariant (value is preserved / marker written once) is still verified on every storage.
// The memory/vectors skip decision is NOT a manual flag — it's derived from the storage's own capability
// declaration (below, in the describe setup): for a storage declaring 'none' for a port (or one whose
// probe withdrew it, as PostgresStorage does on pg-mem), that port's conformance tests are skipped.
// serialisesAppends=false: the storage cannot serialise two concurrent appends to one thread in this
// test environment. pg-mem has no `pg_advisory_xact_lock`, so four callers all read the same free
// position and collide. That collision is now a LOUD error rather than a silent drop, which is the
// intended behaviour — but it means the racing assertion below cannot run here. Real proof of that path
// belongs against a real server (integration-real.test.ts, GNL_INTEGRATION=1); this flag exists so the
// gap is declared instead of quietly absent.
type Caps = { exactCas: boolean; serialisesAppends: boolean };
const storages: [string, () => Storage, Caps][] = [['InMemoryStorage', () => new InMemoryStorage(), { exactCas: true, serialisesAppends: true }]];
try {
  const probe = new SqliteStorage();
  (probe as any).close?.();
  storages.push(['SqliteStorage', () => new SqliteStorage(':memory:'), { exactCas: true, serialisesAppends: true }]);
} catch {
  // node:sqlite unavailable (old Node / flag) → SQLite suite is skipped.
}
// Postgres: no cell here. pg-mem is refused by name; the same memory cases (`memoryConformance`) run on a real Postgres in
// integration-real.test.ts (GNL_INTEGRATION=1 / real-backends), where its CAS answers and its append serialisation are exact.

for (const [name, make, caps] of storages) {
  // The port-skip decision comes from the storage's OWN declaration: capability 'none' (or the port not
  // existing at all) → that port's conformance tests are skipped. This makes divergence between a manual
  // flag and the declaration impossible.
  const probe = make();
  // `init()` FIRST. Some capabilities are only knowable after touching the server — PostgresStorage
  // probes for `pg_advisory_xact_lock` there and disables the memory port when it is absent, which is
  // exactly the case under pg-mem. Reading `capabilities` before that probe runs gives the value the
  // adapter held before it knew, so the suite would enrol a port the adapter has since withdrawn and
  // every memory test would fail on the refusal instead of being skipped.
  await (probe as { init?: () => Promise<void> }).init?.().catch(() => {});
  const skipMemory = probe.capabilities.memory === 'none' || probe.memory == null;
  const skipVectors = probe.capabilities.vectors === 'none' || probe.vectors == null;
  (probe as any).close?.();

  describe(`Storage contract: ${name}`, () => {
    // The RunJournal contract (get/put, putIfAbsent, putIfMatch, counters, applyBatch, getMany, the run
    // listing, its filters and paging, status counts) moved to `@gnldev/durable/testing` and runs on every
    // store in journal-conformance.test.ts.

    // MemoryStore conformance is skipped for storages that don't provide the memory port.
    if (!skipMemory) {
      memoryConformance(make, caps);
    } // /memory capability

    it('WorkStore: idempotent append + ackOnce CAS', async () => {
      const b = make();
      await b.work!.append('qjob', { type: 'x' }, 'j1');
      await b.work!.append('qjob', { type: 'x' }, 'j1');
      expect((await b.work!.list('qjob')).items.length).toBe(1);
      expect(await b.work!.ackOnce('ack:c1:e1')).toBe(true);
      const ack2 = await b.work!.ackOnce('ack:c1:e1');
      if (caps.exactCas) expect(ack2).toBe(false);
    });

    // (WorkStore putIfMatch — the stale-token fence of the queue's terminal writes — is removed with the key-value port: CHANGELOG
    // "No handle, journal or view can be read or written by key (K34)" lists `storage.work` `get`, `getMany`, `put`, `putIfMatch`.
    // The fence is the store's: a worker whose token went stale ends its job as 'lost' and writes nothing, held by
    // test/store/queue/rules.test.ts.)

    it('CacheStore: set/get + TTL expiry + delete', async () => {
      const b = make();
      await b.cache!.set('k', 42);
      expect(await b.cache!.get('k')).toBe(42);
      await b.cache!.set('k2', 'v', { ttlMs: -1 });
      expect(await b.cache!.get('k2')).toBeUndefined();
      await b.cache!.delete('k');
      expect(await b.cache!.get('k')).toBeUndefined();
    });

    if (!skipVectors) {
    it('VectorStore: upsert + query topK', async () => {
      const b = make();
      await b.vectors!.upsert([
        { id: 'a', text: 'cats', embedding: [1, 0] },
        { id: 'b', text: 'dogs', embedding: [0, 1] },
      ]);
      const m = await b.vectors!.query([1, 0], 1);
      expect(m.map((x) => x.text)).toEqual(['cats']);
    });
    } // /vectors capability
  });
}

// (`composite()` is removed: CHANGELOG "Removed: `composite()`, its `CompositeConfig` type, `journalOf` and `frozenGet`. All data of a part
// lives in one" database, so a per-store override that routes a port elsewhere is no longer a thing.)
describe('capability', () => {
  it('requireCapability throws CapabilityError for a missing store', () => {
    const fake = {
      name: 'x',
      capabilities: { runs: 'full', memory: 'none', vectors: 'none', work: 'none', cache: 'none' },
      runs: new InMemoryStorage().runs,
      meta: new InMemoryStorage().meta,
    } as unknown as Storage;
    expect(() => requireCapability(fake, 'memory')).toThrow(CapabilityError);
    expect(() => requireCapability(fake, 'runs')).not.toThrow();
  });

  // Bug: toJournal was NOT forwarding optional methods (studio's org-delete path returned a 501 "requires ... support" even when the
  // underlying SqliteStorage provided it). The journal's members are the store's kept reads and counters since the key methods are gone
  // (CHANGELOG K34: `readRun`, `listRuns`, `listRunsPaged`, `countRuns`, `incrBy`, `getCounters`, `now` are kept).
  it('toJournal: forwards the RunJournal members the store keeps (incrBy, getCounters, countRuns, listRunsPaged, now) and they work', async () => {
    const s = new SqliteStorage(':memory:');
    const j = toJournal(s.runs);
    for (const m of ['incrBy', 'getCounters', 'countRuns', 'listRunsPaged', 'now'] as const) expect(typeof j[m], m).toBe('function');
    for (const gone of ['put', 'get', 'deletePrefix', 'putIfMatch', 'applyBatch', 'listKeys'] as const) expect((j as any)[gone], `${gone} is removed`).toBeUndefined();
    await j.incrBy!('c:x', { tokens: 2 });
    await j.incrBy!('c:x', { tokens: 3, runs: 1 });
    expect(await j.getCounters!('c:x')).toEqual({ tokens: 5, runs: 1 });
    expect(await j.countRuns!()).toBe(0);
  });

  it('toJournal: a RunJournal without a guarantee is refused, naming each of them — not bridged into a store that promises less', () => {
    const bare = {
      readRun: async () => [], listRuns: async () => ({ items: [], total: 0 }),
    } as any; // no store port: none of the guarantees is kept
    const missing = JOURNAL_GUARANTEES.map((m) => `\`${m}\``).join(', ');
    expect(() => toJournal(bare)).toThrow(`toJournal (storage.runs) was handed a store without ${missing}`);
  });

  // P0.3 (AUDIT-R2): toJournal's listRunsPaged bridge — a straight delegation to the underlying RunJournal.listRuns(q) (unconditional,
  // since RunJournal.listRuns is MANDATORY). Proves the filter+pagination contract survives the bridge intact.
  it('toJournal: bridges listRunsPaged straight through to RunJournal.listRuns (filters + pagination intact)', async () => {
    const storage = new InMemoryStorage();
    await seedModelStep(storage.runs, 'tj-done', { ok: true }, { end: 'completed' });
    await seedModelStep(storage.runs, 'tj-susp', { ok: true }, { end: 'suspended' });
    const j = toJournal(storage.runs);
    expect(typeof j.listRunsPaged).toBe('function');
    const page = await j.listRunsPaged!({ status: 'suspended' });
    expect(page.items.map((r) => r.runId)).toEqual(['tj-susp']);
    // the array bridge (listRuns()) stays legacy/unfiltered — the two methods are independent surfaces.
    expect((await j.listRuns()).map((r) => r.runId).sort()).toEqual(['tj-done', 'tj-susp']);
  });
});
