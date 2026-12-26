// A LAUNCH IS NOT YET THE EXECUTION. A detached start names its executor on the run's row at the birth (start-seat.ts), while
// its launch is still on its way; the execution begins when the launch has returned. An ending the launch itself records
// before that (it awaited the engine, and may retry, throw, or hand on a stream of its own) is the run's outcome, but not
// the execution's end: the row stays `running`, or another process would close what has not begun. Known by the hold, which
// is this start's alone, so another store, organization or run is never meant.
import { AsyncLocalStorage } from 'node:async_hooks';

export interface Launching { readonly holdId: string; open: boolean }
const LAUNCHING = new AsyncLocalStorage<Launching>();

export const inLaunch = <T>(l: Launching, fn: () => T): T => LAUNCHING.run(l, fn);

/** The hold of the start whose launch the caller runs inside, `''` outside one (no hold has that id). */
export function launchingHold(): string {
  const l = LAUNCHING.getStore();
  return l?.open ? l.holdId : '';
}
