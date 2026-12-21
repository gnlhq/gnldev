// K-7b B122 (finding 1 of `k7b-dogrulama-12.md`): the allow-list is completed by TYPE, so every function value is NOT plain — a
// function with an own `toJSON`, a class, a bound function, a function Proxy, `class K extends Function`. Checked directly (the plain
// flag) and on the `critical` / `workKey` doors, in-memory, SQLite and (GNL_PG_URL) Postgres: the same content through JSON never
// warns either way round; other content warns once; a plain record resumed with a function-valued input is B102/B108's accepted silence.
// EXPECTED RED on 0816b810 (measured): every flag cell (a function never reaches the flag: `plain` stays true); on the doors, the
// same-content cells of the shapes whose `toJSON` result skips normalisation (fnOwnToJSON, boundFnToJSON, fnProxy, functionSubclass:
// one false warning, both directions) and the silence cell of every shape (one warning instead of silence).
import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import { captureWarnings, type Captured } from './k7b2/capture.js';
import { journalStores, type Kind } from './k7b15/rig.js';
import { direct, gate, jsonOf, plainFlag, type Make } from './k7b22/shapes.js';
import { FUNCTIONS } from './k7b23/functions.js';

let w: Captured;
const ends: Array<() => unknown> = [];
beforeEach(() => { w = captureWarnings(); });
afterEach(async () => { w.restore(); for (const e of ends.splice(0).reverse()) await e(); });

const OTHER: Make = () => ({ other: 1 });

describe('K-7b B122: a function value is not plain (argsHash, directly)', () => {
  for (const [name, s] of Object.entries(FUNCTIONS)) {
    it(`${name}: NOT plain`, () => {
      expect(plainFlag(s.make), `${name} is a function value`).toBe(false);
    });
  }
  it('the shapes whose digest differs from their JSON form are exactly the ones marked so', () => {
    for (const [name, s] of Object.entries(FUNCTIONS)) {
      const differs = direct(s.make).argsHash.result !== direct(() => jsonOf(s.make())).argsHash.result;
      expect(differs, `${name}: digest differs from its JSON form's`).toBe(s.diverges);
    }
  });
});

describe.each(journalStores(ends))('K-7b B122: function values on the critical and workKey doors — %s', (_store, make) => {
  for (const door of ['critical', 'workKey'] as Kind[]) {
    for (const [name, s] of Object.entries(FUNCTIONS)) {
      it(`${door}, ${name}: the same content through JSON, either way round, never warns; other content warns once; a plain record meets it in silence`, async () => {
        const fwd = await gate(make, door, s.make, () => jsonOf(s.make()), w);
        expect([fwd.start, fwd.resume], 'UNCHANGED: suspends, then completes').toEqual(['suspended', 'completed']);
        expect(fwd.warnings, `${door} ${name} -> its JSON form: same content, no warning`).toBe(0);
        expect((await gate(make, door, () => jsonOf(s.make()), s.make, w)).warnings, `${door} its JSON form -> ${name}: same content, no warning`).toBe(0);
        expect((await gate(make, door, s.make, OTHER, w)).warnings, `${door} ${name} -> other content: warned once (compared in JSON form)`).toBe(1);
        expect((await gate(make, door, OTHER, s.make, w)).warnings, `${door}: a plain record resumed with a function-valued input (${name}) — B102/B108 accepted silence`).toBe(0);
      });
    }
  }
});
