// WHO RUNS A FAILED RUN AGAIN. Its ending is still owed (`exec_status = 'ending'`) when an attempt enters the run: the execution
// that holds the record may do it itself (its launch, or its stream, retries), or another caller. The row cannot tell the two
// apart; the call can: an execution's launch and its stream run inside `executingAs`, until the stream has ended. The admission asks
// it (admission/sql.ts, mongo.ts): the holder's own attempt keeps the record, another caller's clears it. A retry made from the
// end hook or the notice is another caller's: the execution is over. So is one the launch hands to other code's context (a queue's
// worker, a shared pool): it is not known as the execution's own.
import { AsyncLocalStorage } from 'node:async_hooks';

export interface Executing {
  readonly holdId: string;
  /** Set by the admission: this execution ran its failed run again. */
  ranAgain: boolean;
  /** Its stream has ended: whatever still runs in its context is not its own attempt. */
  over: boolean;
}
const EXECUTING = new AsyncLocalStorage<Executing>();

export const executingAs = <T>(e: Executing, fn: () => T): T => EXECUTING.run(e, fn);

/** The execution the caller runs inside, when it is the one holding a record by `holdId`. */
export function executingHere(holdId: string | null): Executing | undefined {
  const e = EXECUTING.getStore();
  return e !== undefined && !e.over && e.holdId === holdId ? e : undefined;
}
