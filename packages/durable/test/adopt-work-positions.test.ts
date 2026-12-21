// `adoptIntoOrg` and the work store's READ POSITIONS (the queue's `qcursor`, a consumer's
// `evtcursor:*`) — one rule for every store (`workKeyAdoption`).
//
// Invariant: after an adoption, every record that was unhandled before it is still handed out in the
// organization; and the stores agree on the outcome.
//
// Before, the four stores did three different things with the root's `qcursor` when the organization
// already had one: in-memory and Redis overwrote the organization's (measured: 10 of 10 pending
// organization jobs stranded behind it), SQLite and Postgres refused the whole adoption on a raw UNIQUE
// violation. And a root position is wrong in the organization even when nothing collides: the moved
// log is renumbered after the organization's records, so a root cursor that had passed erased records
// pointed past the renumbered pending ones.
//
// Now a read position is never carried (`resetPositions` names it); the organization keeps its own,
// or reads from the head and skips finished records by their markers. Any other key both sides hold
// refuses the adoption before anything moves, in every store, with the same message.
//
// The work store keeps no key-value members any more (CHANGELOG, K34: `get`, `getMany`, `put`, `putIfMatch`, `deletePrefix`,
// `takeReady` and `heldReady` are gone from `storage.work`; the queue keeps no read position): the two cases that wrote a
// consumer's `evtcursor:*` and arbitrary work-store keys through `put` are removed with them. Pending jobs surviving an
// adoption is what this file keeps proving. The Postgres cell is a real database (pg-mem cannot hold the store).
import { describe, it, expect, vi, beforeAll, afterEach } from 'vitest';
// ONE copy of the durable package: the queue imports `@gnldev/durable`, and a store made by another copy (`../src`) is
// refused by its registry (a store made by one module copy is unknown to the other).
import { InMemoryStorage, inMemoryLiveness, type Storage } from '@gnldev/durable';
import { SqliteStorage } from '@gnldev/durable/sqlite';
import { PostgresStorage } from '@gnldev/durable/postgres';
import { enqueue, createWorker, jobEraser } from '../../queue/src/index.js';

beforeAll(() => { vi.spyOn(console, 'warn').mockImplementation(() => {}); });
// Closed with the test, not the file: each real-Postgres test opens a database, a store and an admin session, and left open until the
// file ends they pile up past a file's share of the test connection budget (test/pg-connection-budget.setup.ts).
const ends: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const e of ends.splice(0).reverse()) await e(); });

const PG_URL = process.env.GNL_PG_URL;
const STORES: Array<[string, () => Promise<Storage>]> = [
  ['in-memory', async () => new InMemoryStorage()],
  ['sqlite', async () => new SqliteStorage(':memory:')],
];
if (PG_URL) {
  STORES.push(['postgres (real)', async () => {
    const pg = (await import('pg')).default;
    const admin = new pg.Client({ connectionString: PG_URL });
    await admin.connect();
    const db = `adopt_pos_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    await admin.query(`CREATE DATABASE ${db}`);
    const url = new URL(PG_URL); url.pathname = `/${db}`;
    const s = new PostgresStorage({ connectionString: url.toString(), liveness: inMemoryLiveness() /* in this process; pg-mem cannot say where it connects */ });
    ends.push(async () => { await s.close(); await admin.query(`DROP DATABASE IF EXISTS ${db}`); await admin.end(); });
    return s;
  }]);
}

const ADOPT = { allowUnregistered: true, allowInFlight: true } as const;

describe.each(STORES)('adoptIntoOrg and the queue — %s', (_name, make) => {
  it('finished root jobs adopt cleanly; the organization jobs then run, each once, and a second adoption moves on', async () => {
    const s = await make();
    const ran = new Set<string>();
    const runs: string[] = [];
    const h = { t: async (p: { k: string }) => { runs.push(p.k); ran.add(p.k); } };
    for (let i = 0; i < 60; i++) await enqueue(s.work!, 't', { k: `a${i}` }); // > one page (50)
    await createWorker(s, h).drain();
    await s.adoptIntoOrg!('acme', ADOPT);
    // An organization's jobs are enqueued by the root store naming the organization, and taken by the one worker (a worker or an
    // enqueue on an organization-bound store is refused: CHANGELOG, an organization's records are its rows).
    for (let i = 0; i < 60; i++) await enqueue(s.work!, 't', { k: `b${i}` }, { orgId: 'acme' });
    await createWorker(s, h).drain();
    await s.adoptIntoOrg!('acme', ADOPT);
    expect(ran.size).toBe(120);
    expect(runs.length, 'nothing ran twice').toBe(120);
  }, 60_000);

  it('CHANGELOG: an unfinished root job refuses the adoption (nothing moved, also in the dry run); once it ran, the adoption goes through', async () => {
    const s = await make();
    const ran: string[] = [];
    const h = { t: async (p: { k: string }) => { ran.push(p.k); } };
    for (let i = 0; i < 10; i++) await enqueue(s.work!, 't', { k: `pend${i}` });
    await expect(s.adoptIntoOrg!('acme', { ...ADOPT, dryRun: true })).rejects.toThrow(/job that is not finished stays at the root/);
    await expect(s.adoptIntoOrg!('acme', ADOPT)).rejects.toThrow(/job that is not finished stays at the root/);
    expect(ran, 'a refused adoption ran nothing').toEqual([]);
    await createWorker(s, h).drain();
    expect(ran.sort()).toEqual([...Array(10).keys()].map((i) => `pend${i}`).sort());
    await s.adoptIntoOrg!('acme', ADOPT);
    ran.length = 0;
    await createWorker(s, h).drain();
    expect(ran, 'the root jobs ran once and are not handed out again after the adoption').toEqual([]);
  }, 60_000);

  it('SIBLING — after an erasure of the root jobs of a person, the remaining ones run and the adoption goes through', async () => {
    const s = await make();
    const ran: string[] = [];
    const h = { t: async (p: { k: string }) => { ran.push(p.k); } };
    for (let i = 0; i < 60; i++) await enqueue(s.work!, 't', { k: `x${i}` }, { resourceId: 'x' });
    await createWorker(s, h).drain();
    await jobEraser(s).erase({ resourceId: 'x' }); // their records are gone: the numbers behind them are spent
    for (let i = 0; i < 10; i++) await enqueue(s.work!, 't', { k: `p${i}` });
    ran.length = 0;
    await createWorker(s, h).drain();
    expect(ran.sort()).toEqual([...Array(10).keys()].map((i) => `p${i}`).sort());
    await s.adoptIntoOrg!('acme', ADOPT);
  }, 60_000);
});
