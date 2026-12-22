// REAL backend integration — runs against the docker-compose.yml services:
//   docker compose up -d && GNL_INTEGRATION=1 npx vitest run packages/durable/test/integration-real.test.ts
// Default SKIP (unless GNL_INTEGRATION=1 is set) → the normal suite stays green without Docker.
//
// PURPOSE (closes the open item in the core-hardening review): prove on REAL engines what pg-mem and
// node:sqlite CANNOT PROVE:
//   1. Postgres's `ON CONFLICT DO NOTHING RETURNING` boolean — pg-mem also returned a row on conflict
//      (a fidelity limit) → putIfAbsent's "exactly one winner" contract is verified at the boolean
//      level for the first time on real PG.
//   2. REAL async parallelism — since node:sqlite is SYNCHRONOUS, single-process tests were serialized;
//      pg is async → two separate connection pools genuinely race concurrently.
//   3. D4-real (P1.6b/P0.3 real-backend proof): applyBatch's REAL atomicity — a genuine Postgres
//      transaction (BEGIN/COMMIT/ROLLBACK, not pg-mem's non-undoing ROLLBACK) — under real concurrent
//      races AND a genuine mid-transaction failure (now the store's: see the REMOVED note below); plus
//      countRunsByStatus against a real engine (storage-backend.test.ts only proves these
//      against pg-mem).
import { createRequire } from 'node:module';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { stepCountIs } from 'ai';
import { PostgresStorage } from '../src/postgres-storage.js';
import { acquireRunLock } from '../src/run-lock.js';
import { scopeOf } from '../src/store-scope.js';
import { runDurable } from '../src/run.js';
import { RunBusyError } from '../src/errors.js';
import { createMockModel, countToolResults, toolCallResult, finalTextResult } from './mock.js';
import { emit, createConsumer } from '../../events/src/index.js';
import { memoryConformance } from './memory-conformance.js';
import { seedModelStep, seedRun, seedToolCall } from './store-seed.js';
import { Pool as PgPool } from 'pg';

const RUN = process.env.GNL_INTEGRATION === '1';
const PG_URL = process.env.GNL_PG_URL ?? 'postgres://postgres:gnl@localhost:55432/gnl';

// A unique key space per run → leftovers from previous runs don't pollute tests (no TRUNCATE needed).
const SEED = `it${Date.now().toString(36)}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The store's claim on tool call `toolCallId` of `runId` (admitted at `epoch`), taken through `storage`'s own pool. */
async function takeToolClaim(storage: PostgresStorage, runId: string, epoch: number, toolCallId: string, holdId: string): Promise<string> {
  const s = await scopeOf(storage.runs, 'integration-real');
  const call = { callId: `c-${runId}-${toolCallId}`, toolCallId, toolName: 'tool', callAddress: `${runId}:tool:${toolCallId}`, argsHash: '0000000000000007', sideEffect: false };
  const taken = await s.store.toolCalls.takeClaim({ ...s.at, runId, attemptEpoch: epoch, call, claimTtlMs: 60_000, holdId } as never) as { outcome: string };
  return taken.outcome;
}

describe.skipIf(!RUN)('REAL Postgres — multi-pool CAS + run-lock + exactly-once', () => {
  let a: PostgresStorage; // SEPARATE Pool
  let b: PostgresStorage; // SEPARATE Pool — a real multi-worker model

  beforeAll(async () => {
    a = new PostgresStorage({ connectionString: PG_URL });
    b = new PostgresStorage({ connectionString: PG_URL });
    // The container may have just started up → wait until it's ready (init is idempotent).
    for (let i = 0; ; i++) {
      try {
        await a.init();
        break;
      } catch (e) {
        if (i >= 20) throw e;
        await sleep(500);
      }
    }
    await b.init();
  }, 30_000);

  afterAll(async () => {
    await a?.close();
    await b?.close();
  });

  // The key-value `putIfAbsent` is gone (CHANGELOG: "its key methods are gone (K34)"); a tool call's claim is the store's
  // `tool_calls` row, taken with `toolCalls.takeClaim`. The race it decides is the same: exactly one taker per call.
  it('a tool call\'s claim on REAL PG: two separate Pools concurrently → EXACTLY ONE taken per round', async () => {
    // This boolean is exactly the thing pg-mem could not prove. 20 rounds of a real race:
    for (let round = 0; round < 20; round++) {
      const runId = `${SEED}:cas:${round}`;
      const epoch = await seedRun(a.runs, runId);
      const results = await Promise.all([takeToolClaim(a, runId, epoch, 't', 'ha'), takeToolClaim(b, runId, epoch, 't', 'hb')]);
      expect(results.filter((o) => o === 'taken').length, JSON.stringify(results)).toBe(1); // this assertion was UNRELIABLE under pg-mem
      // Both pools read the single real record: the run counts one call, whichever pool reads it.
      const [ra, rb] = await Promise.all([a, b].map(async (x) => (await x.runs.listRuns({ limit: 100_000 })).items.find((r) => r.runId === runId)?.toolCalls));
      expect(ra).toBe(1);
      expect(rb).toBe(1);
    }
  });

  it('a claim storm: 10 concurrent takers of the same tool call from two pools → exactly 1 winner', async () => {
    const runId = `${SEED}:storm`;
    const epoch = await seedRun(a.runs, runId);
    const attempts = Array.from({ length: 10 }, (_, i) => takeToolClaim(i % 2 === 0 ? a : b, runId, epoch, 't', `h${i}`));
    const results = await Promise.all(attempts);
    expect(results.filter((o) => o === 'taken').length, JSON.stringify(results)).toBe(1);
  });

  it('an acquireRunLock fresh race across two pools: exactly one winner (10 rounds)', async () => {
    for (let round = 0; round < 10; round++) {
      const runId = `${SEED}:lock:${round}`;
      const [lA, lB] = await Promise.all([
        acquireRunLock(a.runs, runId, 'A', 5000),
        acquireRunLock(b.runs, runId, 'B', 5000),
      ]);
      expect([lA, lB].filter((x) => x !== null).length).toBe(1);
    }
  });

  it('locked runDurable e2e: two pools with the same runId → one gets RunBusyError, tool side effect EXACTLY 1', async () => {
    const counter = { charges: 0 };
    const mkTools = () => ({
      charge: {
        execute: async () => {
          counter.charges++;
          await sleep(30); // keep the lock held
          return { charged: 20 };
        },
      },
    });
    const mkModel = () =>
      createMockModel(async ({ prompt }: any) =>
        countToolResults(prompt) === 0 ? toolCallResult('charge', 'call-c', { amount: 20 }) : finalTextResult('done'),
      );
    const opts = (storage: PostgresStorage, owner: string) => ({
      runId: `${SEED}:e2e-run`,
      journal: storage.runs,
      model: mkModel(),
      tools: mkTools(),
      stopWhen: stepCountIs(6),
      prompt: 'x',
      lock: { owner, ttlMs: 10_000 },
    });
    const settled = await Promise.allSettled([runDurable(opts(a, 'wa') as any), runDurable(opts(b, 'wb') as any)]);
    const busy = settled.filter(
      (s) => s.status === 'rejected' && (s as PromiseRejectedResult).reason instanceof RunBusyError,
    );
    expect(busy.length).toBe(1); // under real async parallelism, the cross-pool lock picked exactly one winner
    expect(counter.charges).toBe(1); // exactly-once on a REAL engine
  });

  it('H1: an expired lock takeover race across two pools → putIfMatch CAS produces EXACTLY ONE winner (10 rounds)', async () => {
    // Prove on a real engine what pg-mem could not: UPDATE ... WHERE key=$ AND value=$ produces an
    // affected-row count of 1 in only ONE of the two concurrent pools. The expired record is written
    // with ttlMs<0 as "already expired in the past"; the takeover calls run WITHOUT a `now` parameter
    // → the H2 journal.now() (PG clock) path is exercised on a real server too.
    // The expired holder is a process with no liveness on the store: its lock names no process and is
    // judged by its expiry alone. It is WRITTEN as that record, not acquired: `acquireRunLock` binds the
    // store's liveness itself (run-lock.ts, k3), so a lock acquired from THIS process names this live
    // process — and a live process's lock is never taken over, expired or not (unbinding first no
    // longer helps: the next acquisition binds again). What is raced is unchanged: two pools CAS one
    // expired record.
    // The lock is the store's `run_holds` row now: the expired holder's row is written through the store's own
    // take (no process named, a 1 ms life on the store's clock), then left to expire.
    const s = await scopeOf(a.runs, 'test');
    for (let round = 0; round < 10; round++) {
      const runId = `${SEED}:takeover:${round}`;
      expect(await s.store.admission.takeHold({ ...s.at, runId, kind: 'lock', owner: 'old', token: `dead-${round}`, ttlMs: 1 })).toBe('taken');
      await sleep(30);
      const [lB, lC] = await Promise.all([
        acquireRunLock(a.runs, runId, 'B', 60_000),
        acquireRunLock(b.runs, runId, 'C', 60_000),
      ]);
      expect([lB, lC].filter((x) => x !== null).length).toBe(1); // NO split-brain — exactly one winner
    }
  });

  it('H2: journal.now() returns a reasonable epoch ms from the real PG clock', async () => {
    const ms = await (a.runs as any).now();
    expect(typeof ms).toBe('number');
    expect(Number.isFinite(ms)).toBe(true);
    // The container clock is on the same machine as the host → 60s tolerance is more than enough.
    expect(Math.abs(ms - Date.now())).toBeLessThan(60_000);
  });

  it('H12: compact() on REAL PG — VACUUM (lock-free) runs without corrupting data', async () => {
    const runId = `${SEED}:compact`;
    for (let i = 0; i < 50; i++) await seedModelStep(a.runs, runId, { i, blob: 'x'.repeat(200) }, { step: i, end: 'none' });
    const res = await (a as any).compact(); // default VACUUM (NO ACCESS EXCLUSIVE lock)
    expect(res.reclaimedBytes).toBe(-1); // PG doesn't report size → unknown (contract)
    expect((await b.runs.readRun(runId)).length).toBe(50); // data intact (compact is non-destructive)
  });

  it('T1: concurrent writes of the same NEW tool call across two pools → the run\'s tool-call count is exactly 1 (pg-mem CANNOT PROVE THIS)', async () => {
    // Under pg-mem this test showed the counter could reach 2 (verified experimentally: pg-mem does
    // NOT enforce real row-level locking/blocking between concurrent BEGIN'd clients — see
    // multi-worker.test.ts §T1(e) HONESTY NOTE). On real PG, journal.put() locks the JOURNAL row
    // (`writeRecord`: SELECT … FOR UPDATE, or the INSERT itself for a new key) and SERIALIZES the two
    // pools: the second one's INSERT waits for the first's commit, loses, and goes round to read the
    // committed row as its prev → the counter is applied exactly once as +1.
    // The write is the store's claim of the call (`tool_calls`, the key-value `put` is gone: CHANGELOG K34); the winner settles it.
    const runId = `${SEED}:t1race`;
    const epoch = await seedRun(a.runs, runId);
    await Promise.all([takeToolClaim(a, runId, epoch, 'call-x', 'ha'), takeToolClaim(b, runId, epoch, 'call-x', 'hb')]);
    const entries = await a.runs.readRun(runId);
    expect(entries.filter((e) => e.key === `${runId}:tool:call-x`).length).toBe(1); // same call → a single row
    // Read from the OTHER pool — cross-pool consistency. listRuns is paginated with created_at ASC +
    // default limit(50): since earlier tests in this file created dozens of runs with the SAME SEED,
    // the most-recently-created t1race can land on the last page and flake this lookup (not the
    // counter itself, but .find() returning undefined). Fetch with a high limit in a single page →
    // the underlying gnl_runs counter check remains identical, deterministic.
    const page = await b.runs.listRuns({ limit: 100_000 });
    const run = page.items.find((r) => r.runId === runId)!;
    expect(run.toolCalls).toBe(1); // NO DOUBLE COUNTING — exactly 1 on real PG (the thing pg-mem could not prove)
  });

  it('H8: an atomic counter (UPSERT arithmetic) on REAL PG — 40 concurrent increments from two pools, exact total', async () => {
    const key = `${SEED}:usage`;
    await Promise.all(
      Array.from({ length: 40 }, (_, i) =>
        ((i % 2 === 0 ? a : b).runs as any).incrBy(key, { runs: 1, tokens: 5, costUsd: 0.25 }),
      ),
    );
    // Two SEPARATE pools + real concurrency: a get→put approach would have made a lost update inevitable.
    expect(await (a.runs as any).getCounters(key)).toEqual({ runs: 40, tokens: 200, costUsd: 10 });
  });

  // `listStaleRuns` is gone (CHANGELOG: "its key methods are gone (K34), as are `listStaleRuns`, `exportSchema` and
  // `checkSchema`"); `readRunStats` stays.
  it('H8: readRunStats on REAL PG (a statistic that doesn\'t move data)', async () => {
    const runId = `${SEED}:stale`;
    await seedModelStep(a.runs, runId, { blob: 'x'.repeat(2000) }, { end: 'none' });
    const stats = await (b.runs as any).readRunStats(runId);
    expect(stats.entries).toBe(1);
    expect(stats.bytes).toBeGreaterThan(2000);
  });

  it('H10a: durabilityReport on REAL PG — honestly reports a single node (NOT failover-safe)', async () => {
    const rep = await (a as any).durabilityReport();
    expect(typeof rep.syncCommit).toBe('string');
    expect(rep.connectedStandbys).toBe(0); // the main compose PG has no replica
    expect(rep.safeForFailover).toBe(false); // an honest report: a single node does NOT guarantee failover
    expect(rep.notes.join(' ')).toMatch(/No replica|single node/);
  });

  it('the readRun ordering contract + superjson type preservation on REAL PG', async () => {
    const runId = `${SEED}:order`;
    // First-write order (the store's `ord`), whatever the clock: the three writes may share a millisecond.
    const epoch = await seedModelStep(a.runs, runId, { step: 0, at: new Date(1700000000000) }, { end: 'none' });
    await seedToolCall(a.runs, runId, epoch, 't1', { ok: true });
    await seedModelStep(a.runs, runId, { step: 1 }, { step: 1, end: 'none' });
    const entries = await b.runs.readRun(runId); // read from the OTHER pool
    expect(entries.map((e) => e.key)).toEqual([`${runId}:model:0`, `${runId}:tool:t1`, `${runId}:model:1`]);
    expect((entries[0]!.value as any).at).toBeInstanceOf(Date); // superjson roundtrip
  });

  // REMOVED here, with the key-value port they exercised (CHANGELOG: "`storage.runs` keeps the reads, `incrBy`/`getCounters`,
  // `now` and (Postgres, MySQL, MongoDB) `durabilityReport()`; its key methods are gone (K34)"): `applyBatch` under a race and
  // under a mid-batch failure, `deletePrefix` over an organization's counters, and `getMany`. The promises they carried are
  // asserted on the store, on the real Postgres cell (store/harness.ts `postgres` leg, GNL_PG_URL):
  //   - one taker per claim under a real race: the tool-call claim tests above and store/tool-calls/calls.test.ts;
  //   - a transaction that fails at any statement leaves nothing of it: store/system/crash.test.ts (store/faults.ts, a kill
  //     at every statement, before it is sent and after it ran).
  it('D4-real (P1.6b): countRunsByStatus on REAL PG — matches a listRuns-derived count exactly (mixed completed/suspended)', async () => {
    for (let i = 0; i < 3; i++) await seedModelStep(a.runs, `${SEED}:crs-done-${i}`, { ok: true });
    for (let i = 0; i < 2; i++) await seedModelStep(a.runs, `${SEED}:crs-susp-${i}`, { ok: true }, { end: 'suspended' });
    const counted = await (b.runs as any).countRunsByStatus(); // cross-pool read, indexed GROUP BY
    // The describe block's earlier tests also created SEED-prefixed runs on this same table — compare
    // against the WHOLE table's listRuns-derived truth (same source countRunsByStatus itself groups over),
    // not just this test's own runs — the two must agree regardless of what else exists.
    const page = await b.runs.listRuns({ limit: 1_000_000 });
    const expected: Record<string, number> = {};
    for (const r of page.items) expected[r.status] = (expected[r.status] ?? 0) + 1;
    expect(counted).toEqual(expected);
    expect(expected.suspended).toBeGreaterThanOrEqual(2); // sanity: the mixed statuses really landed
  });

  // The events package's delivery guarantee on a real server, two pools racing. These ran on the Redis
  // WorkStore until that adapter was removed; Postgres is now the shared store they promise it on.
  it('ackOnce from two pools at once → exactly one true (10 rounds)', async () => {
    for (let round = 0; round < 10; round++) {
      const results = await Promise.all([a.work.ackOnce(`${SEED}:job-${round}`), b.work.ackOnce(`${SEED}:job-${round}`)]);
      expect(results.filter(Boolean).length).toBe(1);
    }
  });

  // @gnldev/events imports durable through the package entry (dist), as an app would. A store made by
  // the `../src` copy is "another copy" to it, so these cases build their two pools from the same entry.
  const distPools: Array<{ close?: () => Promise<void> }> = [];
  afterAll(async () => { for (const p of distPools) await p.close?.(); });
  async function distPair() {
    const { PostgresStorage: DistPg } = await import('@gnldev/durable/postgres');
    const a = new DistPg({ connectionString: PG_URL });
    const b = new DistPg({ connectionString: PG_URL });
    distPools.push(a, b);
    await a.init();
    await b.init();
    return { a, b };
  }

  it('@gnldev/events on the Postgres WorkStore: fan-out to two workers, and racing replicas of one consumer count each event once', async () => {
    const topic = `${SEED}-order`;
    const { a, b } = await distPair();
    const gotX: string[] = [];
    const gotY: string[] = [];
    const cX = createConsumer(a.work, topic, async (p: any) => { gotX.push(p.id); }, { name: 'reporter' });
    const cY = createConsumer(b.work, topic, async (p: any) => { gotY.push(p.id); }, { name: 'biller' });
    await emit(a.work, topic, { id: 's1' }, { id: 'e1' });
    await emit(b.work, topic, { id: 's2' }, { id: 'e2' });
    await emit(a.work, topic, { id: 's1' }, { id: 'e1' }); // idempotent emit → one event
    await Promise.all([cX.poll(), cY.poll()]);
    expect(gotX.sort()).toEqual(['s1', 's2']); // fan-out: every consumer got every event
    expect(gotY.sort()).toEqual(['s1', 's2']);
    // Two replicas of ONE consumer on two pools: exactly-once MARKING, at-least-once DELIVERY (the
    // handler may run on both; only one wins ackOnce per event, so the delivered count is exactly 2).
    const dupGot: string[] = [];
    const r1 = createConsumer(a.work, topic, async (p: any) => { dupGot.push(p.id); }, { name: 'replica' });
    const r2 = createConsumer(b.work, topic, async (p: any) => { dupGot.push(p.id); }, { name: 'replica' });
    const [d1, d2] = await Promise.all([r1.poll(), r2.poll()]);
    expect(d1 + d2).toBe(2);
    expect([...new Set(dupGot)].sort()).toEqual(['s1', 's2']);
    expect(dupGot.length).toBeLessThanOrEqual(4);
  });

  it('@gnldev/events on the Postgres WorkStore: a `:` in a topic or consumer name does not collide', async () => {
    // topic 'a' + consumer 'b:c' and topic 'a:b' + consumer 'c' once built the same ack marker; one
    // consumer's ack swallowed the other's event. Same event id on both sides, so only the escaping
    // keeps them apart.
    const { a, b } = await distPair();
    const seen: string[] = [];
    await emit(a.work, `${SEED}-ack`, { who: 'P' }, { id: 'same' });
    await emit(b.work, `${SEED}-ack:eu`, { who: 'Q' }, { id: 'same' });
    const p = createConsumer(a.work, `${SEED}-ack`, async (x: any) => { seen.push(`P:${x.who}`); }, { name: 'eu:billing' });
    const q = createConsumer(b.work, `${SEED}-ack:eu`, async (x: any) => { seen.push(`Q:${x.who}`); }, { name: 'billing' });
    await p.poll();
    await q.poll();
    expect(seen.sort()).toEqual(['P:P', 'Q:Q']);
  });
});

describe.skipIf(!RUN)('REAL Postgres — schema creation under a simultaneous boot', () => {
  // `CREATE TABLE IF NOT EXISTS` is not safe against a concurrent copy of itself: both sessions pass
  // the existence check, both proceed, and the loser dies inside Postgres' catalog with
  // `duplicate key value violates unique constraint "pg_type_typname_nsp_index"` — a message about
  // an internal index, telling the reader nothing they can act on.
  //
  // Which is the shape of a fleet boot: several instances starting together against a database
  // created minutes ago, the normal case on a platform that scales by adding copies. Measured before
  // the fix on a real Postgres — two storages opened in the same moment, one rejected exactly so.
  //
  // The race only exists on FIRST creation, so the test needs a genuinely empty namespace: a private
  // schema per run, dropped afterwards. Pointing the storages at it via `search_path` is what makes
  // their DDL land there and start from nothing — without that this would pass on an already-built
  // database and prove nothing.
  it('several instances against an EMPTY schema all come up', async () => {
    const { Pool } = createRequire(import.meta.url)('pg') as { Pool: new (c: unknown) => { query: (q: string) => Promise<unknown>; end: () => Promise<void> } };
    const admin = new Pool({ connectionString: PG_URL });
    const schema = `boot_${Date.now().toString(36)}`;
    await admin.query(`CREATE SCHEMA "${schema}"`);
    const url = `${PG_URL}?options=-c%20search_path%3D${schema}`;

    try {
      const boots = await Promise.allSettled(
        Array.from({ length: 6 }, async () => {
          const s = new PostgresStorage({ connectionString: url });
          await s.meta.set('boot', '1'); // any write — the point is that init() ran first
          await s.close?.();
        }),
      );
      const why = (boots.filter((b) => b.status === 'rejected') as PromiseRejectedResult[])
        .map((r) => String((r.reason as Error)?.message)).join(' | ');
      expect(why).toBe(''); // an empty string reads the failure back in the report
    } finally {
      await admin.query(`DROP SCHEMA "${schema}" CASCADE`);
      await admin.end();
    }
  }, 40_000);
});

// ─────────────────────────────────────────────────────────────────────────────
// Prefix ranges under the SERVER'S OWN COLLATION.
//
// Every prefix operation here is a range: `key >= prefix AND key < prefix + U+FFFF`. That upper bound
// is only a prefix under BYTE ordering. Under a linguistic collation — en_US.utf8, the default of
// nearly every managed Postgres (Neon, RDS, Supabase) — U+FFFF is a noncharacter that collates as if
// absent, so the bound degenerates to `key < prefix` and the range matches NOTHING. listKeys returns
// empty and deletePrefix deletes nothing, both reporting success: an org purge, a retention sweep and
// a GDPR erasure all "succeed" while the rows stay.
//
// This block exists because the rest of the suite could not see that. Measured, with the COLLATE "C"
// fix reverted:
//
//   postgres:15-alpine (SQL_ASCII / coll=C)  → 30/30 PASS   ← what CI runs
//   postgres / pgvector pg16 (UTF8 / en_US)  → 1 FAIL
//
// So the single most consequential Postgres fix in the release was invisible to CI, on the exact
// configuration every managed provider ships. The CI job now runs a matrix over both orderings, and
// GNL_PG_EXPECT_COLLATION lets each leg assert it really got the ordering it was meant to test —
// otherwise an image default could quietly move both legs to C and the coverage would evaporate while
// staying green.
describe.skipIf(!RUN)('REAL Postgres — prefix ranges under this server\'s collation', () => {
  let s: PostgresStorage;
  let pool: any;

  beforeAll(async () => {
    s = new PostgresStorage({ connectionString: PG_URL });
    await s.init();
    const require_ = createRequire(import.meta.url);
    const { Pool } = require_('pg');
    pool = new Pool({ connectionString: PG_URL });
  }, 30_000);

  afterAll(async () => {
    await s?.close();
    await pool?.end();
  });

  /** Whether THIS server orders strings by byte value, asked of the server rather than assumed. */
  async function byteOrdered(): Promise<boolean> {
    // Parameters, not a U&'' literal: on a SQL_ASCII database the literal escape is rejected outright
    // ("conversion between UTF8 and SQL_ASCII is not supported"), which would make this throw on the
    // very server that is byte-ordered. The production code passes prefix + '￿' as a bind
    // parameter for the same reason.
    const r = await pool.query(`SELECT ($1 < $2) AS b`, ['a:b', 'a:' + '￿']);
    return r.rows[0].b === true;
  }

  it('reports the collation it is testing, and matches what CI asked for', async () => {
    const meta = await pool.query(
      `SELECT pg_encoding_to_char(encoding) AS enc, datcollate AS coll FROM pg_database WHERE datname = current_database()`,
    );
    const { enc, coll } = meta.rows[0];
    const bo = await byteOrdered();
    console.log(`[collation] encoding=${enc} collate=${coll} byte_ordered=${bo}`);

    const expected = process.env.GNL_PG_EXPECT_COLLATION;
    if (expected) {
      // A matrix leg that silently ran the ordering it was NOT assigned would report coverage it does
      // not have — the failure mode this whole block exists to prevent.
      expect(coll, `this leg was assigned collation ${expected} but the server reports ${coll}`).toBe(expected);
    }
    // Not asserted unconditionally: both orderings are legitimate, and which one is present is the
    // property of the environment. What is asserted is that the two agree with each other.
    expect(typeof bo).toBe('boolean');
    expect(bo, 'a C-collated database must order by bytes').toBe(coll === 'C' || coll.startsWith('C.') ? true : bo);
  });

  // REMOVED here with the key-value port (CHANGELOG: "its key methods are gone (K34)"): `listKeys` under a prefix, `deletePrefix`
  // at the prefix boundary, an astral key inside its prefix range. The store's own prefix ranges (an extension record's
  // `keyPrefix`, the facts' prefix) are read under this server's collation, astral keys and the boundary included, in
  // prefix-astral-postgres.test.ts (GNL_PG_URL, both CI collations), and on every leg in prefix-astral.test.ts.
});

// The store-assigned append path, on a real server. pg-mem cannot host this test: it has no
// `pg_advisory_xact_lock`, so its conformance run declares `serialisesAppends: false` and skips the
// racing case. That skip is only honest if the proof exists somewhere, and this is somewhere.
//
// What is being proven: two SEPARATE pools — genuinely concurrent, the way two PM2 workers are —
// appending to ONE thread lose nothing and interleave without tearing a batch apart. Under the old
// caller-assigned `seq` this was measured losing a third of all messages, and when the loss split a
// batch it left a tool-call with no tool-result, which fails every later turn at the provider.
describe.skipIf(!RUN)('REAL Postgres — concurrent appends to one thread', () => {
  const pools: PostgresStorage[] = [];
  afterAll(async () => { for (const p of pools) await (p as any).close?.(); });

  it('two pools appending at once lose nothing and keep each batch contiguous', async () => {
    const a = new PostgresStorage({ connectionString: PG_URL });
    const b = new PostgresStorage({ connectionString: PG_URL });
    pools.push(a, b);
    const tid = `append-race-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

    // Each "turn" is a two-row batch — the shape that breaks visibly when it tears: an assistant
    // message that calls a tool, then the tool's answer.
    const turn = (s: PostgresStorage, who: string, i: number) => s.memory!.appendMessages(tid, [
      { threadId: tid, role: 'assistant', text: `${who}-${i}-call`, ts: 1, message: { role: 'assistant', content: [{ type: 'tool-call', toolCallId: `${who}-${i}`, toolName: 'x', input: {} }] } },
      { threadId: tid, role: 'tool', text: `${who}-${i}-result`, ts: 1, message: { role: 'tool', content: [{ type: 'tool-result', toolCallId: `${who}-${i}`, toolName: 'x', output: { type: 'json', value: {} } }] } },
    ]);

    const N = 12;
    await Promise.all([
      ...Array.from({ length: N }, (_, i) => turn(a, 'A', i)),
      ...Array.from({ length: N }, (_, i) => turn(b, 'B', i)),
    ]);

    const page = await a.memory!.getMessages(tid, { limit: 1000 });
    const seqs = page.items.map((m) => m.seq);
    expect(seqs.length, 'a message was lost').toBe(N * 4);
    // Dense and unique: the store handed out every position exactly once.
    expect(seqs).toEqual(Array.from({ length: N * 4 }, (_, i) => i + 1)); // a thread's first message is seq 1

    // No batch was torn: every call sits immediately before its own result.
    for (const item of page.items) {
      const m = /^(A|B)-(\d+)-call$/.exec(item.text ?? '');
      if (!m) continue;
      expect(page.items[seqs.indexOf(item.seq) + 1]?.text,
        `batch ${m[0]} was split by another writer`).toBe(`${m[1]}-${m[2]}-result`);
    }
  });
});

// The MemoryStore conformance cases, against a real server.
//
// They ran against pg-mem until PostgresStorage started withdrawing the memory port where
// `pg_advisory_xact_lock` is missing — true of pg-mem, so the whole Postgres memory block left the
// default suite with it. `recall`, `messageRange`, the filter operators and `deleteMessagesAfter` are
// Postgres-specific SQL; a capability declaration removing their coverage would be exactly the false
// comfort that declaration exists to remove. Here they run where the guarantee is actually real.
// REMOVED here: erasure following the ownership trace `resthr:<person>:<thread>` by a prefix scan. Its mechanism is gone
// (CHANGELOG: "A deletion no longer writes or deletes the journal's ... ownership trace (`resthr:…`): nothing writes them
// any more ... (the `threads` row replaces them)"). The promise (erasure reaches a thread whose runs retention already
// deleted, and stops at the neighbour person `p-1X`) is asserted on the real Postgres in erasure-trace-backends.test.ts.

describe.skipIf(!RUN)('REAL Postgres — MemoryStore conformance', () => {
  const made: PostgresStorage[] = [];
  afterAll(async () => { for (const s of made) await (s as any).close?.(); });
  memoryConformance(() => {
    // Each case assumes an empty store, and they all share one server — so each gets its own schema.
    // `search_path` is set on every new connection rather than through a startup option, because the
    // schema has to be created first and a startup `search_path` naming a missing schema resolves to
    // nothing. PostgresStorage then runs its DDL wherever the path points, with no changes needed.
    const ns = `mc_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
    const pool = new PgPool({ connectionString: PG_URL });
    pool.on('connect', (c: any) => { void c.query(`CREATE SCHEMA IF NOT EXISTS ${ns}; SET search_path TO ${ns}`); });
    const s = new PostgresStorage({ pool: pool as any });
    made.push(s);
    return s as any;
  }, { serialisesAppends: true });
});

// A DATABASE FAILOVER MUST NOT KILL THE APPLICATION, and for one release it did.
//
// `pg` reports a lost connection through two different objects depending on what that connection was
// doing. An IDLE one fails on the pool; a CHECKED-OUT one — with a query in flight — emits 'error'
// on the Client itself. Only the pool had a listener, so a connection that died mid-query reached
// Node's rule for an EventEmitter with no 'error' listener: throw, from the socket's turn of the
// event loop, where no `try` around the query can catch it. The process ended. Not the query — the
// process, and with it whatever application had mounted this engine.
//
// Measured against a real server before the fix: 120 concurrent writes, backends terminated the way
// a managed failover terminates them, and Node exited with
// `Unhandled 'error' event ... Emitted 'error' event on Client instance`.
//
// This cannot be written against pg-mem, which has no connections to lose. It also cannot be written
// as a unit test: the failure arrives on a socket, not through a call.
describe.skipIf(!RUN)('REAL Postgres — a failover does not take the process with it', () => {
  /** Terminates every backend on this database except the one doing the terminating — or, on a database
   *  other test files share, only the backends named `app`: killing theirs failed them mid-query. */
  const killBackends = async (via: PgPool, app?: string): Promise<number> => {
    const r = await via.query(
      `SELECT count(pg_terminate_backend(pid))::int AS n FROM pg_stat_activity
       WHERE datname = current_database() AND pid <> pg_backend_pid() AND ($1::text IS NULL OR application_name = $1)`,
      [app ?? null],
    );
    return r.rows[0]?.n ?? 0;
  };
  /** The test's own raw pools get what the product gives its own: a listener on the pool and on every
   *  connection. These tests terminate sessions on purpose, and the cleanup force-drops a database, so a
   *  session of a helper pool can be terminated as it closes; without a listener that error is uncaught
   *  and fails the run (seen in CI on the en_US.utf8 job, never reproduced locally — 0 of 40 runs). */
  const quietPool = (connectionString: string): PgPool => {
    const p = new PgPool({ connectionString });
    p.on('error', () => {});
    p.on('connect', (c: any) => { c.on('error', () => {}); });
    return p;
  };

  it('writes in flight when the backend dies: the process survives and the journal stays honest', async () => {
    // The shared database: name this storage's connections so only they are terminated.
    const app = `gnl-failover-${SEED}`;
    const named = new URL(PG_URL); named.searchParams.set('application_name', app);
    const s = new PostgresStorage({ connectionString: named.toString() });
    const killer = quietPool(PG_URL);
    let kill: Promise<unknown> = Promise.resolve();
    try {
      const runId = `${SEED}-failover-${Date.now().toString(36)}`;
      const N = 120;
      // Get the schema up BEFORE the kill is armed. Without this the 40ms timer raced the DDL in
      // `ensureReady`, and on a slow runner the kill landed on the boot instead of on the writes:
      // every write then failed for the same single reason and the honesty invariant below compared
      // 0 against 0 — green, and measuring nothing. It is also how the leg actually broke: CI's
      // `Postgres C` job failed at 97ms inside postgres-storage.ts:401, the DDL loop, while the
      // `en_US.utf8` job passed. Same code, different runner speed. The bug that race exposed is
      // real and fixed (see the boot-interrupted test below); this line is about pointing the kill
      // at what this test claims to measure.
      // A write is a run's admission (one store transaction: the key-value `put` is gone, CHANGELOG K34): `${runId}-w<i>`.
      await seedRun(s.runs, `${runId}-warm`);
      const writes = Array.from({ length: N }, (_, i) =>
        seedRun(s.runs, `${runId}-w${i}`).then(() => true).catch(() => false));
      kill = new Promise((r) => setTimeout(() => r(killBackends(killer, app).catch(() => 0)), 40));
      const results = await Promise.all(writes);

      // Reaching this line at all is half the assertion: before the fix the process was gone.
      const succeeded = results.filter(Boolean).length;
      const landed = (await s.runs.listRuns({ limit: 1_000_000 })).items.filter((r) => r.runId.startsWith(`${runId}-`)).length;

      // THE HONESTY INVARIANT, and the reason a count is asserted rather than "some writes failed":
      // every write that reported success is in the journal, and every write that reported failure
      // is NOT. A mismatch either way is a silent lie — a lost write that was called durable, or a
      // refused write that landed anyway.
      // +1 for the warm-up write above, which is in the journal but not in `results`.
      expect(landed, `${succeeded} writes reported success (+1 warm-up) but the store holds ${landed} runs`)
        .toBe(succeeded + 1);
      expect(succeeded, 'the kill landed after everything had already committed — the test proved nothing')
        .toBeLessThan(N);

      // And the pool recovers rather than staying poisoned.
      await expect(seedRun(s.runs, `${runId}-after`)).resolves.toBeTypeOf('number');
    } finally {
      await kill; // the kill is not left running into the cleanup
      await killer.end();
      await (s as any).close?.();
    }
  }, 30_000);

  // The bug CI found, pinned. It is NOT the same failure as the test above: there the connection
  // dies during writes and each write rejects on its own; here it dies during the one-time schema
  // boot, whose promise `ensureReady` memoises. A memoised REJECTION never expires, so the instance
  // answered every later call with that same dead error — forever, on a database that was healthy
  // again half a second later. In a fleet that is the copy which failed over and never came back.
  it('a boot interrupted by the failover does not leave the instance permanently dead', async () => {
    const dbName = `gnl_boot_${Date.now().toString(36)}`;
    const admin = quietPool(PG_URL);
    await admin.query(`CREATE DATABASE ${dbName}`);
    // A database of its own, because the boot can only be interrupted where there is DDL left to
    // run — against the shared one the schema already exists and there is no window to hit.
    const url = new URL(PG_URL); url.pathname = `/${dbName}`;
    const killer = quietPool(url.toString());
    const s = new PostgresStorage({ connectionString: url.toString() });
    let kill: Promise<unknown> = Promise.resolve();
    try {
      await killer.query('SELECT 1');   // a session to terminate from, outside the pool under test
      const boot = seedRun(s.runs, 'r-a').then(() => null, (e: Error) => e);
      kill = new Promise((r) => setTimeout(() => r(killBackends(killer).catch(() => 0)), 8));
      const bootErr = await boot;
      // If the kill missed the window there is nothing to assert — say so rather than pass quietly.
      if (!bootErr) return;

      await new Promise((r) => setTimeout(r, 400));
      // Independent proof the backend is fine, so a failure below is about the instance, not the DB.
      const fresh = new PostgresStorage({ connectionString: url.toString() });
      await seedRun(fresh.runs, 'r-fresh');
      await (fresh as any).close?.();

      await expect(
        seedRun(s.runs, 'r-b'),
        'the instance never retried the schema after the backend came back',
      ).resolves.toBeTypeOf('number');
    } finally {
      await kill; // the kill is not left running into the cleanup
      await killer.end();
      await (s as any).close?.();
      await admin.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`).catch(() => {});
      await admin.end();
    }
  }, 60_000);

  it('every pooled connection gets an error listener — not just the pool', async () => {
    // The behavioural test above passes for one WRONG reason too: if the kill happens to land only
    // on idle connections, the pool handler covers it. This one pins the mechanism instead.
    //
    // It is specifically a guard against the fix being reverted to what looked reasonable: the pool
    // handler is attached only when `listenerCount('error') === 0`, and copying that condition down
    // to the client attaches NOTHING — `pg` adds its own listener before handing the client over, so
    // the count is already 1. Measured: count 1 at 'connect', process still died.
    const pool = new PgPool({ connectionString: PG_URL });
    const counts: number[] = [];
    pool.on('connect', (c: any) => { counts.push(c.listenerCount('error')); });
    const s = new PostgresStorage({ pool: pool as any });
    try {
      await seedRun(s.runs, `${SEED}-listener`);
      expect(counts.length, 'no connection was opened — nothing was measured').toBeGreaterThan(0);
      // This assertion reads the count AFTER our handler had its chance, on a later connection.
      const pool2 = new PgPool({ connectionString: PG_URL });
      const s2 = new PostgresStorage({ pool: pool2 as any });
      let observed = -1;
      pool2.on('connect', (c: any) => { setTimeout(() => { observed = c.listenerCount('error'); }, 0); });
      await seedRun(s2.runs, `${SEED}-listener2`);
      await new Promise((r) => setTimeout(r, 20));
      expect(observed, "pg's own listener is 1; ours makes 2 — a count of 1 means ours never attached")
        .toBeGreaterThanOrEqual(2);
      await (s2 as any).close?.();
    } finally {
      await (s as any).close?.();
    }
  }, 20_000);
});
