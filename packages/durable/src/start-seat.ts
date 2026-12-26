// WHO EXECUTES A RUN IS WRITTEN WITH ITS BIRTH. A detached start of an id nobody began does not know the run's owner: its
// launch does, and the launch's admission inserts the row. Recorded after the launch, the executor came late: the launched
// run was already working while its row named nobody, and a lock or an error at that moment left it so. The start opens a
// SEAT instead; the birth of that very run inside the launch, or its admission when another caller
// bore the row meanwhile, writes it in its own transaction.
import { AsyncLocalStorage } from 'node:async_hooks';
import type { Executor } from './store/admission/types.js';
import { inLaunch, type Launching } from './store/launching.js';
import { orgOfScope, type StoreScope } from './store-scope.js';

/** A run is its opened store, its organization and its id: the same id in another of either is another run. */
interface Seat extends Launching { readonly store: object; readonly orgId: string; readonly runId: string; readonly executor: Executor }
const SEAT = new AsyncLocalStorage<Seat>();

/** Runs `launch` with the seat open: until it returns, the birth or admission of the run in it records `executor`. */
export async function withStartSeat<T>(s: StoreScope, runId: string, executor: Executor, launch: () => Promise<T>): Promise<T> {
  const seat: Seat = { store: s.store, orgId: orgOfScope(s), runId, executor, holdId: executor.holdId, open: true };
  try { return await SEAT.run(seat, () => inLaunch(seat, launch)); } finally { seat.open = false; }
}

/** The executor to write with this run's birth or admission, when the caller is inside the start of it. */
export function seatedExecutor(s: StoreScope, runId: string): { executor: Executor } | undefined {
  const seat = SEAT.getStore();
  return seat?.open && seat.runId === runId && seat.store === s.store && seat.orgId === orgOfScope(s) ? { executor: seat.executor } : undefined;
}
