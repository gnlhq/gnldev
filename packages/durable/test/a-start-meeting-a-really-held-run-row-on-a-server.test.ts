// A detached start with no `admit` on a REALLY held row lock (Postgres, MySQL, MariaDB: GNL_PG_URL, GNL_MYSQL_URL,
// GNL_MARIADB_URL; skipped visibly otherwise). Another connection holds `FOR UPDATE` on the run's row; what it must not do is
// make the start fail or leave the run with no executor.
//   (a) the row is locked right after its birth (inside the launch, once the launch's admission has written the row): the
//       start is `started` while the lock is STILL HELD (the lock is let go only after `start` has answered, so a start that
//       waited for it would never answer), then the run completes: whole answer, the tool once;
//   (b) the row was born by ANOTHER caller during the start and is locked at once: the launch's admission waits on the real lock
//       (no skip there); it is let go when the server shows that admission waiting (Postgres: a backend of this database in a Lock wait; MySQL/MariaDB: its `FOR UPDATE` on `gnl_runs` in this database's processlist for a second); the start is `started` and records
//       the executor through the admission, whole answer.
// Order is set by what the test observes (the start's answer, the waiter in the server's lock table), never by a pause.
import { describe, expect, afterEach, vi } from 'vitest';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { stepCountIs } from 'ai';
import { toJournal, streamDurable, DetachedRuns, inMemoryLiveness, STAFF } from '../src/index.js';
import { PostgresStorage } from '../src/postgres-storage.js';
import { MysqlStorage } from '../src/mysql-storage.js';
import { birthIfMissing } from '../src/run-identity.js';
import { scopeOf } from '../src/store-scope.js';
import { execRowOf } from './fixtures/exec-store.js';
import { streamingModel, textOf } from './detached/models.js';
import { LEGS, legIt, type Leg } from './store/harness.js';

afterEach(() => { vi.restoreAllMocks(); });

const durableRequire = createRequire(join(__dirname, '..', 'package.json'));
const WORDS = ['one ', 'two ', 'three '];
const ANSWER = WORDS.join('');
const SERVER_LEGS = LEGS.filter((l) => l.name === 'postgres' || l.name === 'mysql' || l.name === 'mariadb');

interface Blocker { lock(): Promise<void>; waiting(): Promise<boolean>; release(): Promise<void> }

/** A second connection that can hold the run's row `FOR UPDATE`, and say whether the server shows a statement waiting on a lock. */
async function blockerOn(leg: Leg, url: string, runId: string): Promise<Blocker> {
  if (leg.name === 'postgres') {
    const c = new (durableRequire('pg').Client)({ connectionString: url });
    const watch = new (durableRequire('pg').Client)({ connectionString: url });
    await c.connect(); await watch.connect();
    let open = false;
    return {
      async lock() { await c.query('BEGIN'); const r = await c.query('SELECT 1 FROM "gnl_runs" WHERE run_id = $1 FOR UPDATE', [runId]); if (r.rowCount !== 1) throw new Error('setup: the run row is not there to hold'); open = true; },
      // A backend of THIS database that is waiting on a lock (the watcher's own is not).
      async waiting() { return (await watch.query("SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND pid <> pg_backend_pid()")).rowCount! > 0; },
      async release() { if (open) { open = false; await c.query('COMMIT').catch(() => undefined); } await c.end().catch(() => undefined); await watch.end().catch(() => undefined); },
    };
  }
  const my = durableRequire('mysql2/promise');
  const c = await my.createConnection(url);
  const watch = await my.createConnection(url);
  let open = false;
  return {
    async lock() { await c.query('START TRANSACTION'); const [rows] = await c.query('SELECT 1 FROM `gnl_runs` WHERE run_id = ? FOR UPDATE', [runId]); if ((rows as unknown[]).length !== 1) throw new Error('setup: the run row is not there to hold'); open = true; },
    // The processlist is not cached (innodb_trx is, for 100 ms, so polling it often keeps its first empty snapshot): the
    // `FOR UPDATE` on this test's own `gnl_runs`, running for a second already, is the admission waiting on the held row
    // (the blocker's own statement has finished, so it names no one).
    async waiting() { const [rows] = await watch.query("SELECT 1 FROM information_schema.processlist WHERE db = DATABASE() AND id <> CONNECTION_ID() AND info LIKE '%FOR UPDATE%' AND info LIKE '%gnl_runs%' AND time >= 1"); return (rows as unknown[]).length > 0; },
    async release() { if (open) { open = false; await c.query('COMMIT').catch(() => undefined); } await c.end().catch(() => undefined); await watch.end().catch(() => undefined); },
  };
}

async function world(leg: Leg) {
  const t = await leg.fresh();
  const url = (t.options as { connectionString: string }).connectionString;
  const storage = leg.name === 'postgres' ? new PostgresStorage({ connectionString: url }) : new MysqlStorage({ connectionString: url });
  const journal = toJournal((storage as unknown as { runs: never }).runs);
  const effects = { n: 0 };
  const tools = { charge: { description: 'charge', sideEffect: true, recover: async () => ({ done: false as const }), execute: async () => { effects.n++; return { ok: 1 }; } } };
  const model = streamingModel({ words: WORDS, gapMs: 0, tool: { name: 'charge', input: {} } });
  const launch = (runId: string, inside?: () => Promise<void>) => async (signal: AbortSignal) => {
    const out = await streamDurable({ journal, runId, model, prompt: 'go', caller: STAFF, tools, stopWhen: stepCountIs(4), abortSignal: signal } as never);
    await inside?.();
    return out;
  };
  const runs = new DetachedRuns({ journal, liveness: inMemoryLiveness('one'), sweepMs: 0, resume: () => { throw new Error('no takeover here'); } });
  const follow = async (runId: string) => { const o: any[] = []; for await (const e of runs.follow({ runId })) o.push(e); return o; };
  const close = async () => { await runs.close().catch(() => undefined); await (storage as unknown as { close(): Promise<void> }).close().catch(() => undefined); };
  return { url, journal, effects, launch, runs, follow, close };
}

describe('a detached start meeting a row another connection really holds', () => {
  for (const leg of SERVER_LEGS) {
    legIt(leg, '(a) a lock taken right after the run\'s birth does not fail the start or make it wait: `started` while the lock is held, then the whole answer, the tool once', async () => {
      const w = await world(leg);
      const b = await blockerOn(leg, w.url, 'r-real-a');
      try {
        const started = await w.runs.start({ runId: 'r-real-a', launch: w.launch('r-real-a', () => b.lock()) });
        expect(started.state, 'answered while the row is still locked').toBe('started');
        expect((await execRowOf(w.journal, 'r-real-a'))?.execStatus, 'a plain read of a locked row sees the executor').toMatch(/running|ending|parked/);
        await b.release();
        const evs = await w.follow('r-real-a');
        expect(textOf(evs)).toBe(ANSWER);
        expect(evs[evs.length - 1]).toMatchObject({ kind: 'status', data: { state: 'completed' } });
        expect(w.effects.n, 'a side-effecting tool ran once').toBe(1);
      } finally { await b.release(); await w.close(); }
    }, undefined, 120_000);

    legIt(leg, '(b) a row another caller bore during the start, locked at once: the launch\'s admission waits on the lock, and when it is let go the start is `started` with its executor recorded, whole answer', async () => {
      const w = await world(leg);
      const b = await blockerOn(leg, w.url, 'r-real-b');
      try {
        const store = (await scopeOf(w.journal, 'real-lock')).store;
        const realHold = store.admission.takeHold.bind(store.admission);
        vi.spyOn(store.admission, 'takeHold').mockImplementation(async (q: any) => { const r = await realHold(q); await birthIfMissing(w.journal as never, 'r-real-b', STAFF, undefined); await b.lock(); return r; });
        const start = w.runs.start({ runId: 'r-real-b', launch: w.launch('r-real-b') });
        const settled = start.then(() => 'answered', () => 'failed');
        await vi.waitFor(async () => { if (!(await b.waiting())) throw new Error('the admission is not waiting on the lock yet'); }, { timeout: 30_000 });
        await b.release();
        expect(await settled).toBe('answered');
        expect((await start).state).toBe('started');
        const evs = await w.follow('r-real-b');
        expect(textOf(evs)).toBe(ANSWER);
        expect(w.effects.n).toBe(1);
      } finally { await b.release(); await w.close(); }
    }, undefined, 120_000);
  }
});
