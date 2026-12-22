// `storage.upgrade()`: one way to bring a store an earlier version wrote up to this one — every pending
// step, or the ones named in `only`, never one behind the caller's back.
import { describe, it, expect } from 'vitest';
import * as D from '../src/index.js';
import { SqliteStorage } from '../src/sqlite-storage.js';
import { admitThreadRun, user } from '../src/index.js';
import { upgraded018 } from './store-seed.js';
import { write018, checksumOf } from './store/upgrade/fixture.js';
import { legacy018 } from './legacy-018.js';
import { TEST_KEY } from './store/harness.js';

const { InMemoryStorage, toJournal, threadOwnerOf, withOrg } = D as any;
const STEPS_BEFORE_THREADS = ['legacy-rename', 'legacy-debt-notes', 'legacy-counters', 'legacy-tombstones', 'legacy-runs', 'legacy-windows', 'legacy-sides', 'legacy-executions', 'legacy-questions', 'legacy-request-totals'];
/** 0.18's tables the upgrade reads: a dry run leaves every one as it was. */
const OLD_TABLES = ['meta', 'run_journal', 'runs', 'counters', 'threads', 'messages', 'working_memory'];
/** A 0.18 file with the old threads, opened by today's SqliteStorage (its key is the store's claim key). */
async function old018() {
  const path = await write018(async (j) => { await seedOldThreads(j); });
  const had = process.env.GNL_HMAC_KEY;
  process.env.GNL_HMAC_KEY = TEST_KEY;
  const s = new SqliteStorage(path);
  return { path, s, close: async () => { await s.close(); if (had === undefined) delete process.env.GNL_HMAC_KEY; else process.env.GNL_HMAC_KEY = had; } };
}
const V = { _v: 1 };

/**
 * Threads as 0.10 and earlier left them — runs, no owner record, no mark: one user's, two users', an
 * anonymous one of 0.7–0.10 (versioned `unknown` inputs), an anonymous one of 0.6 (unversioned), and
 * runs with no thread at all. Written straight into the journal, as an earlier version would.
 */
async function seedOldThreads(j: any) {
  const run = async (id: string, input: object) => { await j.put(`${id}:input`, input); await j.put(`${id}:model:0`, { text: 'x' }); };
  for (let i = 0; i < 30; i++) await run(`one-${i}`, { ...V, threadId: `t-one-${i % 10}`, resourceId: `ayse-${i % 10}` });
  await run('mixed-1', { ...V, threadId: 't-mixed', resourceId: 'ayse' });
  await run('mixed-2', { ...V, threadId: 't-mixed', resourceId: 'bora' });
  await run('anon-1', { ...V, threadId: 't-anon', ownerKind: 'unknown' });
  await run('anon-2', { ...V, threadId: 't-anon', ownerKind: 'unknown' });
  await run('old-anon', { threadId: 't-old-anon' });
  await run('half-1', { ...V, threadId: 't-half', ownerKind: 'unknown' });
  await run('half-2', { threadId: 't-half' });
  for (let i = 0; i < 5; i++) await run(`nothread-${i}`, { ...V, resourceId: 'cem' });
}
const THREADS = [...Array.from({ length: 10 }, (_, i) => `t-one-${i}`), 't-mixed', 't-anon', 't-old-anon', 't-half'];

const stores: [string, () => any][] = [
  ['memory', () => new InMemoryStorage()],
  ['sqlite', () => new SqliteStorage()],
];

for (const [name, make] of stores) {
  describe(`storage.upgrade() — ${name}`, () => {
    // An in-memory store has no earlier version: the moved thread owners are a file store's (upgrade of a 0.18 file).
    if (name === 'sqlite') it('the store upgrade moves what the gate would derive, thread by thread: one person\'s thread is hers, a thread of two is nobody\'s to join', async () => {
      const { journal } = await upgraded018(async (j) => { await seedOldThreads(j); });
      for (let i = 0; i < 10; i++) expect((await threadOwnerOf(journal, undefined, `t-one-${i}`)).owner, `t-one-${i} owner`).toBe(`ayse-${i}`);
      // A thread two people ran on is closed to a third person (today's gate: staff's, underivable).
      await expect(admitThreadRun(journal, undefined, 't-mixed', user('carl')), 't-mixed').rejects.toThrow();
      await expect(admitThreadRun(journal, undefined, 't-one-0', user('carl')), 't-one-0').rejects.toThrow();
    });

    if (name === 'memory') it('dryRun lists every step as not pending (a store in memory holds no 0.18 tables); a second upgrade finds nothing to do', async () => {
      const s = make(); await s.init?.();
      const dry = await s.upgrade({ dryRun: true });
      expect(dry.dryRun).toBe(true);
      expect(dry.steps.length).toBeGreaterThan(0);
      expect(dry.steps.every((x: any) => x.pending === false && !x.ran)).toBe(true);
      await s.upgrade();
      expect((await s.upgrade()).steps.every((x: any) => x.pending === false && !x.ran)).toBe(true);
    });

    if (name === 'sqlite') it('dryRun lists what is pending and writes nothing; the upgrade moves the thread owners; a second upgrade finds nothing to do', async () => {
      const { path, s, close } = await old018();
      try {
        const before = checksumOf(path, OLD_TABLES);
        const dry = await s.upgrade({ dryRun: true });
        expect(dry.dryRun).toBe(true);
        expect(dry.steps.find((x: any) => x.name === 'legacy-threads'), 'the 0.18 threads are there to move').toMatchObject({ pending: true, ran: false });
        expect(dry.steps.some((x: any) => x.ran), 'a dry run runs nothing').toBe(false);
        expect(checksumOf(path, OLD_TABLES), 'a dry run changes no row of the 0.18 file').toEqual(before);
        const first = await s.upgrade();
        expect(first.steps.find((x: any) => x.name === 'legacy-threads'), 'the upgrade runs the thread step').toMatchObject({ ran: true });
        expect((await threadOwnerOf(toJournal(s), undefined, 't-one-0')).owner).toBe('ayse-0');
        const second = await s.upgrade();
        expect(second.steps.every((x: any) => x.pending === false && !x.ran)).toBe(true);
      } finally { await close(); }
    });

    if (name === 'sqlite') it('only: runs the named step and no other; a step this store lacks (a 0.18 step name), or a misspelled option, is refused', async () => {
      const { s, close } = await old018();
      try {
        const r = await s.upgrade({ only: ['legacy-rename'] });
        expect(r.steps.find((x: any) => x.name === 'legacy-rename').ran).toBe(true);
        expect(r.steps.filter((x: any) => x.ran).map((x: any) => x.name), 'no step but the named one ran').toEqual(['legacy-rename']);
        expect(r.steps.find((x: any) => x.name === 'legacy-threads').ran).toBe(false);
        await expect(s.upgrade({ only: ['thread-records'] } as any)).rejects.toThrow(/is not a step of this store\. Its steps:/);
        await expect(s.upgrade({ olny: ['legacy-threads'] } as any)).rejects.toThrow(/only/);
      } finally { await close(); }
    });

    if (name === 'memory') it('only: a step this store lacks (a 0.18 step name), or a misspelled option, is refused', async () => {
      const s = make(); await s.init?.();
      await expect(s.upgrade({ only: ['schema'] } as any)).rejects.toThrow(/is not a step of this store\. Its steps:/);
      await expect(s.upgrade({ olny: ['legacy-threads'] } as any)).rejects.toThrow(/only/);
    });

    if (name === 'sqlite') it('a registered organization gets its own owners after the store upgrade, and the root its own', async () => {
      const { journal: root } = await upgraded018(async (r) => {
        const { withOrg: withOrg018 } = await legacy018();
        await r.put('__org__:acme', { at: 1 });
        const acme0 = withOrg018(r, 'acme');
        await acme0.put('o-1:input', { ...V, threadId: 'org-t', resourceId: 'deniz' });
        await acme0.put('o-1:model:0', { text: 'x' });
        await r.put('r-1:input', { ...V, threadId: 'root-t', resourceId: 'ayse' });
        await r.put('r-1:model:0', { text: 'x' });
      });
      const acme = withOrg(root, 'acme');
      expect((await threadOwnerOf(acme, undefined, 'org-t')).owner).toBe('deniz');
      expect((await threadOwnerOf(root, undefined, 'root-t')).owner).toBe('ayse');
      expect((await threadOwnerOf(root, undefined, 'org-t')).exists).toBe(false); // the organization's thread is not the root's
    });
  });
}

describe('storage.upgrade() — a step is never run behind the caller\'s back', () => {
  it('Sqlite: legacy-threads alone, while the steps before it are pending, is refused (nothing written) and says how to run them', async () => {
    const { path, s, close } = await old018();
    try {
      const before = checksumOf(path, OLD_TABLES);
      await expect(s.upgrade({ only: ['legacy-threads'] })).rejects.toThrow(/needs the steps before it done first.*legacy-rename.*legacy-request-totals.*or name those steps in `only` too\. Nothing was written/);
      expect(checksumOf(path, OLD_TABLES), 'the refusal wrote nothing').toEqual(before);
      const both = await s.upgrade({ only: [...STEPS_BEFORE_THREADS, 'legacy-threads'] });
      expect(both.steps.filter((x: any) => x.ran).map((x: any) => x.name)).toEqual([...STEPS_BEFORE_THREADS, 'legacy-threads']);
      expect(both.steps.find((x: any) => x.name === 'legacy-vectors')?.ran, 'not named, so not run').toBe(false);
    } finally { await close(); }
  });
});
