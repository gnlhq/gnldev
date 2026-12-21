// C+ step A — status reads that do not read the whole store.
//
// Measured on the 1M-run store (1 000 020 runs, 167 suspended, acme 100 008): the approval inbox read
// every run to find the suspended ones (23.3 s), the strict usage total read every run to price the
// unfinished ones and count the rest (acme 17 s, root 18 s), and Studio's live updates re-read every
// run each tick (22.8 s). Three capabilities answer those questions without the listing:
//   - `listRunsPaged({ statuses })`  — the runs that are not 'completed', from a partial index
//   - `countRuns({ runIdPrefix })`   — how many runs, counted by the engine
//   - `listRunsChangedSince(cursor)` — the runs that changed, by `updated_at`
// Each is held here to the answer the full listing gives (equivalence) and to reading only what it
// answers about (bounded), on every adapter: InMemory, Sqlite, and real Postgres when
// GNL_PG_URL is set (pg-mem is refused).
import { AsyncLocalStorage } from 'node:async_hooks';
import { describe, it, expect, afterAll } from 'vitest';
import {
  InMemoryStorage, InMemoryJournal, toJournal, withOrg, withRootScope, withSubjectJournal, listRunsArray,
  getOrgUsage, type Journal, type JournalReader, type RunSummary, type RunChange,
} from '../src/index.js';
import { SqliteStorage } from '../src/sqlite-storage.js';
import { PostgresStorage } from '../src/postgres-storage.js';
import { scopeOf } from '../src/store-scope.js';
import { engineOf } from '../src/store/port.js';
import { DatabaseSync, tempPath } from './store/upgrade/fixture.js';
import { seedApprove, seedModelStep, seedRun as admitRun } from './store-seed.js';
import { completeRunOnStore } from '../src/outcome.js';
import { OPEN_RUN_STATUSES } from '../src/run-cursor.js';

type J = Journal & JournalReader;
const ends: (() => Promise<void>)[] = [];
afterAll(async () => { for (const e of ends) await e(); });

const BACKENDS: [string, () => Promise<J>][] = [
  ['InMemoryJournal', async () => new InMemoryJournal() as unknown as J],
  ['InMemoryStorage', async () => toJournal(new InMemoryStorage())],
  ['SqliteStorage', async () => toJournal(new SqliteStorage(':memory:'))],
];
if (process.env.GNL_PG_URL) {
  BACKENDS.push(['PostgresStorage (real)', async () => {
    const pg = (await import('pg')).default;
    const admin = new pg.Client({ connectionString: process.env.GNL_PG_URL }); await admin.connect();
    const db = `cpa_t_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    await admin.query(`CREATE DATABASE ${db}`);
    const url = new URL(process.env.GNL_PG_URL!); url.pathname = `/${db}`;
    const s = new PostgresStorage({ connectionString: url.toString() });
    ends.push(async () => { await s.close(); await admin.query(`DROP DATABASE IF EXISTS ${db}`); await admin.end(); });
    return toJournal(s);
  }]);
}

const tick = () => new Promise((r) => setTimeout(r, 3)); // updated_at is in ms: let two writes differ
const model = (tokens: number) => ({ usage: { inputTokens: tokens / 2, outputTokens: tokens / 2, totalTokens: tokens }, response: { modelId: 'gpt-4o' } });

/** One run in the status asked for, with a priced model step. `id` carries any org prefix. */
async function seedRun(j: J, id: string, status: 'completed' | 'suspended' | 'failed' | 'running' | 'canceled', tokens: number) {
  const [view, runId] = viewOf(j, id);
  const end = status === 'suspended' || status === 'canceled' ? 'suspended' : status === 'running' || status === 'failed' ? 'open' : 'completed';
  await seedModelStep(view, runId, model(tokens), { end, spend: { inputTokens: Math.ceil(tokens / 2), outputTokens: Math.floor(tokens / 2) }, ...(status === 'failed' || status === 'canceled' ? { outcome: status } : {}) });
}
/** The journal an id's scope reads (`org:<org>:` names an organization's), and the id inside it. */
function viewOf(j: J, id: string): [J, string] {
  const m = /^org:([^:]+):(.*)$/.exec(id);
  return m ? [withOrg(j, m[1]!) as J, m[2]!] : [j, id];
}

/**
 * A mixed store: three scopes, every status, a counter that covers some completed runs but not others
 * (runs written before the counter existed), and a counted run that was purged afterwards — so
 * `counter.runs + open runs` is NOT the run count, and only an exact count can stay exact.
 */
async function mixedStore(j: J) {
  const plan: [string, number, number][] = [['', 24, 1], ['org:acme:', 18, 2], ['org:globex:', 6, 3]];
  const statuses = ['suspended', 'failed', 'running', 'canceled'] as const;
  for (const [p, completed, mult] of plan) {
    for (let i = 0; i < completed; i++) await seedRun(j, `${p}done-${String(i).padStart(2, '0')}`, 'completed', 10 * mult + i);
    for (const [k, st] of statuses.entries()) if (p !== 'org:globex:' || st === 'suspended') await seedRun(j, `${p}open-${st}`, st, 7 * mult + k);
  }
  // The counter: every completed run was counted by its ending.
  for (const [p] of plan) {
    const view = (p ? withOrg(j, p.split(':')[1]!) : j) as J;
    // Counted, then purged: the counter keeps it, the store does not.
    await seedRun(j, `${p}gone`, 'completed', 5);
    await (await scopeOf(view, 'the test')).store.cancel.purgeRun({ ...(await scopeOf(view, 'the test')).at, runId: 'gone' }); // its rows on the store
  }
}

/**
 * Runs `use` with members of the journal itself replaced, then puts them back. The journal is the store's own
 * object (its port, through which getOrgUsage reads the price table, stays); a wrapper of it would have none.
 */
async function patched<T>(j: J, members: Record<string, unknown>, use: () => Promise<T>): Promise<T> {
  const before = Object.keys(members).map((m) => [m, Object.getOwnPropertyDescriptor(j, m)] as const);
  for (const [m, v] of Object.entries(members)) Object.defineProperty(j, m, { value: v, configurable: true, writable: true });
  try {
    return await use();
  } finally {
    for (const [m, d] of before) { if (d) Object.defineProperty(j, m, d); else delete (j as unknown as Record<string, unknown>)[m]; }
  }
}

/** `use` sees the journal with one capability removed — the reader a journal written before it would be. */
const without = <T>(j: J, name: string, use: () => Promise<T>): Promise<T> => patched(j, { [name]: undefined }, use);

/**
 * Counts every run row the STORE hands out for the reads in `use`: the run-list statements it sends (`FROM gnl_runs r`) and
 * the rows they return. A statement with no status filter is a read of the whole listing. (The journal's own members are
 * not the place to count: a read goes through the store's port, not through a member of the journal object.)
 */
async function counting(j: J, use: () => Promise<unknown>) {
  const read = { listed: 0, listRunsCalls: 0, pages: 0 };
  const engine = engineOf((await scopeOf(j, 'count')).store) as unknown as { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> };
  const run = engine.query.bind(engine);
  engine.query = async (sql: string, params?: unknown[]) => {
    const out = await run(sql, params);
    if (/FROM "?gnl_runs"? r\b/.test(sql)) {
      read.listed += out.rows.length;
      if (/\br\.status\s*(=|IN\b|<>)/i.test(sql)) read.pages++; else read.listRunsCalls++;
    }
    return out;
  };
  try { await use(); } finally { engine.query = run; }
  return read;
}

const open = (rs: RunSummary[]) => rs.filter((r) => r.status !== 'completed');

describe.each(BACKENDS)('status reads — %s', (_name, make) => {
  it('listRunsPaged({ statuses }) hands out exactly the runs that are not completed, in listing order — raw, an organization, the root scope', async () => {
    const j = await make();
    await mixedStore(j);
    for (const view of [j, withOrg(j, 'acme') as J, withOrg(j, 'globex') as J, withRootScope(j)]) {
      const all = await listRunsArray(view);
      const paged: RunSummary[] = [];
      let cursor: string | undefined;
      do {
        const p = await view.listRunsPaged!({ statuses: OPEN_RUN_STATUSES, limit: 2, ...(cursor ? { cursor } : {}) });
        paged.push(...p.items);
        cursor = p.nextCursor;
      } while (cursor);
      expect(paged).toEqual(open(all));
      for (const st of OPEN_RUN_STATUSES) {
        expect((await view.listRunsPaged!({ status: st, limit: 50 })).items).toEqual(all.filter((r) => r.status === st));
      }
      // Not a superset: 'completed' is a status the set leaves out, and a set of one is that status.
      expect((await view.listRunsPaged!({ statuses: ['completed'], limit: 500 })).items).toEqual(all.filter((r) => r.status === 'completed'));
      expect((await view.listRunsPaged!({ statuses: [], limit: 500 })).items).toEqual([]);
    }
  });

  it('countRuns counts the rows listRuns returns — raw, an organization, the root scope — and a person\'s view withholds it', async () => {
    const j = await make();
    await mixedStore(j);
    for (const view of [j, withOrg(j, 'acme') as J, withOrg(j, 'globex') as J, withRootScope(j)]) {
      expect(await view.countRuns!()).toBe((await listRunsArray(view)).length);
    }
    expect(await j.countRuns!({ runIdPrefix: 'org:' })).toBe((await listRunsArray(j)).filter((r) => r.runId.startsWith('org:')).length);
    expect(await withRootScope(j).countRuns!({ runIdPrefix: 'org:acme:' })).toBe(0);
    const person = withSubjectJournal(j, 'ayse');
    expect(person.countRuns).toBeUndefined();
    expect(person.listRunsChangedSince).toBeUndefined();
  });

  it('strict usage gives the answer the full listing gave, for every scope — incl. legacy runs the counter never saw and a purged run it still holds', async () => {
    const j = await make();
    await mixedStore(j);
    for (const [org, viewOf] of [['acme', () => j], ['globex', () => j], [undefined, () => j], [undefined, () => withRootScope(j)]] as const) {
      const view = viewOf();
      const now = await getOrgUsage(view, org);
      // The reader a journal without `countRuns` is: getOrgUsage lists every run, as it always did.
      const before = await without(j, 'countRuns', () => getOrgUsage(viewOf(), org));
      expect(now).toEqual(before);
      expect(now.costUsd).toBeGreaterThan(0);
      // Why the count is a COUNT: the counter's own run total plus the open runs is a different number.
      const counter = await getOrgUsage(view, org, undefined, false);
      const opened = open(await listRunsArray((org ? withOrg(view, org) : view) as J)).length;
      expect(counter.runs + opened).not.toBe(now.runs);
    }
  });

  it('strict usage reads the open runs only, never the whole listing', async () => {
    const j = await make();
    await mixedStore(j);
    for (const org of ['acme', 'globex', undefined]) {
      const read = await counting(j, () => getOrgUsage(j, org));
      const scope = org ? withOrg(j, org) as J : j;
      const all = await listRunsArray(scope);
      expect(read.listRunsCalls, 'the whole-store listing was read').toBe(0);
      expect(read.listed).toBe(open(all).length);
      expect(read.listed).toBeLessThan(all.length / 2);
    }
  });

  it('listRunsChangedSince: every run once, in (updated_at, run_id) order; a step on an OLD run and a status flip come back; since and the scopes hold', async () => {
    const j = await make();
    await mixedStore(j);
    const walk = async (view: J, cursor?: string, opts?: { since?: number }) => {
      const out: RunChange[] = [];
      let c = cursor;
      let last = cursor;
      for (;;) {
        const p = await view.listRunsChangedSince!(c, { limit: 5, ...(c ? {} : opts) });
        out.push(...p.items);
        if (p.nextCursor) last = p.nextCursor;
        if (p.items.length < 5) return { out, last };
        c = p.nextCursor;
      }
    };
    for (const view of [j, withOrg(j, 'acme') as J, withRootScope(j)]) {
      const { out } = await walk(view);
      const ids = out.map((r) => r.runId);
      expect(new Set(ids).size).toBe(ids.length);
      expect([...ids].sort()).toEqual((await listRunsArray(view)).map((r) => r.runId).sort());
      for (let i = 1; i < out.length; i++) {
        const [a, b] = [out[i - 1]!, out[i]!];
        expect(a.updatedAt < b.updatedAt || (a.updatedAt === b.updatedAt && a.runId !== b.runId)).toBe(true);
      }
    }
    const { last: head } = await walk(j);
    await tick();
    // An OLD run gains a step; another run's approval is decided (suspended → completed).
    const t0 = Date.now();
    await seedModelStep(j, 'done-03', model(4), { step: 1 });
    await tick();
    await seedApprove(j, 'open-suspended');
    await seedModelStep(withOrg(j, 'globex'), 'done-01', model(4), { step: 1 });
    const after = (await walk(j, head)).out;
    expect(after.map((r) => r.runId)).toEqual(['done-03', 'open-suspended', 'org:globex:done-01']);
    expect(after.find((r) => r.runId === 'done-03')!.modelSteps).toBe(2);
    expect(after.find((r) => r.runId === 'open-suspended')!.status).toBe('completed');
    for (const r of (await walk(j, undefined, { since: t0 })).out) expect(r.updatedAt).toBeGreaterThanOrEqual(t0);
    // The scopes: acme sees none of it, the root view sees the root's two and not globex's.
    expect((await walk(withOrg(j, 'acme') as J, undefined, { since: t0 })).out).toEqual([]);
    const globex = (await walk(withOrg(j, 'globex') as J, undefined, { since: t0 })).out;
    expect(globex.map((r) => r.runId)).toEqual(['done-01']);
    expect((await walk(withRootScope(j), undefined, { since: t0 })).out.map((r) => r.runId)).toEqual(['done-03', 'open-suspended']);
  });
});

describe('the change feed refuses a cursor it never issued', () => {
  it('a run-list cursor or a row number is not a position', async () => {
    const j = new InMemoryJournal();
    await expect(j.listRunsChangedSince('r1:5:1:1:a')).rejects.toThrow(/not a change-feed cursor/);
    await expect(j.listRunsChangedSince('40')).rejects.toThrow(/not a change-feed cursor/);
  });
});

/**
 * The index is what makes the open-status reads cheap, and only if the planner can prove a status
 * filter implies its predicate. Proven on the SQL the adapter actually sends: the statement is
 * captured from the adapter's own `listRuns`, then asked for its plan.
 */
describe('gnl_runs_open / gnl_runs_status serve every open-status read', () => {
  // The run list is the store's: its `gnl_runs` table, read through partial indexes. These reads are raw, across organizations
  // (ordered `created_at, org_id, run_id`), and walk `gnl_runs_open_across` (status, created_at, org_id, run_id); one
  // organization's read walks its own slice of `gnl_runs_open` (org_id, status, created_at, run_id) (CHANGELOG "An open-status
  // run list across organizations has its own index"). One status is an equality on the index's `status` column and the set of
  // every open status is one such walk per status.
  const indexFor = (_q: Record<string, unknown>) => 'gnl_runs_open_across';
  /** The store's connection and a way to capture the run-list statements it runs while `fn` reads. */
  const storeCapture = async (j: any) => {
    const engine = engineOf((await scopeOf(j, 'plan')).store) as unknown as { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> };
    const run = engine.query.bind(engine);
    const capture = async (fn: () => Promise<unknown>) => {
      const seen: { sql: string; params: unknown[] }[] = [];
      engine.query = (sql: string, params?: unknown[]) => { if (/FROM "?gnl_runs"? r\b/.test(sql)) seen.push({ sql, params: params ?? [] }); return run(sql, params); };
      try { await fn(); } finally { engine.query = run; }
      return seen;
    };
    return { run, capture };
  };
  const OPEN_READS: Record<string, unknown>[] = [
    { status: 'suspended' }, { status: 'canceled' }, { status: 'failed' }, { status: 'running' },
    { statuses: OPEN_RUN_STATUSES },
  ];
  // Not held here: an organization's open read (`runIdPrefix` too). Both indexes bound it, and the
  // planner picks by size — on these few rows the run id range is the smaller one; on the 1M store
  // (acme 100 008 runs) Postgres chose gnl_runs_open (0.2 ms, cplus-audit explain).

  const cursorOf = async (runs: any, q: Record<string, unknown>) => (await runs.listRuns({ ...q, limit: 1 })).nextCursor as string | undefined;

  it('Sqlite: the plan of each read names the index — first page and a cursor page; a completed read does not', async () => {
    const path = tempPath('plan.db');
    const s = new SqliteStorage(path);
    // 300 completed runs of the store: the planner prefers the partial index (open runs only) over the key's index by size.
    for (let i = 0; i < 300; i++) await seedRun(toJournal(s), `r${i}`, 'completed', 2);
    for (const [i, st] of ['suspended', 'failed', 'running', 'canceled'].entries()) await seedRun(toJournal(s), `o${i}`, st as never, 2);
    await seedRun(toJournal(s), 'org:acme:o9', 'suspended', 2);
    await seedRun(toJournal(s), 'org:acme:o8', 'suspended', 2);
    // The plan is asked of a second connection on the store's own file.
    const { capture } = await storeCapture(toJournal(s));
    const plan = new DatabaseSync(path);
    const plans = async (q: Record<string, unknown>) => {
      const seen = await capture(async () => {
        const cursor = await cursorOf(s.runs, q);
        await s.runs.listRuns({ ...q, limit: 1, ...(cursor ? { cursor } : {}) });
      });
      // The page statements are the ones that filter on `r.status`; the follow-up read of the page's rows by id is a key read.
      return seen.filter(({ sql }) => /\bWHERE\b.*\br\.status\b.*\bORDER BY\b/.test(sql)).map(({ sql, params }) => (plan.prepare(`EXPLAIN QUERY PLAN ${sql.replace(/\$(\d+)/g, '?$1')}`).all(...(params.map((v) => (typeof v === 'number' && Number.isInteger(v) ? BigInt(v) : v)) as never[])) as Array<{ detail: string }>).map((x) => x.detail).join(' | '));
    };
    for (const q of OPEN_READS) {
      const ps = await plans(q);
      expect(ps.length, JSON.stringify(q)).toBeGreaterThanOrEqual(2);
      for (const p of ps) expect(p, JSON.stringify(q)).toMatch(new RegExp(`USING (COVERING )?INDEX ${indexFor(q)}\\b`));
    }
    const completedPlans = await plans({ status: 'completed' });
    expect(completedPlans.length, 'the completed read ran at least one page statement').toBeGreaterThanOrEqual(1);
    for (const p of completedPlans) expect(p).not.toMatch(/gnl_runs_open|gnl_runs_status/);
    // (The store's own schema creates the index; `checkSchema` and the `schema` step that put a dropped one back are gone with the
    // key-value port, CHANGELOG "as are `listStaleRuns`, `exportSchema` and `checkSchema`".)
  });

  it.skipIf(!process.env.GNL_PG_URL)('Postgres (real): the plan of each read names the index, before and after ANALYZE', async () => {
    const pg = (await import('pg')).default;
    const admin = new pg.Client({ connectionString: process.env.GNL_PG_URL }); await admin.connect();
    const dbName = `cpa_t_plan_${Date.now().toString(36)}`;
    await admin.query(`CREATE DATABASE ${dbName}`);
    const url = new URL(process.env.GNL_PG_URL!); url.pathname = `/${dbName}`;
    const pool = new pg.Pool({ connectionString: url.toString(), max: 10 });
    const s = new PostgresStorage({ pool });
    try {
      // Bulk of completed runs of the store (admitted and ended through its own operations, in batches), so the planner
      // has a real table to choose over; then one open run per open status and two of an organization.
      // "Fresh" means before any statistics: autovacuum is off for this database's own tables while they are seeded (it would
      // analyse them in the background), and back on after, before the ANALYZE.
      const autovacuum = async (on: boolean) => {
        const { rows } = await pool.query(`SELECT quote_ident(tablename) AS t FROM pg_tables WHERE schemaname = 'public'`);
        for (const { t } of rows) await pool.query(on ? `ALTER TABLE ${t} RESET (autovacuum_enabled)` : `ALTER TABLE ${t} SET (autovacuum_enabled = false)`);
      };
      await (s as any).init?.();
      await autovacuum(false);
      await seedRun(toJournal(s), 'r-first', 'completed', 2);
      await autovacuum(false); // the tables the first run made, if the store makes them lazily
      const bulk = Array.from({ length: 2000 }, (_, i) => `r${i}`);
      // A completed run the plan needs is a row in the table, nothing more: admitted and ended, without the model step's claim and answer.
      const completed = async (id: string) => { await completeRunOnStore(toJournal(s) as never, id, await admitRun(toJournal(s), id)); };
      for (let i = 0; i < bulk.length; i += 50) await Promise.all(bulk.slice(i, i + 50).map(completed));
      for (const [i, st] of ['suspended', 'failed', 'running', 'canceled'].entries()) await seedRun(toJournal(s), `o${i}`, st as never, 2);
      await seedRun(toJournal(s), 'org:acme:o9', 'suspended', 2);
      await seedRun(toJournal(s), 'org:acme:o8', 'suspended', 2);
      // The run-list statements are captured off the store's own connection (as the Sqlite cell does), then asked for their plan.
      const { capture } = await storeCapture(toJournal(s));
      const query = pool.query.bind(pool) as (sql: string, params?: unknown[]) => Promise<any>;
      const plans = async (q: Record<string, unknown>) => {
        const seen = await capture(async () => {
          const cursor = await cursorOf(s.runs, q);
          await s.runs.listRuns({ ...q, limit: 1, ...(cursor ? { cursor } : {}) });
        });
        const out: string[] = [];
        for (const { sql, params } of seen.filter(({ sql }) => /\bWHERE\b.*\br\.status\b.*\bORDER BY\b/.test(sql))) out.push((await query(`EXPLAIN ${sql}`, params)).rows.map((x: any) => x['QUERY PLAN']).join('\n'));
        return out;
      };
      for (const analyzed of [false, true]) {
        if (analyzed) { await autovacuum(true); await pool.query('ANALYZE gnl_runs'); }
        for (const q of OPEN_READS) {
          const ps = await plans(q);
          expect(ps.length, JSON.stringify(q)).toBeGreaterThanOrEqual(2);
          for (const p of ps) expect(p, `${analyzed ? 'analyzed' : 'fresh'} ${JSON.stringify(q)}`).toMatch(new RegExp(`${indexFor(q)}\\b`));
        }
      }
    } finally {
      await s.close().catch(() => {});
      await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
      await admin.end();
    }
  }, 60_000);
});
