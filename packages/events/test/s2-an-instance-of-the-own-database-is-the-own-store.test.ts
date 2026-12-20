// S-2 at the events consumer: a real refusal of ANOTHER store that carries its identity is an ordinary failure (T4). The
// consumer's own store serves; the handler starts a run on a second, different store that is a 0.18 database, not yet upgraded
// (today's class refuses it with StoreUpgradeRequiredError, which is not the `StoreFormatError` of the own store's format check):
// an ordinary failed attempt, quarantined at maxAttempts, the events behind it delivered.
// Removed: T1 (the consumer on instance b of the SAME un-upgraded database, the handler through instance a). Its own store is
// un-upgraded, and a store of an earlier format is not served at all (CHANGELOG, "A store of an earlier format is not served at
// all, by the store's format check"), so no consumer runs there; the promise that an earlier store is changed only by its
// upgrade is held by durable/test/an-earlier-store-is-changed-only-by-its-upgrade.test.ts (W1, W5).
// Real stores: SQLite files, Postgres when GNL_PG_URL is set.
//
// PROPOSED SURFACE: none new.
import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import { tmpDir, removeNow } from '../../durable/test/k7a/tmp.js';
import { createMockModel, finalTextResult } from '../../durable/test/mock.js';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { runDurable, toJournal, user, type Storage } from '@gnldev/durable';
import { SqliteStorage } from '@gnldev/durable/sqlite';
import { PostgresStorage } from '@gnldev/durable/postgres';
import { emit, createConsumer, listDeadEvents } from '../src/index.js';
import { attRecOf } from './_store-view.js';
import { write018 } from '../../durable/test/store/upgrade/fixture.js';

beforeEach(() => { vi.spyOn(console, 'warn').mockImplementation(() => {}); vi.spyOn(console, 'error').mockImplementation(() => {}); });
const here = dirname(fileURLToPath(import.meta.url));
const fromDurable = createRequire(join(here, '..', '..', 'durable', 'package.json'));
const PG_URL = process.env.GNL_PG_URL;
let adminClient: any;
afterAll(async () => { await adminClient?.end().catch(() => undefined); });

/** `open018` is a store of this place that is a 0.18 database (today's class over it: refused until `upgrade()`). */
interface Place { open(): Storage; open018(): Promise<Storage>; release(): Promise<void>; drop(): Promise<void> }
const places: Array<[string, () => Promise<Place>]> = [
  ['Sqlite (real file)', async () => {
    const dir = tmpDir('s2ev'); const file = join(dir, 'e.db');
    const opened: any[] = [];
    const release = async () => { for (const s of opened.splice(0)) await (s as any).close?.().catch(() => undefined); };
    return {
      open: () => { const s = new SqliteStorage(file) as unknown as Storage; opened.push(s); return s; }, release,
      open018: async () => { const s = new SqliteStorage(await write018(async () => undefined)) as unknown as Storage; opened.push(s); return s; },
      drop: async () => { await release(); removeNow(dir); },
    };
  }],
];
if (PG_URL) places.push(['Postgres (real)', async () => {
  const pg = fromDurable('pg');
  if (!adminClient) { adminClient = new pg.Client({ connectionString: PG_URL }); await adminClient.connect(); }
  const name = `s2_inst_ev_${process.pid}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  await adminClient.query(`CREATE DATABASE ${name}`);
  const u = new URL(PG_URL); u.pathname = `/${name}`;
  const opened: any[] = [];
  const release = async () => { for (const s of opened.splice(0)) await (s as any).close?.().catch(() => undefined); };
  return {
    open: () => { const s = new PostgresStorage({ connectionString: u.toString() }) as unknown as Storage; opened.push(s); return s; }, release,
    open018: async () => { const { write018Postgres } = await import('../../durable/test/legacy-018-pg.js'); await write018Postgres(u.toString()); const s = new PostgresStorage({ connectionString: u.toString() }) as unknown as Storage; opened.push(s); return s; },
    drop: async () => { await release(); await adminClient.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`).catch(() => undefined); },
  };
}]);

const MAX_ATTEMPTS = 3;
const POLLS = MAX_ATTEMPTS + 3;
const TOPIC = 't';
const attRec = (s: Storage, id: string) => attRecOf(s, TOPIC, 'A', id);
/** The documented pattern: the handler starts a durable run for the event THROUGH `via`, then does its effect. */
const startsARunVia = (via: Storage, effect: (id: string) => void) => async (_p: unknown, meta: { id: string }) => {
  const model = createMockModel(async () => finalTextResult('done'));
  await runDurable({ journal: toJournal(via.runs), runId: `ev-${meta.id}`, model, prompt: 'go', caller: user('ayse') } as never);
  effect(meta.id);
};
const consumerOn = (s: Storage, handler: (p: unknown, m: any) => Promise<void>) =>
  createConsumer(s.work!, TOPIC, handler as never, { name: 'A', maxAttempts: MAX_ATTEMPTS, retryDelayMs: 0 });

describe.each(places)('S-2: instance identity and other stores at the events consumer — %s', (_n, mk) => {
  it('T4: own store UPGRADED, the handler starts a run on a second, different, 0.18 database that is not upgraded: an ordinary failed attempt — attempts spent, quarantined at maxAttempts, the events behind it delivered', { timeout: 60_000 }, async () => {
    const own = await mk(); const other = await mk();
    try {
      await (own.open() as any).upgrade(); await own.release();
      const s = own.open(); const o = await other.open018();
      await emit(s.work!, TOPIC, { bad: true }, { id: 'bad' });
      await emit(s.work!, TOPIC, { bad: false }, { id: 'ok-1' });
      const seen: string[] = []; let bad = 0;
      const viaOther = startsARunVia(o, () => undefined);
      const c = consumerOn(s, async (p: any, m: any) => { if (p.bad) { bad++; await viaOther(p, m); } else seen.push(m.id); });
      for (let i = 0; i < POLLS; i++) await c.poll().catch(() => undefined);
      expect(bad, 'the handler ran once per attempt').toBe(MAX_ATTEMPTS);
      expect((await attRec(s, 'bad'))?.n, 'the refusal of ANOTHER store spent no attempt').toBe(MAX_ATTEMPTS);
      const dead = await listDeadEvents(s.work!, TOPIC, 'A');
      expect(dead.map((d) => ({ id: d.id, status: d.status })), 'not quarantined at its ceiling').toEqual([{ id: 'bad', status: 'quarantined' }]);
      expect(seen, 'an event behind it starved').toEqual(['ok-1']);
    } finally { await own.drop(); await other.drop(); }
  });
});
