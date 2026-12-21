// The tombstone is the store's `run_tombstones` row (the journal holds none): read and counted on the store.
// K-7a, what the acceptance tests do not reach: where a tombstone lives (an organization's partition), the
// neighbour-id path of the sweep, an explicit "run again" that loses its birth race, a store that ignores
// `deletePrefixes`, and the upgrade of a 0.18 plain-id tombstone to the digest key.
import { describe, it, expect, beforeAll, afterEach, vi } from 'vitest';
import { stepCountIs } from 'ai';
import { InMemoryStorage, sweepRuns, toJournal, withOrg, user, claimRunOwner, registerOrganizationOnStore, type Storage } from '../src/index.js';
import { SqliteStorage } from '../src/sqlite-storage.js';
import { runDurable } from '../src/run.js';
import { scopeOf } from '../src/store-scope.js';
import { engineOf } from '../src/store/port.js';
import type { SqlEngine } from '../src/store/sql-dialect/dialect.js';
import { countRows } from './store/owners/fixture.js';
import { readTombstoneOnStore, seedTombstoneOnStore } from './store-seed.js';
import { served018 } from './store/upgrade/fixture.js';

/**
 * The shipped path: the 0.18 journal keys `write` leaves (written by the PUBLISHED 0.18.0 package), the database refused until
 * `upgrade()`, then served by today's store (`served018`). `refused` holds the refusal of the 0.18 database before the upgrade.
 */
async function upgradedShipped(write: (j: any) => Promise<void>): Promise<{ journal: any }> {
  const served = await served018(async (old) => { await write(old); });
  ends.push(() => served.close());
  expect(served.refusal, 'the 0.18 database is refused until `upgrade()` ran').toBeDefined();
  return { journal: served.journal };
}
import { RUN_AGAIN, runOwnerOf } from '../src/run-identity.js';
import { createMockModel, countToolResults, toolCallResult, finalTextResult } from './mock.js';

beforeAll(() => { vi.spyOn(console, 'warn').mockImplementation(() => {}); });
const ends: Array<() => unknown> = [];
afterEach(async () => { for (const e of ends.splice(0).reverse()) await e(); });

const HOUR = 3_600_000;
const STORES: Array<[string, () => Storage]> = [
  ['in-memory', () => new InMemoryStorage()],
  ['sqlite', () => new SqliteStorage(':memory:') as unknown as Storage],
];
const outcomeOf = (p: Promise<unknown>): Promise<string> => p.then(() => 'ran', (e: { name?: string }) => e?.name ?? 'error');

function rig() {
  const state = { effects: 0 };
  const tools = { charge: { description: 'charge', sideEffect: true, recover: async () => ({ done: false as const }), execute: async () => { state.effects++; return { ok: 1 }; } } };
  const model = () => createMockModel(async ({ prompt: p }: any) => (countToolResults(p) === 0 ? toolCallResult('charge', 'c-0', {}) : finalTextResult('done')));
  const call = (journal: unknown, extra: Record<string, unknown>) => runDurable({ journal, model: model(), tools, prompt: 'pay', stopWhen: stepCountIs(4), ...extra } as never);
  return { state, call };
}

/** The store's tombstone rows of one organization's partition (`''` is the root). */
const tombRows = async (j: unknown, orgId: string) => countRows((await scopeOf(j, 'tombRows')).store, 'run_tombstones', { org_id: orgId });

describe.each(STORES)('tombstone placement — %s', (_n, make) => {
  it("an organization's run is swept through the ROOT: its tombstone sits in the organization's partition, under the digest of the id the organization calls it", async () => {
    const s = make(); const root = toJournal(s.runs) as any;
    const acme = withOrg(root, 'acme');
    await registerOrganizationOnStore(root, 'acme'); // a root sweep takes the REGISTERED organizations' runs (ruling T7)
    const { state, call } = rig();
    await call(acme, { runId: 'r-org-1' });
    const swept = await sweepRuns(root, { olderThanMs: HOUR, now: Date.now() + 24 * HOUR });
    expect(swept.purged).toContain('org:acme:r-org-1');
    // In the partition, by the organization's own id for it; nothing at the root names the run.
    expect(await readTombstoneOnStore(acme, 'r-org-1')).toMatchObject({ at: expect.any(Number) });
    expect(await tombRows(root, ''), 'no tombstone row in the root partition').toBe(0);
    expect(await tombRows(root, 'acme'), 'one in the organization\'s').toBe(1);
    // The organization is refused; another organization's same id is not.
    expect(await outcomeOf(call(acme, { runId: 'r-org-1' }))).toBe('RunSweptError');
    expect(await outcomeOf(call(withOrg(root, 'globex'), { runId: 'r-org-1' }))).toBe('ran');
    expect(state.effects).toBe(2);
  });

  it('a run whose id another run extends (`conv` and `conv:msg1`): each is swept whole, each leaves its own tombstone, neither is refused for the other', async () => {
    const s = make(); const j = toJournal(s.runs) as any;
    const { state, call } = rig();
    await call(j, { runId: 'conv' });
    await call(j, { runId: 'conv:msg1' });
    await call(j, { runId: 'conv:msg2' });
    for (const id of ['conv', 'conv:msg1', 'conv:msg2']) expect((await j.readRun(id)).length, `precondition: ${id} has records before the sweep`).toBeGreaterThan(0);
    const swept = await sweepRuns(j, { olderThanMs: HOUR, now: Date.now() + 24 * HOUR });
    expect(swept.purged.sort()).toEqual(['conv', 'conv:msg1', 'conv:msg2']);
    for (const id of ['conv', 'conv:msg1', 'conv:msg2']) expect((await j.readRun(id)).length, `no record of ${id} is left`).toBe(0);
    expect((await j.listRuns()).length, 'no run of the three is left').toBe(0);
    for (const id of ['conv', 'conv:msg1', 'conv:msg2']) expect(await readTombstoneOnStore(j, id), id).toBeDefined();
    expect(await tombRows(j, ''), 'each its own row').toBe(3);
    for (const id of ['conv', 'conv:msg1', 'conv:msg2']) expect(await outcomeOf(call(j, { runId: id })), id).toBe('RunSweptError');
    expect(state.effects).toBe(3);
  });

  it('the neighbour is swept alone: `conv` goes, `conv:msg1` stays whole and keeps replaying', async () => {
    const s = make(); const j = toJournal(s.runs) as any;
    const { state, call } = rig();
    const t0 = Date.now();
    await call(j, { runId: 'conv' });
    await new Promise((r) => setTimeout(r, 15));
    await call(j, { runId: 'conv:msg1' });
    // Only `conv` is old enough: the cutoff falls between the two.
    const cutoff = (await j.readRun('conv:msg1'))[0].ts as number;
    const swept = await sweepRuns(j, { olderThanMs: 10, now: cutoff + 5 });
    expect(swept.purged).toEqual(['conv']);
    expect(await readTombstoneOnStore(j, 'conv')).toBeDefined();
    expect(await readTombstoneOnStore(j, 'conv:msg1')).toBeUndefined();
    expect(await outcomeOf(call(j, { runId: 'conv' }))).toBe('RunSweptError');
    expect(await outcomeOf(call(j, { runId: 'conv:msg1' }))).toBe('ran'); // its record replays
    expect(state.effects, `conv ran once (started ${t0})`).toBe(2);
  });
});

describe('explicit run again', () => {
  it('a "run again" birth that loses its race removes nothing: the live record answers and the tombstone is untouched', async () => {
    const s = new InMemoryStorage(); const j = toJournal(s.runs) as any;
    // Another birth already won the id (before the tombstone was there, e.g. a stale one left by an earlier run again).
    await claimRunOwner(j as never, 'x-1', user('u'), { prompt: 'p' });
    await seedTombstoneOnStore(j, 'x-1');
    // Here the tombstone is read, the birth's claim loses, and nothing of it applies.
    await claimRunOwner(j as never, 'x-1', user('u'), { prompt: 'p', [RUN_AGAIN]: true });
    expect(await readTombstoneOnStore(j, 'x-1'), 'the tombstone is untouched').toBeDefined();
    expect(await tombRows(j, ''), 'still the one row').toBe(1);
  });

  it('a won "run again" birth removes the tombstone and writes the record in one transaction', async () => {
    const s = new InMemoryStorage(); const j = toJournal(s.runs) as any;
    await seedTombstoneOnStore(j, 'x-2');
    // Before: the tombstone and no run.
    expect(await readTombstoneOnStore(j, 'x-2'), 'the tombstone is there').toBeDefined();
    expect((await runOwnerOf(j, 'x-2')).state, 'no run yet').toBe('missing');
    // Every transaction's statements, so "one batch" is read as one transaction holding both the removal and the birth.
    const engine = engineOf((await scopeOf(j, 'rig')).store) as SqlEngine;
    const transactions: string[][] = [];
    const run = engine.transaction;
    engine.transaction = ((fn: (tx: any) => Promise<unknown>, o: unknown) => run.call(engine, (tx: any) => {
      const mine: string[] = []; transactions.push(mine);
      const q = tx.query.bind(tx); tx.query = (sql: string, p: unknown) => { mine.push(sql.replace(/\s+/g, ' ')); return q(sql, p); };
      return fn(tx);
    }, o as never)) as never;
    try { await claimRunOwner(j as never, 'x-2', user('u'), { prompt: 'p', [RUN_AGAIN]: true }); } finally { engine.transaction = run; }
    const both = transactions.filter((t) => t.some((x) => /^DELETE FROM .*run_tombstones/.test(x)) && t.some((x) => /^INSERT INTO .*"?gnl_runs"?\b/.test(x)));
    expect(both, 'one transaction removes the tombstone and writes the birth').toHaveLength(1);
    expect(transactions.filter((t) => t.some((x) => /^DELETE FROM .*run_tombstones/.test(x))), 'the removal is in no other transaction').toHaveLength(1);
    // After (committed): the run and no tombstone.
    expect(await readTombstoneOnStore(j, 'x-2'), 'the tombstone is gone').toBeUndefined();
    expect((await runOwnerOf(j, 'x-2')).state, 'the birth owns the id').toBe('owned');
    expect((await j.listRuns()).map((r: { runId: string }) => r.runId), 'the birth is there').toEqual(['x-2']);
  });
});

describe('a purge is reported only when it happened', () => {
  it('the sweep lists a run as purged only once its rows are gone and its tombstone stands', async () => {
    const s = new InMemoryStorage(); const j = toJournal(s.runs) as any;
    const { call } = rig();
    await call(j, { runId: 'z-1' });
    const swept = await sweepRuns(j as never, { olderThanMs: HOUR, now: Date.now() + 24 * HOUR });
    expect(swept.purged).toEqual(['z-1']);
    expect(await j.listRuns(), 'what the sweep reported purged is gone from the store').toEqual([]);
    expect((await j.readRun('z-1')).length, 'and no entry of it reads back').toBe(0);
    expect(await readTombstoneOnStore(j, 'z-1'), 'its tombstone stands').toBeDefined();
  });
});

describe('upgrading a 0.18 plain-id tombstone', () => {
  it('the upgrade carries `<runId>:swept` onto the store in the root and in a registered organization (keeping `at`, `workKeyHash`, `workScope`); the id keeps being refused', async () => {
    const { journal: j } = await upgradedShipped(async (old) => {
      await old.put('__org__:acme', { name: 'acme' });
      // What 0.18 wrote with `tombstones: true`: `<runId>:swept`, the plain id in the key.
      await old.put('old-1:swept', { at: 5, workKeyHash: 'abcdef0123456789', workScope: 'resource' });
      await old.put('org:acme:old-2:swept', { at: 6 });
    });
    // CHANGELOG: `gnl upgrade` is one-way, it removes the 0.18 journal rows it moved; the tombstones are on the store now.
    // R-C15: the tombstone keeps the 0.18 value's fields; an organization's lives in its partition.
    expect(await readTombstoneOnStore(j, 'old-1')).toEqual({ at: 5, workKeyHash: 'abcdef0123456789', workScope: 'resource' });
    expect(await readTombstoneOnStore(withOrg(j, 'acme'), 'old-2')).toEqual({ at: 6 });
    expect(await readTombstoneOnStore(j, 'org:acme:old-2'), 'not at the root under the listed id').toBeUndefined();
    expect(await tombRows(j, ''), 'the root partition holds only the root run\'s').toBe(1);
    expect(await tombRows(j, 'acme'), 'the organization\'s holds its own').toBe(1);
    // Carried, an old tombstone refuses like a new one.
    const { state, call } = rig();
    expect(await outcomeOf(call(j, { runId: 'old-1' }))).toBe('RunSweptError');
    expect(await outcomeOf(call(withOrg(j, 'acme'), { runId: 'old-2' }))).toBe('RunSweptError');
    expect(await outcomeOf(call(withOrg(j, 'globex'), { runId: 'old-2' })), "another organization's same id is not refused").toBe('ran');
    expect(state.effects).toBe(1);
  });

  it('a key ending in `:swept` refuses its id after the upgrade as it did on 0.18 (0.18 read the exact key, whatever its value), (the moved 0.18 row is then deleted, CHANGELOG: `gnl upgrade` is one-way)', async () => {
    const { journal: j } = await upgradedShipped(async (old) => { await old.put('thing:swept', { note: 'not a tombstone' }); });
    expect(await readTombstoneOnStore(j, 'thing'), 'a tombstone for `thing` stands on the store').toMatchObject({ at: expect.any(Number) });
    const { state, call } = rig();
    expect(await outcomeOf(call(j, { runId: 'thing' })), 'R-C1: 0.18 refused `thing` while `thing:swept` existed').toBe('RunSweptError');
    expect(state.effects).toBe(0);
  });
});
