// K-7b B122 (finding 1 of `k7b-dogrulama-12.md`) — function values. The allow-list is completed by TYPE: only `null`, a boolean, a
// finite number, a string, a plain object and a plain array are plain; EVERY function is not (`typeof`, no user code). A function
// never reached the plain flag on 0816b810 (only `typeof 'object'` values enter the object branch), yet `JSON.stringify` calls a
// function's `toJSON` and its result skips the digest's normalisation (keys unsorted, text not NFC). `diverges`: the digest of the
// input differs from the digest of its JSON form (measured on 0816b810), so a "plain" verdict warns for the very content the store keeps.
export interface FnShape { make: () => unknown; diverges: boolean }
const unsorted = () => ({ b: 1, a: 2 });

export const FUNCTIONS: Record<string, FnShape> = {
  // a function with an own `toJSON`
  fnOwnToJSON: { diverges: true, make: () => { const f: any = function f() {}; f.toJSON = unsorted; return { x: f }; } },
  // a class (no `toJSON`: JSON drops it, as the digest does — still not plain, by type)
  classValue: { diverges: false, make: () => ({ x: class C { m() { return 1; } } }) },
  // a bound function carrying an own `toJSON`
  boundFnToJSON: { diverges: true, make: () => { const b: any = function g() {}.bind(null); b.toJSON = unsorted; return { x: b }; } },
  // a function Proxy (its `toJSON` read through the target)
  fnProxy: { diverges: true, make: () => { const f: any = function h() {}; f.toJSON = unsorted; return { x: new Proxy(f, {}) }; } },
  // `class K extends Function` with a prototype `toJSON`
  functionSubclass: { diverges: true, make: () => { class K extends Function { toJSON() { return unsorted(); } } return { x: new K() }; } },
};
