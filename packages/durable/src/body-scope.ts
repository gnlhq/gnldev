// WHOSE WORD "I DID NOTHING" IS.
//
// A body that throws `ToolDidNotRunError` (a tool) or `StepDidNotRunError` (a workflow step) is run again, or failed, without anybody
// being asked whether its effect happened. That word is about the body that says it. A body that has paid and then calls another
// tool, an agent or a workflow meets THEIR "I did nothing" as an error like any other, and letting it pass is no word about the
// payment: read off the error's name alone, it ran the payment again.
//
// So the error knows where it was made: its constructor keeps the body at work then (`MADE_IN`), and only that body's claim takes
// it for its own. An error made anywhere else (a module constant, one rebuilt from a run's record or by its name, one made where the
// async context was lost) says nothing of this attempt, whatever the body did, and is never taken for its word: the effect is in doubt
// and somebody is asked. Asking once too often is the safe side.
//
// @gnldev/workflow does not import this package: both reach the one context by its registered symbol, so a step inside a tool
// inside a step reads as it should, and so do two copies of either package.
import { AsyncLocalStorage } from 'node:async_hooks';

/** One attempt of one body the caller wrote: known by its identity alone. */
export type Body = object;

const BODIES_KEY = Symbol.for('@gnldev/durable.bodies');
const MADE_IN = Symbol.for('@gnldev/durable.madeIn');
/** Made when it is first asked for: loading this file changes nothing. */
const bodies = (): AsyncLocalStorage<Body> => ((globalThis as unknown as Record<symbol, AsyncLocalStorage<Body> | undefined>)[BODIES_KEY] ??= new AsyncLocalStorage<Body>());

/** Runs one attempt of a body. */
export const inBody = <T>(body: Body, work: () => T): T => bodies().run(body, work);
/** Runs a unit of the engine's own work (a run) that a body started: what is made in it, by its model or its processors too, is not that body's. */
export function outsideBody<T>(work: () => T): T {
  return bodies().run({}, work);
}
/** Whether the "I did nothing" that `body` threw is its own word. */
export function ownWord(error: unknown, body: Body): boolean {
  return (error as Record<symbol, unknown> | null | undefined)?.[MADE_IN] === body;
}
