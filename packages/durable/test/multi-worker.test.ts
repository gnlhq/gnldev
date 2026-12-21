// MULTI-WORKER CONCURRENCY — internal audit §3.1 verification.
//
// QUESTION: Do CAS + run-lock rely on a "single DB connection" assumption? If multiple instances
// (TWO SEPARATE storages connected to the SAME journal backend) write to the same run at the same
// time, is there a real race condition?
//
// What existing concurrency.test.ts / run-lock.test.ts / exactly-once-intersection.test.ts COVER:
//   - Concurrent calls WITHIN a single InMemoryJournal (single object) (TOCTOU, tool-claim, lock acquire/release/takeover).
//   - exactly-once-intersection: real process-kill but SEQUENTIAL (child crashes → parent resumes), not concurrent.
// What is NOT COVERED (this file adds it):
//   - TWO SEPARATE storage instances connected to the SAME shared backend (same SQLite file / same pg-mem db),
//     writing to the SAME runId with Promise.all, TRULY concurrently.
//
// HONESTY NOTES (evidentiary strength):
//   - InMemory: the "backend" IS the store object itself; there's no separate "connection" concept → j1===j2 (same object).
//     In single-threaded JS the store's first-wins write is structurally atomic.
//   - Sqlite (shared file): TWO REAL node:sqlite connections to the same file. node:sqlite is SYNCHRONOUS →
//     calls SERIALIZE within a single process; so this test PROVES SQL-level CAS atomicity (ON CONFLICT DO
//     NOTHING → changes), but NOT OS-level parallelism (a synchronous API cannot produce that within a
//     single process). Multi-process proof is in multi-process-race.test.ts + exactly-once-intersection.
//   - Postgres (real server, GNL_PG_URL): TWO storages (two pools) on one fresh database, truly concurrent. pg-mem is refused by
//     the store (it has no generated column, no advisory lock): its cells are this real-Postgres cell.
import { describe, it, expect } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stepCountIs } from 'ai';
import { InMemoryJournal } from '../src/journal.js';
import { seedModelStep, seedApprove, modelRecord } from './store-seed.js';
import { SqliteStorage } from '../src/sqlite-storage.js';
import { PostgresStorage } from '../src/postgres-storage.js';
import { freshPostgresDatabase } from './real-backends.js';
import { engineOf } from '../src/store/port.js';
import type { SqlEngine } from '../src/store/sql-dialect/dialect.js';
import { claimRunOwner, runOwnerOf, user } from '../src/run-identity.js';
import { runDurable } from '../src/run.js';
import { acquireRunLock } from '../src/run-lock.js';
import { scopeOf } from '../src/store-scope.js';
import { RunBusyError } from '../src/errors.js';
import { createMockModel, countToolResults, toolCallResult, finalTextResult } from './mock.js';

// acquireRunLock dates and judges a lock on the store's clock only (the run's `run_holds` row): real time passes.
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ── SQLite busy_timeout — audit fix ─────────────────────────────────────────────────────
// Default busy_timeout=0: in two-connection scenarios like §3.1(b-e2e)/(d) below, if BEGIN
// IMMEDIATE was already locked it would IMMEDIATELY throw SQLITE_BUSY. The constructor now sets
// busy_timeout=5000 — here we only verify the PRAGMA is actually set (the behavioral proof is
// that the two-connection tests in this file pass without error).
describe('SQLite busy_timeout (audit fix)', () => {
  it('constructor sets PRAGMA busy_timeout=5000 (not the default 0)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gnl-busy-timeout-'));
    const p = join(dir, 'bt.db');
    const st = new SqliteStorage(p);
    try {
      const e = engineOf((await scopeOf(st.runs, 'busy-timeout')).store) as SqlEngine;
      const rows = (await e.query('PRAGMA busy_timeout')) as unknown as Array<{ timeout: number }> | { rows: Array<{ timeout: number }> };
      expect(Number((Array.isArray(rows) ? rows : rows.rows)[0]!.timeout)).toBe(5000);
    } finally {
      await st.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// ── Shared-backend factories: two SEPARATE RunJournals, one physical backend ────────────────────
type SharedBackend = {
  name: string;
  make: () => Promise<{ j1: any; j2: any; close: () => Promise<void> }>;
};

const backends: SharedBackend[] = [
  {
    name: 'InMemory (single Map = backend)',
    make: async () => {
      const shared = new InMemoryJournal(); // no "two connections" concept → same object
      return { j1: shared, j2: shared, close: async () => {} };
    },
  },
  {
    name: 'Sqlite (shared file, 2 connections)',
    make: async () => {
      const dir = mkdtempSync(join(tmpdir(), 'gnl-mw-sqlite-'));
      const p = join(dir, 'mw.db');
      const a = new SqliteStorage(p);
      const b = new SqliteStorage(p); // SEPARATE node:sqlite connection, SAME file
      return {
        j1: a.runs,
        j2: b.runs,
        close: async () => { await a.close(); await b.close(); rmSync(dir, { recursive: true, force: true }); },
      };
    },
  },
  ...(process.env.GNL_PG_URL ? [{
    name: 'Postgres (real, 2 storages on one database)',
    make: async () => {
      const url = await freshPostgresDatabase(process.env.GNL_PG_URL!);
      const a = new PostgresStorage({ connectionString: url });
      await a.init();
      const b = new PostgresStorage({ connectionString: url });
      await b.init();
      return { j1: a.runs, j2: b.runs, close: async () => { await a.close(); await b.close(); } };
    },
  } as SharedBackend] : []),
];

// ── (a) Two instances birth the same run concurrently → EXACTLY one winner ──────────────────
// (The store's first-wins write, which the key-value `putIfAbsent` was: CHANGELOG lists `putIfAbsent` among the removed journal members.)
describe.each(backends)('§3.1(a) multi-worker CAS — $name', ({ make }) => {
  it('concurrent birth of the same run under two owners: exactly one winner; owner preserved; both instances consistent', async () => {
    const { j1, j2, close } = await make();
    try {
      const runId = 'race-birth';
      // REAL concurrency: not sequential, Promise.allSettled.
      const results = await Promise.allSettled([claimRunOwner(j1, runId, user('A')), claimRunOwner(j2, runId, user('B'))]);
      // The CRITICAL race assertion: if there were two winners (double-insert), this line must FAIL.
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      expect((results.find((r) => r.status === 'rejected') as PromiseRejectedResult).reason.name).toBe('RunOwnerMismatchError');
      const o1 = (await runOwnerOf(j1, runId)).owner;
      const o2 = (await runOwnerOf(j2, runId)).owner;
      expect(o1).toEqual(o2); // consistency: both connections read the same single record
      expect([user('A'), user('B')]).toContainEqual(o1); // one of the two candidates; never mixed
    } finally {
      await close();
    }
  });
});

// ── (b) Two instances acquireRunLock(same run) → one wins, the other null ─────────────────────
describe.each(backends)('§3.1(b) multi-worker fresh run-lock — $name', ({ make }) => {
  it('concurrent acquireRunLock(empty key): atomic claim → exactly one winner', async () => {
    const { j1, j2, close } = await make();
    try {
      const runId = 'lockrace';
      // Acquisition on a fresh (empty) lock: acquireRunLock FIRST tries an atomic take.
      const [lA, lB] = await Promise.all([
        acquireRunLock(j1, runId, 'A', 5000),
        acquireRunLock(j2, runId, 'B', 5000),
      ]);
      const held = [lA, lB].filter((x) => x !== null).length;
      // A fresh acquire goes through the atomic CAS path → EXACTLY one winner. Two locks would FAIL.
      expect(held).toBe(1);
    } finally {
      await close();
    }
  });
});

// ── (b-e2e) Two REAL Sqlite connections, locked runDurable → one RunBusyError, charge exactly 1 ─────
describe('§3.1(b) e2e — Sqlite two connections, locked runDurable', () => {
  it('same runId concurrently across two storage instances with a lock → one RunBusyError, charge=1', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gnl-mw-lockrun-'));
    const p = join(dir, 'mw.db');
    const a = new SqliteStorage(p);
    const b = new SqliteStorage(p); // SAME file, SEPARATE connection
    const counter = { charges: 0 };
    try {
      const tools = () => ({
        charge: {
          execute: async () => {
            counter.charges++;
            await sleep(15); // extend the work → keep the lock held
            return { charged: 20 };
          },
        },
      });
      const model = () =>
        createMockModel(async ({ prompt }: any) =>
          countToolResults(prompt) === 0 ? toolCallResult('charge', 'call-c', { amount: 20 }) : finalTextResult('done'),
        );
      const opts = (journal: any) => ({
        runId: 'shared-run',
        journal,
        model: model(),
        tools: tools(),
        stopWhen: stepCountIs(6),
        prompt: 'x',
        lock: { owner: journal === a.runs ? 'wa' : 'wb', ttlMs: 5000 },
      });

      const settled = await Promise.allSettled([
        runDurable(opts(a.runs) as any),
        runDurable(opts(b.runs) as any),
      ]);
      const busy = settled.filter(
        (s) => s.status === 'rejected' && (s as PromiseRejectedResult).reason instanceof RunBusyError,
      );
      // Cross-connection lock: SQL CAS (ON CONFLICT DO NOTHING) picks exactly one winner → the other gets RunBusyError.
      expect(busy.length).toBe(1);
      expect(counter.charges).toBe(1); // exactly-once: only the winner ran
    } finally {
      await a.close();
      await b.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// ── (c) With NO LOCK, two concurrent runDurable calls (shared backend) → is there an exactly-once violation? ────
describe('§3.1(c) NO lock, concurrent runDurable — does exactly-once (atomic tool-CAS) still hold?', () => {
  it('shared InMemory backend, same runId, NO lock → tool body EXACTLY 1 call (model may be called twice)', async () => {
    const journal = new InMemoryJournal(); // shared backend
    let charges = 0;
    let modelCalls = 0;
    const tools = () => ({
      charge: {
        execute: async () => {
          charges++;
          await sleep(15);
          return { charged: 20 };
        },
      },
    });
    const model = () =>
      createMockModel(async ({ prompt }: any) => {
        modelCalls++;
        return countToolResults(prompt) === 0 ? toolCallResult('charge', 'call-c', { amount: 20 }) : finalTextResult('done');
      });
    const opts = () => ({ runId: 'r-nolock', journal, model: model(), tools: tools(), stopWhen: stepCountIs(6), prompt: 'x' });

    // NO LOCK — two workers at once; the only protection is the atomic per-tool claim.
    await Promise.allSettled([runDurable(opts() as any), runDurable(opts() as any)]);

    // CORE GUARANTEE: even without a lock, the tool side effect happens EXACTLY once (atomic claim of the
    // 'running' marker). Two would FAIL → meaning an exactly-once violation.
    expect(charges).toBe(1);
    // FINDING: there is NO hard mutual exclusion for the model step (there's a write-ahead claim but no
    // RunBusyError) → without a lock, the model's doGenerate CAN be called twice. This is a deliberate design
    // decision (see durable-model.ts: "concurrent multi-resume protection is opt-in via a run-level lock").
    // Cost/idempotency-wise: the model call may repeat; the actual side effect (the tool) is still exactly once.
    expect(modelCalls).toBeGreaterThanOrEqual(2);
  });
});

// ── (d) Lock expiry / stale takeover — DETECT + DOCUMENT the current mechanism ─────────────────────
describe('§3.1(d) lock expiry / stale takeover', () => {
  it('if the owner dies (no release), the second instance takes over after TTL', async () => {
    const j = new InMemoryJournal();
    const lA = await acquireRunLock(j, 'r', 'A', 150); // short TTL (judged on the store's clock: real time passes)
    expect(lA).not.toBeNull();
    // A "dies": release() is NEVER called. The lock's row stays 'alive' (owner=A).
    // Before the TTL elapses, the second acquisition is rejected:
    expect(await acquireRunLock(j, 'r', 'B', 5000)).toBeNull(); // still alive
    // Once the TTL passes, it can be taken over (expires_at < the store's now → a conditional takeover):
    await pause(250);
    const lB = await acquireRunLock(j, 'r', 'B', 5000);
    expect(lB).not.toBeNull();
    expect(lB!.owner).toBe('B');
  });

  it('H1 FIX: concurrent takeover no longer PRODUCES split-brain (putIfMatch CAS)', async () => {
    // Prior finding: the takeover path (failed claim → get → put) was not atomic, both workers ended up
    // with a handle (held===2 was the characterized behavior). With H1, on adapters supporting
    // journal.putIfMatch, takeover was moved onto CAS: if the expired record you read is still in place
    // you overwrite it — exactly ONE winner.
    const j = new InMemoryJournal();
    await acquireRunLock(j, 'r', 'A', 100); // A gets a short TTL, no release (death)
    await pause(200); // A's TTL has passed
    const [lB, lC] = await Promise.all([
      acquireRunLock(j, 'r', 'B', 5000),
      acquireRunLock(j, 'r', 'C', 5000),
    ]);
    const held = [lB, lC].filter((x) => x !== null).length;
    expect(held).toBe(1); // split-brain closed; the loser gets null and DOES NOT RUN
    // The winner's handle is valid: the token in the record belongs to the winner (fencing integrity).
    const winner = [lB, lC].find((x) => x !== null)!;
    expect(['B', 'C']).toContain(winner.owner);
  });

  it('H1 SQLite two connections: expired-lock takeover race → EXACTLY one winner via putIfMatch CAS', async () => {
    // Shared-backend version of (d)'s InMemory proof: TWO REAL node:sqlite connections to the same
    // file. Takeover is now grounded in SQL CAS (UPDATE ... WHERE key=? AND value=?) → atomicity lives
    // inside the engine; even if both connections read the same expired record, the UPDATE affects a
    // row in only ONE of them.
    const dir = mkdtempSync(join(tmpdir(), 'gnl-mw-takeover-'));
    const p = join(dir, 'mw.db');
    const a = new SqliteStorage(p);
    const b = new SqliteStorage(p); // SAME file, SEPARATE connection
    try {
      // A died holding a short-TTL lock: its row, written as a holder that named no process (k3: a handle never
      // released in THIS process is an acquisition still held here, not a death — so the row is written, not acquired).
      const s = await scopeOf(a.runs, 'test');
      expect(await s.store.admission.takeHold({ ...s.at, runId: 'to-run', kind: 'lock', owner: 'A', token: 'dead-A', ttlMs: 100 })).toBe('taken');
      await pause(200); // A's TTL passed → two workers attempt a concurrent takeover
      const [lB, lC] = await Promise.all([
        acquireRunLock(a.runs, 'to-run', 'B', 5000),
        acquireRunLock(b.runs, 'to-run', 'C', 5000),
      ]);
      const held = [lB, lC].filter((x) => x !== null).length;
      expect(held).toBe(1); // now with putIfMatch: NO split-brain (used to be able to be 2)
      const winner = [lB, lC].find((x) => x !== null)!;
      expect(['B', 'C']).toContain(winner.owner);
    } finally {
      await a.close();
      await b.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('COUNTER-FINDING: a simultaneous FRESH acquire race does NOT PRODUCE split-brain (atomic claim holds)', async () => {
    // Contrast: not a takeover, but acquisition on an empty key → putIfAbsent is atomic → single winner.
    const j = new InMemoryJournal();
    const [lB, lC] = await Promise.all([
      acquireRunLock(j, 'r2', 'B', 5000),
      acquireRunLock(j, 'r2', 'C', 5000),
    ]);
    expect([lB, lC].filter((x) => x !== null).length).toBe(1);
  });
});

// ── (e) T1 audit fix — the call's first write: derived-index race, shared-backend proof ────────────────
// Two SEPARATE workers taking the SAME NEW call at once could both see "no row" and DOUBLE-increment the run's
// tool-call counter (even though the call's row stays SINGLE). The take is one transaction: the second worker's take
// sees the FIRST worker's commit → the count is correct. Only the backends with two real connections (SQLite file,
// real Postgres): InMemory's single object cannot hold two writers apart.
const twoConnections = backends.filter((b) => !b.name.startsWith('InMemory'));
describe.each(twoConnections)('§T1(e) the same NEW call taken twice at once — the run\'s call counter DOES NOT DOUBLE-INCREMENT — $name', ({ make }) => {
  it('concurrent take of one new call: exactly one taker, toolCalls exactly 1, entry exactly 1', async () => {
    const { j1, j2, close } = await make();
    try {
      const runId = 't1race';
      const epoch = await seedModelStep(j1, runId, modelRecord(2), { end: 'open' });
      const call = { callId: `c-${runId}-call-x`, toolCallId: 'call-x', toolName: 'tool', callAddress: `${runId}:tool:call-x`, argsHash: '0000000000000007', sideEffect: false };
      const [s1, s2] = [await scopeOf(j1, 'e'), await scopeOf(j2, 'e')];
      const taken = await Promise.all([s1, s2].map((s, i) =>
        s.store.toolCalls.takeClaim({ ...s.at, runId, attemptEpoch: epoch, call, claimTtlMs: 60_000, holdId: `h-${i}` } as never)));
      expect(taken.filter((t: any) => t.outcome === 'taken'), 'exactly one taker (a double take would double-count)').toHaveLength(1);
      const entries = (await j1.readRun(runId)).filter((e: { key: string }) => e.key.includes(':tool:'));
      expect(entries.length).toBe(1); // same call → a single row
      const run = (await j1.listRuns()).items.find((r: { runId: string }) => r.runId === runId)!;
      expect(run.toolCalls).toBe(1); // NO DOUBLE-COUNTING (pre-fix risk: 2)
      expect(run.modelSteps).toBe(1);
    } finally {
      await close();
    }
  });
});

// ── (f) T1 — suspended entry write + derived-index consistency ──────────────────────────────────────
// H7/retention risk: if the run's suspended state isn't updated at the same moment the question is written (a crash or an
// autocommit intermediate window), retention (sweepRuns → listStaleRuns, includeSuspended=false) could WRONGLY delete a suspended
// run. Here, IMMEDIATELY after the write returns — even from a SECOND connection — we verify the derived state is ALREADY
// correct (suspended); i.e. there is no observable intermediate state (both are COMMITted in a single transaction).
describe.each(twoConnections)('§T1(f) suspended entry write — derived index consistency — $name', ({ make }) => {
  it('a suspended run → a DIFFERENT connection immediately sees listRuns status=suspended; drops on transition to succeeded', async () => {
    const { j1, j2, close } = await make();
    try {
      const runId = 't1susp';
      await seedModelStep(j1, runId, modelRecord(2), { end: 'suspended' });
      // NOT the writing connection but the SECOND connection reads — it must see the committed CONSISTENT state.
      const run1 = (await j2.listRuns()).items.find((r: { runId: string }) => r.runId === runId)!;
      expect(run1, 'the run is listed').toBeDefined();
      expect(run1.status).toBe('suspended');
      expect(run1.toolCalls).toBe(1);

      // Transition from suspended to approved: the call's answer ends the question and drops the suspension.
      await seedApprove(j1, runId);
      const run2 = (await j2.listRuns()).items.find((r: { runId: string }) => r.runId === runId)!;
      expect(run2.status).toBe('completed');
      expect(run2.toolCalls).toBe(1); // still a single call — the answer does NOT open a new row
    } finally {
      await close();
    }
  });
});
