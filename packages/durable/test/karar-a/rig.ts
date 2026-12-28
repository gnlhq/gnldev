// What the karar-a tests share: a store of the cell, its journal, and the events a test orders its calls with (no sleeps).
import { toJournal, type Storage } from '../../src/index.js';
import { scopeOf } from '../../src/store-scope.js';
import type { Store } from '../../src/store/port.js';

export const latch = () => { let open!: () => void; const opened = new Promise<void>((r) => { open = r; }); return { opened, open }; };
/** A promise and the function that settles it: "the body is inside". */
export const signal = () => { let fire!: () => void; const fired = new Promise<void>((r) => { fire = r; }); return { fired, fire }; };
/** Lets pending store work of other calls go on: a few turns of the event loop, then the store's own round trip comes back. */
export const turns = async (n = 12) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };
export const caught = (p: Promise<unknown>) => p.then((v) => ({ answered: v }), (e: unknown) => e);

export async function rigOf(make: () => Promise<Storage>) {
  const storage = await make();
  const journal = toJournal(storage.runs as never) as never;
  const scope = await scopeOf(journal, 'karar-a');
  const store = scope.store as unknown as Store;
  const at = scope.at as { orgId?: string };
  const key = (runId: string, stepKey: string) => ({ ...at, runId, stepKey }) as never;
  return {
    storage, journal, store, at,
    row: (runId: string, stepKey: string) => (store.workflow as any).readStep(key(runId, stepKey)) as Promise<any>,
  };
}
export type KRig = Awaited<ReturnType<typeof rigOf>>;
