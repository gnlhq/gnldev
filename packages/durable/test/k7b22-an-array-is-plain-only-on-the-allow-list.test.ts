// K-7b B120 revised (after `k7b-dogrulama-11.md` findings 3 and 4, and `k7b-testler-b120.md`). "Plain" is an ALLOW-LIST for
// arrays, derived from what the base reads (`map`, `length`, the indices, `constructor` -> `Symbol.species`; JSON: `toJSON`,
// `length`, the indices): an array is plain ONLY IF it is not a Proxy, its prototype is this realm's `Array.prototype`, and it has
// no own `map`, `constructor` or `toJSON`. O(1), no user code. Non-plain: a `Symbol.species` that returns an object or a filled
// array, a subclass whose constructor adds items, an own `constructor` (even `Array`), an own `map` (even the built-in), an own
// `toJSON` (even one that is not a function), a Proxy of an array, an array from another realm. Plain: literal, nested, empty, from
// `JSON.parse`, frozen, other own keys (a symbol, a non-index string — neither side reads them), sparse arrays (their base digest
// equals the JSON digest, measured), and — the accepted, documented residue — an own getter on an index.
// What follows from the verdict, on the workflow doors (B95/B102/B108): a non-plain input is compared in its JSON form, so the same
// content round-tripped through JSON never warns, either way round; a plain record resumed with a non-plain input is B102's
// accepted silence on `critical` / `workKey` (the raw-id door, which fingerprints both sides in JSON form, still warns).
// EXPECTED RED on the tip c29c3f4e (measured): the direct flag for speciesObject, speciesFilledArray, subclassCtorAddsItems,
// plainArrayOwnConstructor, ownConstructorBuiltin, ownMapBuiltin, ownToJSONNotAFunction, nestedSpecies, nestedOwnConstructor (all
// "plain" there); on `critical` / `workKey`, the species / constructor shapes warn falsely for the same content (both directions),
// and the other wrongly-plain shapes warn where a plain record meets them (no silence). The plain shapes are green there (guards).
import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import { captureWarnings, type Captured } from './k7b2/capture.js';
import { journalStores, type Kind } from './k7b15/rig.js';
import { NOT_PLAIN, PLAIN, direct, gate, jsonOf, plainFlag, type Make } from './k7b22/shapes.js';
import { BASE_DIGESTS } from './k7b22/base-digests.js';

let w: Captured;
const ends: Array<() => unknown> = [];
beforeEach(() => { w = captureWarnings(); });
afterEach(async () => { w.restore(); for (const e of ends.splice(0).reverse()) await e(); });

const DOORS: Kind[] = ['critical', 'workKey', 'raw'];
const OTHER: Make = () => ({ other: 1 });

describe('K-7b B120: the plain flag of an array is an allow-list (argsHash, directly)', () => {
  for (const [name, s] of Object.entries(NOT_PLAIN)) {
    it(`${name}: NOT plain; digest unchanged from the base`, () => {
      expect(plainFlag(s.make), `${name} is outside the allow-list`).toBe(false);
      expect(direct(s.make).argsHash.result, `${name}: the digest is the base's`).toBe(BASE_DIGESTS[name]);
    });
  }
  for (const [name, make] of Object.entries(PLAIN)) {
    it(`${name}: plain; digest unchanged from the base`, () => {
      expect(plainFlag(make), `${name} is on the allow-list`).toBe(true);
      expect(direct(make).argsHash.result, `${name}: the digest is the base's`).toBe(BASE_DIGESTS[name]);
    });
  }
  it('the shapes that digest unlike their JSON form are exactly the ones marked so (the reason the flag must say "not plain")', () => {
    for (const [name, s] of Object.entries(NOT_PLAIN)) {
      const differs = direct(s.make).argsHash.result !== direct(() => jsonOf(s.make([]))).argsHash.result;
      expect(differs, `${name}: digest differs from its JSON form's`).toBe(s.diverges);
    }
  });
});

describe.each(journalStores(ends))('K-7b B120: what the array verdict means on the workflow doors — %s', (_store, make) => {
  for (const door of DOORS) {
    for (const [name, s] of Object.entries(NOT_PLAIN)) {
      it(`${door}, ${name} (not plain): the same content through JSON, either way round, never warns; other content warns once`, async () => {
        const fwd = await gate(make, door, s.make, () => jsonOf(s.make([])), w);
        expect([fwd.start, fwd.resume], 'UNCHANGED: suspends, then completes').toEqual(['suspended', 'completed']);
        expect(fwd.warnings, `${door} ${name} -> its JSON form: same content, no warning`).toBe(0);
        const back = await gate(make, door, () => jsonOf(s.make([])), s.make, w);
        expect(back.warnings, `${door} its JSON form -> ${name}: same content, no warning`).toBe(0);
        const differs = await gate(make, door, s.make, OTHER, w);
        expect(differs.warnings, `${door} ${name} -> other plain content: warned once (compared in JSON form)`).toBe(1);
        const silence = await gate(make, door, OTHER, s.make, w);
        expect(silence.warnings, door === 'raw'
          ? `raw ${name}: a plain record met by other content is compared in JSON form — warned once`
          : `${door}: a plain record resumed with a non-plain input (${name}) — B102/B108 accepted silence`).toBe(door === 'raw' ? 1 : 0);
      });
    }
    for (const [name, p] of Object.entries(PLAIN)) {
      it(`${door}, ${name} (plain): the same content through JSON never warns; other content warns once, either way round`, async () => {
        const same = await gate(make, door, p, () => jsonOf(p([])), w);
        expect([same.start, same.resume], 'UNCHANGED: suspends, then completes').toEqual(['suspended', 'completed']);
        expect(same.warnings, `${door} ${name} -> its JSON form: no warning`).toBe(0);
        expect((await gate(make, door, p, OTHER, w)).warnings, `${door} ${name} -> other content: warned once`).toBe(1);
        expect((await gate(make, door, OTHER, p, w)).warnings, `${door} other -> ${name}: a plain resume is compared — warned once`).toBe(1);
      });
    }
  }
});
