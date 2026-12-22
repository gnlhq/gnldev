// A test's journal of its own over a store, with some members replaced (PL135, the portless frames).
//
// Tests used to hand the engine `new Proxy(journal, { get… })` to hold a read, move a clock, count a call or
// drop a write. A Proxy (or a spread copy) is not an object the store made, so it carries no port and the
// engine refuses it (StorePortMissingError, PL75d; store/link.ts). `ownJournal` keeps the same behaviour on a
// STORE-MADE object instead: `toJournal(source)` is a fresh bridge with its source's port (store/views.ts
// `journalBridge`), and the replaced members are put on that instance. Other holders of the source (the
// test's own reads, another worker) still see the source unchanged, as they did beside the Proxy.
import { AsyncLocalStorage } from 'node:async_hooks';
import { toJournal, withRootScope } from '../src/index.js';
import type { Journal, JournalReader } from '../src/journal.js';
import { scopeOf } from '../src/store-scope.js';
import { birthOnWriteView } from '../src/store/views.js';

type Fn = (...args: any[]) => any;
export type OwnJournal = Journal & JournalReader & Record<string, unknown>;

/**
 * `toJournal(source)` with the members `over` answers put on the instance. `over` is handed the bridge's own
 * members (bound to the source) to call through. A member answered `undefined` is removed (a process that has
 * no liveness on the store, for one).
 */
export function ownJournal(source: object, over: (real: Record<string, Fn>) => Record<string, unknown>): OwnJournal {
  const j = toJournal(source as never) as unknown as OwnJournal;
  const real: Record<string, Fn> = {};
  for (const [k, v] of Object.entries(j)) if (typeof v === 'function') real[k] = v as Fn;
  // The birth (`beginRun`, not enumerable) as the Proxy's target answered it: the SOURCE's, whose own writes go
  // through the source, not through the members replaced here.
  const birth = (source as { beginRun?: unknown }).beginRun;
  if (typeof birth === 'function') real.beginRun = (birth as Fn).bind(source);
  for (const [k, v] of Object.entries(over(real))) {
    if (v === undefined) delete (j as Record<string, unknown>)[k];
    else (j as Record<string, unknown>)[k] = v;
  }
  return j;
}

/**
 * ANOTHER PROCESS's journal on the same store, in this test process: what a hand-made Proxy over the store's
 * journal was, for the tests that model a second worker (cut off, frozen, dying) beside this one.
 *
 * This process's claims are known by the store object they were written through (process-liveness.ts
 * `storeOf`: a held attempt is read live by every reader of THAT store here, liveness.ts `holdHere`). A Proxy
 * was another object, so its attempts were another process's; `toJournal(source)` is not (its source is the
 * same store object), so a worker built on it would be read as this process. The root scope's view
 * (`withRootScope`, store-made, the same port) is a store object of its own, so a journal over it is read as
 * another process: with no liveness of its own (`processLiveness` removed), its claims are judged by their age,
 * as the Proxy's were. It hides only organizations' rows; these tests' runs are the root's.
 *
 * ASSUMPTION (PL135 review finding 13; kararlar-ek.md test-infra note): `withRootScope(source)` resolves to a store
 * identity of its own (a different object for `storeOf`), so this process's liveness does not vouch for the claims
 * written through it. If the root-scope view ever resolved to the SAME store object, its claims would read as this
 * process's (held, alive) and the tests built on it would stop modelling another process. LIMIT: only the Journal
 * members `over` replaces are cut off, frozen or made to die; the store's own operations the engine reaches through
 * the port (admission, holds, the store's rows) still pass for the "dead" or "cut off" process.
 */
export function anotherProcess(source: object, over: (real: Record<string, Fn>) => Record<string, unknown> = () => ({})): OwnJournal {
  return ownJournal(withRootScope(source as never), (real) => ({ ...over(real), processLiveness: undefined }));
}

/**
 * Every member of `real` passed through `around(name, fn)`: the frame of a test whose Proxy intercepted EVERY
 * call (a process that dies, is cut off from the store, is held), for `ownJournal`'s `over`.
 */
export function aroundEach(real: Record<string, Fn>, around: (name: string, fn: Fn) => Fn): Record<string, Fn> {
  return Object.fromEntries(Object.entries(real).map(([k, fn]) => [k, around(k, fn)]));
}

type Gate = { p: Promise<void>; open: () => void };
const newGate = (): Gate => { let open!: () => void; const p = new Promise<void>((r) => { open = r; }); return { p, open }; };
type Cutting = { down?: Gate; after?: (operation: string, input: unknown[], answer: any) => boolean };
const worker = new AsyncLocalStorage<Cutting>();
const wrapped = new WeakSet<object>();

/**
 * ONE worker's view of the store, for the tests that cut a worker off (paused, partitioned) while another takes over.
 * `run(f)`: what `f` does is that worker's (its engine, its heartbeat, its timers; carried by AsyncLocalStorage).
 * `cut()`: from then on every store operation (`store.toolCalls.*`) that worker makes waits (none fails, none lands) until
 * `heal()`; other workers are unaffected. `cutAfter(pred)` cuts right after a matching operation returns
 * (`pred(operation, input, answer)`, once). The worker's `journal` has no liveness of its own on the store, so its claims
 * are judged by their age: `as: 'view'` (default) is a birth-on-write view of `journal` with `processLiveness` removed;
 * `as: 'process'` is `anotherProcess(journal)` (the root scope's view, a store identity of its own).
 * The wrap of `store.toolCalls` is made once per store and is inert for a call made outside any `run`.
 */
export async function partitioned(journal: Journal, opts: { as?: 'view' | 'process' } = {}) {
  const state: Cutting = {};
  const { store } = await scopeOf(journal, 'partitioned');
  const ops = store.toolCalls as unknown as Record<string, unknown>;
  if (!wrapped.has(ops)) {
    wrapped.add(ops);
    for (const name of Object.keys(ops)) {
      const real = ops[name];
      if (typeof real !== 'function') continue;
      ops[name] = async (...a: unknown[]) => {
        const me = worker.getStore();
        while (me?.down) await me.down.p;
        const r = await (real as (...x: unknown[]) => unknown).apply(ops, a);
        if (me?.after && me.after(name, a, r)) { me.after = undefined; me.down = newGate(); }
        return r;
      };
    }
  }
  const j = (opts.as === 'process'
    ? anotherProcess(journal)
    : birthOnWriteView(journal as any, (p) => (p === 'processLiveness' ? { value: undefined } : undefined))) as unknown as Journal;
  return {
    journal: j,
    run: <T>(f: () => Promise<T>): Promise<T> => worker.run(state, f),
    cut() { state.down = newGate(); },
    cutAfter(pred: (operation: string, input: unknown[], answer: any) => boolean) { state.after = pred; },
    heal() { const d = state.down; state.down = undefined; d?.open(); },
  };
}
