// K-7a round R2 (re-verification `k7a-dogrulama-2.md`).
//
// R-B1 (HIGH): a store written by the PUBLISHED 0.18.0 (fixtures/neighbours-018.db and neighbours-018-postgres.sql, made by
// test/k7a-r2/make-018-neighbours.ts with the main 7cfef901 build) holds swept runs whose ids are prefixes of other runs'
// ids (`a1` / `a1:m1`; the chat adapter's `<conversation>:<message>` shape). After the upgrade (`storage.upgrade()`,
// what `gnl upgrade` runs) EVERY swept id is refused with `RunSweptError` and its side effect does not run again, whatever
// its neighbours are: swept, finished, live, or three deep. A live neighbour's own call gets no wrong error.
// Measured by the verifier on the tip 78a47a3d: `a1` runs again (+1) and `conv` gets RunOwnerMismatchError. Red on tip.
//
// R-B3, in the store's terms (CHANGELOG: the per-birth marker and the `run-tombstones` step are gone; a database holding
// 0.18's tables is refused until `gnl upgrade`):
//   M1  — the in-memory store carries the same store facts a fresh SQLite store carries (a cell inside `packages/durable`);
//   M2a — a 0.18 store a sweep is tried on BEFORE the upgrade is still due: the sweep and a new process's births are
//         refused with the upgrade instruction, nothing runs (SQLite AND Postgres).
//
// Postgres when GNL_PG_URL is set (a database of its own per test, dropped after it).
import { describe, it, expect, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stepCountIs } from 'ai';
import { InMemoryStorage, toJournal, sweepRuns, type Storage } from '../src/index.js';
import { SqliteStorage } from '../src/sqlite-storage.js';
import { PostgresStorage } from '../src/postgres-storage.js';
import { runDurable } from '../src/run.js';
import { readRunTombstone } from '../src/run-tombstone.js';
import { scopeOf } from '../src/store-scope.js';
import { engineOf } from '../src/store/port.js';
import { createMockModel, countToolResults, toolCallResult, finalTextResult } from './mock.js';
import { IDS } from './k7a-r2/make-018-neighbours.js';

const pg = createRequire(import.meta.url)('pg');
const PG_URL = process.env.GNL_PG_URL;
const FIX = fileURLToPath(new URL('./k7a-r2/fixtures/', import.meta.url));
const HOUR = 3_600_000;
const ends: Array<() => unknown> = [];
afterEach(async () => { for (const e of ends.splice(0).reverse()) await e(); });

/** A 0.18 store, fresh copy per test; `open()` gives a new storage object on it (a new process's view). */
type Old = { open(): Storage };
const BACKENDS: Array<[string, () => Promise<Old>]> = [
  ['sqlite (0.18 file)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'k7a-r2-')); const file = join(dir, 'n.db');
    copyFileSync(join(FIX, 'neighbours-018.db'), file);
    const opened: Storage[] = [];
    ends.push(async () => { for (const s of opened) await Promise.resolve().then(() => (s as any).close?.()).catch(() => undefined); rmSync(dir, { recursive: true, force: true }); });
    return { open: () => { const s = new SqliteStorage(file) as unknown as Storage; opened.push(s); return s; } };
  }],
];
if (PG_URL) BACKENDS.push(['postgres (real, 0.18 dump)', async () => {
  const name = `k7a_r2_${process.pid}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  const admin = new pg.Client({ connectionString: PG_URL }); await admin.connect(); await admin.query(`CREATE DATABASE ${name}`);
  const u = new URL(PG_URL); u.pathname = `/${name}`;
  const opened: Storage[] = [];
  // Registered BEFORE the load, so a load that fails still drops the database.
  ends.push(async () => { for (const s of opened) await Promise.resolve().then(() => (s as any).close?.()).catch(() => undefined); await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`); await admin.end(); });
  const c = new pg.Client({ connectionString: u.toString() }); await c.connect();
  try { await c.query(readFileSync(join(FIX, 'neighbours-018-postgres.sql'), 'utf8')); } finally { await c.end(); }
  return { open: () => { const s = new PostgresStorage({ connectionString: u.toString() }) as unknown as Storage; opened.push(s); return s; } };
}]);

/** The tip's agent over the store: `charge` counts real side effects; `book` asks a question (the live neighbour). */
function rig() {
  const effects: Record<string, number> = {};
  let cur = '';
  const tools = {
    charge: { description: 'c', sideEffect: true, recover: async () => ({ done: false as const }), execute: async () => { effects[cur] = (effects[cur] ?? 0) + 1; return { ok: 1 }; } },
    book: { description: 'b', confirm: true, sideEffect: false, execute: async () => { effects[cur] = (effects[cur] ?? 0) + 1; return { ok: 1 }; } },
  };
  const model = () => createMockModel(async ({ prompt }: any) => (countToolResults(prompt) === 0 ? toolCallResult(JSON.stringify(prompt).includes('ASK') ? 'book' : 'charge', 'c-0', {}) : finalTextResult('done')));
  const call = (s: Storage, runId: string, extra: Record<string, unknown> = {}) => { cur = runId; return runDurable({ journal: toJournal(s.runs), runId, model: model(), tools, prompt: 'go', stopWhen: stepCountIs(4), ...extra } as never).then((r: any) => ({ outcome: 'ran', r }), (e: any) => ({ outcome: e?.name ?? String(e), r: undefined })); };
  return { effects, call };
}
async function upgraded(make: () => Promise<Old>) {
  const old = await make();
  const s = old.open();
  const report = await (s as any).upgrade(); // what `gnl upgrade` runs
  return { old, s, report };
}

describe.each(BACKENDS)('K-7a R-B1: swept ids with neighbour ids, after the upgrade from 0.18 — %s', (_n, make) => {
  it('a1 and a1:m1 both swept: each is refused with RunSweptError, no side effect runs again', async () => {
    const { s } = await upgraded(make); const { effects, call } = rig();
    for (const id of ['a1', 'a1:m1']) expect((await call(s, id)).outcome, `${id} was swept by 0.18 and must stay refused`).toBe('RunSweptError');
    expect(effects, 'no swept work ran again').toEqual({});
  });

  it('b1 swept, b1:m1 finished after the sweep: b1 is refused; b1:m1 replays its answer with no error and no new effect', async () => {
    const { s } = await upgraded(make); const { effects, call } = rig();
    expect((await call(s, 'b1')).outcome, 'b1 was swept').toBe('RunSweptError');
    const nb = await call(s, IDS.finishedNeighbour);
    expect(nb.outcome, 'the finished neighbour is not refused with a wrong error').toBe('ran');
    expect(effects).toEqual({});
  });

  it('c1 swept, c1:m1 live (waiting on a question): c1 is refused; c1:m1 is asked again and its answer goes through — no wrong error', async () => {
    const { s } = await upgraded(make); const { effects, call } = rig();
    expect((await call(s, 'c1')).outcome, 'c1 was swept').toBe('RunSweptError');
    const again = await call(s, IDS.liveNeighbour, { prompt: 'ASK' });
    expect(again.outcome, 'the live neighbour is not refused').toBe('ran');
    const asked = again.r?.interrupts?.[0]?.toolCallId;
    expect(asked, 'the live neighbour still waits on its question').toBeTruthy();
    const answered = await call(s, IDS.liveNeighbour, { prompt: 'ASK', approvals: { [asked]: true } });
    expect(answered.outcome, 'the live neighbour\'s own answer goes through').toBe('ran');
    expect(effects, 'only the live neighbour\'s own work ran, once').toEqual({ [IDS.liveNeighbour]: 1 });
  });

  it('three deep (d1, d1:m1, d1:m1:s1, all swept): each is refused, no side effect runs again', async () => {
    const { s } = await upgraded(make); const { effects, call } = rig();
    for (const id of ['d1', 'd1:m1', 'd1:m1:s1']) expect((await call(s, id)).outcome, `${id} was swept`).toBe('RunSweptError');
    expect(effects).toEqual({});
  });

  it('SIBLING: e1 swept with no neighbour is refused; a new id runs once', async () => {
    const { s } = await upgraded(make); const { effects, call } = rig();
    expect((await call(s, 'e1')).outcome).toBe('RunSweptError');
    expect((await call(s, 'z9')).outcome).toBe('ran');
    expect(effects).toEqual({ z9: 1 });
  });

  it('the upgrade converts every 0.18 tombstone in ONE run and leaves none alone because of a neighbour', async () => {
    const { report, s } = await upgraded(make);
    // Each of the eight swept ids has its tombstone on the store, a neighbour that was not swept has none.
    for (const id of IDS.swept) expect(await readRunTombstone(toJournal(s.runs) as never, id), `${id}: its store tombstone`).toBeDefined();
    expect(await readRunTombstone(toJournal(s.runs) as never, IDS.finishedNeighbour), 'an unswept neighbour has none').toBeUndefined();
    const step = report.steps.find((x: any) => x.name === 'legacy-tombstones');
    // The step reports the swept ids it carried: all eight, in one run (the per-id reads above are the proof none was left).
    expect(step?.detail?.legacySwept, `all eight swept ids are carried (${JSON.stringify(step?.detail)})`).toBe(IDS.swept.length);
  });

  // ── R-B3 / M2a ──
  it('M2a: a sweep tried by this version before the upgrade is refused, the 0.18 store is still due — a new process is refused with the upgrade instruction, nothing runs', async () => {
    const old = await make();
    const s1 = old.open();
    await expect(sweepRuns(toJournal(s1.runs) as never, { olderThanMs: 1, now: Date.now() + HOUR } as never), 'a sweep on a 0.18 database').rejects.toThrow(/gnl upgrade/);
    await (s1 as any).close?.();
    const s2 = old.open(); const { effects, call } = rig();
    for (const id of ['e1', 'z8']) expect((await call(s2, id)).outcome, `${id}: a store swept but not upgraded is not current`).toBe('StoreUpgradeRequiredError');
    expect(effects).toEqual({});
    // Still due: the upgrade runs and the 0.18 tombstone of e1 refuses it afterwards.
    await (s2 as any).upgrade();
    expect((await call(s2, 'e1')).outcome, 'e1 stays swept after the upgrade').toBe('RunSweptError');
  });
});

// ── R-B3 / M1 — inside packages/durable ──
describe('K-7a R-B3 (M1): the in-memory store carries the facts every bundled store carries', () => {
  const factsOf = async (s: Storage) => {
    const e: any = engineOf((await scopeOf(toJournal(s.runs), 'facts')).store);
    return ((await e.query(`SELECT fact_key, value_number FROM ${e.dialect.table('store_facts')}`)).rows as Array<{ fact_key: string; value_number: unknown }>)
      .map((r) => [r.fact_key.replace(/:.*$/, ''), r.fact_key === 'schema_version' ? String(r.value_number) : '']).sort();
  };
  it('a fresh InMemoryStorage has the same store facts (and format) as a fresh SQLite (and Postgres) store', async () => {
    const mem = new InMemoryStorage();
    const dir = mkdtempSync(join(tmpdir(), 'k7a-r2-m1-')); ends.push(() => rmSync(dir, { recursive: true, force: true }));
    const lite = new SqliteStorage(join(dir, 'f.db')); ends.push(() => lite.close());
    const ref = await factsOf(lite as unknown as Storage);
    expect(ref.map((r) => r[0]), 'precondition: a fresh SQLite store carries its format fact').toContain('schema_version');
    expect(await factsOf(mem as unknown as Storage), 'M1: the in-memory store carries the same facts').toEqual(ref);
    if (PG_URL) {
      const name = `k7a_r2m1_${process.pid}_${Date.now().toString(36)}`;
      const admin = new pg.Client({ connectionString: PG_URL }); await admin.connect(); await admin.query(`CREATE DATABASE ${name}`);
      const u = new URL(PG_URL); u.pathname = `/${name}`;
      const p = new PostgresStorage({ connectionString: u.toString() });
      ends.push(async () => { await p.close(); await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`); await admin.end(); });
      expect(await factsOf(p as unknown as Storage)).toEqual(ref);
    }
  });
});
