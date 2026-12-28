// WHICH ERROR A RUN FAILED WITH, FOR THE CALL THAT DROVE IT.
//
// A run's failure is handed to its caller as the error the run's own code threw: the caller's object, not the engine's. A door answers
// it as the run's failure (500 `run_failed`), and the same error thrown before any run began as a bad request (400), so it has to be
// told which it is. Written on the error, the answer outlived the call: one object thrown twice (a module constant, an abort's
// reason) carried the first run's class to another run's door. So the engine says it to THE CALL: whoever answers for a run's
// error runs the work inside `hearRunFailures`, and `endAnswerOf`, asked there, knows the errors runs failed with during that call.
//
// (An error the engine itself made, from a run's record, is that run's for good: it carries the mark, errors.ts `asRunFailure`.)
import { AsyncLocalStorage } from 'node:async_hooks';

interface Heard { readonly of: Set<unknown>; readonly outer: Heard | undefined }
const HEARD_KEY = Symbol.for('@gnldev/durable.runFailures');
/** Made when it is first asked for: loading this file changes nothing. */
const heard = (): AsyncLocalStorage<Heard> => ((globalThis as unknown as Record<symbol, AsyncLocalStorage<Heard> | undefined>)[HEARD_KEY] ??= new AsyncLocalStorage<Heard>());

/** A run failed with `err`, thrown by its own work: said to every call that listens. Returns it. @internal */
export function runFailedWith<E>(err: E): E {
  for (let h = heard().getStore(); h; h = h.outer) h.of.add(err);
  return err;
}

/**
 * Runs `work`, one call that starts or continues runs, and hears which errors the runs it drove failed with. Inside it `endAnswerOf`
 * answers them as what they are; `failed` says it of one error, also after `work` has ended. The doors of the gnl packages (REST,
 * Studio, chat, AG-UI, A2A, the queue worker) do it for each request or job; do it in a route of your own that calls `endAnswerOf`.
 */
export function hearRunFailures<T>(work: (failed: (err: unknown) => boolean) => T): T {
  const here: Heard = { of: new Set(), outer: heard().getStore() };
  return heard().run(here, () => work((err) => here.of.has(err)));
}
