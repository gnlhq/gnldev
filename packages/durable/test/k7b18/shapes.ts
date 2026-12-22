import vm from 'node:vm';
// K-7b round 14, B103 — the input shapes the same-id warning is checked on: the seventh verifier's 53 (`shapes.mts`) plus the
// ones reading `argsHash` against JSON turned up (boxed primitives held on both sides, a `__proto__` key that is not the
// first to sort, NaN against Infinity, a tag-shaped KEY, tag text on both sides, integer-like keys).
//
// Each shape says what a "different input" really is. `x` is the first input, `same` (default: `x` again) the same content in
// process, `y` a really different input, and `warns` how many warnings `y` must give (default 1) — 0 where `y` has the very
// same JSON form as `x` (a Map/Set/RegExp/URLSearchParams keep no content there: B39 "as the store keeps it") or has no JSON
// form at all (a BigInt: nothing to compare, the CHANGELOG says so). `silentOn` names the doors where B102 accepts a silence for `y`; `sameDoors` limits the doors the `same` cell runs on (NFC-equivalent text is kept in the form it was sent on the raw-id door, so only `critical` / `workKey` accept it).
// The content a resume sends over a JSON door is `jsonOf(x)` — what `JSON.parse(JSON.stringify(x))` gives back.
export type Door = 'critical' | 'workKey' | 'raw';
export interface Shape { x: () => unknown; y: () => unknown; same?: () => unknown; warns?: 0 | 1; silentOn?: Door[]; sameDoors?: Door[] }

class P { constructor(public v: number) {} }
class T { #s: number; constructor(s: number) { this.#s = s; } toJSON() { return { s: this.#s }; } }
class TD { toJSON() { return new Date(0); } }
const nfc = 'José'.normalize('NFC');
const nfd = 'José'.normalize('NFD');
export const big = (n: number) => ({ rows: Array.from({ length: n }, (_, i) => ({ id: i, name: 'row-' + i, tags: ['a', 'b'], v: i * 1.5 })) });
const withGetter = () => { const o: any = { a: 1 }; Object.defineProperty(o, 'g', { enumerable: true, get: () => 2 }); return o; };
const nullProto = () => { const o = Object.create(null); o.a = 1; return o; };
const NUL_TAG = '\u0000gnl:';

export const SHAPES: Record<string, Shape> = {
  plain: { x: () => ({ a: 1, b: 'x' }), y: () => ({ a: 2, b: 'x' }) },
  keyOrder: { x: () => ({ b: 1, a: 2 }), y: () => ({ a: 2, b: 2 }), same: () => ({ a: 2, b: 1 }) },
  intKeys: { x: () => JSON.parse('{"10":1,"9":2,"a":3}'), y: () => JSON.parse('{"10":1,"9":3,"a":3}') },
  nestedDate: { x: () => ({ a: { at: new Date(0) } }), y: () => ({ a: { at: new Date(1) } }) },
  topDate: { x: () => new Date(0), y: () => new Date(5) },
  dateArray: { x: () => ({ d: [new Date(0), new Date(1)] }), y: () => ({ d: [new Date(0)] }) },
  invalidDate: { x: () => ({ d: new Date(NaN) }), y: () => ({ d: new Date(0) }) },
  map: { x: () => ({ m: new Map([['a', 1]]) }), y: () => ({ m: new Map([['a', 2]]) }), warns: 0 },
  set: { x: () => ({ s: new Set([1, 2]) }), y: () => ({ s: new Set([3]) }), warns: 0 },
  regexp: { x: () => ({ r: /a+/g }), y: () => ({ r: /b/ }), warns: 0 },
  url: { x: () => ({ u: new URL('https://a.example/x') }), y: () => ({ u: new URL('https://b.example/') }) },
  usp: { x: () => ({ q: new URLSearchParams('a=1') }), y: () => ({ q: new URLSearchParams('a=2') }), warns: 0 },
  u8: { x: () => ({ b: new Uint8Array([1, 2, 3]) }), y: () => ({ b: new Uint8Array([1, 2, 4]) }) },
  f64nan: { x: () => ({ b: new Float64Array([1, NaN]) }), y: () => ({ b: new Float64Array([2, NaN]) }) },
  buffer: { x: () => ({ b: Buffer.from('hi') }), y: () => ({ b: Buffer.from('ho') }) },
  classInst: { x: () => ({ p: new P(1) }), y: () => ({ p: new P(2) }) },
  toJSON: { x: () => ({ t: new T(1) }), y: () => ({ t: new T(2) }) },
  toJSONDate: { x: () => ({ t: new TD() }), y: () => ({ t: 'other' }) },
  undefinedProp: { x: () => ({ a: 1, b: undefined }), y: () => ({ a: 2, b: undefined }) },
  negZero: { x: () => ({ n: -0 }), y: () => ({ n: 1 }) },
  negZeroArr: { x: () => ({ n: [-0, 0] }), y: () => ({ n: [1] }) },
  nan: { x: () => ({ n: NaN }), y: () => ({ n: 7 }) },
  infinity: { x: () => ({ n: Infinity }), y: () => ({ n: 7 }) },
  nanThenInfinity: { x: () => ({ n: NaN }), y: () => ({ n: Infinity }), warns: 0 },
  sparse: { x: () => ({ a: [1, , 3] }), y: () => ({ a: [1, 2, 3] }) },
  undefInArr: { x: () => ({ a: [1, undefined] }), y: () => ({ a: [2] }) },
  // B102 accepted silence: NFC-equivalent text on `critical` / `workKey` (the digest holds the NFC form).
  nfcStr: { x: () => ({ n: nfc }), y: () => ({ n: 'Jose' }), same: () => ({ n: nfd }), sameDoors: ['critical', 'workKey'] },
  nfcKey: { x: () => ({ [nfc]: 1 }), y: () => ({ [nfc]: 2 }), same: () => ({ [nfd]: 1 }), sameDoors: ['critical', 'workKey'] },
  boxedStr: { x: () => ({ s: new String('ab') }), y: () => ({ s: 'cd' }) },
  boxedNum: { x: () => ({ n: new Number(5) }), y: () => ({ n: 6 }) },
  boxedBool: { x: () => ({ b: new Boolean(false) }), y: () => ({ b: true }) },
  boxedStrBoth: { x: () => ({ s: new String('ab') }), y: () => ({ s: new String('cd') }) },
  boxedNumBoth: { x: () => ({ n: new Number(5) }), y: () => ({ n: new Number(6) }) },
  boxedBoolBoth: { x: () => ({ b: new Boolean(false) }), y: () => ({ b: new Boolean(true) }) },
  boxedTop: { x: () => new String('hello'), y: () => new String('world') },
  // B111 (eighth verification, finding 2): a value carrying a `toJSON` method anywhere is not plain, and a boxed primitive is told by its internal tag, so one from another realm (`vm`) counts. `argsHash` calls `toJSON` again on what a `toJSON` returned and writes a foreign-realm box as `{}`; JSON does neither. `…SameDigest` shapes differ in JSON but digest alike.
  dblToJSON: { x: () => ({ t: { toJSON() { return { toJSON() { return 'X'; }, v: 1 }; } } }), y: () => ({ t: { v: 2 } }) },
  dblToJSONTop: { x: () => ({ toJSON() { return { toJSON() { return 'X'; }, v: 1 }; } }), y: () => ({ v: 2 }) },
  dblToJSONSameDigest: { x: () => ({ t: { toJSON() { return { toJSON() { return 'X'; }, v: 1 }; } } }), y: () => ({ t: { toJSON() { return { toJSON() { return 'X'; }, v: 2 }; } } }) },
  realmBoxedStr: { x: () => ({ s: vm.runInNewContext('new String("ab")') }), y: () => ({ s: 'cd' }) },
  realmBoxedNum: { x: () => ({ n: vm.runInNewContext('new Number(5)') }), y: () => ({ n: 6 }) },
  realmBoxedBool: { x: () => ({ b: vm.runInNewContext('new Boolean(false)') }), y: () => ({ b: true }) },
  realmBoxedStrSameDigest: { x: () => ({ s: vm.runInNewContext('new String("ab")') }), y: () => ({ s: vm.runInNewContext('new String("cd")') }) },
  realmBoxedNumSameDigest: { x: () => ({ n: vm.runInNewContext('new Number(5)') }), y: () => ({ n: vm.runInNewContext('new Number(6)') }) },
  fnProp: { x: () => ({ a: 1, f: () => 1 }), y: () => ({ a: 2, f: () => 1 }) },
  symProp: { x: () => ({ a: 1, [Symbol('s')]: 1 }), y: () => ({ a: 2 }) },
  nulKey: { x: () => ({ ['\u0000x']: 1 }), y: () => ({ ['\u0000x']: 2 }) },
  // The tag text itself — as a value, as a key, escaped by a backslash, on both sides or on one.
  tagText: { x: () => ({ s: `${NUL_TAG}Date` }), y: () => ({ s: 'z' }) },
  tagTextBoth: { x: () => ({ s: `${NUL_TAG}Date` }), y: () => ({ s: `${NUL_TAG}Map` }) },
  tagTextEsc: { x: () => ({ s: '\\u0000gnl:' }), y: () => ({ s: 'z' }) },
  tagTextEscBoth: { x: () => ({ s: '\\u0000gnl:a' }), y: () => ({ s: '\\u0000gnl:b' }) },
  tagKey: { x: () => ({ [`${NUL_TAG}Date`]: 1 }), y: () => ({ [`${NUL_TAG}Date`]: 2 }) },
  // B108: a plain recorded input resumed with a non-plain one (a string carrying the tag text included) is B102's accepted silence on `critical` / `workKey`; on the raw-id door both sides are compared in JSON form, so exactly one warning.
  plainThenTagText: { x: () => ({ note: 'a' }), y: () => ({ note: 'see \\u0000gnl: in docs' }), silentOn: ['critical', 'workKey'] },
  plainThenTagTextNul: { x: () => ({ note: 'a' }), y: () => ({ note: `see ${NUL_TAG} in docs` }), silentOn: ['critical', 'workKey'] },
  // `__proto__` as an own key (what `JSON.parse` gives): first to sort, and not first to sort.
  protoKey: { x: () => JSON.parse('{"__proto__":{"a":1},"b":1}'), y: () => JSON.parse('{"__proto__":{"a":2},"b":1}') },
  protoKeyUnsorted: { x: () => JSON.parse('{"b":1,"__proto__":{"a":1}}'), y: () => JSON.parse('{"b":1,"__proto__":{"a":2}}') },
  protoKeyOnly: { x: () => JSON.parse('{"__proto__":{"a":1}}'), y: () => JSON.parse('{"__proto__":{"a":2}}') },
  protoKeyNested: { x: () => JSON.parse('{"o":{"z":0,"__proto__":{"a":1}}}'), y: () => JSON.parse('{"o":{"z":0,"__proto__":{"a":2}}}') },
  nullProto: { x: nullProto, y: () => ({ a: 2 }) },
  error: { x: () => ({ e: new Error('x') }), y: () => ({ e: 1 }) },
  getter: { x: withGetter, y: () => ({ a: 1, g: 3 }) },
  loneSurrogate: { x: () => ({ s: '\ud800' }), y: () => ({ s: '\udc00' }) },
  // A BigInt has no JSON form: nothing is compared (the CHANGELOG says so), on every door.
  bigint: { x: () => ({ n: 1n }), y: () => ({ n: 2n }), warns: 0 },
  plainThenDate: { x: () => ({ at: '1970-01-01T00:00:00.000Z' }), y: () => ({ at: new Date(5) }), same: () => ({ at: new Date(0) }), silentOn: ['critical', 'workKey'] },
  dateThenPlainDiff: { x: () => ({ at: new Date(0) }), y: () => ({ at: '1970-01-01T00:00:00.005Z' }) },
  string: { x: () => 'hello', y: () => 'world' },
  number: { x: () => 5, y: () => 6 },
  nullInput: { x: () => null, y: () => ({ a: 1 }) },
  emptyObj: { x: () => ({}), y: () => ({ a: 1 }) },
  arrayTop: { x: () => [1, 2], y: () => [2, 1] },
  big10k: { x: () => big(80), y: () => ({ ...big(80), extra: 1 }) },
  big1m: { x: () => big(18000), y: () => ({ ...big(18000), extra: 1 }) },
  bigDate1m: { x: () => ({ ...big(18000), at: new Date(0) }), y: () => ({ ...big(18000), at: new Date(1) }) },
};

/** What `JSON.parse(JSON.stringify(v))` gives back, or `undefined` for a value with no JSON form (a BigInt, a cycle). */
export const jsonOf = (v: unknown): { json: unknown } | undefined => {
  try { const s = JSON.stringify(v); return { json: s === undefined ? undefined : JSON.parse(s) }; } catch { return undefined; }
};
