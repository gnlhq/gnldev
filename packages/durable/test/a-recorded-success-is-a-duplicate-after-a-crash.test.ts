// A call whose process stopped mid-flight is not "nothing happened" to a repeat of it.
//
// A side effect claims the duplicate marker (sideEffectDuplicates — "these arguments are running / ran in
// this request") 'in flight' before its body and finishes it AFTER the call's own record is written. A
// process that died anywhere in between — in the body, or between a SUCCEEDED record and the marker's
// finish — left an in-flight marker, and an in-flight marker past its claim TTL was taken over by the
// next call with the same arguments. Measured: under `sideEffectDuplicates: 'block'` and the default
// 'suspend', a repeat of a charge that had succeeded ran with no block and no question — two executions.
//
// A stale in-flight marker is now taken over only by the call that left it (its crash ladder — recover,
// an approval — decides whether it runs again). Any other call is a repeat of something that may have
// run: blocked or asked about, never run silently. Postgres runs when GNL_PG_URL is set.
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import { durableTool } from '../src/durable-tool.js';
import { InMemoryStorage, type Storage } from '../src/index.js';
import { SqliteStorage } from '../src/sqlite-storage.js';
import { PostgresStorage } from '../src/postgres-storage.js';
import type { DurableCtx, Journal } from '../src/journal.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { anotherProcess } from './own-journal.js';
import { hookCalls } from './fixtures/hook-writes.js';
import { scopeOf } from '../src/store-scope.js';
import { ageCallRows, ageSideRows } from './store-side-rows.js';

beforeAll(() => { vi.spyOn(console, 'warn').mockImplementation(() => {}); });
const ends: Array<() => Promise<unknown>> = [];
afterAll(async () => { for (const e of ends.reverse()) await e(); });

const PG_URL = process.env.GNL_PG_URL;
const STORES: Array<[string, () => Promise<Storage>]> = [
  ['in-memory', async () => new InMemoryStorage()],
  ['sqlite', async () => new SqliteStorage(':memory:')],
];
if (PG_URL) {
  STORES.push(['postgres (real)', async () => {
    const s = new PostgresStorage({ connectionString: PG_URL });
    ends.push(() => s.close());
    return s;
  }]);
}
const gate = () => { let open!: () => void; const p = new Promise<void>((r) => { open = r; }); return { p, open }; };
const unique = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

/**
 * A process that dies at the first SUCCEEDED ending of a call it makes (`toolCalls.endCall`: a success lands the call's record and
 * its duplicate marker in ONE transaction): that write never lands and never returns, and nothing it does after it reaches the
 * store (its heartbeat included) — the process is gone. The store's operations are hooked in place (hook-writes.ts: a wrapper has no
 * store port); only calls made inside `run` are this process's, so every other caller of the store is unaffected.
 */
async function dyingProcess(storage: Storage, onDeath: () => void = () => {}, when: 'success' | 'now' = 'success') {
  const mine = new AsyncLocalStorage<boolean>();
  let dead = false;
  await hookCalls(storage.runs as object, (call, next) => {
    if (!mine.getStore()) return next();
    if (dead) return new Promise(() => {});
    if (when === 'success' && call.name === 'toolCalls.endCall' && (call.input as { ending?: { state?: string } } | undefined)?.ending?.state === 'succeeded') { dead = true; onDeath(); return new Promise(() => {}); }
    return next();
  }, { scopeOf });
  return { run: <T,>(f: () => T): T => mine.run(true, f), die: () => { dead = true; } };
}

/**
 * Another process, `ms` after: the store's clock has passed the dead process's leases and windows (its claim and side rows are aged
 * by `ms`, cumulative), and the journal it reads through is another store identity with no liveness of its own — its claims are judged
 * by their age (process-liveness.ts bindOwnLiveness, liveness.ts stampIsLive).
 */
async function later(storage: Storage, ms: number): Promise<Journal> {
  await ageCallRows(storage.runs, ms);
  await ageSideRows(storage.runs, { kinds: ['dup', 'xid', 'sem'] }, ms);
  return anotherProcess(storage.runs as never, () => ({ processLiveness: undefined })) as unknown as Journal;
}

describe.each(STORES)('a recorded success and its duplicate marker — %s', (_name, make) => {
  for (const action of ['block', 'suspend'] as const) {
    // The success lands the call's record and its duplicate marker in one transaction (`endCall`'s `sides`): "between the record and
    // the marker" is no state the store can be left in (CHANGELOG: a success lands on its side rows in the call's own transaction); the
    // process dies where the store's own write is: before the success lands, the effect done, the marker still in flight.
    for (const where of ['before the success lands (the effect has run)'] as const) {
      it(`'${action}': the process dies ${where}; a repeat of the call does not run again`, async () => {
        const storage = await make();
        const runId = `r-dup-${action}-${unique()}`;
        let executions = 0;
        const tool = { sideEffect: true, execute: async (a: { amount: number }) => { executions++; return { chargeId: `ch_${executions}`, amount: a.amount }; } };
        const ctx = (journal: Journal) => ({ journal, runId, limits: { sideEffectDuplicates: action } }) as unknown as DurableCtx;

        // The first process runs c1 and dies at the chosen write; its call never returns.
        const died = gate();
        const proc = await dyingProcess(storage, died.open);
        void proc.run(() => durableTool(tool as any, ctx(storage.runs), 'charge').execute!({ amount: 5 }, { toolCallId: 'c1' } as any));
        await died.p;
        expect(executions).toBe(1);

        // Another process, after the in-flight marker's claim TTL: the model repeats the call.
        const out = await durableTool(tool as any, ctx(await later(storage, 120_000)), 'charge')
          .execute!({ amount: 5 }, { toolCallId: 'c2' } as any);
        expect(executions).toBe(1);
        if (action === 'block') expect((out as { __gnl_limit_exceeded?: { kind?: string } }).__gnl_limit_exceeded?.kind).toBe('duplicateSideEffect');
        else expect((out as { __gnl_suspend?: { kind?: string } }).__gnl_suspend?.kind).toBe('duplicate');
      });
    }
  }
  it('the call that left the stale marker still takes it over when its crash ladder lets it run', async () => {
    const storage = await make();
    const runId = `r-dup-own-${unique()}`;
    let executions = 0;
    let charged = false;
    const tool = {
      sideEffect: true,
      // The provider says the first attempt never reached it.
      recover: async () => (charged ? { done: true as const, output: { chargeId: 'ch_1' } } : { done: false as const }),
      execute: async (a: { amount: number }) => { executions++; if (executions > 1) charged = true; return { chargeId: `ch_${executions}`, amount: a.amount }; },
    };
    const ctx = (journal: Journal) => ({ journal, runId, limits: { sideEffectDuplicates: 'block' } }) as unknown as DurableCtx;
    // The first process dies in the body, before anything reached the provider.
    const inBody = gate();
    const proc = await dyingProcess(storage, undefined, 'now');
    void proc.run(() => durableTool({ ...tool, execute: async () => { executions++; inBody.open(); return new Promise(() => {}); } } as any, ctx(storage.runs), 'charge')
      .execute!({ amount: 6 }, { toolCallId: 'c1' } as any));
    await inBody.p;
    proc.die(); // the process is gone: its heartbeat reaches the store no more
    const out = await durableTool(tool as any, ctx(await later(storage, 120_000)), 'charge').execute!({ amount: 6 }, { toolCallId: 'c1' } as any);
    expect(out).toEqual({ chargeId: 'ch_2', amount: 6 });
    expect(executions).toBe(2); // one attempt that never reached the provider, one that did
    // And a repeat of it now meets a finished marker.
    const again = await durableTool(tool as any, ctx(await later(storage, 120_000)), 'charge').execute!({ amount: 6 }, { toolCallId: 'c2' } as any);
    expect((again as { __gnl_limit_exceeded?: { kind?: string } }).__gnl_limit_exceeded?.kind).toBe('duplicateSideEffect');
    expect(executions).toBe(2);
  });

  it('a stale marker past the dedup window ages out like a finished one', async () => {
    const storage = await make();
    const runId = `r-dup-window-${unique()}`;
    let executions = 0;
    const tool = { sideEffect: true, execute: async (a: { amount: number }) => { executions++; return { chargeId: `ch_${executions}`, amount: a.amount }; } };
    const ctx = (journal: Journal) => ({ journal, runId, limits: { sideEffectDuplicates: { action: 'block', ttlMs: 60_000 } } }) as unknown as DurableCtx;
    const died = gate();
    const proc = await dyingProcess(storage, died.open);
    void proc.run(() => durableTool(tool as any, ctx(storage.runs), 'charge').execute!({ amount: 7 }, { toolCallId: 'c1' } as any));
    await died.p;
    expect(executions).toBe(1);
    // Inside the window it is a duplicate; past it, it is not.
    const inside = await durableTool(tool as any, ctx(await later(storage, 45_000)), 'charge').execute!({ amount: 7 }, { toolCallId: 'c2' } as any);
    expect((inside as { __gnl_limit_exceeded?: { kind?: string } }).__gnl_limit_exceeded?.kind).toBe('duplicateSideEffect');
    const past = await durableTool(tool as any, ctx(await later(storage, 75_000)), 'charge').execute!({ amount: 7 }, { toolCallId: 'c3' } as any);
    expect(past).toEqual({ chargeId: 'ch_2', amount: 7 });
  });
}, 60_000);
