// S-2 gate scope at the events consumer. An ordinary handler failure still spends attempts and quarantines at `maxAttempts`
// (RULING 1(c)); an `UpgradeRequiredError` thrown by the handler (in any shape: the class, a same-named Error, a cause) is the
// refusal of ANOTHER store, an ordinary failed attempt (RULING 2(a)).
// Removed: RULING 1(a), 1(b) and 2(b) (a gate refusal of the consumer's OWN un-upgraded store spends no attempt, never
// quarantines, delivers once after the upgrade). A store of an earlier format is not served at all (CHANGELOG, "A store of an
// earlier format is not served at all, by the store's format check"; the per-birth mark gate is removed), so no consumer runs on
// one; the promise that an earlier store is changed only by its upgrade is held by
// durable/test/an-earlier-store-is-changed-only-by-its-upgrade.test.ts (W1, W5).
//
// The consumer's store is a real SQLite file (Postgres when GNL_PG_URL is set, a database of its own).
//
// PROPOSED SURFACE: none new.
import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import { tmpDir, removeNow } from '../../durable/test/k7a/tmp.js';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { UpgradeRequiredError, type Storage } from '@gnldev/durable';
import { SqliteStorage } from '@gnldev/durable/sqlite';
import { PostgresStorage } from '@gnldev/durable/postgres';
import { emit, createConsumer, listDeadEvents } from '../src/index.js';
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
  const name = `s2_ownev_${process.pid}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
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
const POLLS = MAX_ATTEMPTS + 3;
const REFUSAL = 'a second store, not upgraded: run `gnl upgrade`';
const shapes: Array<[string, () => Error]> = [
  ['the real UpgradeRequiredError class', () => new UpgradeRequiredError(REFUSAL)],
  ['a plain Error named UpgradeRequiredError', () => Object.assign(new Error(REFUSAL), { name: 'UpgradeRequiredError' })],
  ['an UpgradeRequiredError carried as the cause of another error', () => new Error('tenant write failed', { cause: new UpgradeRequiredError(REFUSAL) })],
];
const TOPIC = 't';
const attemptsOf = async (s: Storage, id: string): Promise<number> => (await attRecOf(s, TOPIC, 'A', id))?.n ?? 0;
const consumerOn = (s: Storage, handler: (p: unknown, m: any) => Promise<void>) =>
  createConsumer(s.work!, TOPIC, handler as never, { name: 'A', maxAttempts: MAX_ATTEMPTS, retryDelayMs: 0 });

describe.each(places)('S-2: events consumer, ordinary failures and another store\'s refusal — %s', (_n, mk) => {
  it('RULING 1(c): a handler that fails for an ordinary reason still spends attempts and is quarantined at maxAttempts', { timeout: 60_000 }, async () => {
    const place = await mk();
    try {
      await (place.open() as any).upgrade();
      await place.release();
      const s = place.open();
      await emit(s.work!, TOPIC, { n: 1 }, { id: 'e1' });
      const c = consumerOn(s, async () => { throw new Error('downstream is down'); });
      for (let i = 0; i < POLLS; i++) await c.poll().catch(() => undefined);
      expect(await attemptsOf(s, 'e1'), 'an ordinary failure spends an attempt each time').toBe(MAX_ATTEMPTS);
      const dead = await listDeadEvents(s.work!, TOPIC, 'A');
      expect(dead.map((d) => ({ id: d.id, status: d.status, attempts: d.attempts }))).toEqual([{ id: 'e1', status: 'quarantined', attempts: MAX_ATTEMPTS }]);
    } finally { await place.drop(); }
  });

  it.each(shapes)('RULING 2(a): own store UPGRADED, the handler throws %s: an ordinary failed attempt — attempts are spent, the event is quarantined at maxAttempts, and the events behind it are delivered', { timeout: 60_000 }, async (_shape, make) => {
    const place = await mk();
    try {
      await (place.open() as any).upgrade();
      await place.release();
      const s = place.open();
      await emit(s.work!, TOPIC, { bad: true }, { id: 'bad' });
      await emit(s.work!, TOPIC, { bad: false }, { id: 'ok-1' });
      await emit(s.work!, TOPIC, { bad: false }, { id: 'ok-2' });
      const seen: string[] = []; let bad = 0;
      const c = consumerOn(s, async (p: any, m: any) => { if (p.bad) { bad++; throw make(); } seen.push(m.id); });
      for (let i = 0; i < POLLS; i++) await c.poll().catch(() => undefined);
      expect(await attemptsOf(s, 'bad'), 'the refusal of ANOTHER store spent no attempt').toBe(MAX_ATTEMPTS);
      expect(bad, 'the handler ran once per attempt, no more').toBe(MAX_ATTEMPTS);
      const dead = await listDeadEvents(s.work!, TOPIC, 'A');
      expect(dead.map((d) => ({ id: d.id, status: d.status })), 'the event did not reach the dead letter at its ceiling').toEqual([{ id: 'bad', status: 'quarantined' }]);
      expect(seen.sort(), 'an event behind it starved').toEqual(['ok-1', 'ok-2']);
    } finally { await place.drop(); }
  });
});
