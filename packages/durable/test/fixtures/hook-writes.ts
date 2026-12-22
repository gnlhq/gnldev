// THE ONE IN-PLACE HOOK the crash fixtures use around a journal and its store.
//
// A fixture used to wrap the journal in a Proxy to count, pause or kill at its writes. A wrapper is not a made object:
// it has no store port (store/link.ts refuses it by name, StorePortMissingError), so every engine entry that reaches the
// store through the journal failed. And since S2.2/S2.3 much of what a run writes is the store's typed operations
// (a call-mode call's claim, side rows and ending, a model step's rows), which a journal wrapper never sees.
//
// `hookCalls` replaces the methods ON THE OBJECTS THEMSELVES — the journal's own methods and, when the journal has a
// store port, every operation of every store domain — so the port is kept and both kinds of call pass `around`:
//
//   around(call, next)   `next()` performs the call; return its value (or anything else, or throw / never settle).
//
// A call made from inside another hooked call (a store operation a journal method uses, a store calling itself) is not
// a separate call: it passes straight through. A method whose `around` returns `next()` unchanged keeps its sync/async
// form.
import { AsyncLocalStorage } from 'node:async_hooks';

export const JOURNAL_WRITERS: ReadonlySet<string> = new Set(['put', 'putIfAbsent', 'putIfMatch', 'claim', 'applyBatch', 'incrBy', 'delete', 'deletePrefix', 'beginRun']);
const STORE_READ = /^(read|list|count|find|is|has|peek|scan|get)[A-Z]|^(read|list|get|ping|close)$/;

export interface HookedCall {
  /** `journal` (a method of the journal) or `store` (an operation of a store domain). */
  readonly source: 'journal' | 'store';
  /** The method (`put`) or the store operation (`endCall`). */
  readonly op: string;
  /** The store domain (`toolCalls`); undefined for a journal method. */
  readonly domain?: string;
  /** `put` or `toolCalls.endCall`. */
  readonly name: string;
  readonly args: unknown[];
  /** A writing journal method (JOURNAL_WRITERS) or a store operation that is not a read. */
  readonly write: boolean;
  /** A journal write's keys (applyBatch: its claim and puts) or, for a store operation, `<runId>:<callId>` when it names them. */
  readonly keys: string[];
  /** A journal write's values, in the order of `keys`. */
  readonly values: unknown[];
  /** A store operation's input (its first argument). */
  readonly input?: Record<string, unknown>;
}
export type Around = (call: HookedCall, next: () => unknown) => unknown;

function journalCall(op: string, args: unknown[]): HookedCall {
  let keys: string[] = []; let values: unknown[] = [];
  if (op === 'applyBatch') {
    const b = (args[0] ?? {}) as { claim?: { key?: string; value?: unknown }; puts?: Array<{ key: string; value?: unknown }> };
    const parts = [...(b.claim?.key ? [{ key: b.claim.key, value: b.claim.value }] : []), ...(b.puts ?? [])];
    keys = parts.map((x) => x.key); values = parts.map((x) => x.value);
  } else if (typeof args[0] === 'string') {
    keys = [args[0]]; values = [op === 'putIfMatch' ? args[2] : args[1]];
  }
  return { source: 'journal', op, name: op, args, write: JOURNAL_WRITERS.has(op), keys, values };
}
function storeCall(domain: string, op: string, args: unknown[]): HookedCall {
  const input = (args[0] && typeof args[0] === 'object' ? args[0] : {}) as Record<string, unknown>;
  const id = [input.runId, input.callId].filter((x): x is string => typeof x === 'string').join(':');
  return { source: 'store', op, domain, name: `${domain}.${op}`, args, write: !STORE_READ.test(op), keys: id ? [id] : [], values: [], input };
}

function methodNames(obj: object): string[] {
  const names = new Set<string>();
  for (let o: object | null = obj; o && o !== Object.prototype; o = Object.getPrototypeOf(o)) {
    for (const n of Object.getOwnPropertyNames(o)) {
      if (n === 'constructor') continue;
      const d = Object.getOwnPropertyDescriptor(o, n);
      if (d && typeof d.value === 'function') names.add(n);
    }
  }
  return [...names];
}

const inside = new AsyncLocalStorage<boolean>();
function wrap(obj: any, op: string, make: (args: unknown[]) => HookedCall, around: Around): void {
  const orig = obj[op];
  if (typeof orig !== 'function') return;
  const hooked = function hooked(...args: unknown[]) {
    if (inside.getStore()) return orig.apply(obj, args);
    return inside.run(true, () => around(make(args), () => orig.apply(obj, args)));
  };
  try { obj[op] = hooked; } catch {
    // A read-only member (one the store fixed on the object, e.g. `processLiveness`): a writer may not be one.
    if (JOURNAL_WRITERS.has(op)) throw new Error(`hook-writes: the journal's '${op}' cannot be hooked in place`);
  }
}

/**
 * Hooks the journal's methods and (when `scopeOf` is given and the journal has a store port) every store domain's
 * operations in place. `scopeOf` is the durable source's `store-scope.js` export of the checkout under test; a checkout
 * with no store layer (0.18) passes none and only the journal is hooked. Returns the store it hooked, if any.
 */
export async function hookCalls(journal: object, around: Around, opts: { scopeOf?: (given: unknown, where: string) => Promise<{ store: unknown }> } = {}): Promise<unknown> {
  for (const op of methodNames(journal)) wrap(journal, op, (args) => journalCall(op, args), around);
  if (!opts.scopeOf) return undefined;
  const store = (await opts.scopeOf(journal, 'fixture-hook')).store as Record<string, unknown>;
  for (const domain of Object.keys(store)) {
    const ops = store[domain];
    if (ops === null || typeof ops !== 'object' || domain === 'keys') continue;
    for (const op of Object.keys(ops)) {
      if (typeof (ops as Record<string, unknown>)[op] === 'function') wrap(ops, op, (args) => storeCall(domain, op, args), around);
    }
  }
  return store;
}

/** A process that dies here, by its own exact pid; the promise never settles. */
export function dieNow(): Promise<never> {
  process.kill(process.pid, 'SIGKILL');
  return new Promise<never>(() => {});
}
