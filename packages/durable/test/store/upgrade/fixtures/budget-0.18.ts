// FROZEN COPY of `readBudget` (packages/durable/src/budget.ts) as it was before B2 moved the budget settings onto the store
// (commit 03a75f56): the 0.18 reader of the `__budget__:<org>` / `__budget__:default` journal documents that the upgrade test
// compares the upgraded store's answers with (the live `readBudget` now reads the store). Not for use outside this test.
export interface BudgetLimit018 { usdLimit?: number; tokenLimit?: number }
interface JournalGet { get?: <T = unknown>(key: string) => Promise<T | undefined> }

const BUDGET_PRE = '__budget__:';

export async function readBudget018(journal: JournalGet, orgId?: string): Promise<BudgetLimit018 | undefined> {
  if (typeof journal.get !== 'function') return undefined;
  const own = orgId ? await journal.get<BudgetLimit018>(BUDGET_PRE + orgId) : undefined;
  if (own && (own.usdLimit != null || own.tokenLimit != null)) return own;
  const def = await journal.get<BudgetLimit018>(BUDGET_PRE + 'default');
  return def && (def.usdLimit != null || def.tokenLimit != null) ? def : undefined;
}
