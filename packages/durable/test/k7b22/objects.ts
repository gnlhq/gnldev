// K-7b B120, object branch — the shapes of the audit (`k7b-testler-b120.md`): the object branch of the plain flag on the tip
// c29c3f4e is a DENY-LIST (it marks a boxed primitive, a `toJSON` method, a `__proto__` key, tag text) and lets through what the
// architect's allow-list excludes: a prototype other than `Object.prototype` / `null`, a Proxy, an own accessor, an own `toJSON`
// that is not a function. One gap per entry. `make` is the contract shape (deterministic); `demo`, where there is one, is user
// code whose value the digest and the store read at different times: its first read differs from every later read, so a
// "plain" verdict compares the digest of the first read with the store's later one.
export interface ObjGap { make: () => unknown; demo?: () => unknown }

class Point { constructor(public x: number) {} }
/** A class whose prototype `toJSON` getter answers `undefined` on an instance's first read and a method on every later one. */
const firstReadNoToJSON = () => {
  const seen = new WeakSet<object>();
  class Lazy { constructor(public a: string) {} get toJSON(): unknown { if (!seen.has(this)) { seen.add(this); return undefined; } return () => ({ a: 'later' }); } }
  return new Lazy('first');
};
/** First read 'first', every later read 'later'. */
const firstThenLater = () => { let n = 0; return () => (n++ === 0 ? 'first' : 'later'); };

export const OBJECT_GAPS: Record<string, ObjGap> = {
  // prototype is neither Object.prototype nor null
  classInstance: { make: () => ({ p: new Point(1) }), demo: () => ({ p: firstReadNoToJSON() }) },
  // a Proxy of a plain object
  proxyOfObject: { make: () => ({ p: new Proxy({ a: 1 }, {}) }), demo: () => { const next = firstThenLater(); return { p: new Proxy({ a: 'x' }, { get: (t, k, r) => (k === 'a' ? next() : Reflect.get(t, k, r)) }) }; } },
  // an own accessor (getter)
  ownAccessor: { make: () => ({ p: { get a() { return 1; } } }), demo: () => { const next = firstThenLater(); return { p: { get a() { return next(); } } }; } },
  // an own `toJSON` that is not a function (JSON and the digest both keep it as a key today — the allow-list still excludes it)
  ownToJSONNotAFunction: { make: () => ({ p: { a: 1, toJSON: 5 } }) },
  // B121: an own `toJSON` of ANY kind is non-plain (`hasOwnProperty`), enumerable or not — a getter is user code even when it
  // answers with a non-function, so it fails the allow-list by its own principle
  ownToJSONGetterNonEnumerable: { make: () => ({ p: Object.defineProperty({ a: 1 }, 'toJSON', { get: () => 5, enumerable: false, configurable: true }) }) },
  ownToJSONGetterEnumerable: { make: () => ({ p: Object.defineProperty({ a: 1 }, 'toJSON', { get: () => 5, enumerable: true, configurable: true }) }) },
  ownToJSONDataNonEnumerable: { make: () => ({ p: Object.defineProperty({ a: 1 }, 'toJSON', { value: 5, enumerable: false, configurable: true }) }) },
};

/** Already non-plain on the tip (deny-list entries the allow-list keeps), and objects that stay plain. */
export const OBJECT_NOT_PLAIN_GUARD: Record<string, () => unknown> = {
  protoKey: () => JSON.parse('{"p":{"__proto__":{"a":1},"b":2}}'),
  toJSONMethod: () => ({ p: { a: 1, toJSON() { return { a: 1 }; } } }),
  boxed: () => ({ p: new String('x') }),
};
export const OBJECT_PLAIN: Record<string, () => unknown> = {
  objectLiteral: () => ({ a: 1, b: { c: 'x', d: [1, { e: null }] } }),
  nullPrototype: () => { const o = Object.create(null); o.a = 1; o.b = { c: 2 }; return o; },
  fromJSONParse: () => JSON.parse('{"a":1,"b":{"c":[1,{"d":"x"}]}}'),
  emptyObject: () => ({}),
};
