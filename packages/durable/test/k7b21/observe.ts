// K-7b round 17, B117 + B118 — shared rig for the k7b21 cells (`k7b-dogrulama-10.md` findings 1 and 2; probes `.verify10/arr10.mts`,
// `inv10.mts`). An array whose `map` is user code (a subclass override, a Proxy lying on `map`, a Proxy lying on `has`) is
// NON-plain: the same content, JSON-round-tripped, must not warn on any door. And a `toJSON` that is a FUNCTION is read exactly as
// often as the base reads it (the k7b20 shapes all returned `undefined` from the getter, so that branch was never entered).
// Every trap and getter is counted so a cell can compare the counts with the K-7a base `eec73f07` (`base-observations.ts`).
import { createHash } from 'node:crypto';
import { argsHash, stableStringify } from '../../src/hash.js';
import { createGnl } from '../../src/registry.js';
import { askWorkflow, optsOf, presetOf, unique, type Kind } from '../k7b15/rig.js';
import type { Captured } from '../k7b2/warnings.js';

export interface Counts { map: number; has: number; get: number; ownKeys: number; gopd: number; toJSON: number }
export const zero = (): Counts => ({ map: 0, has: 0, get: 0, ownKeys: 0, gopd: 0, toJSON: 0 });

const spy = (c: Counts, lie: { get?: (t: any, k: PropertyKey) => unknown; has?: (t: any, k: PropertyKey) => boolean } = {}) => ({
  get(t: any, k: PropertyKey) { c.get++; if (k === 'map') c.map++; if (k === 'toJSON') c.toJSON++; const l = lie.get?.(t, k); return l !== undefined ? l : Reflect.get(t, k, t); },
  has(t: any, k: PropertyKey) { c.has++; return lie.has ? lie.has(t, k) : Reflect.has(t, k); },
  ownKeys(t: any) { c.ownKeys++; return Reflect.ownKeys(t); },
  getOwnPropertyDescriptor(t: any, k: PropertyKey) { c.gopd++; return Reflect.getOwnPropertyDescriptor(t, k); },
});

/** What the input holds (`[1, 2]` under `a`, or `{ b: 1 }` under `t`) and a value with the same shape but other content. */
export interface Shape { make: (c: Counts) => unknown; different: unknown }
export const SHAPES: Record<string, Shape> = {
  // ---- B117: an array whose `map` is user code ----
  arrMapOverride: { make: (c) => { class ArrMap extends Array<any> { map(): any { c.map++; return ['X']; } } return { a: ArrMap.from([1, 2]) }; }, different: { a: [1, 3] } },
  arrMapGetter: { make: (c) => { class ArrMapG extends Array<any> { get map(): any { c.map++; return Array.prototype.map; } } return { a: ArrMapG.from([1, 2]) }; }, different: { a: [1, 3] } },
  pxArrGetMap: { make: (c) => ({ a: new Proxy([1, 2], spy(c, { get: (_t, k) => (k === 'map' ? () => ['Y'] : undefined) })) }), different: { a: [1, 3] } },
  pxArrLyingHas: { make: (c) => ({ a: new Proxy([1, 2], spy(c, { has: (t, k) => (k === '0' ? false : Reflect.has(t, k)) })) }), different: { a: [1, 3] } },
  pxArrCountAll: { make: (c) => ({ a: new Proxy([1, 2], spy(c)) }), different: { a: [1, 3] } },
  // ---- B118: `toJSON` is a function behind a counting getter / trap ----
  toJSONFnGetter: { make: (c) => ({ t: Object.defineProperty({ b: 1 }, 'toJSON', { get() { c.toJSON++; return () => ({ b: 1 }); } }) }), different: { t: { b: 2 } } },
  proxyToJSONFn: { make: (c) => ({ t: new Proxy({ b: 1 }, spy(c, { get: (_t, k) => (k === 'toJSON' ? () => ({ b: 1 }) : undefined) })) }), different: { t: { b: 2 } } },
  // ---- control: a plain array / object, no hook ----
  control: { make: () => ({ a: [1, 2], t: { b: 1 } }), different: { a: [1, 3], t: { b: 1 } } },
};

const fmt = (e: unknown) => `ERR ${(e as any)?.name}: ${(e as any)?.message}`;
const short = (s: string) => createHash('sha256').update(s).digest('hex').slice(0, 16);

export function direct(name: string): Record<string, { result: string; calls: Counts }> {
  const out: Record<string, { result: string; calls: Counts }> = {};
  for (const [fn, f] of [['argsHash', argsHash], ['stableStringify', stableStringify]] as const) {
    const c = zero();
    let result: string;
    try { result = 'ok ' + short(String((f as (v: unknown) => string)(SHAPES[name]!.make(c)))); } catch (e) { result = fmt(e); }
    out[fn] = { result, calls: c };
  }
  return out;
}

/** The reads one `JSON.stringify` of a fresh copy makes: the JSON-form digest of a non-plain input costs at most this on top of the base. */
export const jsonReads = (name: string): Counts => { const c = zero(); try { JSON.stringify(SHAPES[name]!.make(c)); } catch { /* the reads are what counts */ } return c; };

export type Mode = 'json' | 'live' | 'differs';
export const MODES: Mode[] = ['json', 'live', 'differs'];
export interface GateObservation { start: string; resume: string; steps: number; warnings: number; startCalls: Counts; resumeCalls: Counts; second: unknown }

/** A workflow start with the shape, then a resume with: the same content through `JSON.parse(JSON.stringify(..))`, a fresh live copy, or other content. */
export async function gate(make: () => Promise<any>, door: Kind, mode: Mode, name: string, w: Captured): Promise<GateObservation> {
  const seen: unknown[] = [];
  const gnl = createGnl({ journal: await make(), ...presetOf(door), workflows: { wf: askWorkflow(seen) } as never } as never);
  const o = optsOf(door, unique());
  const c1 = zero(), c2 = zero();
  w.clear();
  const run = async (input: unknown, extra: object) => {
    try { const res: any = await gnl.runWorkflow('wf', input as never, { ...o, ...extra } as never); return res?.suspended ? 'suspended' : res?.canceled ? 'canceled' : 'completed'; } catch (e) { return fmt(e); }
  };
  const start = await run(SHAPES[name]!.make(c1), {});
  const second = mode === 'json' ? JSON.parse(JSON.stringify(SHAPES[name]!.make(c2))) : mode === 'live' ? SHAPES[name]!.make(c2) : SHAPES[name]!.different;
  const resume = await run(second, { resume: { ok: true } });
  return { start, resume, steps: seen.length, warnings: w.k7b().length, startCalls: c1, resumeCalls: c2, second };
}
