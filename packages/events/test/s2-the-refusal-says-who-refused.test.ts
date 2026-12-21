// S-2 gate scope, the refusal says WHO refused at the events consumer.
//   R-B guard: an UpgradeRequiredError that says nothing about who refused, thrown while the consumer's own store serves,
//        is an ordinary failed attempt (a refusal of another store spends its attempt).
// R-A, R-B (own store cannot be asked) and R-D (own store un-upgraded) are gone with the 0.18 mark gate: a store of an earlier
// format is not served at all (CHANGELOG, "A store of an earlier format is not served at all, by the store's format check").
//
// PROPOSED SURFACE: none new.
import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import { tmpDir, removeNow } from '../../durable/test/k7a/tmp.js';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { type Storage } from '@gnldev/durable';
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
  const name = `s2_whoev_${process.pid}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  await adminClient.query(`CREATE DATABASE ${name}`);
  const u = new URL(PG_URL); u.pathname = `/${name}`;
  const opened: any[] = [];
  const release = async () => { for (const s of opened.splice(0)) await (s as any).close?.().catch(() => undefined); };
  return {
    open: () => { const s = new PostgresStorage({ connectionString: u.toString() }) as unknown as Storage; opened.push(s); return s; }, release,
    drop: async () => { await release(); await adminClient.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`).catch(() => undefined); },
  };
}]);


const MAX_ATTEMPTS = 3;
const TOPIC = 't';
const attRec = (s: Storage, id: string) => attRecOf(s, TOPIC, 'A', id);
const bare = () => Object.assign(new Error('a refusal that says nothing about who refused'), { name: 'UpgradeRequiredError' });
const consumerOn = (s: Storage, handler: (p: unknown, m: any) => Promise<void>) =>
  createConsumer(s.work!, TOPIC, handler as never, { name: 'A', maxAttempts: MAX_ATTEMPTS, retryDelayMs: 0 });
describe.each(places)('S-2: the refusal says who refused — %s', (_n, mk) => {
  it('R-B guard: the same bare-named error while the own store answers "serves" is an ordinary failed attempt', { timeout: 60_000 }, async () => {
    const place = await mk();
    try {
      await (place.open() as any).upgrade();
      await place.release();
      const s = place.open();
      await emit(s.work!, TOPIC, { n: 1 }, { id: 'e1' });
      const c = consumerOn(s, async () => { throw bare(); });
      await c.poll().catch(() => undefined);
      expect((await attRec(s, 'e1'))?.n, 'a refusal of another store must spend its attempt').toBe(1);
    } finally { await place.drop(); }
  });
});
