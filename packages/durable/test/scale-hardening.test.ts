// H8 — scale hardening: (a) atomic counters (hot-row + lost-update death),
// (b) sweepRuns indexed fast path, (c) replay-cache RAM guardrail.
import { describe, it, expect, vi } from 'vitest';
import { stepCountIs } from 'ai';
import { InMemoryJournal, runKeys, getOrgUsage, purgeRun, sweepRuns } from '../src/index.js';
import { SqliteStorage } from '../src/sqlite-storage.js';
import { runDurable } from '../src/run.js';
import { createMockModel, countToolResults, toolCallResult, finalTextResult } from './mock.js';
import { seedModelStep, seedToolCall, readStepRecord } from './store-seed.js';
import { age } from './store/cancel/fixture.js';
import { rowOf } from './store/admission/fixture.js';
import { completeRunOnStore } from '../src/outcome.js';
import { scopeOf } from '../src/store-scope.js';

describe('H8a — atomic counters (incrBy)', () => {
  it.each([
    ['InMemory', () => new InMemoryJournal() as any],
    ['Sqlite', () => new SqliteStorage(':memory:').runs as any],
  ])('%s: 50 concurrent increments → NO lost update (exact total)', async (_n, mk) => {
    const j = mk();
    const COUNTER_KEY = 'app:hits'; // an ordinary developer counter, not an engine-reserved name
    await Promise.all(
      Array.from({ length: 50 }, () => j.incrBy(COUNTER_KEY, { runs: 1, tokens: 10, costUsd: 0.5 })),
    );
    const c = await j.getCounters(COUNTER_KEY);
    expect(c).toEqual({ runs: 50, tokens: 500, costUsd: 25 }); // if it were get→put, there would be losses
  });

  it('the ending counts a run once: two racing completions count as ONE; the read is the store\'s counter', async () => {
    const j = new InMemoryJournal();
    // A run's journal (1 model entry so its cost can be read), still open.
    const epoch = await seedModelStep(j, 'r1', { usage: { inputTokens: 30, outputTokens: 10, totalTokens: 40 }, response: { modelId: 'mock' } }, { end: 'open', spend: { inputTokens: 30, outputTokens: 10 } });
    await Promise.all([completeRunOnStore(j, 'r1', epoch), completeRunOnStore(j, 'r1', epoch)]); // race: only one ending counts
    const u = await getOrgUsage(j as any);
    expect(u.tokens).toBe(40); // NO DOUBLE COUNTING
    // B21: a purge subtracts nothing; what was spent stays spent.
    await purgeRun(j, 'r1');
    const u2 = await getOrgUsage(j as any);
    expect(u2.tokens).toBe(40);
  });
});

describe('H8b — sweepRuns indexed fast path', () => {
  // `listStaleRuns` is gone (CHANGELOG: removed with the key methods); what stays is what the sweep does with what it finds:
  // the runs are the store's, each born by the store's admission and answered through its steps, and the age of a run is
  // its row's time columns moved into the past on the store's own clock (as purge.test.ts does).
  const AGE = ['last_activity_at', 'created_at', 'ended_at'] as const;

  it('Sqlite: the sweep takes stale runs; suspended ones are kept; a young one is kept', async () => {
    const st = new SqliteStorage(':memory:');
    const j = st.runs as any;
    const sc = await scopeOf(j, 'h8b');
    const org = sc.at.orgId ?? '';
    // 3 runs: old-completed, old-SUSPENDED, new-completed.
    await seedModelStep(j, 'old-run', { content: [] });
    await seedModelStep(j, 'suspended-run', { content: [] }, { end: 'suspended' });
    await seedModelStep(j, 'new-run', { content: [] });
    await age(sc.store, org, 'old-run', 10_000, AGE);
    await age(sc.store, org, 'suspended-run', 10_000, AGE);
    await age(sc.store, org, 'new-run', 10, AGE);
    for (const id of ['old-run', 'suspended-run', 'new-run']) expect(await rowOf(sc.store, 'runs', { org_id: org, run_id: id }, { created_at: 'time' }), `setup: ${id} is on the store`).toBeDefined();

    const res = await sweepRuns(j, { olderThanMs: 1000 });
    expect(res.purged).toEqual(['old-run']); // the suspended one is not taken
    expect(res.keptSuspended).toBe(1);
    expect(await readStepRecord(j, 'old-run', 0)).toBeUndefined();
    expect(await j.readRun('old-run')).toEqual([]);
    expect((await j.readRun('suspended-run')).length, 'pending work is kept').toBeGreaterThan(0);
    expect((await j.readRun('new-run')).length).toBeGreaterThan(0);
    expect(await readStepRecord(j, 'new-run', 0)).toBeDefined();
  });
});

describe('H8c — replay-cache RAM guardrail (readRunStats)', () => {
  /** Run with K tools; each tool output is `pad` length long → ledger size can be controlled. */
  async function runFat(j: any, runId: string, k: number, pad: number, counters: { model: number; tool: number }, maxBytes?: number) {
    const tools = { work: { idempotent: true, execute: async () => { counters.tool++; return { blob: 'x'.repeat(pad) }; } } };
    const model = createMockModel(async ({ prompt }: any) => {
      counters.model++;
      const done = countToolResults(prompt);
      return done < k ? toolCallResult('work', `c${done}`, { i: done }) : finalTextResult('done');
    });
    return runDurable({ runId, journal: j, model, tools, prompt: 'x', stopWhen: stepCountIs(k + 2), replayCacheMaxBytes: maxBytes } as any);
  }

  it('ledger ABOVE the threshold: bulk readRun is SKIPPED, replay is still correct via point-reads (LLM/tool does not run)', async () => {
    const j = new InMemoryJournal();
    const c = { model: 0, tool: 0 };
    await runFat(j, 'r', 4, 50_000, c); // ~200KB ledger

    // The steps are the store's: a step is a point operation of the store (its read answers the recorded step). The bulk
    // read of a run is the store's `reads.readRun` (what `loadReplayCache` pulls into memory), counted there.
    const store = (await scopeOf(j, 'h8c')).store;
    const claimed = vi.spyOn(store.steps, 'readModelStep');
    const bulk = vi.spyOn(store.reads, 'readRun');
    c.model = 0; c.tool = 0;
    const res = await runFat(j, 'r', 4, 50_000, c, 100_000); // threshold 100KB < ledger
    expect((res as any).text).toBe('done');
    expect(bulk.mock.calls.length).toBe(0); // 🔑 the giant ledger was NOT pulled into RAM in bulk
    expect(claimed.mock.calls.length).toBeGreaterThan(4); // progressed via point operations, one per recorded step
    expect(c.model).toBe(0); // replay: the LLM was not invoked
    expect(c.tool).toBe(0); // side effect was not repeated
  });

  it('ledger BELOW the threshold: existing behavior unchanged (single bulk readRun)', async () => {
    const j = new InMemoryJournal();
    const c = { model: 0, tool: 0 };
    await runFat(j, 'r', 3, 10, c);
    const bulk = vi.spyOn((await scopeOf(j, 'h8c')).store.reads, 'readRun');
    c.model = 0; c.tool = 0;
    await runFat(j, 'r', 3, 10, c);
    expect(bulk.mock.calls.length).toBe(1); // small ledger: fast bulk path preserved
    expect(c.model).toBe(0);
  });

  it('Sqlite readRunStats: COUNT + SUM(LENGTH) measures correctly without moving data', async () => {
    const j = new SqliteStorage(':memory:').runs as any;
    // One model step and one call on the store (what the engine writes), the sizes the test names.
    const epoch = await seedModelStep(j, 'r', { blob: 'x'.repeat(1000) }, { end: 'open' });
    await seedToolCall(j, 'r', epoch, 't1', { output: 'y'.repeat(500) });
    const st = await j.readRunStats('r');
    expect(st.entries).toBe(2);
    expect(st.bytes).toBeGreaterThan(1500); // including serialization overhead ≥ raw content
  });
});
