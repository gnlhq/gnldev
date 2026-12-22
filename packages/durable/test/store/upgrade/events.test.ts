// THE UPGRADE OF THE EVENTS (plan A15, "A15e" item 2; the owner's test policy: one test per record SHAPE): a 0.18 store
// whose events were written through today's own `@gnldev/events` (emit, consumers' polls with a handler that succeeds,
// fails, and fails until quarantined, retryDeadEvent) on today's SqliteStorage, upgraded by the new module, read back
// through the new store (`store.events.listDeadEvents`, `dueDeliveries`, the next page) and compared with today's
// `listDeadEvents` on the same store. Then a kill at every statement of `legacy-events` resumes to the same rows.
import { describe, expect, it } from 'vitest';
import { createConsumer, emit, listDeadEvents, retryDeadEvent } from './fixtures/events-0.18.js';
import { SqliteStorage } from '../../../src/sqlite-storage.js';
import { upgradeFrom018 } from '../../../src/store/upgrade/upgrade.js';
import { faultSeams } from '../faults.js';
import { legacy018 } from '../../legacy-018.js';
import { checksumOf, cloneFile, DatabaseSync, openNew, sqliteOptions, write018 } from './fixture.js';

const ids: Record<string, string> = {};

const world = () => write018(async (_j, st) => {
  const w = (st as unknown as SqliteStorage).work;
  ids.ok = await emit(w, 'orders', { n: 1 }, { id: 'e-ok' });
  ids.bad = await emit(w, 'orders', { n: 2 }, { id: 'e-bad', orgId: 'acme', resourceId: 'alice' });
  ids.rel = await emit(w, 'orders', { n: 3 }, { id: 'e-rel' });
  // `mailer` delivers e-ok, quarantines e-bad and e-rel at their only attempt; e-rel is released back.
  const fail = new Set([ids.bad, ids.rel]);
  await createConsumer(w, 'orders', async (_p, meta: any) => { if (fail.has(meta.id)) throw new Error(`no ${meta.id}`); }, { name: 'mailer', maxAttempts: 1, retryDelayMs: 0 } as never).poll();
  await retryDeadEvent(w, 'orders', 'mailer', ids.rel);
  // `audit` fails every event once (each a pending attempt in backoff).
  await createConsumer(w, 'orders', async () => { throw new Error('later'); }, { name: 'audit', maxAttempts: 5, retryDelayMs: 3_600_000 } as never).poll();
  // An event no consumer has reached yet.
  ids.late = await emit(w, 'orders', { n: 4 }, { id: 'e-late' });
});

function rows(path: string, sql: string, ...p: unknown[]): Array<Record<string, any>> {
  const db = new DatabaseSync(path);
  try { return db.prepare(sql).all(...(p as never[])) as never; } finally { db.close(); }
}
const detail = (report: Awaited<ReturnType<typeof upgradeFrom018>>, step: string) => report.steps.find((x) => x.step === step)!.detail as Record<string, any>;
/** The 0.18 file read through the PUBLISHED 0.18 storage (today's storage refuses a 0.18 file until `upgrade()`). */
async function today<T>(path: string, f: (st: SqliteStorage) => Promise<T>): Promise<T> {
  const st = new (await legacy018()).SqliteStorage(path) as SqliteStorage;
  try { return await f(st); } finally { await st.close(); }
}

describe('the upgrade from 0.18: the events (SQLite)', () => {
  it('DEAD EVENTS: listDeadEvents reads today\'s list (quarantined, released, its owner and payload, the error and the counts)', async () => {
    const path = await world();
    const was = await today(path, (st) => listDeadEvents(st.work, 'orders', 'mailer'));
    expect(was.map((d) => d.status).sort()).toEqual(['quarantined', 'released']);
    const report = await upgradeFrom018({ store: sqliteOptions(path) });
    const s = await openNew(path);
    const now = await s.events.listDeadEvents({ topic: 'orders', consumer: 'mailer' });
    // `releasedAt`/`at` are stamps carried to the millisecond; the rest as today.
    expect(now).toEqual(was);
    expect(detail(report, 'legacy-events')).toMatchObject({ topics: 1, events: 4, consumers: 2, orphanMarkers: [] });
  });

  it('THE DELIVERIES AND THE CURSOR: each marker\'s row; the cursor past the prefix with rows; the next page hands out the rest', async () => {
    const path = await world();
    await upgradeFrom018({ store: sqliteOptions(path) });
    expect(rows(path, `SELECT seq, event_id, org_id, owner_key FROM gnl_events ORDER BY seq`)).toEqual([
      { seq: 1, event_id: 'e-ok', org_id: '', owner_key: '' }, { seq: 2, event_id: 'e-bad', org_id: 'acme', owner_key: 'alice' },
      { seq: 3, event_id: 'e-rel', org_id: '', owner_key: '' }, { seq: 4, event_id: 'e-late', org_id: '', owner_key: '' },
    ]);
    expect(rows(path, `SELECT consumer, seq, status, is_open, attempts, next_at IS NOT NULL AS waits, dead_at IS NOT NULL AS dead FROM gnl_event_deliveries ORDER BY consumer, seq`)).toEqual([
      { consumer: 'audit', seq: 1, status: 'pending', is_open: 1, attempts: 1, waits: 1, dead: 0 },
      { consumer: 'audit', seq: 2, status: 'pending', is_open: 1, attempts: 1, waits: 1, dead: 0 },
      { consumer: 'audit', seq: 3, status: 'pending', is_open: 1, attempts: 1, waits: 1, dead: 0 },
      { consumer: 'mailer', seq: 1, status: 'delivered', is_open: 0, attempts: 0, waits: 0, dead: 0 },
      { consumer: 'mailer', seq: 2, status: 'quarantined', is_open: 0, attempts: 0, waits: 0, dead: 1 },
      { consumer: 'mailer', seq: 3, status: 'released', is_open: 1, attempts: 0, waits: 0, dead: 1 },
    ]);
    expect(rows(path, `SELECT consumer, cursor_seq, status FROM gnl_event_consumers ORDER BY consumer`)).toEqual([{ consumer: 'audit', cursor_seq: 3, status: 'active' }, { consumer: 'mailer', cursor_seq: 3, status: 'active' }]);
    expect(rows(path, `SELECT topic, last_seq FROM gnl_event_topics`)).toEqual([{ topic: 'orders', last_seq: 4 }]);
    const s = await openNew(path);
    // The released one is due for `mailer` (audit's are in backoff); the next page hands out the event nobody reached.
    expect((await s.events.dueDeliveries({ topic: 'orders', consumer: 'mailer' })).map((x) => [x.seq, x.status])).toEqual([[3, 'released']]);
    expect(await s.events.dueDeliveries({ topic: 'orders', consumer: 'audit' })).toEqual([]);
    expect((await s.events.readPage({ topic: 'orders', consumer: 'mailer' })).outcome).toBe('read');
    expect((await s.events.dueDeliveries({ topic: 'orders', consumer: 'mailer' })).map((x) => x.seq)).toEqual([3, 4]);
  });

  it('a kill at every statement of legacy-events resumes to the same rows', async () => {
    const TABLES = ['events', 'event_topics', 'event_consumers', 'event_deliveries'];
    const strip = (c: Record<string, string>) => Object.fromEntries(Object.entries(c).map(([t, v]) => [t, v.replace(/\\"(row_id)\\":\\"[0-9a-f]+\\"/g, '').replace(/\\"(last_polled_at|caught_up_at)\\":\d+/g, '')]));
    const source = await world();
    const clean = cloneFile(source);
    const f0 = faultSeams();
    await upgradeFrom018({ store: sqliteOptions(clean, { seams: { faults: f0.seams } }) });
    const want = strip(checksumOf(clean, TABLES));
    const n = f0.statements.filter((x) => x.operation === 'upgrade.legacy-events').length;
    expect(n).toBeGreaterThan(0);
    for (let k = 1; k <= n; k++) {
      const path = cloneFile(source);
      const f = faultSeams([{ operation: 'upgrade.legacy-events', statement: k, mode: { kind: 'throw' } }]);
      await expect(upgradeFrom018({ store: sqliteOptions(path, { seams: { faults: f.seams } }) })).rejects.toThrow();
      await upgradeFrom018({ store: sqliteOptions(path) });
      expect(strip(checksumOf(path, TABLES)), `kill at ${k}`).toEqual(want);
    }
  }, 600_000);
});
