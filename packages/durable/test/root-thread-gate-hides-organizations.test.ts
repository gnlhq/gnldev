// The ROOT's thread question reads the root's runs only (ADR-0001: "In the root scope, every
// organization's rows are hidden").
//
// An organization's run sits physically in the root journal as `org:<id>:<runId>`, and its summary's
// `threadId` is the BARE id the organization chose. While a scope has no `thread:records:v1` mark, the
// owner of a thread with no record is derived from the runs on it — and the root asked the raw journal,
// which lists every organization's runs too. So:
//
//  F1 an organization's thread `T` decided who may use the ROOT thread `T`: a root user starting `T`
//     (which does not exist at the root) was refused with ThreadOwnerMismatchError, and a ROOT owner
//     record naming the organization's person was written. Through the whole engine (`createGnl`) and
//     through the bare gate (`admitThreadRun`), the door chat and AG-UI call too.
//  F2 a root erasure (`eraseSubject` without `orgId`) asked the same question and saw two owners on a
//     legacy thread (the root person's run and the organization's run on its own `T`): the thread was
//     ruled staff's, the person's journal-kept messages survived, and a staff record was written at the
//     root because of the organization's data.
//
// Controls keep the promises the fix must not weaken: the root still reads ITS OWN legacy runs; an
// organization's gate still reads ITS OWN; a root erasure still leaves every organization's rows alone.
//
// Nothing here runs `storage.upgrade()`: the root is unmarked on purpose, as on a fresh deployment where
// an organization runs first. Stores: InMemory, Sqlite, Postgres on pg-mem; with GNL_PG_URL also a real
// Postgres, in a database this file creates and drops. The "older process" writes with the previous
// version's statements (no relation columns), as in erase-relations.test.ts.
import { describe, it, expect, afterAll } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import {
  InMemoryStorage, toJournal, eraseSubject, admitThreadRun, threadOwnerOf, withOrg, stampFormat,
  scopeConfigToOrg, type Storage,
} from '../src/index.js';
import { seedModelStep, seedRun, upgraded018 } from './store-seed.js';
import { scopeOf } from '../src/store-scope.js';
import { everyRowAsText } from './every-row.js';
import { engineOf } from '../src/store/port.js';
import { tablesOf } from '../src/store/scheduler/installed.js';
import type { MongoEngine } from '../src/store/mongo-engine.js';
import { createGnl } from '../src/registry.js';
import { user } from '../src/run-identity.js';
import { SqliteStorage } from '../src/sqlite-storage.js';
import { PostgresStorage } from '../src/postgres-storage.js';
import { mysqlStores, mongoStores } from './real-backends.js';
import { legacy018 } from './legacy-018.js';
import { createMockModel, finalTextResult } from './mock.js';
import { registerOrganizationOnStore } from '../src/index.js';

const PG_URL = process.env.GNL_PG_URL;
const ends: Array<() => Promise<void> | void> = [];
afterAll(async () => { for (const e of ends.reverse()) await e(); });

interface Backend {
  storage: Storage;
}

function pgBackend(pool: { query(text: string, values?: unknown[]): Promise<unknown> }): Backend {
  return { storage: new PostgresStorage({ pool: pool as never }) };
}

let realDb: { url: string } | undefined;
let schemaSeq = 0;
async function realPgBackend(): Promise<Backend> {
  if (!realDb) {
    const name = `gnl_root_gate_${process.pid}_${Date.now().toString(36)}`;
    const admin = new pg.Pool({ connectionString: PG_URL, max: 1 });
    admin.on('error', () => {});
    await admin.query(`CREATE DATABASE ${name}`);
    const u = new URL(PG_URL!);
    u.pathname = `/${name}`;
    realDb = { url: u.toString() };
    ends.push(async () => {
      await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      await admin.end();
    });
  }
  const schema = `s${schemaSeq++}`;
  const setup = new pg.Pool({ connectionString: realDb.url, max: 1 });
  await setup.query(`CREATE SCHEMA ${schema}`);
  await setup.end();
  const pool = new pg.Pool({ connectionString: realDb.url, max: 4, options: `-c search_path=${schema}` });
  pool.on('error', () => {});
  ends.push(() => pool.end());
  return pgBackend(pool);
}

// pg-mem is refused by name: Postgres is the real server's cell below (GNL_PG_URL).
const BACKENDS: Array<[string, () => Promise<Backend>]> = [
  ['InMemory', async () => ({ storage: new InMemoryStorage() })],
  ['Sqlite', async () => { const dir = mkdtempSync(join(tmpdir(), 'gnl-root-gate-')); const storage = new SqliteStorage(join(dir, 'shared.db')); ends.push(() => { storage.close?.(); rmSync(dir, { recursive: true, force: true }); }); return { storage }; }],
];
if (PG_URL) BACKENDS.push(['Postgres (real)', realPgBackend]);
// MySQL / MariaDB / MongoDB: no older version ever wrote one.
for (const [name, make] of [...mysqlStores(' (real)'), ...mongoStores(' (real)')]) BACKENDS.push([name, async () => { const storage = await make(); ends.push(() => storage.close()); return { storage }; }]);

const input = (fields: Record<string, unknown>) => stampFormat({ at: 1, ...fields });
const echo = () => createMockModel(async () => finalTextResult('ok'));

/** Runs `fn`; answers `'admitted'` or the refusal's message. */
async function outcome(fn: () => Promise<unknown>): Promise<string> {
  try { await fn(); return 'admitted'; } catch (e) { return `refused: ${(e as Error).message}`; }
}

/** Whose a thread is on the store, in `org` ('' = the root): its owner, or undefined when there is no such thread. */
const ownerOnStore = async (s: Storage, threadId: string, org = ''): Promise<string | undefined> => {
  const j = toJournal(s.runs);
  return (await threadOwnerOf(org ? withOrg(j, org) : j, undefined, threadId)).owner;
};

interface Held { org?: string; runId: string; who: string; thread: string }
/**
 * A store that holds `runs`. On Sqlite they are written as 0.18 wrote them (an input record under the run's key, in the
 * root journal or an organization's) and moved by the store's upgrade; elsewhere no 0.18 world can exist, so each run is
 * born through the engine's admission with its owner and thread. Either way the question asked of it is the same.
 */
async function holding(name: string, make: () => Promise<Backend>, runs: Held[]): Promise<Storage> {
  if (name === 'Sqlite') {
    const old = await legacy018();
    const { storage } = await upgraded018(async (o) => {
      for (const r of runs) {
        const jr = r.org ? old.withOrg(o, r.org) : o;
        await jr.put(`${r.runId}:input`, input({ resourceId: r.who, threadId: r.thread }));
        await jr.put(`${r.runId}:model:0`, { text: `${r.who.toUpperCase()} said something` });
      }
    });
    return storage;
  }
  const { storage } = await make();
  await storage.init?.();
  const j = toJournal(storage.runs);
  for (const org of new Set(runs.map((r) => r.org).filter(Boolean) as string[])) await registerOrganizationOnStore(j, org);
  for (const r of runs) {
    await seedModelStep(r.org ? withOrg(j, r.org) : j, r.runId, { text: `${r.who.toUpperCase()} said something` }, { caller: user(r.who, r.org), threadId: r.thread, end: 'completed' });
  }
  return storage;
}

/** The rows of `table` for `org` (every column), through the store, on whichever engine it is. */
async function tableRows(s: Storage, table: string, where: Record<string, string>): Promise<Array<Record<string, any>>> {
  const e = engineOf((await scopeOf(toJournal(s.runs), 'root-gate')).store);
  if (e.family !== 'sql') return (await (e as MongoEngine).coll(table).find(where).toArray()).map(({ _id, ...r }: any) => r);
  const cols = Object.keys(where);
  const d = e.dialect;
  return (await e.query(`SELECT * FROM ${d.table(table)} WHERE ${cols.map((c, i) => `${d.id(c)} = $${i + 1}`).join(' AND ')}`, Object.values(where))).rows as never;
}
const everyRow = (s: Storage) => everyRowAsText(toJournal(s.runs));
const runIdsOf = async (s: Storage, org: string) => (await tableRows(s, 'runs', { org_id: org })).map((r) => String(r.run_id)).sort();
const threadIdsOf = async (s: Storage, org: string) => (await tableRows(s, 'threads', { org_id: org })).map((r) => String(r.thread_id)).sort();

/** The gate as every door takes it: the ask (`admitThreadRun` writes nothing), then the run's admission that claims. */
let entered = 0;
const enter = (j: any, threadId: string, caller: any) => outcome(async () => {
  await admitThreadRun(j, undefined, threadId, caller);
  await seedRun(j, `enter-${++entered}`, { caller, threadId });
});

for (const [name, make] of BACKENDS) {
  describe(`${name}: the root's thread question reads the root's runs only`, () => {
    it('F1, the whole engine: an organization\'s thread T does not decide who uses the ROOT thread T', async () => {
      const { storage } = await make();
      await storage.init?.();
      const config = { storage, agents: { a: { model: echo() } } };
      await createGnl(scopeConfigToOrg(config, 'acme').config).run('a', { runId: 'acme-r1', prompt: 'hi', threadId: 'T', caller: user('ayse', 'acme') });
      // The root has no thread T: dave opens it.
      const root = createGnl(config);
      expect(await outcome(() => root.run('a', { runId: 'root-r1', prompt: 'hi', threadId: 'T', caller: user('dave') }))).toBe('admitted');
      expect(await ownerOnStore(storage, 'T')).toBe('dave');
      // …and it stays his: the root's own ayse (a different person) is refused on it.
      expect(await outcome(() => root.run('a', { runId: 'root-r2', prompt: 'hi', threadId: 'T', caller: user('ayse') }))).toMatch(/refused: .*different resourceId/);
      // Control: the organization's thread is still its own person's, and closed to its other users.
      const acme = createGnl(scopeConfigToOrg(config, 'acme').config);
      expect(await outcome(() => acme.run('a', { runId: 'acme-r2', prompt: 'again', threadId: 'T', caller: user('ayse', 'acme') }))).toBe('admitted');
      expect(await outcome(() => acme.run('a', { runId: 'acme-r3', prompt: 'x', threadId: 'T', caller: user('bob', 'acme') }))).toMatch(/refused: .*different resourceId/);
    });

    it('F1, the bare gate: an organization\'s run does not own the root thread, nor make the root\'s record', async () => {
      const s = await holding(name, make, [{ org: 'globex', runId: 'g1', who: 'carl', thread: 'TG' }]);
      const j = toJournal(s.runs);
      expect(await outcome(() => admitThreadRun(j, undefined, 'TG', user('dave')))).toBe('admitted');
      expect(await ownerOnStore(s, 'TG')).toBeUndefined();       // the root holds no thread TG: nothing was written for it
      await seedRun(j, 'root-g', { caller: user('dave'), threadId: 'TG' });
      expect(await ownerOnStore(s, 'TG')).toBe('dave');
      // The organization's own gate still reads its own run: carl's thread, closed to bob.
      const gj = withOrg(j, 'globex');
      expect(await outcome(() => admitThreadRun(gj, undefined, 'TG', user('bob', 'globex')))).toMatch(/refused: .*different resourceId/);
      expect(await ownerOnStore(s, 'TG', 'globex')).toBe('carl');
    });

    it('control: the root still reads its OWN runs, with an organization\'s run on the same id beside them', async () => {
      const s = await holding(name, make, [{ runId: 'r0', who: 'carl', thread: 'TR' }, { org: 'acme', runId: 'a0', who: 'dave', thread: 'TR' }]);
      const j = toJournal(s.runs);
      expect(await outcome(() => admitThreadRun(j, undefined, 'TR', user('dave')))).toMatch(/refused: .*different resourceId/);
      expect(await ownerOnStore(s, 'TR')).toBe('carl');
      expect(await outcome(() => admitThreadRun(j, undefined, 'TR', user('carl')))).toBe('admitted');
    });

    it('a root holding no run of its own is marked complete on first contact, whatever organizations hold', async () => {
      const s = await holding(name, make, [{ org: 'acme', runId: 'a0', who: 'bob', thread: 'TX' }]);
      const j = toJournal(s.runs);
      // `thread:records:v1`, the scope's "complete" mark, is no longer written (IN4); what it protected is that the root's
      // first contact with a thread is decided without the organizations' runs: dave's new thread is his, from his admission.
      expect(await enter(j, 'new-thread', user('dave'))).toBe('admitted');
      expect(await ownerOnStore(s, 'new-thread')).toBe('dave');
      // The organization's scope is its own: it holds its own thread TX, and none of the root's.
      expect(await ownerOnStore(s, 'TX', 'acme')).toBe('bob');
      expect((await threadOwnerOf(withOrg(j, 'acme'), undefined, 'new-thread')).exists).toBe(false);
      // (The scope's "complete" mark is no longer a key at all: CHANGELOG, "no longer `thread:records:v1`". The two asks
      // above, on the store's thread rows, are what it protected.)
    });

    it('F2: a root erasure takes the person\'s thread although an organization has a run on the same id', async () => {
      const s = await holding(name, make, [{ runId: 'r1', who: 'ayse', thread: 'T' }, { org: 'acme', runId: 'a1', who: 'bob', thread: 'T' }]);
      const orgBefore = { runs: await runIdsOf(s, 'acme'), threads: await threadIdsOf(s, 'acme') };
      expect(orgBefore).toEqual({ runs: ['a1'], threads: ['T'] });
      expect((await everyRow(s)).filter((l) => /ayse/i.test(l)).length, 'ayse is in the store before the erasure').toBeGreaterThan(0);
      await eraseSubject(s, 'ayse');
      expect((await everyRow(s)).filter((l) => /ayse/i.test(l)), 'no row of any table names the erased person').toEqual([]);
      // Nothing of the root's person is left at the root: no run, no thread (the thread row the organization's run made is the organization's).
      expect(await runIdsOf(s, '')).toEqual([]);
      expect(await threadIdsOf(s, '')).toEqual([]);
      // No record at the root for a thread the root never decided from acme's data.
      expect(await ownerOnStore(s, 'T')).toBeUndefined();
      // Root erasure never touches an organization: every acme row is still there.
      expect({ runs: await runIdsOf(s, 'acme'), threads: await threadIdsOf(s, 'acme') }).toEqual(orgBefore);
      expect(await ownerOnStore(s, 'T', 'acme')).toBe('bob');
    });

    it('F2 control, the organization\'s own erasure still sees its own runs', async () => {
      const s = await holding(name, make, [{ runId: 'r1', who: 'bob', thread: 'T' }, { org: 'acme', runId: 'a1', who: 'bob', thread: 'T' }]);
      const ofAcmeBob = (l: string) => /org_id=acme\b/.test(l) && /bob/i.test(l);
      expect((await everyRow(s)).filter(ofAcmeBob).length, "the organization's bob is in the store before the erasure").toBeGreaterThan(0);
      await eraseSubject(s, 'bob', { orgId: 'acme' });
      // the organization's bob is gone from the organization's rows; the root's bob (somebody else) keeps his
      expect((await everyRow(s)).filter(ofAcmeBob), "no row of the organization's names its erased person").toEqual([]);
      expect(await runIdsOf(s, 'acme')).toEqual([]);
      expect(await threadIdsOf(s, 'acme')).toEqual([]);
      // …and the root's bob, somebody else, keeps everything.
      expect(await runIdsOf(s, '')).toEqual(['r1']);
      expect(await threadIdsOf(s, '')).toEqual(['T']);
    });
  });
}

describe('the root\'s first-contact probe is bounded', () => {
  it('a root with one old run under many organization runs: correct gate, bounded reads', async () => {
    const storage = new InMemoryStorage();
    const j = toJournal(storage.runs);
    await registerOrganizationOnStore(j, 'acme');
    await seedModelStep(j, 'r-old', { text: 'x' }, { caller: user('carl'), threadId: 'TR', end: 'completed' });
    const acme = withOrg(j, 'acme');
    for (let i = 0; i < 1200; i += 100) await Promise.all(Array.from({ length: 100 }, (_, k) => seedRun(acme, `a${i + k}`, { caller: user('bob', 'acme'), threadId: `A${i + k}` })));
    let reads = 0;
    const paged = j.listRunsPaged!.bind(j);
    (j as any).listRunsPaged = (q: any) => { reads++; return paged(q); }; // an in-place hook on the journal itself
    // A new root thread: dave opens it (the ask, then his run's admission), whatever acme's runs say, in at most 1 + 4 raw reads.
    expect(await enter(j, 'fresh', user('dave'))).toBe('admitted');
    expect(reads).toBeLessThanOrEqual(5);
    // The root's own thread is still decided from its own run.
    expect(await enter(j, 'TR', user('dave'))).toMatch(/refused: .*different resourceId/);
  });
});
