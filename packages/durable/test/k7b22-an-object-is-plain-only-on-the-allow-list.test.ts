// K-7b B120, object branch ("Objects get the same principle"). On the tip c29c3f4e the object branch of the plain flag is a
// DENY-LIST (boxed primitive, `toJSON` method, `__proto__` key, tag text); the architect's allow-list is: prototype
// `Object.prototype` or `null`, not a Proxy, no own accessor, no own `toJSON`, no `__proto__` own key. One describe per gap
// (`k7b22/objects.ts`): the contract (the direct flag) and, where the gap shows on a door, the false warning it gives — user code
// whose first read differs from later reads makes the digest of the start and the store's JSON of the same object disagree, so a
// "plain" verdict warns for the very content the store keeps. A non-plain verdict compares JSON forms and stays silent.
// EXPECTED RED on the tip c29c3f4e (measured): every gap's flag cell; the door cells of classInstance, proxyOfObject and
// ownAccessor on `critical` / `workKey` (one false warning each, in-memory and SQLite). The guards (`__proto__` key, `toJSON` method, boxed value,
// plain objects) are green on the tip and stay green.
// B121 (after b27664b0): an own `toJSON` of any kind — a getter answering a non-function (enumerable or not), a data property of
// any value (enumerable or not) — is non-plain. EXPECTED RED on b27664b0 (measured): ownToJSONGetterNonEnumerable and
// ownToJSONDataNonEnumerable (the key loop there sees only enumerable keys, so both stay plain).
import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import { captureWarnings, type Captured } from './k7b2/capture.js';
import { journalStores, type Kind } from './k7b15/rig.js';
import { gate, jsonOf, plainFlag } from './k7b22/shapes.js';
import { OBJECT_GAPS, OBJECT_NOT_PLAIN_GUARD, OBJECT_PLAIN } from './k7b22/objects.js';

let w: Captured;
const ends: Array<() => unknown> = [];
beforeEach(() => { w = captureWarnings(); });
afterEach(async () => { w.restore(); for (const e of ends.splice(0).reverse()) await e(); });

// The plain flag decides only on `critical` / `workKey`. The raw-id door fingerprints the input's JSON form in a read of its own,
// separate from the store's write, so user code whose first read differs warns there whatever the flag says (measured on the
// tip and on a B120 reference fix; reported in `k7b-testler-b120.md`, not pinned here).
const DOORS: Kind[] = ['critical', 'workKey'];
const STORES = journalStores(ends);

for (const [gap, shape] of Object.entries(OBJECT_GAPS)) {
  describe(`K-7b B120 object gap "${gap}"`, () => {
    it(`${gap}: NOT plain (outside the object allow-list)`, () => {
      expect(plainFlag(shape.make), gap).toBe(false);
    });
    if (shape.demo) {
      describe.each(STORES)('%s', (_store, make) => {
        for (const door of DOORS) {
          it(`${door}, ${gap}: resumed with the content the store keeps — no warning; other content — one`, async () => {
            let held: unknown;
            const same = await gate(make, door, () => (held = shape.demo!()), () => jsonOf(held), w);
            expect([same.start, same.resume], 'UNCHANGED: suspends, then completes').toEqual(['suspended', 'completed']);
            expect(same.warnings, `${door} ${gap}: the content the store keeps, sent back — no warning`).toBe(0);
            const other = await gate(make, door, shape.demo!, () => ({ other: 1 }), w);
            expect(other.warnings, `${door} ${gap}: other content — warned once`).toBe(1);
          });
        }
      });
    }
  });
}

describe('K-7b B120 object branch: guards', () => {
  for (const [name, make] of Object.entries(OBJECT_NOT_PLAIN_GUARD)) it(`${name}: not plain (already so on the tip)`, () => expect(plainFlag(make), name).toBe(false));
  for (const [name, make] of Object.entries(OBJECT_PLAIN)) it(`${name}: plain`, () => expect(plainFlag(make), name).toBe(true));
});
