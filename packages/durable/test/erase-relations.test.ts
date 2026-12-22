// A run's person and thread, and a thread owner record's person, are columns the ADAPTER fills in the
// write that puts the record (`runRelationsOf`, `ownerColumnOf`); a row with NULL is "not placed yet"
// and every lookup reads it and decides from the record. These are the promises that design has to
// keep, on every store that has the columns and on the ones that do not:
//
//  S1 erasing a person removes every run of theirs — on threads, without a thread, on a cloned
//     sub-thread, and runs written the way an OLDER process writes them (no columns) — and nothing of
//     anyone else;
//  S2 a person's run list ("my runs") is exactly their runs, unplaced ones included, page after page,
//     in both orders; a thread's run list likewise;
//  S3 the same inside an organization, and an organization's person is not the root's;
//  S4 a thread owner record an older process wrote (no owner column) is still found by the erasure;
//  S5 a writer that is not the engine (a raw `put` of a run's `:input`, of an owner record) is found;
//  S6 an erasure whose run listing fails THROWS — it used to report success with nothing erased;
//  S7 runs derived from another — a fork, a rollover — are the person's too and go with them.
//
// The world is the same on every store. The "older process" writes with the exact statements of the
// previous version (no relation columns), from its own connection where the store has one. Nothing
// here runs the `relations` upgrade step before asking: correctness must not depend on it. A last case
// runs it and asks again — the same answers, now from placed rows.
//
// Stores: InMemory and Sqlite (a file); the Sqlite one also holds a 0.18 world the upgrade moved (the older process's rows,
// written by the published 0.18.0). With GNL_PG_URL also a real Postgres, in a database this file creates and drops; with
// GNL_MYSQL_URL / GNL_MARIADB_URL a MySQL / MariaDB server, with GNL_MONGO_URL a MongoDB replica set (real-backends.ts).
// (The 0.18 person/thread columns, their triggers and the `relations` steps are gone with the key-value journal: a person
// and a thread are columns of the store's own rows now, written in the transaction that writes the row.)
import { describe, it, expect, afterAll, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  InMemoryStorage, toJournal, eraseSubject, purgeResource, admitThreadRun, threadOwnerKey, memKey, forkRun, rolloverRun,
  withOrg, stampFormat, type Storage,
} from '../src/index.js';
import { user } from '../src/run-identity.js';
import { SqliteStorage } from '../src/sqlite-storage.js';
import { PostgresStorage } from '../src/postgres-storage.js';
import { mysqlStores, mongoStores, freshPostgresDatabase } from './real-backends.js';
import { seedModelStep, upgraded018 } from './store-seed.js';
import { completeRunOnStore } from '../src/outcome.js';
import { legacy018 } from './legacy-018.js';
import { scopeOf } from '../src/store-scope.js';
import { engineOf, type Store } from '../src/store/port.js';
import type { MongoEngine } from '../src/store/mongo-engine.js';
import { tablesOf } from '../src/store/scheduler/installed.js';
import { StorePortMissingError } from '../src/store/errors.js';
import { registerOrganizationOnStore } from '../src/index.js';

const PG_URL = process.env.GNL_PG_URL;

const ends: Array<() => Promise<void> | void> = [];
afterAll(async () => { for (const e of ends.reverse()) await e(); });

interface Backend {
  storage: Storage;
  /** The store was upgraded from a 0.18 world the test wrote first (only where the engine can hold one). */
  old?: boolean;
  /** A second upgrade of the same store (the one-shot upgrade must leave everything as it is). */
  upgradeAgain?(): Promise<{ steps: ReadonlyArray<{ state: string }> }>;
}

function sqliteBackend(): Backend {
  const dir = mkdtempSync(join(tmpdir(), 'gnl-relations-'));
  const storage = new SqliteStorage(join(dir, 'shared.db'));
  ends.push(() => { storage.close?.(); rmSync(dir, { recursive: true, force: true }); });
  return { storage };
}

async function realPgBackend(): Promise<Backend> {
  const storage = new PostgresStorage({ connectionString: await freshPostgresDatabase(PG_URL!) });
  ends.push(() => storage.close());
  return { storage };
}

const BACKENDS: Array<[string, (old?: OldWriter) => Promise<Backend>]> = [
  ['InMemory', async () => ({ storage: new InMemoryStorage() })],
  ['Sqlite', async (old) => (old ? sqliteUpgraded(old) : sqliteBackend())],
];
if (PG_URL) BACKENDS.push(['Postgres (real)', realPgBackend]);
// MySQL / MariaDB / MongoDB: no older version ever wrote one, so the world is the engine's own there (as InMemory's) and
// the checks that need a 0.18 row are not asked of them.
for (const [name, make] of [...mysqlStores(' (real)'), ...mongoStores(' (real)')]) BACKENDS.push([name, async () => { const storage = await make(); ends.push(() => storage.close()); return { storage }; }]);

const input = (fields: Record<string, unknown>) => stampFormat({ at: 1, ...fields });

/** A 0.18 process writing into a journal before the upgrade (the published 0.18.0's own journal; `storage` its storage). */
type OldWriter = (j: any, storage: any) => Promise<void>;

/**
 * A 0.18 store written by `writeOld` (the published 0.18.0's classes), UPGRADED once, then a storage of today over that
 * file. SQLite only: the other engines hold no 0.18 world.
 */
async function sqliteUpgraded(writeOld: OldWriter): Promise<Backend> {
  const { storage } = await upgraded018(async (j, st) => {
    // A 0.18 store that ran with its memory has the message tables; one thread of nobody in the world makes them.
    await (st.memory as any).upsertThread({ id: 'mem-init', resourceId: 'nobody', createdAt: 1, updatedAt: 1 });
    await writeOld(j, st);
  });
  return { storage, old: true, upgradeAgain: () => storage.upgrade() as never };
}

// What the store's erasure visits for a person (store/erasure/sql.ts `steps`, `personRuns`, `personThreads`): a table and
// the where-clause that names the person in it. "A person's data" is these rows, nothing else and nothing invented.
const PERSON_ROWS: Array<[table: string, where: (who: string) => Record<string, string>]> = [
  ['runs', (w) => ({ subject_id: w })],
  ['threads', (w) => ({ owner_subject_id: w })],
  ['person_records', (w) => ({ subject_id: w })],
  ['ext_records', (w) => ({ subject_id: w })],
  ['counters', (w) => ({ subject_id: w, namespace: 'suggstats' })],
  ['vectors', (w) => ({ subject_id: w })],
  ['working_memory', (w) => ({ scope_kind: 'subject', scope_id: w })],
  ['call_claims', (w) => ({ subject_id: w })],
  ['call_claims', (w) => ({ scope_kind: 'subject', scope_id: w })],
  ['questions', (w) => ({ answered_by: w })],
  ['call_denials', (w) => ({ denied_by: w })],
  ['call_denials', (w) => ({ actor: w })],
  ['question_twins', (w) => ({ twin_subject_id: w })],
  ['tool_call_late_reports', (w) => ({ subject_id: w })],
  ['tool_call_late_reports', (w) => ({ writer_subject_id: w })],
  ['suggestions', (w) => ({ owner_subject_id: w })],
  ['suggestions', (w) => ({ decided_by: w })],
  ['suggestion_evidence', (w) => ({ subject_id: w })],
  ['trigger_fires', (w) => ({ owner_key: w })],
];
// Tables the erasure itself writes (receipts, marks, the anonymised audit, tombstones): not "what is left of a person".
const BY_ERASURE = new Set(['erasures', 'subjects', 'audit_log', 'run_tombstones', 'batch_tombstones', 'organizations']);
// `run_journal` is the 0.18 journal table; the upgrade deletes the rows it moved, and the store's erasure does not visit
// it, so it is not "a person's data" here — its own cell below asks that the upgrade left none of a person in it.
const NOT_VISITED = new Set(['run_journal']);

const storeOf = async (b: Backend): Promise<Store> => (await scopeOf(toJournal(b.storage.runs), 'erase-relations')).store;
const show = (v: unknown): string => JSON.stringify(v, (_k, x) => {
  if (typeof x === 'bigint') return String(x);
  if (x && typeof x === 'object' && (x.type === 'Buffer' || x._bsontype === 'Binary' || x instanceof Uint8Array)) return Buffer.from(x.buffer ?? x.data ?? x).toString('latin1');
  return x;
});

/** The rows of `table` that match `where`, as the store holds them (every column), on whichever engine it is. */
async function rowsOf(s: Store, table: string, where: Record<string, string> = {}): Promise<Array<Record<string, any>>> {
  const e = engineOf(s);
  if (!(await tablesOf(e as never)).has(table)) return [];
  if (e.family !== 'sql') {
    return (await (e as MongoEngine).coll(table).find(where).toArray()).map(({ _id, ...r }: any) => r);
  }
  const cols = Object.keys(where);
  const d = e.dialect;
  const r = await e.query(`SELECT * FROM ${d.table(table)}${cols.length ? ` WHERE ${cols.map((c, i) => `${d.id(c)} = $${i + 1}`).join(' AND ')}` : ''}`, Object.values(where));
  // MySQL/MariaDB return a text VARBINARY column as a Buffer: decoded as text, as every other engine returns it.
  return (r.rows as Array<Record<string, any>>).map((row) => Object.fromEntries(Object.entries(row).map(([k, v]) => [k, Buffer.isBuffer(v) ? v.toString('utf8') : v]))) as never;
}

/** Every row of every table the erasure does not itself write, as text — what an erasure leaves behind. */
async function dump(b: Backend): Promise<string[]> {
  const s = await storeOf(b);
  const out: string[] = [];
  for (const table of [...(await tablesOf(engineOf(s) as never))].sort()) {
    if (BY_ERASURE.has(table) || NOT_VISITED.has(table)) continue;
    for (const r of await rowsOf(s, table)) out.push(`${table}|${show(r)}`);
  }
  return out.sort();
}

/** A person's data in an organization: the rows the store's erasure visits for them (`PERSON_ROWS`, and the runs on their threads). */
async function personData(b: Backend, org: string, who: string): Promise<string[]> {
  const s = await storeOf(b);
  const out: string[] = [];
  for (const [table, where] of PERSON_ROWS) for (const r of await rowsOf(s, table, { org_id: org, ...where(who) })) out.push(`${table}|${show(r)}`);
  for (const t of await rowsOf(s, 'threads', { org_id: org, owner_subject_id: who })) {
    for (const r of await rowsOf(s, 'runs', { org_id: org, thread_id: t.thread_id })) out.push(`runs|${show(r)}`);
  }
  return [...new Set(out)].sort();
}

/** The person a run is placed under on the store (`runs.subject_id`), or undefined with no such run. */
async function personOf(b: Backend, runId: string, org = ''): Promise<string | null | undefined> {
  const r = (await rowsOf(await storeOf(b), 'runs', { org_id: org, run_id: runId }))[0];
  return r ? (r.subject_id ?? null) : undefined;
}

/** Every run of `org` placed under `who` on the store — the expected answer of a person's run list. */
async function runsNamedBy(b: Backend, who: string, org = ''): Promise<string[]> {
  return (await rowsOf(await storeOf(b), 'runs', { org_id: org, subject_id: who })).map((r) => String(r.run_id)).sort();
}

/** A run list walked to its end, page by page. */
async function walk(storage: Storage, q: { resourceId?: string; threadId?: string; order?: 'asc' | 'desc' }, limit = 2): Promise<string[]> {
  const j = toJournal(storage.runs);
  const out: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await j.listRunsPaged!({ ...q, limit, ...(cursor ? { cursor } : {}) });
    out.push(...page.items.map((r) => r.runId));
    cursor = page.nextCursor;
  } while (cursor);
  return out;
}

/** A run born by the engine's own writes (its frozen owner and thread, and an answered step saying `secret`). */
const bornRun = async (journal: any, runId: string, who: string, secret: string, threadId?: string) => {
  if (threadId) await admitThreadRun(journal, undefined, threadId, user(who));
  const epoch = await seedModelStep(journal, runId, { role: 'assistant', content: [{ type: 'text', text: `${secret} said something` }], finishReason: 'stop' }, { caller: user(who), end: 'none', ...(threadId ? { threadId } : {}) });
  // The engine freezes the run's request at its start (a run a fork or a rollover is made from has one).
  const s = await scopeOf(journal, 'bornRun');
  expect(await s.store.messages.freezeInput({ ...s.at, runId, attemptEpoch: epoch, freeze: { input: { prompt: 'hello' }, origin: 'host' } as never })).toBe('frozen');
  await completeRunOnStore(journal, runId, epoch);
};

/**
 * What a 0.18 process and a writer that is not the engine left, written into the old-layout journal BEFORE the upgrade
 * (an older process's statements; S4/S5: runs and owner records with no engine behind them, journal-kept messages).
 */
const oldWorld: OldWriter = async (j) => {
  await j.put('ay-old1:input', input({ resourceId: 'ayse', threadId: 'ay-old-th' }));
  await j.put('ay-old1:model:0', { text: 'AYSE old process' });
  await j.put('ay-old2:input', input({ resourceId: 'ayse' }));
  await j.put('ay-old2:model:0', { text: 'AYSE old process, no thread' });
  await j.put(threadOwnerKey('ay-old-th'), { at: 1, resourceId: 'ayse' });
  await j.put(memKey('ay-old-th', 'messages'), [{ role: 'user', text: 'AYSE kept in the journal' }]);
  // …and a thread only its record leads to: no run of hers on it, no memory store row.
  await j.put(threadOwnerKey('ay-old-only-th'), { at: 1, resourceId: 'ayse' });
  await j.put(memKey('ay-old-only-th', 'messages'), [{ role: 'user', text: 'AYSE reached by its owner record alone' }]);
  // S5 — a writer that is not the engine.
  await j.put('ext-1:input', input({ resourceId: 'ayse', threadId: 'ext-th' }));
  await j.put('ext-1:model:0', { text: 'AYSE from another writer' });
  await j.put(threadOwnerKey('ext-th'), { at: 1, resourceId: 'ayse' });
  await j.put(memKey('ext-th', 'messages'), [{ role: 'user', text: 'AYSE another writer kept this' }]);
  await j.put('bob-old:input', input({ resourceId: 'bob', threadId: 'bob-th' }));
  await j.put('bob-old:model:0', { text: 'BOB old process' });
  const old = await legacy018();
  for (const org of ['acme', 'globex']) {
    const oj = old.withOrg(j, org);
    const tag = `${org.toUpperCase()}-AYSE`;
    await oj.put(`${org}-ay-old:input`, input({ resourceId: 'ayse', threadId: `${org}-th` }));
    await oj.put(`${org}-ay-old:model:0`, { text: `${tag} old process` });
    await oj.put(threadOwnerKey(`${org}-old-th`), { at: 1, resourceId: 'ayse' });
    await oj.put(memKey(`${org}-old-th`, 'messages'), [{ role: 'user', text: `${tag} kept in the journal` }]);
  }
};

/**
 * The world. Every secret names whose it is, so what survives is read off the dump. `AYSE` is the root
 * ayse's; `ACME-AYSE` is ayse's in organization acme (somebody else); `GLOBEX-AYSE` in globex; `BOB` and
 * `EVIL` are other people. Where the engine can hold a 0.18 world (SQLite), the older process's rows were written
 * first and moved by the upgrade, and every cell asks the same question of them; elsewhere the world is the engine's.
 */
async function world(make: (old?: OldWriter) => Promise<Backend>): Promise<{ b: Backend; forkId: string; rolloverId: string }> {
  const b = await make(oldWorld);
  const s = b.storage;
  await s.init?.();
  const j = toJournal(s.runs);
  const mem = s.memory; // a store without a memory port keeps its threads in the journal
  // S1 — runs the engine wrote: on two threads, without a thread, on a cloned sub-thread.
  for (let i = 0; i < 4; i++) await bornRun(j, `ay-r${i}`, 'ayse', 'AYSE', `ay-th-${i % 2}`);
  await bornRun(j, 'ay-nothread', 'ayse', 'AYSE');
  await mem?.upsertThread({ id: 'ay-th-0', resourceId: 'ayse', createdAt: 1, updatedAt: 1 });
  await mem?.upsertThread({ id: 'ay-th-1', resourceId: 'ayse', createdAt: 1, updatedAt: 1 });
  await mem?.upsertThread({ id: 'ay-clone', resourceId: 'ayse', parentThreadId: 'ay-th-0', createdAt: 2, updatedAt: 2 });
  await bornRun(j, 'ay-clone-r', 'ayse', 'AYSE', 'ay-clone');
  // S7 — a fork and a rollover of ayse's runs.
  const forkId = (await forkRun(j as any, 'ay-r0', 1, 'ay-fork')).newRunId;
  const rolloverId = (await rolloverRun(j, 'ay-r1')).newRunId;
  // Other people: bob, a namesake whose id starts with bob's.
  await bornRun(j, 'bob-r1', 'bob', 'BOB', 'bob-th');
  await bornRun(j, 'evil-r1', 'bob:evil', 'EVIL', 'evil-th');
  // S3 — the same id in two organizations: somebody else in each, and not the root's ayse.
  for (const org of ['acme', 'globex']) {
    if (!b.old) await registerOrganizationOnStore(j, org);
    await bornRun(withOrg(j, org), `${org}-ay-1`, 'ayse', `${org.toUpperCase()}-AYSE`, `${org}-th`);
  }
  return { b, forkId, rolloverId };
}

/** The rows carrying `tag` as a whole word: `AYSE` is not found inside `ACME-AYSE`. */
const has = (rows: string[], tag: string) => rows.filter((r) => new RegExp(`(^|[^A-Z-])${tag} `).test(r));

for (const [name, make] of BACKENDS) {
  describe(`a person's runs and threads, by relation — ${name}`, () => {
    it('places what this version writes — and what an older process wrote, once the upgrade moved it — under its person on the store (the world the scenarios run on)', async () => {
      const { b } = await world(make);
      expect(await personOf(b, 'ay-r0')).toBe('ayse');
      expect(await personOf(b, 'ay-fork')).toBe('ayse');        // S7
      expect(await personOf(b, 'bob-r1')).toBe('bob');
      expect(await personOf(b, 'ay-r0', 'acme')).toBeUndefined(); // another organization's: not this scope
      if (!b.old) return;
      expect(await personOf(b, 'ext-1')).toBe('ayse');          // S5: a writer that is not the engine
      expect(await personOf(b, 'ay-old1')).toBe('ayse');        // the older process's, now placed by the upgrade
      expect(await personOf(b, 'bob-old')).toBe('bob');
    });

    it('S2: my runs — exactly the person\'s runs, page after page, in both orders; a thread\'s likewise', async () => {
      const { b, forkId, rolloverId } = await world(make);
      if (b.rowValues === false) return;
      const expected = await runsNamedBy(b, 'ayse');
      // The expectation is the store's own answer; it holds the runs this test is about.
      for (const id of [...(b.old ? ['ay-old1', 'ay-old2', 'ext-1'] : []), 'ay-nothread', 'ay-clone-r', forkId, rolloverId]) expect(expected).toContain(id);
      const asc = await walk(b.storage, { resourceId: 'ayse' });
      expect([...asc].sort()).toEqual(expected);
      expect(new Set(asc).size).toBe(asc.length);                 // no run twice across pages
      const desc = await walk(b.storage, { resourceId: 'ayse', order: 'desc' });
      expect(desc).toEqual([...asc].reverse());
      if (b.old) expect((await walk(b.storage, { threadId: 'ay-old-th' })).sort()).toEqual(['ay-old1']);
      expect((await walk(b.storage, { threadId: 'ay-th-0' })).sort()).toEqual(['ay-fork', 'ay-r0', 'ay-r2']);
      expect((await walk(b.storage, { resourceId: 'bob' })).sort()).toEqual(b.old ? ['bob-old', 'bob-r1'] : ['bob-r1']);
    });

    it('S1, S4, S5, S7: erasing a person removes every run and thread of theirs — older process\'s included — and nothing of anyone else', async () => {
      const { b } = await world(make);
      const before = await dump(b);
      // Exactly the root ayse's rows the world seeds: the engine's six runs' step rows, their fork's and rollover's steps and
      // one frozen-input row (7 steps + 1 run_details = 8); the upgraded 0.18 world adds three runs' steps and three
      // journal-kept messages' rows (3 + 3 = 6): 14.
      expect(has(before, 'AYSE').length).toBe(b.old ? 14 : 8);
      expect((await personData(b, '', 'ayse')).length).toBeGreaterThan(0);
      const report = await eraseSubject(b.storage, 'ayse');
      const after = await dump(b);
      expect(has(after, 'AYSE'), JSON.stringify(has(after, 'AYSE'))).toEqual([]);
      // Nothing the erasure visits for her is left (the root's; an organization's namesake is somebody else).
      expect(await personData(b, '', 'ayse')).toEqual([]);
      // S4/S5: the owner records went, with the threads they lead to.
      const s = await storeOf(b);
      for (const t of b.old ? ['ay-old-th', 'ay-old-only-th', 'ext-th'] : []) expect(await rowsOf(s, 'threads', { org_id: '', thread_id: t })).toEqual([]);
      // A thread whose record names ayse and that no store held is reported, never silently dropped —
      // on a store without a memory, the engine's threads (their messages lived nowhere here).
      expect(report.unreachedThreads).toEqual(b.storage.memory ? [] : ['ay-clone', 'ay-th-0', 'ay-th-1']);
      // Nothing of anyone else: every other person's row is still there, byte for byte.
      for (const tag of ['BOB', 'EVIL', 'ACME-AYSE', 'GLOBEX-AYSE']) expect(has(after, tag)).toEqual(has(before, tag));
    });

    it('S3: erasing a person inside an organization takes theirs there, and neither the root\'s namesake nor another organization\'s', async () => {
      const { b } = await world(make);
      const before = await dump(b);
      expect((await personData(b, 'acme', 'ayse')).length).toBeGreaterThan(0);
      await eraseSubject(b.storage, 'ayse', { orgId: 'acme' });
      const after = await dump(b);
      expect(has(after, 'ACME-AYSE')).toEqual([]);
      const left = await personData(b, 'acme', 'ayse');
      expect(left, left.join('\n')).toEqual([]);
      if (b.old) expect(await rowsOf(await storeOf(b), 'threads', { org_id: 'acme', thread_id: 'acme-old-th' })).toEqual([]);
      for (const tag of ['AYSE', 'GLOBEX-AYSE', 'BOB']) expect(has(after, tag)).toEqual(has(before, tag));
      // The organization's own listing of its person before and after.
      const acme = withOrg(toJournal(b.storage.runs), 'acme');
      expect((await acme.listRunsPaged!({ resourceId: 'ayse', limit: 10 })).items).toEqual([]);
      const globex = withOrg(toJournal(b.storage.runs), 'globex');
      expect((await globex.listRunsPaged!({ resourceId: 'ayse', limit: 10 })).items.map((r) => r.runId).sort()).toEqual(b.old ? ['globex-ay-1', 'globex-ay-old'] : ['globex-ay-1']);
    });

    it('S4b: a thread an older process REWROTE to another person belongs to that person, and their erasure takes it', async () => {
      const b = await make(async (j) => {
        // 0.18: the record is written under ayse, then handed to carl by a second write.
        await j.put(threadOwnerKey('mv-th'), { at: 1, resourceId: 'ayse' });
        await j.put(memKey('mv-th', 'messages'), [{ role: 'user', text: 'CARL kept on a moved thread' }]);
        await j.put(threadOwnerKey('mv-th'), { at: 2, resourceId: 'carl' });
      });
      await b.storage.init?.();
      const j = toJournal(b.storage.runs);
      // Where no 0.18 world can exist, the thread is carl's by his run on it.
      if (!b.old) await bornRun(j, 'mv-run', 'carl', 'CARL', 'mv-th');
      const s = await storeOf(b);
      expect((await rowsOf(s, 'threads', { org_id: '', thread_id: 'mv-th' }))[0]?.owner_subject_id ?? 'carl').toBe('carl');
      await eraseSubject(b.storage, 'carl');
      const lt = await rowsOf(s, 'threads', { org_id: '', thread_id: 'mv-th' });
      expect(lt, show(lt)).toEqual([]);
      expect(has(await dump(b), 'CARL')).toEqual([]);
      expect(await personData(b, '', 'carl')).toEqual([]);
    });

    it('S8: the thread gate sees a run moved onto a thread — another person is refused', async () => {
      const b = await make(async (j) => {
        await j.put('seed:input', input({ resourceId: 'zed' }));                        // the scope is not empty
        await j.put('rw3:input', input({ resourceId: 'carl', threadId: 'rw-tA' }));
        await j.put('rw3:input', input({ resourceId: 'carl', threadId: 'rw-tB' }));     // an older process moved it
      });
      await b.storage.init?.();
      const j = toJournal(b.storage.runs);
      if (!b.old) await bornRun(j, 'rw3', 'carl', 'CARL', 'rw-tB');
      expect(await personOf(b, 'rw3')).toBe('carl');
      await expect(admitThreadRun(j, undefined, 'rw-tB', user('dave'))).rejects.toThrow();
    });

    it('S1d: the upgrade leaves no 0.18 journal row of a person (a step\'s record, a journal-kept message), before or after their erasure', async () => {
      const { b } = await world(make);
      if (!b.old) return;
      const s = await storeOf(b);
      const mine = async () => (await rowsOf(s, 'run_journal')).map((r) => `run_journal|${show(r)}`).filter((r) => has([r], 'AYSE').length);
      expect(await mine()).toEqual([]);      // the upgrade deleted every row it moved: nothing for the erasure to miss
      await eraseSubject(b.storage, 'ayse');
      expect(await mine()).toEqual([]);
    });

    if (name !== 'InMemory') {
      it('the upgrade placed the older rows; every answer is the same after a second upgrade, which does nothing', async () => {
        const { b } = await world(make);
        if (b.rowValues === false || !b.old) return;       // no older rows (the other engines: no older version ever wrote one)
        const myRuns = await walk(b.storage, { resourceId: 'ayse' });
        const myThreads = await personData(b, '', 'ayse');
        expect(await personOf(b, 'ay-old1')).toBe('ayse');
        expect(await personOf(b, 'bob-old')).toBe('bob');
        const again = await b.upgradeAgain!();
        expect(again.steps.filter((x) => x.state === 'ran')).toEqual([]);
        expect(await walk(b.storage, { resourceId: 'ayse' })).toEqual(myRuns);
        expect(await personData(b, '', 'ayse')).toEqual(myThreads);
      });
    }
  });
}

describe('4B-F3: a custom journal written to the older listing contract (no threadId filter) is refused loudly', () => {
  // A third-party journal: listRunsPaged honours the filters it knew before this release and ignores threadId.
  const olderContract = () => {
    const inner = new InMemoryStorage();
    const runs = new Proxy(inner.runs, {
      get(t, k, r) {
        // RunJournal.listRuns — what toJournal pages through — passing on only the filters it knew.
        if (k === 'listRuns') return (q: Record<string, unknown> = {}) => { const { threadId: _ignored, ...rest } = q; return t.listRuns(rest as never); };
        const v = Reflect.get(t, k, r);
        return typeof v === 'function' ? v.bind(t) : v;
      },
    });
    return { inner, wrapped: { ...inner, runs, memory: inner.memory } as unknown as InstanceType<typeof InMemoryStorage> };
  };

  for (const scope of ['root', 'acme'] as const) it(`a journal that is not a store's (a wrapper around one) is refused loudly by the journal, the gate and the erasure (${scope}, PL75d)`, async () => {
    const { inner, wrapped } = olderContract();
    const root = toJournal(inner.runs);
    if (scope === 'acme') await registerOrganizationOnStore(root, 'acme');
    const j = scope === 'acme' ? withOrg(root, 'acme') : root;
    // What the person has on the store: a run of ayse's on tA, so the refusals below are not about an empty store.
    await bornRun(j, 'a1', 'ayse', 'AYSE', 'tA');
    expect((await j.listRunsPaged!({ resourceId: 'ayse', limit: 10 })).items.map((r) => r.runId)).toEqual(['a1']);
    // A journal that is not a store's (a wrapper around one, a third party's) has no port: the engine refuses it loudly
    // rather than answer from records it cannot read — the journal, the gate and the erasure alike.
    expect(() => toJournal(wrapped.runs)).toThrow(TypeError);
    const gate = new Proxy(j, { get: (t, k, r) => { const v = Reflect.get(t, k, r); return typeof v === 'function' ? v.bind(t) : v; } });
    await expect(admitThreadRun(gate, undefined, 'tB', user('bob'))).rejects.toBeInstanceOf(StorePortMissingError);
    await expect(eraseSubject(wrapped as never, 'ayse', scope === 'acme' ? { orgId: 'acme' } : {})).rejects.toBeInstanceOf(TypeError);
    // Nothing of hers was taken by the refused erasure.
    expect((await j.listRunsPaged!({ resourceId: 'ayse', limit: 10 })).items.map((r) => r.runId)).toEqual(['a1']);
  });
});

describe('S6: an erasure whose run listing fails throws — it does not report success', () => {
  it('purgeResource rejects when the person\'s run listing fails, and the run is still there to retry', async () => {
    const s = new InMemoryStorage();
    const j = toJournal(s.runs);
    await bornRun(j, 'r1', 'ayse', 'AYSE');
    // The failing read is the store's own (a hand-made Proxy over the journal has no port): injected where the erasure lists her runs.
    const { store } = await scopeOf(j, 'S6');
    const listing = vi.spyOn(store.reads as never, 'listAllRuns' as never).mockRejectedValue(new Error('connection reset while listing') as never);
    try {
      await expect(purgeResource(j, 'ayse')).rejects.toThrow(/connection reset/);
      expect(listing, 'the erasure listed her runs through the store').toHaveBeenCalled();
    } finally { listing.mockRestore(); }
    expect((await j.readRun('r1')).length, 'her run is still there to retry').toBeGreaterThan(0);
  });
});
