// K-7b B120 (after `k7b-dogrulama-11.md`; revised after `k7b-testler-b120.md`) — shared rig for the k7b22 cells. B117 is withdrawn:
// the array branch calls `value.map(cb)` exactly as the K-7a base `eec73f07` does, and "plain" becomes an ALLOW-LIST DERIVED FROM
// WHAT THE BASE READS — `Array.prototype.map` reads `map`, `length`, the indices and `constructor` (through it `Symbol.species`);
// `JSON.stringify` reads `toJSON`, `length` and the indices. An array is plain only if it is not a Proxy, its prototype is this
// realm's `Array.prototype`, and it has no own `map`, `constructor` or `toJSON`. Other own keys (symbols, non-index strings), holes
// and index getters are read by neither or by both alike: plain. The object branch is an allow-list too (`objects.ts`). Every input
// is built fresh with its own log, so a call's user code is exactly what that call ran.
import vm from 'node:vm';
import { createHash } from 'node:crypto';
import { argsHash, stableStringify } from '../../src/hash.js';
import { createGnl } from '../../src/registry.js';
import { askWorkflow, optsOf, presetOf, unique, type Kind } from '../k7b15/rig.js';
import type { Captured } from '../k7b2/capture.js';

export type Log = string[];
export type Make = (log: Log) => unknown;

const realMap = Array.prototype.map;
/** A `map` that is user code but does what the built-in does (so the digest is the base's): it logs that it ran. */
const loggingMap = (log: Log) => function (this: unknown[], ...a: unknown[]) { log.push('map'); return realMap.apply(this, a as never); };
/** A handler that logs every trap a Proxy can take, then does what the target would do. */
export const allTraps = (log: Log, tag: string): ProxyHandler<any> => {
  const h: ProxyHandler<any> = {};
  for (const trap of ['get', 'set', 'has', 'deleteProperty', 'ownKeys', 'getOwnPropertyDescriptor', 'defineProperty', 'getPrototypeOf', 'setPrototypeOf', 'isExtensible', 'preventExtensions', 'apply', 'construct'] as const) {
    (h as any)[trap] = (...a: any[]) => {
      const key = trap === 'get' || trap === 'has' || trap === 'getOwnPropertyDescriptor' || trap === 'set' || trap === 'deleteProperty' || trap === 'defineProperty' ? `:${String(a[1])}` : '';
      log.push(`${tag}.${trap}${key}`);
      return (Reflect as any)[trap](...a);
    };
  }
  return h;
};

/**
 * Test 1 (B113 parity, B117 withdrawn): every array input runs exactly the user code the base runs and digests to the base's
 * digest, or fails with the base's error name AND message. MEASURED on the tip c29c3f4e: the first three run user code the base
 * does not run (`call` is read off the `map` function and called) and two of them digest differently; the next three fail with
 * another message (`Cannot read properties of undefined (reading 'call')`, `map.call is not a function`).
 */
export const PARITY: Record<string, Make> = {
  // an own `map` (user code that does what the built-in does) whose function has its OWN `call`
  ownMapOwnCall: (log) => { const m: any = loggingMap(log); m.call = function () { log.push('ownCall'); return ['C']; }; return { a: Object.assign([1, 2], { map: m }) }; },
  // an own `map` whose function's PROTOTYPE defines `call`
  ownMapProtoCall: (log) => { const m = loggingMap(log); Object.setPrototypeOf(m, { call() { log.push('protoCall'); return ['P']; }, apply: Function.prototype.apply }); return { a: Object.assign([1, 2], { map: m }) }; },
  // `map` is a function Proxy: the base runs its `apply` trap only
  mapFnProxy: (log) => ({ a: Object.assign([1, 2], { map: new Proxy(realMap, allTraps(log, 'mapFn')) }) }),
  // `map` is not a function: the base fails with `value.map is not a function`
  mapUndefined: () => ({ a: Object.assign([1, 2], { map: undefined }) }),
  map5: () => ({ a: Object.assign([1, 2], { map: 5 }) }),
  nullProtoArray: () => ({ a: Object.setPrototypeOf([1, 2], null) }),
  // the same, one level deeper (an array inside an array inside an object)
  nestedOwnMapOwnCall: (log) => { const m: any = loggingMap(log); m.call = function () { log.push('ownCall'); return ['C']; }; return { a: [[0], Object.assign([1, 2], { map: m })] }; },
  // a Proxy of an array, every trap logged: the allow-list's reflective tests (prototype, own keys) must not reach a trap
  proxyArrayAllTraps: (log) => ({ a: new Proxy([1, 2], allTraps(log, 'arr')) }),
  // a subclass overriding `map` (user code the base runs once)
  subclassMap: (log) => { class S extends Array<any> { map(...a: any[]): any { log.push('subMap'); return realMap.apply(this, a as never); } } return { a: S.from([1, 2]) }; },
  // the object branch's allow-list (prototype, own accessors) must not reach a trap of an object Proxy either
  proxyObjectAllTraps: (log) => ({ p: new Proxy({ a: 1, b: [2] }, allTraps(log, 'obj')) }),
  control: () => ({ a: [1, 2], b: { c: [3] } }),
};

/** Shapes whose failure the base reports as `value.map is not a function`. */
export const PARITY_ERRORS = ['mapUndefined', 'map5', 'nullProtoArray'];

/**
 * Test 2 (B120 revised allow-list), arrays that are NOT plain. The first four digest differently from their JSON form (MEASURED on
 * the tip c29c3f4e and on the base: `Array.prototype.map` builds its result with the array's species), the rest digest like JSON but
 * still let a read the base makes land on something other than the intrinsic. `diverges`: the digest differs from the JSON form's
 * (so a "plain" verdict gives a false warning).
 */
export interface ArrShape { make: Make; diverges: boolean }
export const NOT_PLAIN: Record<string, ArrShape> = {
  speciesObject: { diverges: true, make: () => { class A extends Array<any> { static get [Symbol.species](): any { return function () { return { extra: 1 }; }; } } const x = new A(); x.push(1, 2); return { a: x }; } },
  speciesFilledArray: { diverges: true, make: () => { class A extends Array<any> { static get [Symbol.species](): any { return function () { return [9, 9, 9]; }; } } const x = new A(); x.push(1, 2); return { a: x }; } },
  subclassCtorAddsItems: { diverges: true, make: () => { class A extends Array<any> { constructor(...a: any[]) { super(...a); this.push(7); } } return { a: A.from([1, 2]) }; } },
  plainArrayOwnConstructor: { diverges: true, make: () => { const x: any = [1, 2]; x.constructor = { [Symbol.species]: function () { return { z: 1 }; } }; return { a: x }; } },
  // an own `constructor` that is the intrinsic one: still an own `constructor` (the check is on the key, not on what it holds)
  ownConstructorBuiltin: { diverges: false, make: () => { const x: any = [1, 2]; x.constructor = Array; return { a: x }; } },
  ownMapBuiltin: { diverges: false, make: () => ({ a: Object.assign([1, 2], { map: realMap }) }) },
  ownMapUserCode: { diverges: false, make: (log) => ({ a: Object.assign([1, 2], { map: loggingMap(log) }) }) },
  // an own `toJSON` that is not a function (JSON ignores it, the digest never calls it) — still an own `toJSON`
  ownToJSONNotAFunction: { diverges: false, make: () => ({ a: Object.assign([1, 2], { toJSON: 5 }) }) },
  proxyOfArray: { diverges: false, make: () => ({ a: new Proxy([1, 2], {}) }) },
  crossRealmArray: { diverges: false, make: () => ({ a: vm.runInNewContext('[1, 2]') }) },
  // nested: one non-plain array anywhere makes the whole input non-plain
  nestedSpecies: { diverges: true, make: () => { class A extends Array<any> { static get [Symbol.species](): any { return function () { return { extra: 1 }; }; } } const x = new A(); x.push(1, 2); return { a: [[0], { deep: [x] }] }; } },
  nestedOwnConstructor: { diverges: true, make: () => { const x: any = [1, 2]; x.constructor = { [Symbol.species]: function () { return { z: 1 }; } }; return { a: [{ b: [x] }] }; } },
};

/** Test 2, arrays that ARE plain (B120 revised: other own keys, holes and index getters included). */
export const PLAIN: Record<string, Make> = {
  literal: () => ({ a: [1, 2] }),
  nestedLiterals: () => ({ a: [[1, [2, []]], [3], [{ b: [4] }]] }),
  empty: () => ({ a: [] }),
  topLevelArray: () => [1, 'x', [2]],
  fromJSONParse: () => JSON.parse('{"a":[1,[2,{"b":[3,[]]}]],"c":[]}'),
  frozen: () => ({ a: Object.freeze([1, 2]) }),
  // other own keys: neither the base digest nor JSON reads them
  ownSymbolKey: () => { const x: any = [1, 2]; x[Symbol('s')] = 1; return { a: x }; },
  ownStringKey: () => { const x: any = [1, 2]; x.foo = 1; return { a: x }; },
  ownNonEnumerableStringKey: () => ({ a: Object.defineProperty([1, 2], 'note', { value: 1, enumerable: false }) }),
  nestedOwnStringKey: () => { const x: any = [1, 2]; x.foo = 1; return { a: [{ b: [x] }] }; },
  // sparse: the base digest of a hole equals the JSON digest (measured, 5 of 5 shapes)
  sparseHole: () => ({ a: [1, , 3] }),
  sparseTrailing: () => { const x = [1]; x.length = 3; return { a: x }; },
  sparseAllHoles: () => ({ a: new Array(3) }),
  sparseDeleted: () => { const x = [1, 2, 3]; delete x[1]; return { a: x }; },
  sparseNested: () => ({ a: [[, 1], , { b: [, ,] }] }),
  // ACCEPTED RESIDUE (B120 revised, documented in the CHANGELOG): an own getter on an index stays plain — the base runs the same
  // getter, and finding it would cost a pass over every index
  indexGetter: () => ({ a: Object.defineProperty([0, 2], '0', { get: () => 1, enumerable: true, configurable: true }) }),
};

const fmt = (e: unknown) => `ERR ${(e as any)?.name}: ${(e as any)?.message}`;
const short = (s: string) => createHash('sha256').update(s).digest('hex').slice(0, 16);

export interface Direct { result: string; log: Log }
/** `argsHash` and `stableStringify` called directly: result (first 16 hex of the digest string's sha-256) or the error, and the user code run. */
export function direct(make: Make): { argsHash: Direct; stableStringify: Direct } {
  const one = (f: (v: unknown) => string): Direct => { const log: Log = []; let result: string; try { result = 'ok ' + short(String(f(make(log)))); } catch (e) { result = fmt(e); } return { result, log }; };
  return { argsHash: one(argsHash as (v: unknown) => string), stableStringify: one(stableStringify) };
}

/** The plain flag (`argsHash`'s internal out-parameter, K-7b B103): `true` only for an input whose digest and JSON form say the same thing. */
export function plainFlag(make: Make): boolean | undefined {
  const form: { plain?: boolean } = {};
  argsHash(make([]), form);
  return form.plain;
}

/** What the store keeps of an input, handed back by a JSON door. */
export const jsonOf = (v: unknown): unknown => JSON.parse(JSON.stringify(v));

export interface Gate { start: string; resume: string; steps: number; warnings: number; startLog: Log; resumeLog: Log }
const outcome = (r: any) => (r?.suspended ? 'suspended' : r?.canceled ? 'canceled' : 'completed');
/** One workflow run on `door`: a start with `first`, then a resume `{ ok: true }` carrying `second` (both built when called). */
export async function gate(make: () => Promise<any>, door: Kind, first: Make, second: Make, w: Captured): Promise<Gate> {
  const seen: unknown[] = [];
  const gnl = createGnl({ journal: await make(), ...presetOf(door), workflows: { wf: askWorkflow(seen) } as never } as never);
  const o = optsOf(door, unique());
  const startLog: Log = [], resumeLog: Log = [];
  w.clear();
  const run = async (input: unknown, extra: object) => { try { return outcome(await gnl.runWorkflow('wf', input as never, { ...o, ...extra } as never)); } catch (e) { return fmt(e); } };
  const start = await run(first(startLog), {});
  const resume = await run(second(resumeLog), { resume: { ok: true } });
  return { start, resume, steps: seen.length, warnings: w.k7b().length, startLog, resumeLog };
}
