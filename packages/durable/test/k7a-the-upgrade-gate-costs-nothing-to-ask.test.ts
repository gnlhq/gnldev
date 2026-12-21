// K-7a, ruling U6: "is this store served?" is answered by ONE small read, never by walking the store.
//
//   1 a store created by this version holding N records: the first birth in a FRESH process costs the same number of
//     statements whether N is 50, 2 000 or 20 000 (measured at the driver, in a real child process);
//   2 a store created by this version serves from its first birth, no upgrade run by anybody (sibling);
//   3 a 0.18 database is refused with the `gnl upgrade` instruction whether or not it holds a tombstone; after the
//     upgrade it serves, and stays served for a fresh process;
//   3b a process that was refusing starts serving when the upgrade has run elsewhere, with no restart (the open that
//     failed is not memoised);
//   4 the upgrade itself may walk the store: it terminates and converts on a 2 000-record 0.18 store.
//
// CHANGELOG: the per-birth marker (`run_tombstones_current`) and the `run-tombstones` step are gone; a database holding
// 0.18's tables is refused (`StoreUpgradeRequiredError`) until `gnl upgrade`. The 0.18 worlds are written by the real 0.18
// package (`legacy-018.ts`, `legacy-018-pg.ts`) and carried by the real upgrade.
//
// THE CONSTANT in (1): the large store may cost at most 2 statements more than the small one; 2 absorbs a lazily opened
// connection or a cached check and nothing that grows with the store.
// Real stores: SQLite file always, Postgres when GNL_PG_URL is set (a database of its own per test).
import { describe, it, expect, afterAll, beforeAll, vi } from 'vitest';
import { toJournal } from '../src/index.js';
import { SqliteStorage } from '../src/sqlite-storage.js';
import { PostgresStorage } from '../src/postgres-storage.js';
import { PG_URL, newPlace, freshBirth, longLivedProcess, closeAdmin, type Place } from './k7a/store-fixtures.js';
import { newDueStore, seedRuns, tombstoneRows, closeAdmin as closeDueAdmin } from './k7a/due-store.js';
import { seedTombstoneOnStore } from './store-seed.js';
import { legacy018 } from './legacy-018.js';
import { write018Postgres } from './legacy-018-pg.js';

beforeAll(() => { vi.spyOn(console, 'warn').mockImplementation(() => {}); });
afterAll(async () => { await closeAdmin(); await closeDueAdmin(); });

const kinds: Array<'sqlite' | 'pg'> = PG_URL ? ['sqlite', 'pg'] : ['sqlite'];
const openStorage = (p: Place): any => (p.kind === 'sqlite' ? new SqliteStorage(p.url) : new PostgresStorage({ connectionString: p.url }));

/** Records the store holds: `n` swept-run tombstone rows of no live run, written through the store's own operations. */
async function fill(p: Place, n: number): Promise<void> {
  const s = openStorage(p);
  try {
    const j: any = toJournal(s.runs);
    for (let i = 0; i < n; i += 50) await Promise.all(Array.from({ length: Math.min(50, n - i) }, (_, k) => seedTombstoneOnStore(j, `bulk-${i + k}`)));
  } finally { await s.close(); }
}

/** A 0.18 database at `url`, written by the real 0.18 package: `n` plain records of one old run, and `tombstones` plain-id tombstones. */
async function write018At(kind: string, url: string, n: number, tombstones: string[] = []): Promise<void> {
  const write = async (storage: any, old: Awaited<ReturnType<typeof legacy018>>) => {
    const j = old.toJournal(storage.runs);
    for (let i = 0; i < n; i += 1000) await j.applyBatch({ puts: Array.from({ length: Math.min(1000, n - i) }, (_, k) => ({ key: `bulk:${i + k}`, value: { n: i + k } })) });
    for (const id of tombstones) await j.put(`${id}:swept`, { at: Date.now() - 1000 });
  };
  if (kind === 'sqlite') { const old = await legacy018(); const storage = new old.SqliteStorage(url); try { await write(storage, old); } finally { await storage.close(); } }
  else await write018Postgres(url, { write });
}

describe.each(kinds)('the upgrade gate costs nothing to ask — %s', (kind) => {
  it('1: the first birth in a fresh process on a current store costs the same number of statements at 50, 2 000 and 20 000 records', { timeout: 590_000 }, async () => {
    const cost: Record<number, number> = {};
    for (const n of [50, 2000, 20000]) {
      const p = await newPlace(kind);
      try {
        const created = await freshBirth(p.kind, p.url, 'creator');   // the store as this version creates it
        expect(created.error, `a store this version creates serves its first birth (N=${n})`).toBeNull();
        await fill(p, n);
        const first = await freshBirth(p.kind, p.url);                  // a fresh process meets a store of n records
        expect(first.error, `first birth at N=${n}`).toBeNull();
        cost[n] = first.statements;
      } finally { await p.drop(); }
    }
    expect(cost[2000], `statements of the first birth: ${JSON.stringify(cost)}`).toBeLessThanOrEqual(cost[50]! + 2);
    expect(cost[20000], `statements of the first birth: ${JSON.stringify(cost)}`).toBeLessThanOrEqual(cost[50]! + 2);
  });

  it('2 SIBLING: a store created by this version serves from its first birth with no upgrade run by anybody', async () => {
    const p = await newPlace(kind);
    try {
      const first = await freshBirth(p.kind, p.url, 'first');
      expect(first.error).toBeNull();
      const second = await freshBirth(p.kind, p.url, 'second'); // another fresh process, still nothing run
      expect(second.error).toBeNull();
    } finally { await p.drop(); }
  });

  it('3: a store this version created serves; a 0.18 database refuses with the `gnl upgrade` instruction whether or not it holds a tombstone; after the upgrade it serves, and stays served for a fresh process', { timeout: 300_000 }, async () => {
    const p = await newPlace(kind);
    try {
      expect((await freshBirth(p.kind, p.url, 'creator')).error, 'a store this version created serves').toBeNull();
    } finally { await p.drop(); }
    for (const withTombstone of [false, true]) {
      const store = await newDueStore(kind);
      try {
        await seedRuns(store, { live: ['old-live'], swept: withTombstone ? ['old-run'] : [] }, { upgrade: false });
        const refused = await freshBirth(store.kind, store.url, 'while-due');
        expect(refused.error, `a 0.18 database (tombstone: ${withTombstone}) must refuse a fresh process's first birth`).toMatch(/gnl upgrade/);
        const s = store.open();
        try { await (s as any).upgrade(); } finally { await store.release(); }
        expect((await freshBirth(store.kind, store.url, 'after-step-1')).error, 'after the upgrade it serves').toBeNull();
        expect((await freshBirth(store.kind, store.url, 'after-step-2')).error, 'and stays served for a fresh process').toBeNull();
        if (withTombstone) expect((await freshBirth(store.kind, store.url, 'old-run')).error ?? '', 'the old tombstone refuses its id').toMatch(/swept/);
      } finally { await store.drop(); }
    }
  });

  it('3b: a process that was refusing starts serving when the upgrade has run elsewhere, with no restart', { timeout: 300_000 }, async () => {
    const store = await newDueStore(kind);
    try {
      await seedRuns(store, { live: ['old-live'], swept: [] }, { upgrade: false });
      const proc = longLivedProcess(store.kind, store.url);
      try {
        expect((await proc.birth('while-due-1')).error, 'refused while the database is 0.18\'s').toMatch(/gnl upgrade/);
        const s = store.open();
        try { await (s as any).upgrade(); } finally { await store.release(); }
        expect((await proc.birth('after-step-1')).error, 'the same process serves once the upgrade has run').toBeNull();
      } finally { await proc.quit(); }
    } finally { await store.drop(); }
  });

  it('4: the upgrade terminates and converts on a 2 000-record 0.18 store', { timeout: 300_000 }, async () => {
    const store = await newDueStore(kind);
    try {
      const ids = ['old-1', 'old-2', 'old-3', 'old-4', 'old-5'];
      await write018At(store.kind, store.url, 2000, ids);
      const s = store.open();
      try { await (s as any).upgrade(); } finally { await store.release(); }
      expect(await tombstoneRows(store), 'one store tombstone per 0.18 tombstone').toBe(ids.length);
      expect((await freshBirth(store.kind, store.url, 'after')).error).toBeNull();
    } finally { await store.drop(); }
  });
});
