// The units processes hold in hand, as the store keeps them: its `run_holds` rows of kind `host` (one per process and
// unit). Tests read them here instead of the old `__hand__:` journal keys.
// (Imported from the built package, the one module instance the test's `@gnldev/durable` imports share.)
import { scopeOf } from '../../../durable/dist/store-scope.js';

/** The run ids of every host row on the store `journal` belongs to, whichever process or organization holds it. */
export async function hostRowRuns(journal: unknown): Promise<string[]> {
  const s = await scopeOf(journal, 'hostRowRuns');
  return (await s.store.admission.listHostHolds({ via: s.at.via })).map((r) => r.runId);
}
