// A view that hides a row hides it from EVERY read (journal-view.ts). The port has no key reads any more, so the
// rule's siblings are the reads that remain: the counters by key, a run listing over runs that mix hidden and shown
// ones (paged), an adapter's own method, and a run-level read the end user's view never named. Runs are seeded
// through the store's own admission. Postgres runs when GNL_PG_URL is set, in a database of its own (other files' root runs
// would fill its pages).
import { describe, it, expect, afterAll } from 'vitest';
import { InMemoryStorage, withRootScope, withSubjectJournal, type Storage } from '../src/index.js';
import { SqliteStorage } from '../src/sqlite-storage.js';
import { PostgresStorage } from '../src/postgres-storage.js';
import { mysqlStores, mongoStores, freshPostgresDatabase } from './real-backends.js';
import { JOURNAL_PORT } from '../src/journal-view.js';
import { withOrg, toJournal } from '../src/index.js';
import { user } from '../src/run-identity.js';
import { seedRun, seedModelStep, modelRecord } from './store-seed.js';

const ends: Array<() => Promise<unknown>> = [];
afterAll(async () => { for (const e of ends.reverse()) await e(); });

const PG_URL = process.env.GNL_PG_URL;
const STORES: Array<[string, () => Promise<Storage>]> = [
  ['in-memory', async () => new InMemoryStorage()],
  ['sqlite', async () => new SqliteStorage(':memory:')],
];
if (PG_URL) {
  STORES.push(['postgres (real)', async () => {
    const s = new PostgresStorage({ connectionString: await freshPostgresDatabase(PG_URL) });
    ends.push(() => s.close());
    return s;
  }]);
}
for (const [name, make] of [...mysqlStores(' (real)'), ...mongoStores(' (real)')]) STORES.push([name.toLowerCase(), async () => { const s = await make(); ends.push(() => s.close()); return s; }]);
const unique = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

describe.each(STORES)('a view hides a row from every read — %s', (_name, make) => {
  it('an end user\'s view hides another person\'s run from readRun, listRuns and getCounters', async () => {
    const s = await make(); await (s as { init?: () => Promise<void> }).init?.();
    const j = toJournal(s) as any;
    const run = `r-ayse-${unique()}`;
    await seedModelStep(j, run, modelRecord(10), { caller: user('u-ayse') });
    await j.incrBy(`${run}:usage`, { tokens: 7 });
    const mallory = withSubjectJournal(j, 'u-mallory') as any;
    const ayse = withSubjectJournal(j, 'u-ayse') as any;
    // The rows exist (the owner reads them), so "nothing" for the stranger is the view's doing.
    expect((await ayse.listRuns()).map((r: { runId: string }) => r.runId)).toContain(run);
    expect((await ayse.readRun(run)).length).toBeGreaterThan(0);
    expect(await ayse.getCounters(`${run}:usage`)).toEqual({ tokens: 7 });
    expect(await mallory.readRun(run)).toEqual([]);
    expect((await mallory.listRuns()).map((r: { runId: string }) => r.runId)).not.toContain(run);
    expect(await mallory.getCounters(`${run}:usage`)).toBeUndefined();
  });

  it('a run listing over runs that mix hidden and shown rows fills its page and pages on', async () => {
    const s = await make(); await (s as { init?: () => Promise<void> }).init?.();
    const j = toJournal(s) as any;
    const tag = `m${unique()}`;
    // The root's runs and an organization's sit in one store: the root's view lists only its own.
    for (let i = 0; i < 5; i++) await seedRun(withOrg(j, 'acme'), `${tag}-acme-${i}`);
    for (let i = 0; i < 5; i++) await seedRun(j, `${tag}-root-${i}`);
    const root = withRootScope(j) as any;
    const seen: string[] = [];
    let cursor: string | undefined;
    for (let guard = 0; guard < 50; guard++) {
      const page = await root.listRunsPaged({ limit: 2, ...(cursor !== undefined ? { cursor } : {}) });
      expect(page.items.length).toBeLessThanOrEqual(2);
      for (const r of page.items) seen.push(r.runId);
      if (!page.nextCursor) break;
      cursor = page.nextCursor;
    }
    const mine = seen.filter((k) => k.includes(tag));
    expect(mine.sort()).toEqual([0, 1, 2, 3, 4].map((i) => `${tag}-root-${i}`));
    expect(seen.some((k) => k.startsWith('org:') || k.includes('-acme-'))).toBe(false);
  });

  it('an end user\'s view lists no other person\'s quiet run, and passes no method the port does not have', async () => {
    const s = await make(); await (s as { init?: () => Promise<void> }).init?.();
    const j = toJournal(s) as any;
    const mallory = withSubjectJournal(j, 'u-mallory') as any;
    const root = withRootScope(j) as any;
    expect(mallory.listStaleRuns).toBeUndefined();
    for (const v of [mallory, root]) {
      for (const name of Object.getOwnPropertyNames(Object.getPrototypeOf(j))) {
        if (name === 'constructor' || typeof j[name] !== 'function' || name in JOURNAL_PORT) continue;
        expect(v[name], `${name} passed through a view`).toBeUndefined();
      }
    }
  });
});
