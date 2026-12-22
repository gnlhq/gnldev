// K-7a, ruling U3: no permanent cost for old data. On a FRESH store and on an UPGRADED store (a 0.18 store carried onto
// the store by `gnl upgrade`, its `<runId>:swept` tombstones with it) giving birth to a run reads no 0.18 plain-id key:
// the journal is asked for no key ending in `:swept` and for no `__run_swept__:` key at all (the tombstone is the store's
// `run_tombstones` row, B6-S1), and the only tombstone read of a raw-id birth is ONE lookup of that table, a single
// statement. Counted at the store: every statement the store's connection sends (its transactions' and its own), and every
// string a journal read was asked about.
//
// PROPOSED SURFACE: none new.
// Postgres runs when GNL_PG_URL is set (a database of its own per test, closed after).
import { describe, it, expect, beforeAll, afterEach, vi } from 'vitest';
import { stepCountIs } from 'ai';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { InMemoryStorage, toJournal, claimRunOwner, runDurable, user, type Storage } from '../src/index.js';
import { SqliteStorage } from '../src/sqlite-storage.js';
import { PostgresStorage } from '../src/postgres-storage.js';
import { readRunTombstone } from '../src/run-tombstone.js';
import { scopeOf } from '../src/store-scope.js';
import { engineOf } from '../src/store/port.js';
import type { SqlEngine } from '../src/store/sql-dialect/dialect.js';
import { createMockModel, finalTextResult } from './mock.js';
import { served018 } from './store/upgrade/fixture.js';
import { TEST_KEY } from './store/harness.js';
import { write018Postgres, upgradePostgres } from './legacy-018-pg.js';

beforeAll(() => { vi.spyOn(console, 'warn').mockImplementation(() => {}); });
const ends: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const e of ends.splice(0).reverse()) await e(); });

const PG_URL = process.env.GNL_PG_URL;

// `tombParams[i]`: the parameters of the i-th statement reading run_tombstones (in `trace` order), so a test can show no
// tombstone lookup names the raw id (the table is keyed by the id's digest).
interface Counted { journalReads: string[]; tombstoneLookups: number; tombParams: unknown[]; trace: string[]; stop(): void }
interface Place { storage: Storage; journal: any; count(): Promise<Counted> }
type Maker = (seedLegacy: boolean) => Promise<Place>;

const READS = ['get', 'getMany', 'listKeys', 'readRange', 'getCounters', 'readRun', 'listRuns'];
const stringsOf = (v: unknown): string[] => (typeof v === 'string' ? [v] : Array.isArray(v) ? v.flatMap(stringsOf) : v && typeof v === 'object' ? Object.values(v).flatMap(stringsOf) : []);

/** The place's counting: every string a journal read is asked about, and every statement on `run_tombstones` the store sends. The journal is the store's own (a wrapper has no port): its read methods are replaced for the count and put back. */
function placeOf(storage: Storage, journal: any): Place {
  return {
    storage, journal,
    async count() {
      const engine = engineOf((await scopeOf(journal, 'count')).store) as SqlEngine;
      const journalReads: string[] = []; let tombstoneLookups = 0; const tombParams: unknown[] = []; const trace: string[] = [];
      const seen = (sql: string, p?: unknown) => { if (/\bSELECT\b/i.test(sql) && /run_tombstones/.test(sql)) { tombstoneLookups++; tombParams.push(p); trace.push('tombstone-read'); } };
      const { transaction, query } = engine;
      engine.transaction = ((fn: (tx: any) => Promise<unknown>, o: unknown) => transaction.call(engine, (tx: any) => {
        const q = tx.query.bind(tx); tx.query = (sql: string, p: unknown) => { seen(sql, p); return q(sql, p); };
        return fn(tx);
      }, o as never)) as never;
      engine.query = ((sql: string, p: unknown) => { seen(sql, p); return query.call(engine, sql, p as never); }) as never;
      const own = new Map<string, unknown>();
      for (const m of READS) {
        const had = Object.prototype.hasOwnProperty.call(journal, m);
        const orig = journal[m];
        if (typeof orig !== 'function') continue;
        own.set(m, had ? orig : undefined);
        journal[m] = (...a: unknown[]) => { journalReads.push(...stringsOf(a)); return orig.apply(journal, a); };
      }
      return {
        journalReads, tombParams, trace, get tombstoneLookups() { return tombstoneLookups; },
        stop() { for (const [m, v] of own) { if (v === undefined) delete journal[m]; else journal[m] = v; } engine.transaction = transaction; engine.query = query; },
      } as Counted;
    },
  };
}

const memoryMaker: Maker = async () => {
  const storage = new InMemoryStorage();
  return placeOf(storage, toJournal(storage.runs));
};

/** The shipped path: a swept id as 0.18 left it (`old-run:swept` in the journal at the configured location), carried by `storage.upgrade({ only: ['run-tombstones'] })`. */
const sqliteMaker: Maker = async (seedLegacy) => {
  if (seedLegacy) {
    // A real 0.18 database (the published 0.18 package writes the swept id as its plain key), refused until `upgrade()`, then upgraded and served.
    const served = await served018(async (j) => { await j.put('old-run:swept', { at: Date.now() - 1000 }); });
    ends.push(() => served.close());
    return placeOf(served.storage as unknown as Storage, served.journal);
  }
  const dir = mkdtempSync(join(tmpdir(), 'u3-')); const file = join(dir, 'u3.db');
  ends.push(async () => { rmSync(dir, { recursive: true, force: true }); });
  const storage = new SqliteStorage(file) as unknown as Storage;
  ends.push(async () => { await (storage as any).close?.().catch(() => undefined); });
  return placeOf(storage, toJournal(storage.runs));
};

const pgMaker: Maker = async (seedLegacy) => {
  const pg = createRequire(import.meta.url)('pg');
  const name = `k7a_u3_${process.pid}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  const admin = new pg.Client({ connectionString: PG_URL }); await admin.connect();
  await admin.query(`CREATE DATABASE ${name}`);
  const u = new URL(PG_URL!); u.pathname = `/${name}`;
  const connectionString = u.toString();
  const opened: Storage[] = [];
  ends.push(async () => { for (const s of opened.splice(0)) await (s as any).close?.().catch(() => undefined); await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`).catch(() => undefined); await admin.end(); });
  const open = (): Storage => { const s = new PostgresStorage({ connectionString }) as unknown as Storage; opened.push(s); return s; };
  if (seedLegacy) {
    // The published 0.18 `PostgresStorage` writes the swept id as its plain key; today's `upgrade()` carries it.
    await write018Postgres(connectionString, { write: async (storage, old) => { await old.toJournal(storage.runs).put('old-run:swept', { at: Date.now() - 1000 }); } });
    const was = process.env.GNL_HMAC_KEY;
    process.env.GNL_HMAC_KEY = TEST_KEY;
    ends.push(async () => { if (was === undefined) delete process.env.GNL_HMAC_KEY; else process.env.GNL_HMAC_KEY = was; });
    await upgradePostgres(connectionString);
  }
  const storage = open();
  return placeOf(storage, toJournal(storage.runs));
};

const makers: Array<[string, Maker, boolean]> = [
  ['in-memory', memoryMaker, false],
  ['sqlite', sqliteMaker, true],
  ...(PG_URL ? [['postgres (real)', pgMaker, true] as [string, Maker, boolean]] : []),
];

const birth = (journal: unknown, id: string) => runDurable({ journal, runId: id, model: createMockModel(async () => finalTextResult('x')), prompt: 'x', stopWhen: stepCountIs(2) } as never);

describe.each(makers)('a birth reads no 0.18 plain-id key — %s', (_name, make, canUpgrade) => {
  const cases: Array<[string, boolean]> = [['a FRESH store', false], ...(canUpgrade ? [['an UPGRADED store', true] as [string, boolean]] : [])];
  for (const [label, legacy] of cases) {
    it(`${label}: claimRunOwner (the birth) looks up the store's tombstone once and asks the journal for no key ending in ':swept'`, async () => {
      const p = await make(legacy);
      if (legacy) expect(await readRunTombstone(p.journal, 'old-run'), 'precondition: the 0.18 tombstone is on the store').toBeDefined();
      const c = await p.count();
      try { await claimRunOwner(p.journal, 'birth-1', user('ayse')); } finally { c.stop(); }
      expect(c.journalReads.filter((r) => r.endsWith(':swept') || r.startsWith('__run_swept__:')), 'journal reads of a tombstone key').toEqual([]);
      expect(c.tombstoneLookups, 'statements reading run_tombstones').toBe(1);
      expect(stringsOf(c.tombParams), 'a tombstone lookup named the raw id').not.toContain('birth-1');
    });

    it(`${label}: a whole agent run's birth (runDurable, a raw id) does the same: one tombstone lookup, no plain-id key`, async () => {
      const p = await make(legacy);
      if (legacy) expect(await readRunTombstone(p.journal, 'old-run'), 'precondition: the 0.18 tombstone is on the store').toBeDefined();
      const c = await p.count();
      // Since the erasure fence is the store's `erased` tombstone, the RUNNING worker reads that table too (its entry
      // check, the one before each model step, before its ending write, its settle). Those are the fence's reads, not the
      // birth's. The fence's reads go through `owners.readRunErased` (marked here as `fence`); the birth's are the
      // statements on that table that are NOT such a read, up to the moment the run is admitted (`admission.admit`).
      const store = (await scopeOf(p.journal, 'count')).store as any;
      const { admission, owners } = store;
      const admit = admission.admit; const check = owners.readRunErased;
      admission.admit = async (...a: unknown[]) => { const r = await admit.apply(admission, a); c.trace.push('admitted'); return r; };
      owners.readRunErased = async (...a: unknown[]) => { c.trace.push('fence('); try { return await check.apply(owners, a); } finally { c.trace.push(')fence'); } };
      try { await birth(p.journal, 'birth-2'); } finally { admission.admit = admit; owners.readRunErased = check; c.stop(); }
      expect(c.journalReads.filter((r) => r.endsWith(':swept') || r.startsWith('__run_swept__:')), 'journal reads of a tombstone key').toEqual([]);
      const admittedAt = c.trace.indexOf('admitted');
      expect(admittedAt, 'the run was admitted').toBeGreaterThanOrEqual(0);
      let inFence = false; let nth = -1;
      const birthParams: unknown[] = [];
      const birthReads = c.trace.slice(0, admittedAt).filter((e) => {
        if (e === 'fence(') inFence = true; else if (e === ')fence') inFence = false;
        if (e !== 'tombstone-read') return false;
        nth++; if (!inFence) birthParams.push(c.tombParams[nth]);
        return !inFence;
      });
      expect(birthReads, "the birth's statements reading run_tombstones (up to its admission, the fence's own reads apart)").toHaveLength(1);
      expect(stringsOf(birthParams), "the birth's tombstone lookup named the raw id").not.toContain('birth-2');
      expect(c.tombstoneLookups, 'the whole run reads the tombstone more (its fence checks), but the birth only once').toBeGreaterThan(1);
    });
  }
});
