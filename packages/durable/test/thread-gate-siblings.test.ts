// The thread gate (thread-owner.ts) decides who owns a thread from point reads — the owner record and
// the anonymous thread's `seen` marker — never from the store's other runs. These are the same eight
// cases on every store: who may claim a new, an anonymous and an older thread, a race between users,
// a journal with only the required methods, and the cost of a new thread (S7: 1000 unrelated runs,
// fewer than 10 summaries and 20 calls; before, every run was read: 70 s at 30 000 runs on Postgres).
import { describe, it, expect } from 'vitest';
import * as D from '../src/index.js';
import { PostgresStorage } from '../src/postgres-storage.js';
import { SqliteStorage } from '../src/sqlite-storage.js';
import { STAFF, UNKNOWN, user } from '../src/run-identity.js';
import { seedRun, upgraded018 } from './store-seed.js';
import { freshPostgresDatabase, beforeDatabasesDrop } from './real-backends.js';
import { birthOnWriteView } from '../src/store/views.js';
import { StorePortMissingError } from '../src/store/errors.js';

const { InMemoryStorage, toJournal, admitThreadRun } = D as any;
/** Each journal's storage, so a test upgrades the store the way a host does: `storage.upgrade()`. */
const storageOf = new WeakMap<object, any>();
const journalOf = (s: any) => { const j = toJournal(s.runs); storageOf.set(j, s); return j; };
// A thread's owner is the store's: a run admitted on the thread claims it. There is no gate step to run any more
// (the store's own upgrade moves a 0.18 thread's owner, below), so a store is only opened.
const upgrade = async (j: any) => { const s = storageOf.get(j); await s.init?.(); };

// Postgres: the real server only (GNL_PG_URL, a database of its own per store); pg-mem is refused by name.
const PG_URL = process.env.GNL_PG_URL;
const opened: any[] = [];
beforeDatabasesDrop(async () => { for (const s of opened.splice(0)) await s.close().catch(() => undefined); });
const stores: [string, () => any][] = [
  ['memory', () => new InMemoryStorage()],
  ['sqlite', () => new SqliteStorage()],
  ...(PG_URL ? [['postgres (real)', async () => { const s = new PostgresStorage({ connectionString: await freshPostgresDatabase(PG_URL) }); opened.push(s); return s; }] as [string, () => any]] : []),
];

// What a caller's turn on a thread meets: the engine's own admission of a run on it (which claims a new thread as the
// gate decides), answered with the thread's owner as the store then holds it, or the refusal.
let runSeq = 0;
const admit = (j: any, t: string, caller: any) =>
  seedRun(j, `gate-run-${runSeq++}`, { caller, threadId: t }).then(() => D.threadOwnerOf(j, undefined, t), (e: Error) => `REFUSED:${e.name}`);

/** A journal with only what the Journal contract requires: no putIfMatch, no applyBatch. */
function minimal(j: any) {
  const m = { get: (k: string) => j.get(k), put: (k: string, v: unknown) => j.put(k, v), putIfAbsent: (k: string, v: unknown) => j.putIfAbsent(k, v), listRuns: (q?: unknown) => j.listRuns(q), delete: j.delete && ((k: string) => j.delete(k)) };
  storageOf.set(m, storageOf.get(j));
  return m;
}

/** A store-made view of the journal with only what the Journal contract requires (no putIfMatch, no applyBatch): it keeps its source's port. */
function minimalView(j: any) {
  const m = birthOnWriteView(j, (prop) => (prop === 'putIfMatch' || prop === 'applyBatch' ? { value: undefined } : undefined));
  storageOf.set(m, storageOf.get(j));
  return m;
}

/** Counts every read and every run summary handed back (a store-made view: it keeps its source's port; a hand-made Proxy has none). */
function counted(j: any) {
  const n = { calls: 0, items: 0 };
  const p = birthOnWriteView(j, (prop) => {
    const v = j[prop];
    if (typeof v !== 'function') return undefined;
    return { value: async (...a: unknown[]) => {
      n.calls++;
      const r = await v.apply(j, a);
      if (prop === 'listRuns') n.items += Array.isArray(r) ? r.length : (r?.items?.length ?? 0);
      if (prop === 'getMany') n.items += (r as unknown[]).length;
      return r;
    } };
  });
  return { j: p, n };
}

for (const [name, make] of stores) {
  describe(`thread gate siblings (${name})`, () => {
    it('S1 new thread: the first named user owns it, another is refused', async () => {
      const j = journalOf(await make());
      await upgrade(j);
      expect((await admit(j, 't', user('ayse'))).owner).toBe('ayse');
      expect(await admit(j, 't', user('mallory'))).toBe('REFUSED:ThreadOwnerMismatchError');
    });

    it('S2 anonymous first turn, then a named user claims it, then a stranger is refused', async () => {
      const j = journalOf(await make());
      await upgrade(j);
      const a = await admit(j, 't', UNKNOWN);
      expect(typeof a).not.toBe('string');
      expect((await admit(j, 't', user('ayse'))).owner).toBe('ayse');
      expect(await admit(j, 't', user('mallory'))).toBe('REFUSED:ThreadOwnerMismatchError');
      expect(await admit(j, 't', UNKNOWN)).toBe('REFUSED:ThreadOwnerMismatchError');
    });

    it('S3 two named users race for an anonymous thread: exactly one owns it', async () => {
      const j = journalOf(await make());
      await upgrade(j);
      await admit(j, 't', UNKNOWN);
      const res = await Promise.all(['ayse', 'bora', 'cem', 'deniz'].map((u) => admit(j, 't', user(u))));
      const owners = new Set((await Promise.all(['ayse', 'bora', 'cem', 'deniz'].map((u) => admit(j, 't', user(u))))).filter((r) => typeof r !== 'string').map((r: any) => r.owner));
      expect(owners.size).toBe(1);
      expect(res.filter((r) => typeof r !== 'string').length).toBeGreaterThanOrEqual(1);
    });

    // A 0.18 store is a file store's: its runs and owner records are moved onto the store once, by the upgrade.
    if (name === 'sqlite') it('S4 a thread from before owner records (0.6): its owner comes from its runs, a stranger is refused', async () => {
      const { journal: j } = await upgraded018(async (o) => {
        await o.put('old-1:input', { _v: 1, threadId: 'legacy', resourceId: 'ayse' }); // a 0.18 store holds format-stamped inputs (0.18's own upgrade stamps an older one)
        await o.put('old-1:model:0', { text: 'x' });
        // P15: a run 0.18 never stamped (an unversioned `<id>:input`) still names its thread; the upgrade gives the thread its
        // row and derives its owner from it, as 0.18's `thread-records` did (store/upgrade/threads.ts).
        await o.put('old-1u:input', { threadId: 'legacy-u', resourceId: 'ayse' });
        await o.put('old-1u:model:0', { text: 'x' });
      });
      expect(await admit(j, 'legacy', user('mallory'))).toBe('REFUSED:ThreadOwnerMismatchError');
      expect((await admit(j, 'legacy', user('ayse'))).owner).toBe('ayse');
      expect(await admit(j, 'legacy-u', user('mallory'))).toBe('REFUSED:ThreadOwnerMismatchError');
      expect((await admit(j, 'legacy-u', user('ayse'))).owner).toBe('ayse');
    });

    if (name === 'sqlite') it('S5 an anonymous thread from 0.6 stays closed to a named user', async () => {
      const { journal: j } = await upgraded018(async (o) => {
        await o.put('old-2:input', { _v: 1, threadId: 'legacy-anon' });
        await o.put('old-2:model:0', { text: 'x' });
        await o.put('old-2u:input', { threadId: 'legacy-anon-u' }); // P15: one unversioned ownerless run
        await o.put('old-2u:model:0', { text: 'x' });
      });
      expect(await admit(j, 'legacy-anon', user('ayse'))).toBe('REFUSED:ThreadOwnerMismatchError');
      expect(await admit(j, 'legacy-anon-u', user('ayse'))).toBe('REFUSED:ThreadOwnerMismatchError');
    });

    it('S6 a journal with only the required methods has no store port: the gate and the admission refuse it loudly', async () => {
      const j = minimal(journalOf(await make()));
      await upgrade(j);
      await expect(admitThreadRun(j, undefined, 't', user('ayse'))).rejects.toBeInstanceOf(StorePortMissingError);
      await expect(seedRun(j, 'gate-min', { caller: user('ayse'), threadId: 't' })).rejects.toBeInstanceOf(StorePortMissingError);
    });

    it('S6b a store-made view without putIfMatch and applyBatch keeps S2 and S3', async () => {
      const j = minimalView(journalOf(await make()));
      await upgrade(j);
      expect(typeof (await admit(j, 't', UNKNOWN))).not.toBe('string');
      const res = await Promise.all(['ayse', 'bora', 'cem'].map((u) => admit(j, 't', user(u))));
      const owners = new Set((await Promise.all(['ayse', 'bora', 'cem'].map((u) => admit(j, 't', user(u))))).filter((r) => typeof r !== 'string').map((r: any) => r.owner));
      expect(owners.size).toBe(1);
      expect(res.some((r) => typeof r !== 'string')).toBe(true);
    });

    // What S7 measures is reads, not time; seeding 1000 runs into pg-mem took 6.6 s alone and past 30 s
    // in a loaded full suite, so its time limit is its own.
    it('S7 a new thread does not read the store\'s other runs (1000 unrelated runs)', { timeout: 120_000 }, async () => {
      const raw = journalOf(await make());
      await upgrade(raw);
      for (let i = 0; i < 1000; i += 100) await Promise.all(Array.from({ length: 100 }, (_, k) => seedRun(raw, `u-${i + k}`, {})));
      const { j, n } = counted(raw);
      expect((await admit(j, `fresh-${Math.random()}`, user('ayse'))).owner, 'the counted journal admits the run (not a refusal)').toBe('ayse');
      expect(n.items).toBeLessThan(10);
      expect(n.calls).toBeLessThan(20);
    });

    // RULED (kararlar-ek.md "Ruling (4 Dec 2026, PL135 review): mixed-version writers after an upgrade"; CHANGELOG "An
    // earlier version writing after the upgrade is not supported"): the upgrade requires every earlier process stopped, so
    // "an older process writes after the upgrade" (0.10's `thread:<id>:owner` and `<id>:input`) is not a supported state
    // and is not modelled. What these two cells keep is the supported side of the same promise: after the upgrade, the
    // turns this version admits decide the thread.
    it('S9 after the upgrade (mixed-version writers not supported, ruled): a named user\'s thread stays theirs', async () => {
      const j = journalOf(await make());
      await upgrade(j);
      expect((await admit(j, 'late-owned', user('ayse'))).owner).toBe('ayse');
      expect(await admit(j, 'late-owned', user('mallory'))).toBe('REFUSED:ThreadOwnerMismatchError');
      expect(await admit(j, 'late-owned', UNKNOWN)).toBe('REFUSED:ThreadOwnerMismatchError');
      expect((await admit(j, 'late-owned', user('ayse'))).owner).toBe('ayse');
    });

    it('S10 after the upgrade (mixed-version writers not supported, ruled): an anonymous turn is claimed by the first named user; a stranger after is refused', async () => {
      const j = journalOf(await make());
      await upgrade(j);
      expect(typeof (await admit(j, 'late-anon', UNKNOWN))).not.toBe('string'); // an anonymous turn: no owner, no marker
      expect((await admit(j, 'late-anon', user('ayse'))).owner).toBe('ayse');
      expect(await admit(j, 'late-anon', user('mallory'))).toBe('REFUSED:ThreadOwnerMismatchError');
    });

    it('S8 staff opening a new thread claims it closed; a user is refused', async () => {
      const j = journalOf(await make());
      await upgrade(j);
      await admit(j, 's', STAFF);
      expect(await admit(j, 's', user('ayse'))).toBe('REFUSED:ThreadOwnerMismatchError');
    });
  });
}
