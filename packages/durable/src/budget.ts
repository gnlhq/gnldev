// Data-driven budget/quota: limits live in the store (editable from Studio, the policy.ts pattern),
// hosts (@gnldev/server) read them LIVE via checkBudget on the write path and return 402 on overrun → a
// limit change does not require a deploy. Usage is computed post-hoc/exactly from journaled usage (cost.ts).
import type { Journal, JournalReader, RunSummary } from './journal.js';
import { claim, listRunsArray, asReaderJournal, operatorJournal, type OperatorJournal } from './journal.js';
import { OPEN_RUN_STATUSES } from './run-cursor.js';
import { getRunCost, type RunCost } from './cost.js';
import { effectivePricingTable, type ModelPricing } from './pricing.js';
import { orgScopeOf, rootScopeParentOf, withOrg } from './organization.js';
import { scopeOf, type StoreScope } from './store-scope.js';
import { StoreViewRefusedError } from './store/errors.js';
import { refuseUnknownNames } from '@gnldev/options';
import { ASSERT_BUDGET_NAMES, BUDGET_LIMIT_NAMES } from './option-names.js';

/**
 * THE ORGANIZATION'S USAGE COUNTER: the store's `org_usage` row (B5-S2), written by every run's ending in its own
 * transaction (the ending's counts, once per run). `undefined` when the organization has none yet.
 */
async function readUsageCounter(view: Partial<Journal>): Promise<OrganizationUsage | undefined> {
  const s = await scopeOf(view, 'getOrgUsage');
  // The raw root journal's usage is every organization's with the root's, as its run list is (today's root journal
  // listed and priced the organizations' runs too); the root scope (`withRootScope`) and an organization read their own.
  const raw = s.at.orgId === '' && orgScopeOf(view) === undefined && rootScopeParentOf(view) === undefined;
  const row = await s.store.metrics.readOrgUsage(raw ? { via: s.at.via, across: true } : { ...s.at });
  if (!row) return undefined;
  return { runs: row.runs, tokens: row.totalTokens, costUsd: Number(row.costUsd) };
}

export interface BudgetLimit {
  usdLimit?: number;
  tokenLimit?: number;
}

export interface OrganizationUsage {
  runs: number;
  tokens: number;
  costUsd: number;
}

export interface BudgetCheck {
  /** Limit is defined and usage exceeds it → true (host should return 402). */
  exceeded: boolean;
  usage: OrganizationUsage;
  /** Effective limit (journal > fallback); if there's no limit at all, undefined → exceeded is always false. */
  limit?: BudgetLimit;
}

/**
 * Usage cost cache (optional, SAFETY NET): a completed run's cost doesn't change (journal is
 * append-only), so it's memoized under the `<orgId>:<runId>` key. It is used ONLY on the full-scan path
 * (the organization has no `org_usage` row yet) — never while the row exists. Open runs are ALWAYS
 * recomputed (not yet final).
 */
export type UsageCostCache = Map<string, RunCost>;

/**
 * 1.1 safety net: `UsageCostCache` can also be used as an unbounded `Map` (backward compatible), but
 * hosts that want a simple LRU cap so it doesn't grow unbounded in multi-organization/multi-run setups
 * can prefer this instead — the oldest (first-added) entry is evicted once the limit is full.
 */
export class BoundedUsageCostCache extends Map<string, RunCost> {
  constructor(private readonly maxEntries = 5000) {
    super();
  }
  override set(key: string, value: RunCost): this {
    if (!this.has(key) && this.size >= this.maxEntries) {
      const oldest = this.keys().next().value;
      if (oldest !== undefined) this.delete(oldest);
    }
    return super.set(key, value);
  }
}

/** `createBoundedUsageCache(1000)` → a bounded `UsageCostCache` (see `BoundedUsageCostCache`). */
export function createBoundedUsageCache(maxEntries = 5000): UsageCostCache {
  return new BoundedUsageCostCache(maxEntries);
}

type RunLike = Pick<RunSummary, 'runId' | 'status'>;

/**
 * `listRuns()` may return the old contract (an array) OR a paginated one (`{items, nextCursor}`); if
 * paginated, it walks ALL pages (PHASE 1.1 finding: "don't count only the first page on a paginated
 * reader" — `@gnldev/server` already bridges this on its own side via `toJournal`, but `getOrgUsage`
 * should be correct on its own even if the host doesn't provide that — e.g. an embedding that hands
 * back `storage.runs` directly).
 */
async function listAllRuns(view: Pick<JournalReader, 'listRuns'>): Promise<RunLike[]> {
  return (await listRunsArray(view as { listRuns: (q?: unknown) => Promise<unknown> })) as unknown as RunLike[];
}

/**
 * The strict total's two inputs WITHOUT listing every run: the runs that are not 'completed' (the only
 * ones whose cost is not in the counter yet), and how many runs there are. `undefined` when the view
 * cannot answer both that way — a journal without `listRunsPaged` or `countRuns` — and the caller lists
 * every run as before.
 *
 * Why this is the same answer: the old loop skipped 'completed' runs and priced the rest in listing
 * order; `listRunsPaged({ statuses })` hands out exactly the rest, in the same creation order (so the
 * floating-point sums add in the same order), and `countRuns` counts the rows `listRuns` returns.
 * `runs` stays a count, NOT `counter.runs + open runs`: the counter misses runs that completed without
 * recording usage (a crash after the claim, an older process) and keeps runs that were purged since
 * — measured on the 1M store: counter 6, runs 100 008 for acme. Each row is still checked here, so a
 * journal that ignores the `statuses` filter stays exact, and only slower.
 *
 * 1M-run store, before: 17 s (acme) / 18 s (root), one unbounded listing reading every run and its
 * `:input`, two parallel sequential scans and 3.7 GB of temp files. After: the open runs from the
 * `gnl_runs_open` index plus one index COUNT.
 */
async function openRunsAndCount(source: Partial<JournalReader>): Promise<{ open: RunLike[]; total: number } | undefined> {
  if (typeof source.countRuns !== 'function') return undefined;
  // A store's own `runs` port pages through `listRuns(q)` and has no `listRunsPaged` by that name: the
  // README hands it over as the journal, and `asReaderJournal` names it.
  const view = asReaderJournal(source);
  if (typeof view.listRunsPaged !== 'function') return undefined;
  const open: RunLike[] = [];
  let cursor: string | undefined;
  do {
    const page = await view.listRunsPaged({ statuses: OPEN_RUN_STATUSES, limit: 200, ...(cursor ? { cursor } : {}) });
    for (const r of page.items) if (r.status !== 'completed') open.push(r);
    cursor = page.nextCursor;
  } while (cursor);
  return { open, total: await view.countRuns!() };
}

/**
 * Total usage for an organization (or the orgless root scope).
 * Reads the store's `org_usage` row FIRST: every run's ending adds what the run spent, once per run, in the
 * ending's own transaction. A deletion subtracts nothing (design B21): what was spent stays spent. The live
 * spend of the runs not yet ended (running, suspended) is priced separately (only for them) and added.
 * With no row yet (an organization no ending has reached), it prices every run by a full scan and writes nothing.
 *
 * `strictSuspendedCost`:
 * `true` (DEFAULT): when the row exists, the open runs are listed (the `gnl_runs_open` index) and their live
 *     cost is added to the total.
 * `false`: when the row exists, the listing is SKIPPED ENTIRELY — the returned usage is ONLY what the endings
 *     counted; the spend of runs not yet ended is NOT included (a documented approximation — their endings add
 *     it, delayed but exact).
 */
export async function getOrgUsage(
  reader: JournalReader & Partial<Journal>,
  orgId?: string,
  costCache?: UsageCostCache,
  strictSuspendedCost = true,
): Promise<OrganizationUsage> {
  const view = (orgId ? withOrg(reader as unknown as Journal, orgId) : reader) as unknown as JournalReader & Partial<Journal>;
  if (typeof view.listRuns !== 'function') return { runs: 0, tokens: 0, costUsd: 0 };

  /**
   * The price table, resolved AT MOST ONCE per call and shared by every run in the scan.
   *
   * Without `opts.pricing`, getRunCost resolves the table itself — a `__pricing__` point-read per
   * call. In a loop over runs that is the same document fetched once per run, and it dominates:
   * measured on a full scan, 200 runs did 401 gets of which 200 were `__pricing__` — 49.9% of all
   * reads, for a value that cannot change between two iterations of the same loop. Cheap on local
   * SQLite (~142-383 µs each); on Postgres it is 200 extra round trips.
   *
   * Lazy, so the counter fast path above — which returns before any loop — still costs nothing. Read
   * once rather than per run is also the more consistent answer: one scan should price against one
   * table, not against whatever the document happened to be at each step.
   */
  let cachedPricing: Record<string, ModelPricing> | undefined;
  const pricing = async (): Promise<Record<string, ModelPricing>> =>
    (cachedPricing ??= await effectivePricingTable(view as never));

  const counted = await readUsageCounter(view);
  if (counted) {
    if (!strictSuspendedCost) {
      // Fast path: the endings' count ALONE → listAllRuns is NEVER entered (O(1)).
      // The live cost of runs not yet ended is IGNORED this round (their endings add it).
      return { runs: counted.runs, tokens: counted.tokens, costUsd: counted.costUsd };
    }
    const read = await openRunsAndCount(view);
    const runs = read ? read.open : await listAllRuns(view);
    let extraTokens = 0;
    let extraCostUsd = 0;
    for (const r of runs) {
      // Every ENDED run is in the counter (its ending counted it); an open one (running, suspended) is priced live.
      if (r.status !== 'running' && r.status !== 'suspended') continue;
      const rc = await getRunCost(view, r.runId, { pricing: await pricing() }); // suspended: always live (not final)
      extraTokens += rc.totalTokens;
      extraCostUsd += rc.costUsd;
    }
    return { runs: read ? read.total : runs.length, tokens: counted.tokens + extraTokens, costUsd: counted.costUsd + extraCostUsd };
  }

  // No `org_usage` row yet → full-scan fallback; nothing is written (the row is the endings' alone).
  const runs = await listAllRuns(view);
  let tokens = 0;
  let costUsd = 0;
  for (const r of runs) {
    const cacheKey = `${orgId ?? ''}:${r.runId}`;
    const completed = r.status === 'completed';
    let rc = completed ? costCache?.get(cacheKey) : undefined;
    if (!rc) {
      rc = await getRunCost(view, r.runId, { pricing: await pricing() });
      if (completed) costCache?.set(cacheKey, rc); // only final runs are cached
    }
    tokens += rc.totalTokens;
    costUsd += rc.costUsd;
  }
  return { runs: runs.length, tokens, costUsd };
}

/**
 * Read the budget limit from the store behind the journal (from the ROOT journal — the budget is managed by the
 * operator, it cannot be written/read from within the organization view, which answers `undefined`): the
 * organization's own limits (`org_settings`) first, the platform default (`store_facts` `budget_default`) if absent.
 * A journal with no port is refused (StorePortMissingError).
 */
export async function readBudget(journal: Partial<Journal>, orgId?: string): Promise<BudgetLimit | undefined> {
  const s = await scopeOf(journal, 'readBudget');
  if (!isRootScope(s)) return undefined;
  return s.store.owners.readBudget({ via: s.at.via, ...(orgId ? { orgId } : {}) });
}

/**
 * The organization's OWN limits, without the default: `undefined` when it has none (or from an organization view).
 * @internal — plumbing for Studio's organization list ("inherited" flag), not a host API.
 */
export async function readOwnBudget(journal: Partial<Journal>, orgId: string): Promise<BudgetLimit | undefined> {
  const s = await scopeOf(journal, 'readOwnBudget');
  if (!isRootScope(s)) return undefined;
  return s.store.owners.readOwnBudget({ via: s.at.via, orgId });
}

/**
 * Sets (or, with no limit given, clears) an organization's budget, or the platform default's with `orgId` `'default'`;
 * returns the limits as stored (what is enforced; `null`: none). Written through the ROOT journal only: an
 * organization view is refused, as it never reached the budget.
 * @internal — Studio's `PUT /organizations/:id/budget`, not a host API.
 */
export async function writeBudget(
  journal: Partial<Journal>, orgId: string, limits: { usdLimit?: number | null; tokenLimit?: number | null },
): Promise<BudgetLimit | null> {
  const s = await scopeOf(journal, 'writeBudget');
  if (!isRootScope(s)) throw new StoreViewRefusedError('writeBudget', 'an organization view', 'the budget is managed by the operator, through the root journal.');
  return s.store.owners.setBudget({ via: s.at.via, orgId, usdLimit: limits.usdLimit, tokenLimit: limits.tokenLimit });
}

/**
 * The organization purge's last step for the budget: clears the organization's own limits (1 when it had any, else 0:
 * what the purge counts as deleted). @internal — `executePlan`'s `org-records` step.
 */
export async function clearOrganizationBudget(journal: Partial<Journal>, orgId: string): Promise<number> {
  const had = await readOwnBudget(journal, orgId);
  if (!had) return 0;
  await writeBudget(journal, orgId, {});
  return 1;
}

/** An unbound port is the root scope: its `at` names organization `''`; an organization view's names none. */
const isRootScope = (s: StoreScope): s is StoreScope & { at: { via: unknown; orgId: string } } => s.at.orgId !== undefined;

/** Plain overrun check. */
export function isBudgetExceeded(usage: OrganizationUsage, limit?: BudgetLimit): boolean {
  refuseUnknownNames('isBudgetExceeded', limit, BUDGET_LIMIT_NAMES);
  if (!limit) return false;
  return (limit.usdLimit != null && usage.costUsd > limit.usdLimit)
    || (limit.tokenLimit != null && usage.tokens > limit.tokenLimit);
}

/**
 * Write-path budget gate: effective limit = the store's budget settings (`readBudget`) > `fallback` (host config).
 * If there's no limit, usage is NOT COMPUTED (a zero-cost early exit) → a budget-less setup isn't slowed down.
 *
 * (concurrent/in-flight bypass): `org_usage` accrues ONLY at a run's ending, so gating against it alone
 * lets N concurrent runs each pass the check (counted total = $0) and collectively blow past the cap
 * before any ends. The gate must see the LIVE cost of the runs not yet ended — so `strictSuspendedCost`
 * here DEFAULTS to `true`: the row is topped up with the live cost of every open run (via
 * `getOrgUsage`'s listing). This is the ONLY-STRICTER / fail-safe direction for a budget (it can reject
 * earlier, never later).
 *
 * PERF TRADE-OFF (was the reason for the old `false` default): this scans runs on the write path —
 * in an org with a large run history that is O(N) per run start (the previous fast path was O(1) off
 * the counter). A host that has measured this and knowingly accepts the concurrent-overrun window can
 * opt back into the O(1) fast path with `strictSuspendedCost: false` (e.g.
 * `assertBudget(reader, { ..., strictSuspendedCost: false })`); it then enforces ONLY against the
 * total of COMPLETED runs and the live cost of suspended runs is excluded until they finish.
 */
export async function checkBudget(
  reader: JournalReader & Partial<Journal>,
  orgId?: string,
  fallback?: BudgetLimit,
  costCache?: UsageCostCache,
  strictSuspendedCost = true,
): Promise<BudgetCheck> {
  refuseUnknownNames('checkBudget', fallback, BUDGET_LIMIT_NAMES);
  const limit = (await readBudget(reader, orgId)) ?? fallback;
  if (!limit || (limit.usdLimit == null && limit.tokenLimit == null)) {
    return { exceeded: false, usage: { runs: 0, tokens: 0, costUsd: 0 } };
  }
  // C5: a budget IS configured — if it can't be enforced (no `listRuns`), say so loudly (once) instead of
  // silently returning `exceeded: false` off zero usage.
  if (!budgetsEnforceable(reader)) warnBudgetUnenforceable(reader);
  const usage = await getOrgUsage(reader, orgId, costCache, strictSuspendedCost);
  return { exceeded: isBudgetExceeded(usage, limit), usage, limit };
}

/** Can the budget be enforced? If the journal can't list runs, usage can't be computed → limits fail open. */
export function budgetsEnforceable(reader: Partial<JournalReader>): boolean {
  return typeof reader.listRuns === 'function';
}

// (budget fails OPEN when `listRuns` is missing): `getOrgUsage` returns zero usage on a reader
// without `listRuns`, so `isBudgetExceeded` is always false — a configured budget silently never fires.
// Mirror C4's loud one-time warn (WeakSet like journal.ts's claimFallbackWarned): a fail-open this
// consequential must be SAID once, not discovered when the bill arrives. Warn only — no throw, no behavior change.
const budgetFailOpenWarned = new WeakSet<object>();
function warnBudgetUnenforceable(reader: object): void {
  if (budgetFailOpenWarned.has(reader)) return;
  budgetFailOpenWarned.add(reader);
  console.warn(
    '@gnldev/durable: a budget/quota limit is configured but this journal does not implement `listRuns` — ' +
      'usage CANNOT be computed, so the budget is SILENTLY NOT ENFORCED (never exceeded). Use a journal that ' +
      'implements `listRuns` (all first-party adapters do), or remove the budget to avoid a false sense of a cap.',
  );
}

/** Thrown when the budget/quota is exceeded → HTTP hosts turn it into 402, other paths
 *  (queue/scheduler/a2a) convert it into their own error flow. `check` carries the usage+limit at the time of overrun. */
export class BudgetExceededError extends Error {
  constructor(readonly check: BudgetCheck) {
    super('budget/quota exceeded — execution rejected');
    this.name = 'BudgetExceededError';
  }
}

/**
 * Shareable enforcement primitive: called BEFORE a run starts; throws BudgetExceededError on overrun,
 * otherwise returns a BudgetCheck. @gnldev/server's write path uses it in HTTP; **non-HTTP paths
 * (@gnldev/queue worker, @gnldev/scheduler cron, @gnldev/a2a, direct runDurable/createGnl embedders) do NOT
 * AUTOMATICALLY ENFORCE the quota** — if quota enforcement is needed, they must call this function
 * themselves before the run (example: `await assertBudget(reader, { orgId, fallback })` inside the
 * worker handler). If there's no limit it exits at zero cost.
 * By default (audit C2) the live cost of suspended/in-flight runs IS included in the budget (via a
 * scan) so concurrent runs can't collectively overrun the cap; pass `strictSuspendedCost: false` to
 * opt back into the O(1) counter-only fast path (completed cost only) — see `checkBudget`.
 */
export async function assertBudget(
  reader: JournalReader & Partial<Journal>,
  opts: { orgId?: string; fallback?: BudgetLimit; costCache?: UsageCostCache; strictSuspendedCost?: boolean } = {},
): Promise<BudgetCheck> {
  refuseUnknownNames('assertBudget', opts, ASSERT_BUDGET_NAMES);
  refuseUnknownNames('assertBudget: fallback', opts.fallback, BUDGET_LIMIT_NAMES);
  const check = await checkBudget(reader, opts.orgId, opts.fallback, opts.costCache, opts.strictSuspendedCost);
  if (check.exceeded) throw new BudgetExceededError(check);
  return check;
}
