// An events consumer on a store that is upgraded delivers (E5), and a work store that belongs to no bundled storage has no
// port and is refused (E6).
// E1-E4 and E7 (an events consumer on an un-upgraded OWN store delivers nothing, writes nothing, warns once, delivers after the
// upgrade) are removed: a store of an earlier format is not served at all (CHANGELOG, "A store of an earlier format is not
// served at all, by the store's format check"; 0.18's `run_tombstones_current` mark gate is removed), so no consumer ever
// runs on one. The promise that an earlier store is changed only by its upgrade is held by
// durable/test/an-earlier-store-is-changed-only-by-its-upgrade.test.ts (W1, W5).
// Real stores: SQLite files, Postgres when GNL_PG_URL is set.
//
// PROPOSED SURFACE: none new.
import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import { tmpDir, removeNow } from '../../durable/test/k7a/tmp.js';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { InMemoryStorage, type Storage } from '@gnldev/durable';
import { SqliteStorage } from '@gnldev/durable/sqlite';
import { PostgresStorage } from '@gnldev/durable/postgres';
import { emit, createConsumer } from '../src/index.js';
import { attRecOf } from './_store-view.js';

beforeEach(() => { vi.spyOn(console, 'warn').mockImplementation(() => {}); vi.spyOn(console, 'error').mockImplementation(() => {}); });
const here = dirname(fileURLToPath(import.meta.url));
const fromDurable = createRequire(join(here, '..', '..', 'durable', 'package.json'));
const PG_URL = process.env.GNL_PG_URL;
let adminClient: any;
afterAll(async () => { await adminClient?.end().catch(() => undefined); });

interface Place { open(): Storage; release(): Promise<void>; drop(): Promise<void> }
const places: Array<[string, () => Promise<Place>]> = [
  ['Sqlite (real file)', async () => {
    const dir = tmpDir('s2ev'); const file = join(dir, 'e.db');
    const opened: any[] = [];
    const release = async () => { for (const s of opened.splice(0)) await (s as any).close?.().catch(() => undefined); };
    return {
      open: () => { const s = new SqliteStorage(file) as unknown as Storage; opened.push(s); return s; }, release,
      drop: async () => { await release(); removeNow(dir); },
    };
  }],
];
if (PG_URL) places.push(['Postgres (real)', async () => {
  const pg = fromDurable('pg');
  if (!adminClient) { adminClient = new pg.Client({ connectionString: PG_URL }); await adminClient.connect(); }
  const name = `s2_nodeliv_ev_${process.pid}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  await adminClient.query(`CREATE DATABASE ${name}`);
  const u = new URL(PG_URL); u.pathname = `/${name}`;
  const opened: any[] = [];
  const release = async () => { for (const s of opened.splice(0)) await (s as any).close?.().catch(() => undefined); };
  return {
    open: () => { const s = new PostgresStorage({ connectionString: u.toString() }) as unknown as Storage; opened.push(s); return s; }, release,
    drop: async () => { await release(); await adminClient.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`).catch(() => undefined); },
  };
}]);

const TOPIC = 't';
const attRec = (s: Storage, id: string) => attRecOf(s, TOPIC, 'A', id);
const consumerOn = (s: Storage, handler: (p: unknown, m: any) => Promise<void>, maxAttempts = 3) =>
  createConsumer(s.work!, TOPIC, handler as never, { name: 'A', maxAttempts, retryDelayMs: 0 });

describe.each(places)('S-2: an events consumer on its own upgraded store — %s', (_n, mk) => {
  it('E5 guard: own store UPGRADED: a plain handler is delivered once; an ordinary failure spends an attempt', { timeout: 60_000 }, async () => {
    const place = await mk();
    try {
      await (place.open() as any).upgrade(); await place.release();
      const s = place.open();
      await emit(s.work!, TOPIC, { id: 'ok' }, { id: 'ok' });
      await emit(s.work!, TOPIC, { id: 'bad' }, { id: 'bad' });
      const seen: string[] = [];
      const c = consumerOn(s, async (p: any, m) => { if (p.id === 'bad') throw new Error('downstream is down'); seen.push(m.id); });
      await c.poll().catch(() => undefined);
      expect(seen).toEqual(['ok']);
      expect((await attRec(s, 'bad'))?.n, 'an ordinary failure spends an attempt').toBe(1);
    } finally { await place.drop(); }
  });
});

describe('S-2: a work store that belongs to no bundled storage has no gate', () => {
  it('E6 guard: the work store of a storage delivers; a stand-alone copy of it is refused with the store layer\'s no-port error', { timeout: 60_000 }, async () => {
    // B13 (PL135, PL75d): a hand-made work store ({ ...methods }) has no port, so it is refused, not served from some other
    // place; the real in-memory work store (what the hand-made one stood in for) delivers as before.
    const real = new InMemoryStorage().work as never;
    await emit(real, TOPIC, { id: 'e1' }, { id: 'e1' });
    const seen: string[] = [];
    const c = createConsumer(real, TOPIC, (async (_p: unknown, m: any) => { seen.push(m.id); }) as never, { name: 'A', maxAttempts: 3, retryDelayMs: 0 });
    await c.poll();
    expect(seen).toEqual(['e1']);
    const w = real as unknown as Record<string, unknown>;
    const standalone: Record<string, unknown> = {};
    for (let o: object | null = w; o && o !== Object.prototype; o = Object.getPrototypeOf(o)) {
      for (const k of Object.getOwnPropertyNames(o)) if (k !== 'constructor' && typeof (w as any)[k] === 'function' && !(k in standalone)) standalone[k] = (w as any)[k].bind(w);
    }
    await expect(emit(standalone as never, TOPIC, { id: 'e2' }, { id: 'e2' })).rejects.toMatchObject({ name: 'StorePortMissingError' });
  });
});
