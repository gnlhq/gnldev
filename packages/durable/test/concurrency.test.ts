// M4 — Concurrency / optimistic locking.
// a call's claim is insert-only and atomic (3 storages) · TOCTOU: concurrent same toolCallId → body runs once ·
// failed-retry is protected by the claim path · acquireRunLock acquire/release/takeover.
import { describe, it, expect } from 'vitest';
import { InMemoryJournal } from '../src/journal.js';
import { InMemoryStorage } from '../src/in-memory-storage.js';
import { SqliteStorage } from '../src/sqlite-storage.js';
import { PostgresStorage } from '../src/postgres-storage.js';
import { durableTool } from '../src/durable-tool.js';
import { acquireRunLock } from '../src/run-lock.js';
import { RunBusyError } from '../src/errors.js';
import { scopeOf } from '../src/store-scope.js';
import { seedRun } from './store-seed.js';
import { freshPostgresDatabase } from './real-backends.js';

// The insert-only promise lives on the store now: a call's claim is taken once (`takeClaim`), whoever asks second is told it is held
// and the first holder's row stays. InMemory and Sqlite run here; the Postgres cell is a real database (GNL_PG_URL), as pg-mem cannot hold the store.
const PG_URL = process.env.GNL_PG_URL;
const atomicStorages: [string, () => Promise<any>][] = [
  ['InMemory', async () => new InMemoryStorage().runs],
  ['Sqlite', async () => new SqliteStorage().runs],
  ...(PG_URL ? [['Postgres (real)', async () => new PostgresStorage({ connectionString: await freshPostgresDatabase(PG_URL) }).runs] as [string, () => Promise<any>]] : []),
];

describe.each(atomicStorages)('M4 claim is insert-only and atomic — %s', (_name, make) => {
  it('first claim is taken, a second is refused as held; the first holder\'s row stays', async () => {
    const j = await make();
    const epoch = await seedRun(j, 'k');
    const s = await scopeOf(j, 'concurrency');
    const call = { callId: 'c-k-1', toolCallId: '1', toolName: 'tool', callAddress: 'k:tool:1', argsHash: '0000000000000007', sideEffect: true };
    const take = (holdId: string) => s.store.toolCalls.takeClaim({ ...s.at, runId: 'k', attemptEpoch: epoch, call, claimTtlMs: 60_000, holdId } as never);
    const first = await take('h-1');
    expect(first.outcome).toBe('taken');
    const second = await take('h-2');
    expect(second.outcome).not.toBe('taken');
    const row = await s.store.toolCalls.readCall({ ...s.at, callId: call.callId } as never);
    expect(row, 'the first claim\'s row exists and is still running').toMatchObject({ state: 'running' });
  });

  it('concurrent claims of one call: exactly one is taken', async () => {
    const j = await make();
    const epoch = await seedRun(j, 'k2');
    const s = await scopeOf(j, 'concurrency');
    const call = { callId: 'c-k2-1', toolCallId: '1', toolName: 'tool', callAddress: 'k2:tool:1', argsHash: '0000000000000007', sideEffect: true };
    const outcomes = await Promise.all([1, 2, 3, 4, 5, 6].map((n) =>
      s.store.toolCalls.takeClaim({ ...s.at, runId: 'k2', attemptEpoch: epoch, call, claimTtlMs: 60_000, holdId: `h-${n}` } as never)));
    expect(outcomes.filter((o) => o.outcome === 'taken')).toHaveLength(1);
  });
});

describe('M4 durableTool claim', () => {
  it('TOCTOU: concurrent same toolCallId, 2 executes → body runs once', async () => {
    const journal = new InMemoryJournal();
    let body = 0;
    const dt = durableTool(
      { execute: async () => ((body++, await Promise.resolve()), { ok: body }) },
      { journal, runId: 'r' },
      'pay',
    );
    const settled = await Promise.allSettled([
      dt.execute!({ a: 1 }, { toolCallId: 'c' }),
      dt.execute!({ a: 1 }, { toolCallId: 'c' }),
    ]);
    expect(body).toBe(1); // did not run twice (TOCTOU closed)
    // The winner got the real output; the loser got either the output or RunBusyError (never a second execute).
    const ok = settled.some((s) => s.status === 'fulfilled' && (s.value as any)?.ok === 1);
    expect(ok).toBe(true);
    const losers = settled.filter((s) => s.status === 'rejected');
    for (const l of losers) expect((l as PromiseRejectedResult).reason).toBeInstanceOf(RunBusyError);
  });

  it('a failed record is retried via the claim path (body runs twice) — a tool marked idempotent', async () => {
    const journal = new InMemoryJournal();
    let calls = 0;
    const dt = durableTool(
      {
        idempotent: true, // H7: an unmarked tool no longer gets automatic retry
        execute: async () => {
          calls++;
          if (calls === 1) throw new Error('boom');
          return 'ok';
        },
      },
      { journal, runId: 'r' },
      't',
    );
    // Q6.1: the retry of the failed record goes through the claim path inside the SAME call (body runs twice).
    expect(await dt.execute!({}, { toolCallId: 'x' })).toBe('ok');
    expect(calls).toBe(2);
    expect(await dt.execute!({}, { toolCallId: 'x' }), 'the claim ended succeeded: a further call replays it').toBe('ok');
    expect(calls).toBe(2);
  });
});

describe('M4 acquireRunLock', () => {
  it('the second is null; acquired after release; expired one is taken over', async () => {
    const journal = new InMemoryJournal();
    const l1 = await acquireRunLock(journal, 'r', 'A', 1000);
    expect(l1).not.toBeNull();
    expect(await acquireRunLock(journal, 'r', 'B', 1000)).toBeNull(); // the live lock is held by someone else

    await l1!.release();
    const l3 = await acquireRunLock(journal, 'r', 'C', 50);
    expect(l3).not.toBeNull(); // free after release

    // l3's life passes on the store's clock (the lock is judged there only) → it gets taken over
    await new Promise((r) => setTimeout(r, 80));
    const l4 = await acquireRunLock(journal, 'r', 'D', 1000);
    expect(l4).not.toBeNull();
  });
});
