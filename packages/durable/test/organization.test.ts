// withOrg: journal scoped to an organization — the same runId is independent across different
// organizations, exactly-once guarantees are preserved per organization, the read surface (listRuns) is isolated.
import { describe, it, expect } from 'vitest';
import { tool, stepCountIs } from 'ai';
import { z } from 'zod';
import { InMemoryJournal } from '../src/journal.js';
import type { Journal } from '../src/journal.js';
import { withOrg } from '../src/organization.js';
import { acquireRunLock } from '../src/run-lock.js';
import { getOrgUsage } from '../src/budget.js';
import { readRunOutcome } from '../src/outcome.js';
import { sweepRuns } from '../src/retention.js';
import { scopeOf } from '../src/store-scope.js';
import { modelRecord, seedModelStep } from './store-seed.js';
import { runDurable } from '../src/run.js';
import { createMockModel, toolCallResult, finalTextResult, countToolResults } from './mock.js';


function agentModel(text: string) {
  return createMockModel(async (options: any) =>
    countToolResults(options.prompt) === 0
      ? toolCallResult('charge', 'call-1', { amount: 10 })
      : finalTextResult(text),
  );
}

function makeTools(counter: { charges: number }) {
  return {
    charge: tool({
      description: 'charge',
      inputSchema: z.object({ amount: z.number() }),
      execute: async ({ amount }: { amount: number }) => {
        counter.charges++;
        return { charged: amount };
      },
    }),
  };
}

describe('withOrg: journal scoped to an organization', () => {
  it('same runId is independent across two organizations; exactly-once is preserved within an organization', async () => {
    const shared = new InMemoryJournal();
    const acme = withOrg(shared, 'acme');
    const globex = withOrg(shared, 'globex');
    const cAcme = { charges: 0 };
    const cGlobex = { charges: 0 };

    await runDurable({ runId: 'order-1', journal: acme, model: agentModel('acme done'), tools: makeTools(cAcme), prompt: 'charge', stopWhen: stepCountIs(4) } as any);
    await runDurable({ runId: 'order-1', journal: globex, model: agentModel('globex done'), tools: makeTools(cGlobex), prompt: 'charge', stopWhen: stepCountIs(4) } as any);
    // Same runId — but the organizations are isolated: both made their own charge
    expect(cAcme.charges).toBe(1);
    expect(cGlobex.charges).toBe(1);

    // Resume (acme): replay — the charge does NOT run AGAIN; globex is unaffected
    const r = await runDurable({ runId: 'order-1', journal: acme, model: agentModel('acme done'), tools: makeTools(cAcme), prompt: 'charge', stopWhen: stepCountIs(4) } as any);
    expect(r.text).toBe('acme done');
    expect(cAcme.charges).toBe(1);
    expect(cGlobex.charges).toBe(1);
  });

  it('read surface is isolated: each organization sees only its own runs (with the unprefixed runId)', async () => {
    const shared = new InMemoryJournal();
    const acme = withOrg(shared, 'acme');
    const globex = withOrg(shared, 'globex');
    await runDurable({ runId: 'r-a', journal: acme, model: agentModel('a'), tools: makeTools({ charges: 0 }), prompt: 'x', stopWhen: stepCountIs(4) } as any);
    await runDurable({ runId: 'r-g', journal: globex, model: agentModel('g'), tools: makeTools({ charges: 0 }), prompt: 'x', stopWhen: stepCountIs(4) } as any);

    const acmeRuns = await (acme as any).listRuns();
    expect(acmeRuns.map((r: any) => r.runId)).toEqual(['r-a']); // unprefixed + itself only
    const entries = await (acme as any).readRun('r-a');
    expect(entries.length).toBeGreaterThan(0);
    for (const e of entries) {
      expect(e.runId).toBe('r-a'); // the prefix doesn't leak
      expect(e.key.startsWith('org:')).toBe(false); // the 'org:' storage prefix doesn't leak outside the view
    }
    // On the store, each run is a row of its own organization: its scope reads it (the mechanism behind isolation),
    // the other organization's scope reads nothing of it.
    expect((await readRunOutcome(acme, 'r-a'))?.status).toBe('completed');
    expect((await readRunOutcome(globex, 'r-g'))?.status).toBe('completed');
    expect(await readRunOutcome(globex, 'r-a')).toBeUndefined();
    expect(await readRunOutcome(acme, 'r-g')).toBeUndefined();
  });

  it("orgId must not contain ':' / must not be empty", () => {
    const j = new InMemoryJournal();
    expect(() => withOrg(j, 'a:b')).toThrow('must not contain');
    expect(() => withOrg(j, '')).toThrow();
  });
});

// AUDIT (capability-loss fix): withOrg previously only bridged get/put/putIfAbsent/listKeys/
// deletePrefix/readRun/listRuns — putIfMatch/now/incrBy/getCounters/listStaleRuns/readRunStats
// SILENTLY disappeared in the org view (atomic lock takeover fell back to best-effort, budget
// counters fell back to legacy). This block tests that every bridge exists + org isolation.
describe('withOrg: optional capability bridges (no capability loss)', () => {
  // `putIfMatch` (a key's compare-and-set) is gone with the key-value port (CHANGELOG): the atomic claim is the store's own
  // (`atomicClaim` / `compareAndSet`), seen through the run lock. Two organizations hold the same run id's lock independently,
  // and within one organization a live lock is taken once.
  it('the atomic claim works in the org view and is org-isolated', async () => {
    const shared = new InMemoryJournal();
    const acme = withOrg(shared, 'acme');
    const globex = withOrg(shared, 'globex');

    expect(await acquireRunLock(acme, 'k', 'w-1', 60_000), 'acme takes the lock').not.toBeNull();
    expect(await acquireRunLock(acme, 'k', 'w-2', 60_000), 'a live lock is taken once').toBeNull();
    expect(await acquireRunLock(globex, 'k', 'w-3', 60_000), 'the other organization is UNAFFECTED').not.toBeNull();
  });

  it('a store without the guarantees is refused, naming them — never given a view that promises less', () => {
    const bare = { get: async () => undefined, put: async () => {} } as unknown as Journal;
    expect(() => withOrg(bare, 'acme')).toThrow(/withOrg was handed a store without `atomicClaim`, `compareAndSet`, `atomicBatch`, `exactCounters`, `storeClock`/);
  });

  it('run-lock: of two workers racing to take over an expired lock in the org view, ONLY ONE succeeds (CAS)', async () => {
    const shared = new InMemoryJournal();
    const acme = withOrg(shared, 'acme');
    const stale = await acquireRunLock(acme, 'r1', 'w-old', 10);
    expect(stale).not.toBeNull(); // stale 10 ms later, on the store's clock
    await new Promise((r) => setTimeout(r, 40));

    const [a, b] = await Promise.all([
      acquireRunLock(acme, 'r1', 'w-a', 60_000),
      acquireRunLock(acme, 'r1', 'w-b', 60_000),
    ]);
    const winners = [a, b].filter(Boolean);
    expect(winners).toHaveLength(1); // the takeover is one conditional update of the row read → ONE winner
    // The organization's lock is the organization's: the root scope holds no lock for the same id.
    expect(await acquireRunLock(shared, 'r1', 'root', 60_000)).not.toBeNull();
  });

  it('the organization\'s usage is the organization\'s own and isolated; the budget counter path (getOrgUsage) is O(1) in the org view', async () => {
    const shared = new InMemoryJournal();
    const acme = withOrg(shared, 'acme');
    const globex = withOrg(shared, 'globex');
    const counterOf = async (j: Journal) => {
      const s = await scopeOf(j, 'counterOf');
      const row = await s.store.metrics.readOrgUsage({ ...s.at });
      return row ? { runs: row.runs, tokens: row.totalTokens, costUsd: Number(row.costUsd) } : undefined;
    };

    // Two runs of acme end, with 100 tokens and $0.5 between them (each ending counts its own).
    await seedModelStep(acme, 'u1', modelRecord(60), { spend: { inputTokens: 30, outputTokens: 30, costUsd: '0.25' } });
    await seedModelStep(acme, 'u2', modelRecord(40), { spend: { inputTokens: 20, outputTokens: 20, costUsd: '0.25' } });
    expect(await counterOf(acme)).toEqual({ runs: 2, tokens: 100, costUsd: 0.5 });
    expect(await counterOf(globex)).toBeUndefined(); // isolation

    // budget.ts:getOrgUsage reads the organization's counter alone.
    const usage = await getOrgUsage(shared, 'acme', undefined, /* strictSuspendedCost */ false);
    expect(usage).toEqual({ runs: 2, tokens: 100, costUsd: 0.5 });
  });

  it('now() is delegated as-is (no prefix — time is global)', async () => {
    const inner = new InMemoryJournal();
    inner.now = async () => 42_000;
    const view = withOrg(inner, 'acme');
    expect(await view.now!()).toBe(42_000);
  });

  it("listStaleRuns is org-isolated: only its own org's stale runs, with the prefix STRIPPED", async () => {
    const shared = new InMemoryJournal();
    const acme = withOrg(shared, 'acme');
    const globex = withOrg(shared, 'globex');
    await runDurable({ runId: 'r-a', journal: acme, model: agentModel('a'), tools: makeTools({ charges: 0 }), prompt: 'x', stopWhen: stepCountIs(4) } as any);
    await runDurable({ runId: 'r-g', journal: globex, model: agentModel('g'), tools: makeTools({ charges: 0 }), prompt: 'x', stopWhen: stepCountIs(4) } as any);

    // The retention sweep is the stale-run lister now (the journal's own `listStaleRuns` lists only ghosts): a sweep
    // through acme's view with a horizon in the future finds every acme run stale, and only acme's — globex's does NOT leak.
    const swept = await sweepRuns(acme as any, { olderThanMs: 1, now: Date.now() + 60_000 });
    expect(swept.purged).toEqual(['r-a']); // only acme's, unprefixed
    expect((await (globex as any).listRuns()).map((r: any) => r.runId)).toEqual(['r-g']);
  });

  it('readRunStats works in the org view by prefixing runId', async () => {
    const shared = new InMemoryJournal();
    const acme = withOrg(shared, 'acme');
    await runDurable({ runId: 'r-a', journal: acme, model: agentModel('a'), tools: makeTools({ charges: 0 }), prompt: 'x', stopWhen: stepCountIs(4) } as any);

    const stats = await (acme as any).readRunStats('r-a');
    expect(stats.entries).toBeGreaterThan(0);
    expect(stats.bytes).toBeGreaterThan(0);
  });
});

// P0.3 (AUDIT-R2): InMemoryJournal.listRunsPaged (direct) + its withOrg bridge — the
// headline correctness property for an org-scoped paginated read: org A must NEVER see org B's runs
// through the paged path, exactly like the existing (unpaged) listRuns bridge above.
describe('P0.3: listRunsPaged (InMemoryJournal direct + withOrg bridge)', () => {
  it('InMemoryJournal.listRunsPaged: filters (status/agent) + offset-cursor pagination', async () => {
    const j = new InMemoryJournal();
    // The runs are the store's: lp-a (agent alpha) and lp-c (no agent) completed, lp-b (agent beta) waits on an approval.
    await seedModelStep(j, 'lp-a', modelRecord(2), { entityName: 'alpha' });
    await seedModelStep(j, 'lp-b', modelRecord(2), { entityName: 'beta', end: 'suspended' });
    await seedModelStep(j, 'lp-c', modelRecord(2)); // no agent

    const all = await j.listRunsPaged();
    expect(all.items.map((r) => r.runId).sort()).toEqual(['lp-a', 'lp-b', 'lp-c']);

    const suspended = await j.listRunsPaged({ status: 'suspended' });
    expect(suspended.items.map((r) => r.runId)).toEqual(['lp-b']);

    const alpha = await j.listRunsPaged({ agent: 'alpha' });
    expect(alpha.items.map((r) => r.runId)).toEqual(['lp-a']);

    const p1 = await j.listRunsPaged({ limit: 1 });
    expect(p1.items.length).toBe(1);
    expect(p1.nextCursor).toBeDefined();
    const p2 = await j.listRunsPaged({ limit: 1, cursor: p1.nextCursor });
    const p3 = await j.listRunsPaged({ limit: 1, cursor: p2.nextCursor });
    expect(p3.nextCursor).toBeUndefined();
    expect([...p1.items, ...p2.items, ...p3.items].map((r) => r.runId).sort()).toEqual(['lp-a', 'lp-b', 'lp-c']);
  });

  it('withOrg: listRunsPaged is bridged — org A cannot see org B\'s runs through the paged path', async () => {
    const shared = new InMemoryJournal();
    const acme = withOrg(shared, 'acme');
    const globex = withOrg(shared, 'globex');
    await runDurable({ runId: 'r-a1', journal: acme, model: agentModel('a1'), tools: makeTools({ charges: 0 }), prompt: 'x', stopWhen: stepCountIs(4) } as any);
    await runDurable({ runId: 'r-a2', journal: acme, model: agentModel('a2'), tools: makeTools({ charges: 0 }), prompt: 'x', stopWhen: stepCountIs(4) } as any);
    await runDurable({ runId: 'r-g1', journal: globex, model: agentModel('g1'), tools: makeTools({ charges: 0 }), prompt: 'x', stopWhen: stepCountIs(4) } as any);

    expect(typeof acme.listRunsPaged).toBe('function');
    const acmePage = await acme.listRunsPaged!();
    expect(acmePage.items.map((r) => r.runId).sort()).toEqual(['r-a1', 'r-a2']); // unprefixed, globex invisible
    for (const r of acmePage.items) expect(r.runId.startsWith('org:')).toBe(false); // prefix doesn't leak

    const globexPage = await globex.listRunsPaged!();
    expect(globexPage.items.map((r) => r.runId)).toEqual(['r-g1']);

    // pagination through the org walk still lands on exactly this org's runs (no cross-org leak/undercount).
    const p1 = await acme.listRunsPaged!({ limit: 1 });
    expect(p1.items.length).toBe(1);
    const seen = [...p1.items];
    let cursor = p1.nextCursor;
    // Bounded on purpose. `while (cursor)` reads as harmless until the day a cursor stops advancing —
    // and then the failure mode is a test suite that HANGS rather than one that goes red, which is
    // strictly worse to debug. The bound is a decade past the two rows this fixture holds, so it can
    // only fire on a genuine non-terminating cursor.
    for (let guard = 0; cursor; guard++) {
      expect(guard, 'pagination did not terminate — the cursor is not advancing').toBeLessThan(20);
      const page = await acme.listRunsPaged!({ limit: 1, cursor });
      seen.push(...page.items);
      cursor = page.nextCursor;
    }
    expect(seen.map((r) => r.runId).sort()).toEqual(['r-a1', 'r-a2']);
    // A repeat would otherwise hide inside the sort above.
    expect(new Set(seen.map((r) => r.runId)).size).toBe(seen.length);
  });

  // CHANGELOG: "The run list (`listRuns`, `listRunsPaged`) reads only the store": the view no longer forwards the inner
  // object's own `listRunsPaged`, so removing that member changes nothing — the view answers from the store.
  it('withOrg: the org view\'s listRunsPaged is the store\'s, whatever member the inner object carries', async () => {
    const inner = new InMemoryJournal();
    (inner as { listRunsPaged?: unknown }).listRunsPaged = undefined;
    const view = withOrg(inner, 'acme');
    await seedModelStep(view, 'lp-x', modelRecord(2));
    expect(typeof view.listRunsPaged).toBe('function');
    expect((await view.listRunsPaged!()).items.map((r) => r.runId)).toEqual(['lp-x']);
  });
});
