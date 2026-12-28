// Data-driven budget/quota: the budget settings live in the store; checkBudget resolves the
// effective limit (store > fallback), and exits early without computing usage if there's no limit (zero cost).
import { describe, it, expect, vi } from 'vitest';
import { InMemoryJournal } from '../src/journal.js';
import {
  checkBudget, getOrgUsage, isBudgetExceeded, readBudget, writeBudget, assertBudget,
  BudgetExceededError, createBoundedUsageCache,
  type UsageCostCache,
} from '../src/budget.js';
import { completeRunOnStore } from '../src/outcome.js';
import { purgeRun } from '../src/retention.js';
import { scopeOf } from '../src/store-scope.js';
import { hookCalls } from './fixtures/hook-writes.js';
import { withOrg } from '../src/organization.js';
import { modelRecord, seedModelStep, seedRun as admittedEpoch } from './store-seed.js';
import type { RunCost } from '../src/cost.js';

/** A run of an organization (the root when none) with one model step of `tokens`, written through the store (what getRunCost reads). */
async function seedRun(j: InMemoryJournal, runId: string, tokens: number, orgId?: string) {
  await seedModelStep(orgId ? withOrg(j, orgId) : j, runId, modelRecord(tokens), { spend: { inputTokens: Math.ceil(tokens / 2), outputTokens: Math.floor(tokens / 2) } });
}

/** The organization's usage counter as the store holds it (`org_usage`), or undefined when it has none. */
async function counterOf(j: InMemoryJournal, orgId?: string) {
  const s = await scopeOf(orgId ? withOrg(j, orgId) : j, 'counterOf');
  const row = await s.store.metrics.readOrgUsage({ ...s.at });
  return row ? { runs: row.runs, tokens: row.totalTokens, costUsd: Number(row.costUsd) } : undefined;
}

describe('budget (journal-backed live quota)', () => {
  it('getOrgUsage aggregates isolated per organization; without an org it counts the root scope', async () => {
    const j = new InMemoryJournal();
    await seedRun(j, 'r1', 100, 'acme'); // 'org:' storage prefix
    await seedRun(j, 'r2', 40, 'globex');
    await seedRun(j, 'r3', 7);

    expect((await getOrgUsage(j, 'acme')).tokens).toBe(100);
    expect((await getOrgUsage(j, 'globex')).tokens).toBe(40);
    // root view is the raw journal: its own run + prefixed organization keys
    expect((await getOrgUsage(j)).tokens).toBe(147);
  });

  it('readBudget: organization key > default; an empty limit object is ignored', async () => {
    const j = new InMemoryJournal();
    expect(await readBudget(j, 'acme')).toBeUndefined();

    await writeBudget(j, 'default', { tokenLimit: 50 });
    expect(await readBudget(j, 'acme')).toEqual({ tokenLimit: 50 });

    await writeBudget(j, 'acme', { tokenLimit: 200, usdLimit: 1 });
    expect(await readBudget(j, 'acme')).toEqual({ tokenLimit: 200, usdLimit: 1 });

    await writeBudget(j, 'acme', {}); // empty limits → fall back to default
    expect(await readBudget(j, 'acme')).toEqual({ tokenLimit: 50 });
  });

  it('checkBudget: without a limit exceeded=false (usage isn\'t computed); a journal limit overrides the fallback', async () => {
    const j = new InMemoryJournal();
    await seedRun(j, 'r1', 100, 'acme');

    expect((await checkBudget(j, 'acme')).exceeded).toBe(false);

    // fallback limit (host config) is exceeded
    const viaFallback = await checkBudget(j, 'acme', { tokenLimit: 60 });
    expect(viaFallback.exceeded).toBe(true);
    expect(viaFallback.usage.tokens).toBe(100);

    // write a higher limit to the journal → overrides the fallback, no longer exceeded
    await writeBudget(j, 'acme', { tokenLimit: 1000 });
    expect((await checkBudget(j, 'acme', { tokenLimit: 60 })).exceeded).toBe(false);
  });

  it('isBudgetExceeded: true if EITHER the usd OR the token limit is exceeded', () => {
    const usage = { runs: 1, tokens: 100, costUsd: 0.5 };
    expect(isBudgetExceeded(usage, undefined)).toBe(false);
    expect(isBudgetExceeded(usage, { tokenLimit: 100 })).toBe(false); // equal = not exceeded
    expect(isBudgetExceeded(usage, { tokenLimit: 99 })).toBe(true);
    expect(isBudgetExceeded(usage, { usdLimit: 0.4 })).toBe(true);
    expect(isBudgetExceeded(usage, { usdLimit: 1, tokenLimit: 99 })).toBe(true);
  });

  it('F10: assertBudget is shareable across non-HTTP paths — throws BudgetExceededError when exceeded', async () => {
    const j = new InMemoryJournal();
    await seedRun(j, 'r1', 100, 'acme');

    // Under the limit → doesn't throw, returns the check.
    const ok = await assertBudget(j, { orgId: 'acme', fallback: { tokenLimit: 200 } });
    expect(ok.exceeded).toBe(false);

    // When exceeded, BudgetExceededError (with the check payload) → queue/scheduler/a2a can convert it to their own error flow.
    await expect(assertBudget(j, { orgId: 'acme', fallback: { tokenLimit: 60 } }))
      .rejects.toBeInstanceOf(BudgetExceededError);
    try {
      await assertBudget(j, { orgId: 'acme', fallback: { tokenLimit: 60 } });
    } catch (e) {
      expect((e as BudgetExceededError).check.usage.tokens).toBe(100);
      expect((e as BudgetExceededError).check.limit).toEqual({ tokenLimit: 60 });
    }

    // Without a limit it passes at zero cost.
    expect((await assertBudget(j, { orgId: 'acme' })).exceeded).toBe(false);
  });

  // F9 (re-aimed, B5-S2): the cost of a completed run is never recomputed by reading the run. The first cache held the
  // cost of a completed run so a repeated call would not `readRun` it again; the store's `org_usage` counter (written by
  // the run's ending) now answers, so the same fact holds with no per-run read at all, cache or not.
  // CHANGELOG (B5-S2): "`getOrgUsage` reads the store's `org_usage` (written by every run's ending ...; an open run is priced live)".
  it('F9: a completed run\'s cost is never read run by run (no repeated readRun), with or without a costCache', async () => {
    const j = new InMemoryJournal();
    await seedRun(j, 'r1', 30);
    const reads = vi.spyOn(j, 'readRun');
    const cache: UsageCostCache = new Map();

    const u1 = await getOrgUsage(j, undefined, cache);
    expect(u1.tokens).toBe(30);
    const u2 = await getOrgUsage(j, undefined, cache);
    expect(u2.tokens).toBe(30);
    expect(await getOrgUsage(j)).toMatchObject({ runs: 1, tokens: 30 });
    expect(reads).not.toHaveBeenCalled();
    expect(cache.size).toBe(0); // the counter answered; nothing needed memoizing
  });

  // ── 1.1: incremental usage counter ──────────────────────────────────────────
  describe('1.1: incremental usage counter (the store\'s org_usage)', () => {
    it('the ending counts a run exactly once — the same runId is not counted twice; getOrgUsage reads from the counter (fast path)', async () => {
      const j = new InMemoryJournal();
      const epoch = await seedModelStep(j, 'r1', modelRecord(100), { spend: { inputTokens: 50, outputTokens: 50 } });
      expect(await counterOf(j)).toEqual({ runs: 1, tokens: 100, costUsd: 0 });

      // The run's ending again (a repeated completion): the run is counted once (no double counting).
      await completeRunOnStore(j, 'r1', epoch);
      expect(await counterOf(j)).toEqual({ runs: 1, tokens: 100, costUsd: 0 });

      // getOrgUsage now reads from the counter (without touching readRun at all) — same result.
      expect(await getOrgUsage(j)).toEqual({ runs: 1, tokens: 100, costUsd: 0 });
    });

    it('getOrgUsage has no counter before any run ended, and the organization\'s counter holds every ended run after', async () => {
      const j = new InMemoryJournal();
      expect(await counterOf(j, 'acme')).toBeUndefined(); // no counter yet
      await seedRun(j, 'r1', 60, 'acme');
      await seedRun(j, 'r2', 40, 'acme');

      const u1 = await getOrgUsage(j, 'acme');
      expect(u1).toEqual({ runs: 2, tokens: 100, costUsd: 0 });

      // The endings counted both runs in the organization's counter (nothing is backfilled by a read).
      expect(await counterOf(j, 'acme')).toEqual({ runs: 2, tokens: 100, costUsd: 0 });

      // The second call now takes the FAST PATH (from the counter) — same result, no full scan needed again.
      const u2 = await getOrgUsage(j, 'acme');
      expect(u2).toEqual({ runs: 2, tokens: 100, costUsd: 0 });
    });

    it('with a counter present, a suspended run is computed live and added in; it is not included in the counter (no double counting)', async () => {
      const j = new InMemoryJournal();
      await seedRun(j, 'r1', 50); // r1 is completed → its ending counted it

      // r2 is suspended (has a suspended tool) — not yet completed.
      await seedModelStep(j, 'r2', modelRecord({ input: 10, output: 10 }), { end: 'suspended', spend: { inputTokens: 10, outputTokens: 10 } });

      const u = await getOrgUsage(j);
      expect(u).toEqual({ runs: 2, tokens: 70, costUsd: 0 }); // 50 (counter) + 20 (live, suspended)

      // r2 has NOT YET entered the counter; the counter itself still contains only r1.
      expect(await counterOf(j)).toEqual({ runs: 1, tokens: 50, costUsd: 0 });

      // r2 ACTUALLY completes (its outcome is now 'completed' — post-resume state) →
      // its ending adds it to the counter; the total stays CORRECT (no double counting, no longer 'suspended').
      await completeRunOnStore(j, 'r2', await admittedEpoch(j, 'r2'));
      expect(await getOrgUsage(j)).toEqual({ runs: 2, tokens: 70, costUsd: 0 });
    });

    // ── Scale opt-out: checkBudget can skip the full scan (O(1)) when a host opts out of C2 strictness ──
    it('checkBudget: strictSuspendedCost=false (opt-out) uses the counter fast path — listRuns/listAllRuns is NEVER called (O(1))', async () => {
      const j = new InMemoryJournal();
      await seedRun(j, 'r1', 100); // its ending fills the counter

      const listRunsSpy = vi.spyOn(j, 'listRuns');

      const check = await checkBudget(j, undefined, { tokenLimit: 1000 }, undefined, false);
      expect(check.exceeded).toBe(false);
      expect(check.usage).toEqual({ runs: 1, tokens: 100, costUsd: 0 });
      expect(listRunsSpy).not.toHaveBeenCalled(); // opt-out fast path: NO full scan

      // The exceeded behavior is also correct (identical to the existing tests): compared via the counter.
      const exceeded = await checkBudget(j, undefined, { tokenLimit: 50 }, undefined, false);
      expect(exceeded.exceeded).toBe(true);
      expect(exceeded.usage).toEqual({ runs: 1, tokens: 100, costUsd: 0 });
      expect(listRunsSpy).not.toHaveBeenCalled();
    });

    it('checkBudget: default (audit C2) includes a suspended run\'s live cost; opt-out excludes it', async () => {
      const j = new InMemoryJournal();
      await seedRun(j, 'r1', 50); // counter: 50 tokens
      await seedModelStep(j, 'r2', modelRecord({ input: 10, output: 10 }), { end: 'suspended', spend: { inputTokens: 10, outputTokens: 10 } }); // r2 is suspended, hasn't entered the counter

      // Default (C2): the full scan tops up the counter with suspended r2's live cost → in-flight is gated.
      const strict = await checkBudget(j, undefined, { tokenLimit: 1000 });
      expect(strict.usage).toEqual({ runs: 2, tokens: 70, costUsd: 0 });

      // Opt-out (fast path): only the completed run in the counter — suspended r2 is NOT included.
      const fast = await checkBudget(j, undefined, { tokenLimit: 1000 }, undefined, false);
      expect(fast.usage).toEqual({ runs: 1, tokens: 50, costUsd: 0 });
    });

    it('purgeRun: the cost of a deleted run stays in the organization\'s usage (B21: what was spent stays spent)', async () => {
      const j = new InMemoryJournal();
      await seedRun(j, 'r1', 100);
      await seedRun(j, 'r2', 40);
      expect(await getOrgUsage(j)).toEqual({ runs: 2, tokens: 140, costUsd: 0 });

      await purgeRun(j, 'r1');

      // B21 (CHANGELOG "Deleting a run no longer gives its spend back to the budget"): no deletion subtracts
      // from the organization's usage, so shortening retention never widens a budget.
      const after = await getOrgUsage(j);
      // The spend is unchanged by the purge; `runs` is how many runs exist now (getOrgUsage's documented count).
      expect(after).toEqual({ runs: 1, tokens: 140, costUsd: 0 });
      // The endings' counter keeps every counted run and its spend.
      expect(await counterOf(j)).toEqual({ runs: 2, tokens: 140, costUsd: 0 });
    });

    it('purgeRun: a never-counted (suspended/old) run is deletable and leaves the counter as it was', async () => {
      const j = new InMemoryJournal();
      await seedRun(j, 'r1', 100);
      // r2 is open: no ending counted it — it must still be deletable without corrupting the counter.
      await seedModelStep(j, 'r2', modelRecord({ input: 5, output: 5 }), { end: 'open' });

      await purgeRun(j, 'r2', undefined, { allowUnfinished: true });

      expect(await counterOf(j)).toEqual({ runs: 1, tokens: 100, costUsd: 0 });
    });

    it('createBoundedUsageCache: LRU bound — the oldest entry is evicted once full (safety net)', () => {
      const cache = createBoundedUsageCache(2);
      const rc = (n: number): RunCost => ({
        runId: `r${n}`, inputTokens: n, outputTokens: 0, cachedTokens: 0, totalTokens: n,
        modelCalls: 1, toolCalls: 0, costUsd: 0, byModel: {},
      });
      cache.set('a', rc(1));
      cache.set('b', rc(2));
      cache.set('c', rc(3)); // 'a' should be evicted (oldest)
      expect(cache.has('a')).toBe(false);
      expect(cache.has('b')).toBe(true);
      expect(cache.has('c')).toBe(true);
      expect(cache.size).toBe(2);
    });
  });
});

// The price table is read ONCE per scan, not once per run.
//
// getRunCost resolves the `__pricing__` document itself when no `pricing` option is given — correct for
// a single call, and a per-run round trip inside a loop. Measured on the full-scan path before the fix:
//
//   20 runs  -> 41 gets,  20 of them `__pricing__`
//   200 runs -> 401 gets, 200 of them `__pricing__`   (49.9% of every read)
//
// for a document that cannot change between two iterations of the same loop. On local SQLite each get
// is 142-383 µs; on Postgres it is one network round trip per run. Reading it once is also the more
// consistent answer — one scan should price against one table rather than against whatever the
// document happened to be at each step.
//
// Asserted as a READ COUNT rather than a duration: a timing assertion on a loop this small measures
// the machine, and the thing that regressed here is a call shape, which counting sees exactly.
describe('getOrgUsage and the price table', () => {
  /**
   * Counts the store's reads (every read operation of every domain) and its reads of the price document, without changing any
   * behaviour. The document is a row of the journal's store (`registry:pricing`), read through its port, so it is counted there.
   */
  async function counting(journal: InMemoryJournal) {
    const s = await scopeOf(journal, 'the test');
    const pricing = vi.spyOn(s.store.system, 'readPricing');
    // The store's operations, hooked in place (a wrapper would carry no store port). The birth witness's
    // reads of the erasure fence (test/birth-witness.setup.ts) reach the same instance and are the harness's, not
    // the scan's: they are not counted, as the wrapper this replaces never saw them either.
    let reads = 0;
    await hookCalls(journal, async (c, next) => {
      if (c.source === 'store' && !c.write && !new Error().stack?.includes('birth-witness.setup')) reads++;
      return next();
    }, { scopeOf });
    return { counts: { get get() { return reads; }, get pricing() { return pricing.mock.calls.length; } } };
  }

  // Runs the scan prices live: open ones (an ended run is in the organization's counter, priced when it ended).
  async function seedCompleted(j: InMemoryJournal, n: number) {
    for (let i = 0; i < n; i++) {
      await seedModelStep(j, `pr${i}`, modelRecord({ input: 100, output: 100 }, { response: { modelId: 'gpt-4o' } }), { end: 'open' });
    }
  }

  it('reads __pricing__ once for a whole full scan, however many runs it covers', async () => {
    const journal = new InMemoryJournal();
    await seedCompleted(journal, 40);
    const { counts } = await counting(journal);

    await getOrgUsage(journal, undefined);

    expect(counts.pricing, 'the price document was fetched once per run').toBe(1);
    // And the saving is the bulk of the scan, not a rounding difference.
    // In store units: the scan reads the store a handful of times in all (measured 2), never once per run (40 runs).
    expect(counts.get).toBeLessThan(40);
  });

  it('still reports the same usage it did before', async () => {
    // The point of reading once is that the answer does not change. 40 runs x (100 in @ $2.50/1M +
    // 100 out @ $10/1M) = 40 x $0.00125.
    const journal = new InMemoryJournal();
    await seedCompleted(journal, 40);

    const usage = await getOrgUsage(journal, undefined);
    expect(usage.runs).toBe(40);
    expect(usage.tokens).toBe(40 * 200);
    expect(usage.costUsd).toBeCloseTo(40 * 0.00125, 10);
  });

  it('the counter fast path does not read the table at all', async () => {
    // The resolve is lazy on purpose: the O(1) path returns before any loop, and making it pay for a
    // table it never uses would trade a loop cost for a cost on every single budget check.
    const journal = new InMemoryJournal();
    await seedModelStep(journal, 'counted', modelRecord(300), { spend: { inputTokens: 150, outputTokens: 150, costUsd: '0.5' } });
    const { counts } = await counting(journal);

    const usage = await getOrgUsage(journal, undefined, undefined, false);
    expect(usage.costUsd).toBe(0.5);
    expect(counts.pricing, 'the O(1) counter path resolved a price table it never used').toBe(0);
  });
});
