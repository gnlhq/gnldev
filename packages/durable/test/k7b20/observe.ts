// K-7b round 16, B113 — shared rig for the k7b20 cells: the inputs the ninth verification found (`k7b-dogrulama-9.md`, probes
// `.verify9/hash9.mts`, `shapes9.mts`, `resume9.mts`) and a function that observes what a digest / a workflow start / a resume
// does with each: the result, or the error name AND message, and how many times each user-code hook ran.
import { createHash } from 'node:crypto';
import { argsHash, stableStringify } from '../../src/hash.js';
import { createGnl } from '../../src/registry.js';
import { askWorkflow, optsOf, presetOf, unique, type Kind } from '../k7b15/rig.js';
import type { Captured } from '../k7b2/warnings.js';

export interface Counts { tag: number; toJSON: number; get: number }
export const zero = (): Counts => ({ tag: 0, toJSON: 0, get: 0 });

/** Every input is built fresh, with its own counters, so a call's hook runs are exactly what that call did. */
export const SHAPES: Record<string, (c: Counts) => unknown> = {
  // ---- the five the verifier found refused on the tip and digested on the base ----
  tagThrows: (c) => ({ a: 1, t: { b: 1, get [Symbol.toStringTag]() { c.tag++; throw new Error('tag-getter'); } } }),
  dateToJSONGetterThrows: (c) => ({ d: Object.defineProperty(new Date(0), 'toJSON', { get() { c.toJSON++; throw new Error('date-tojson-getter'); } }) }),
  mapToJSONGetterThrows: (c) => ({ m: Object.defineProperty(new Map([['a', 1]]), 'toJSON', { get() { c.toJSON++; throw new Error('map-tojson-getter'); } }) }),
  proxyThrowTag: (c) => ({ p: new Proxy({ a: 1 }, { get(t, k) { if (k === Symbol.toStringTag) { c.tag++; throw new Error('proxy-tag'); } return (t as any)[k]; } }) }),
  revoked: () => { const r = Proxy.revocable({ a: 1 }, {}); r.revoke(); return { p: r.proxy }; },
  // ---- counts: a getter that does not throw must be read exactly as often as the base reads it ----
  toJSONGetterCount: (c) => ({ t: Object.defineProperty({ b: 1 }, 'toJSON', { get() { c.toJSON++; return undefined; } }) }),
  tagGetterCount: (c) => ({ t: { b: 1, get [Symbol.toStringTag]() { c.tag++; return 'X'; } } }),
  dateTagGetterCount: (c) => ({ d: Object.defineProperty(new Date(0), Symbol.toStringTag, { get() { c.tag++; return 'D'; } }) }),
  dateToJSONGetterCount: (c) => ({ d: Object.defineProperty(new Date(0), 'toJSON', { get() { c.toJSON++; return undefined; } }) }),
  // ---- neighbours that the base refuses or digests and the tip must treat alike ----
  tagThrowsTop: (c) => ({ a: 1, get [Symbol.toStringTag]() { c.tag++; throw new Error('tag-getter'); } }),
  tagString: (c) => ({ a: 1, get [Symbol.toStringTag]() { c.tag++; return 'String'; } }),
  toJSONGetterThrows: (c) => ({ a: 1, t: Object.defineProperty({ b: 1 }, 'toJSON', { get() { c.toJSON++; throw new Error('tojson-getter'); } }) }),
  valGetterThrows: (c) => ({ a: 1, get g() { c.get++; throw new Error('val-getter'); } }),
  proxyThrowToJSON: (c) => ({ p: new Proxy({ a: 1 }, { get(t, k) { if (k === 'toJSON') { c.toJSON++; throw new Error('proxy-tojson'); } return (t as any)[k]; } }) }),
  proxyCountAll: (c) => ({ p: new Proxy({ a: 1 }, { get(t, k) { if (k === Symbol.toStringTag) c.tag++; else if (k === 'toJSON') c.toJSON++; return (t as any)[k]; } }) }),
  proxyDateCountAll: (c) => ({ p: new Proxy(new Date(0), { get(t, k) { if (k === Symbol.toStringTag) c.tag++; else if (k === 'toJSON') c.toJSON++; const v = (t as any)[k]; return typeof v === 'function' ? v.bind(t) : v; } }) }),
  // a trap the base calls only for the keys it walks: the flag must not call it for a key of its own (`__proto__`)
  proxyCountGopd: (c) => ({ p: new Proxy({ a: 1 }, { getOwnPropertyDescriptor(t, k) { c.get++; return Reflect.getOwnPropertyDescriptor(t, k); } }) }),
  // ---- controls ----
  plain: () => ({ a: 1, b: [1, 2, { c: 'x' }] }),
  date: () => ({ at: new Date(0) }),
};

const fmt = (e: unknown) => `ERR ${(e as any)?.name}: ${(e as any)?.message}`;
const short = (s: string) => createHash('sha256').update(s).digest('hex').slice(0, 16);

/** `argsHash` / `stableStringify` called directly: the digest every door, tool key, MCP key and cache goes through. */
export function direct(name: string): Record<string, { result: string; calls: Counts }> {
  const out: Record<string, { result: string; calls: Counts }> = {};
  for (const [fn, f] of [['argsHash', argsHash], ['stableStringify', stableStringify]] as const) {
    const c = zero();
    let result: string;
    try { result = 'ok ' + short(String((f as (v: unknown) => string)(SHAPES[name]!(c)))); } catch (e) { result = fmt(e); }
    out[fn] = { result, calls: c };
  }
  return out;
}

export type Combo = 'x/x' | 'x/plain' | 'plain/x' | 'none/x';
export const COMBOS: Combo[] = ['x/x', 'x/plain', 'plain/x', 'none/x'];

export interface GateObservation { start: string; startCalls: Counts; resume: string; resumeCalls: Counts; steps: number; warnings: number }

/** A workflow start and then a resume on one door: the input comes from `SHAPES[name]`, on the side(s) the combo names. */
export async function gate(make: () => Promise<any>, door: Kind, combo: Combo, name: string, w: Captured): Promise<GateObservation> {
  const seen: unknown[] = [];
  const gnl = createGnl({ journal: await make(), ...presetOf(door), workflows: { wf: askWorkflow(seen) } as never } as never);
  const o = optsOf(door, unique());
  const [s, r] = combo.split('/') as [string, string];
  const c1 = zero(), c2 = zero();
  w.clear();
  const inOf = (k: string, c: Counts) => (k === 'x' ? SHAPES[name]!(c) : k === 'plain' ? { amount: 1 } : undefined);
  const run = async (input: unknown, extra: object) => {
    try { const res: any = await gnl.runWorkflow('wf', input as never, { ...o, ...extra } as never); return res?.suspended ? 'suspended' : res?.canceled ? 'canceled' : 'completed'; } catch (e) { return fmt(e); }
  };
  const start = await run(inOf(s, c1), {});
  const resume = await run(inOf(r, c2), { resume: { ok: true } });
  return { start, startCalls: c1, resume, resumeCalls: c2, steps: seen.length, warnings: w.k7b().length };
}
