// ORPHAN DATA AT THE UPGRADE (owner decision, 4 Dec 2026, kararlar-ek.md "orphan data with no store row is closed to
// staff", and the coordinator's ruling on it: orphan data is the upgrade's, the runtime keeps "presence = the owner
// row"). In a db16 store such data exists only by an upgraded 0.18 store (an earlier version writing after the upgrade
// is not supported). The upgrade gives it its owner row, STAFF's, as 0.18 read it:
//   - a run with rows and no `:input` record (no owner derivable): its `runs` row, staff's, `owner_recorded` false —
//     the runs 0.18 listed in `gnl_runs` and the ones only their workflow registry record names (`wfrun:<id>`, no
//     `gnl_runs` row), in the root and in an organization;
//   - a thread with history (journal-kept messages, a semantic log) and no owner evidence: its `threads` row, staff's;
//     working memory alone is not history (0.18 asked the messages): such a thread is the first named caller's.
// Then, through the store as this version serves it: strangers (end users and calls that name nobody) racing staff's
// first run on it are never admitted and never handed its content; staff is admitted; a second upgrade writes
// nothing. On every store (each test's name carries the engine's; the MongoDB leg runs `-t mongodb`).
//
// ERASURE is separate from access: erasing a person on an upgraded store still takes what 0.18 erased of hers — her
// runs (one with no thread included) and the thread only her runs name — and leaves a staff thread that several
// people's runs share, as 0.18's `threadOwnerOf` left it (SQLite: the store served as this version serves an
// upgraded file, `served018`).
import { afterEach, describe, expect, it } from 'vitest';
import { stampFormat } from '../../../src/format.js';
import { legacy018 } from '../../legacy-018.js';
import { scopeOf } from '../../../src/store-scope.js';
import { engineOf } from '../../../src/store/port.js';
import { basic018 } from './fixtures/memory-log-0.18.js';
import { openStore, type OpenStoreOptions } from '../../../src/store/open.js';
import type { Store } from '../../../src/store/port.js';
import { journalBridge, orgView } from '../../../src/store/views.js';
import { upgradeFrom018 } from '../../../src/store/upgrade/upgrade.js';
import { runOwnerOf } from '../../../src/run-identity.js';
import { eraseSubject } from '../../../src/erase.js';
import { STAFF, UNKNOWN, user } from '../../../src/contract/identity.js';
import type { Caller } from '../../../src/identity-types.js';
import type { AdmitRunInput } from '../../../src/store/admission/types.js';
import { LEGS, legIt, TEST_KEY, type Leg } from '../harness.js';
import { served018 } from './fixture.js';

type Put = { put(k: string, v: unknown): Promise<void> };
const T = 180_000;

/** The PUBLISHED 0.18 storage class of the engine (today's classes make only the new store). */
async function storageOn(o: OpenStoreOptions): Promise<any> {
  const old = await legacy018();
  let s: any;
  switch (o.kind) {
    case 'sqlite': s = new old.SqliteStorage(o.path); break;
    case 'postgres': s = new ((await old.load('durable', 'postgres-storage.js')).PostgresStorage)({ connectionString: o.connectionString }); break;
    case 'mysql':
    case 'mariadb': s = new ((await old.load('durable', 'mysql-storage.js')).MysqlStorage)({ connectionString: o.connectionString }); break;
    case 'mongodb': s = new ((await old.load('durable', 'mongo-storage.js')).MongoStorage)({ connectionString: o.connectionString, ...(o.database ? { database: o.database } : {}) }); break;
  }
  await s.init?.();
  return s;
}

/** A 0.18 store on the leg, written through the published 0.18 storage class of that engine and its journal. */
async function write018(leg: Leg): Promise<OpenStoreOptions> {
  const o = { ...(await leg.fresh()).options, hmacKey: TEST_KEY, warn: () => undefined } as OpenStoreOptions;
  const s = await storageOn(o);
  try {
    const old = await legacy018();
    const j = old.toJournal(s.runs) as unknown as Put;
    const acme = old.withOrg(j as never, 'acme') as unknown as Put;
    // A run whose rows remain and whose record is gone: nobody derivable.
    // (A real run's model step lives on the store now, not under `<id>:model:<n>`: the 0.18 row is written as 0.18 kept it.)
    await j.put('legacy:model:0', { text: 'STAFF-SECRET' });
    // A workflow run its registry record and a step name, with no record: no `gnl_runs` row in 0.18.
    await j.put('wfrun:wf-orphan', { runId: 'wf-orphan', status: 'suspended' });
    await j.put('wf-orphan:wf:s', 'STAFF-DRAFT');
    await acme.put('wfrun:wf-o', { runId: 'wf-o', status: 'suspended' });
    await acme.put('wf-o:wf:s', 'ACME-DRAFT');
    // A control: a run its record gives to ayse.
    await j.put('r-ay:input', stampFormat({ prompt: 'p', resourceId: 'ayse' }));
    await j.put('r-ay:model:0', { text: 'x' });
    // A thread whose history is journal-kept with no owner evidence; one whose history is a semantic log; one with
    // only a working memory (not history).
    await basic018(j as never).append('T', [{ role: 'user', content: 'AYSE-SECRET-HISTORY' }] as never);
    await j.put('sem:S:log', { gnlLog: 1, parts: [JSON.stringify({ json: [{ text: 'AYSE-SEMANTIC', message: { role: 'user', content: 'AYSE-SEMANTIC' } }] })] });
    await basic018(j as never).setWorkingMemory('W', 'PROFILE');
  } finally {
    await s.close?.();
  }
  return o;
}

const outcome = (p: Promise<unknown>) => p.then(() => 'ADMITTED', (e: Error) => `REFUSED:${e.name}`);
const STRANGERS: Caller[] = [user('mallory'), user('eve'), user('ayse'), UNKNOWN, user('mallory'), UNKNOWN];

describe('the upgrade from 0.18: orphan data gets a STAFF owner row, and stays closed to everyone else', () => {
  const opened: Store[] = [];
  afterEach(async () => { for (const s of opened.splice(0)) await s.close().catch(() => undefined); });

  for (const leg of LEGS.filter((l) => !l.memory)) {
    legIt(leg, 'runs with no record and threads with history and no owner are staff\'s; strangers racing staff are never admitted or shown them; a second upgrade writes nothing', async () => {
      const o = await write018(leg);
      const first = await upgradeFrom018({ store: o });
      const runs = first.steps.find((x) => x.step === 'legacy-runs')!.detail as Record<string, any>;
      expect([...runs.recordless].sort()).toEqual(['legacy', 'org:acme:wf-o', 'wf-orphan']);
      const second = await upgradeFrom018({ store: o });
      expect(second.steps.every((x) => x.state === 'done')).toBe(true);

      const a = await openStore(o);
      const b = await openStore(o);
      opened.push(a, b);
      const ja = journalBridge(a) as never;
      // The owner rows the upgrade wrote.
      for (const id of ['legacy', 'wf-orphan']) expect(await runOwnerOf(ja, id), id).toMatchObject({ state: 'owned', owner: { kind: 'staff' }, recorded: false });
      expect(await runOwnerOf(orgView(ja, 'acme') as never, 'wf-o')).toMatchObject({ state: 'owned', owner: { kind: 'staff' }, recorded: false });
      expect(await runOwnerOf(ja, 'r-ay')).toMatchObject({ state: 'owned', owner: { kind: 'user', id: 'ayse' } });
      expect(await a.memory.threadOwnership({ orgId: '', threadId: 'T' })).toMatchObject({ exists: true, staffClaimed: true });
      expect(await a.memory.threadOwnership({ orgId: '', threadId: 'S' })).toMatchObject({ exists: true, staffClaimed: true });
      expect((await a.memory.threadOwnership({ orgId: '', threadId: 'W' })).owner).toBeUndefined();
      expect(await a.memory.threadOwnership({ orgId: '', threadId: 'W' })).not.toMatchObject({ staffClaimed: true });

      // The admission (§8 "admit a run", the one every entry ends in, its owner rule under the row's lock): strangers
      // racing staff's own entry, over two connections. The engine's entry over a served upgraded store (its gates, the
      // content replay) is the SQLite cells' (thread-owner-underivable, engine-caller "legacy", run-owner rows-only).
      const enter = (s: Store, runId: string, caller: Caller, extra: Partial<AdmitRunInput> = {}) =>
        outcome(s.admission.admit({ orgId: '', runId, caller, kind: 'agent', startedBy: 'direct', entityName: 'a', ...extra }));
      const race = await Promise.all([...STRANGERS.map((c, i) => enter(i % 2 ? b : a, 'legacy', c)), enter(b, 'legacy', STAFF)]);
      expect(race.slice(0, STRANGERS.length)).toEqual(STRANGERS.map(() => 'REFUSED:RunOwnerMismatchError'));
      expect(race[STRANGERS.length]).toBe('ADMITTED');
      expect(await runOwnerOf(ja, 'legacy')).toMatchObject({ state: 'owned', owner: { kind: 'staff' } });
      expect(await enter(a, 'wf-orphan', user('mallory'))).toBe('REFUSED:RunOwnerMismatchError');
      expect(await outcome(a.admission.admit({ orgId: 'acme', runId: 'wf-o', caller: user('mallory', 'acme'), kind: 'agent', startedBy: 'direct', entityName: 'a' }))).toBe('REFUSED:RunOwnerMismatchError');
      // The threads: strangers racing staff's run on each, never admitted.
      for (const t of ['T', 'S']) {
        const tr = await Promise.all([...STRANGERS.map((c, i) => enter(i % 2 ? b : a, `${t}-s${i}`, c, { threadId: t })), enter(b, `${t}-ops`, STAFF, { threadId: t })]);
        expect(tr.slice(0, STRANGERS.length), t).toEqual(STRANGERS.map(() => 'REFUSED:ThreadOwnerMismatchError'));
        expect(tr[STRANGERS.length], t).toBe('ADMITTED');
        expect(await a.memory.threadOwnership({ orgId: '', threadId: t }), t).toMatchObject({ exists: true, staffClaimed: true });
      }
      // Working memory alone: the first named caller's, as in 0.18.
      expect(await enter(a, 'w1', user('gus'), { threadId: 'W' })).toBe('ADMITTED');
      expect(await a.memory.threadOwnership({ orgId: '', threadId: 'W' })).toMatchObject({ exists: true, owner: 'gus' });
    }, false, T);
  }
});

describe('erasure on an upgraded store: what 0.18 erased of a person is erased (access and erasure are separate)', () => {
  it('sqlite: her runs (one with no thread) and the thread only her runs name go; a thread several people share stays staff\'s, and nobody else\'s run goes', async () => {
    const w = await served018(async (j) => {
      await j.put('r-a:input', stampFormat({ prompt: 'p', resourceId: 'ayse', threadId: 'T2' }));
      await j.put('r-a:model:0', { text: 'AYSE-RUN' });
      await j.put('r-b:input', stampFormat({ prompt: 'p', resourceId: 'bob', threadId: 'T2' }));
      await j.put('r-b:model:0', { text: 'BOB-RUN' });
      await basic018(j).append('T2', [{ role: 'user', content: 'SHARED' }], 'mem-user-appended:r-b');
      await j.put('r-u:input', stampFormat({ prompt: 'p', resourceId: 'ayse' })); // unplaced: no thread
      await j.put('r-u:model:0', { text: 'AYSE-UNPLACED' });
      await j.put('r-1:input', stampFormat({ prompt: 'p', resourceId: 'ayse', threadId: 'T1' }));
      await j.put('r-1:model:0', { text: 'AYSE-T1RUN' });
      await basic018(j).append('T1', [{ role: 'user', content: 'AYSE-T1' }], 'mem-user-appended:r-1');
    });
    try {
      const j = w.journal as any;
      const store = (await scopeOf(j, 'test')).store;
      const messagesOf = async (threadId: string) => (await store.memory.getMessagesPage({ orgId: '', threadId })).items.map((m) => m.text);
      // What exists before the erasure (so "gone" below is a deletion, not an empty read).
      for (const id of ['r-a', 'r-u', 'r-1']) expect(await runOwnerOf(j, id), id).toMatchObject({ state: 'owned', owner: { kind: 'user', id: 'ayse' } });
      expect(await messagesOf('T1')).toEqual(['AYSE-T1']);
      expect(await store.memory.getThread({ orgId: '', threadId: 'T1' })).toBeDefined();
      await eraseSubject(w.storage as never, 'ayse');
      // Her runs' rows, as 0.18 erased them, are gone from the store.
      for (const id of ['r-a', 'r-u', 'r-1']) expect(await runOwnerOf(j, id), id).toMatchObject({ state: 'missing' });
      expect(await messagesOf('T1')).toEqual([]);
      expect(await store.memory.getThread({ orgId: '', threadId: 'T1' })).toBeUndefined();
      // bob's run and the shared (staff's) thread stay, as 0.18's `threadOwnerOf` left a thread nobody single owned.
      expect(await runOwnerOf(j, 'r-b')).toMatchObject({ state: 'owned', owner: { kind: 'user', id: 'bob' } });
      expect(await messagesOf('T2')).toEqual(['SHARED']);
      // An erasure leaves the person's id in no table: every table of the store is scanned (bob is the control: still held).
      const e = engineOf(store) as any;
      const tables = (await e.query(`SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'gnl_%'`)).rows.map((r: any) => r.name as string);
      const hits = async (needle: string) => {
        const found: string[] = [];
        for (const t of tables) {
          const rows = (await e.query(`SELECT * FROM "${t}"`)).rows as Array<Record<string, unknown>>;
          if (rows.some((r) => Object.values(r).some((v) => (typeof v === 'string' ? v : v instanceof Uint8Array ? Buffer.from(v).toString('utf8') : '').toLowerCase().includes(needle)))) found.push(t);
        }
        return found;
      };
      expect(await hits('bob'), 'the scan finds a held person').not.toEqual([]);
      expect(await hits('ayse'), 'no table holds the erased person').toEqual([]);
    } finally {
      await w.close();
    }
  }, T);
});
