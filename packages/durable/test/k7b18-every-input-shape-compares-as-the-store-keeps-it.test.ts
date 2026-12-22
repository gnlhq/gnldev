// K-7b round 14, B103 (finding 1 of `k7b-dogrulama-7.md`; B95, B102): on `critical`, on a `workKey`, and on a raw runId a
// resume is compared as the store keeps the content, for EVERY input shape — the verifier's 53 and the ones `argsHash` against
// JSON turned up. The same content (a clone, or what a JSON door hands back) says nothing; really different content says it
// once; the silences are the ones B39/B102 name (shapes.ts spells them out). Base 2cf7b992: no warning at all (it never
// compares a resume), so these are new rules, not preserved behaviour.
// EXPECTED RED on the tip 97fb333a (measured): the boxed primitives (`new String/Number/Boolean`), JSON round-tripped, warn
// falsely on `critical` / `workKey` (the "plain" flag looks at tag text, but a boxed value is written as `{}` / an index
// map, not as JSON), and two boxed values that differ say nothing (both digest as `{}`); a `__proto__` key and tag text in a
// string (a plain record resumed with tag text) say nothing where the content differs. ALSO RED on the raw-id door, which is
// not the digest's: `contentFingerprint`'s key sorter assigns `out['__proto__'] = …` when the keys are not already in order,
// which sets a prototype instead of an own key, so a `__proto__` key that is not first (or is nested) drops out of the
// fingerprint (`protoKeyUnsorted`, `protoKeyNested`). 32 cells per store (96 of 1713).
import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import { createGnl } from '../src/registry.js';
import { captureWarnings, type Captured } from './k7b2/warnings.js';
import { askWorkflow, journalStores, optsOf, presetOf, settle, unique, type Kind } from './k7b15/rig.js';
import { SHAPES, jsonOf, type Door } from './k7b18/shapes.js';

let w: Captured;
const ends: Array<() => unknown> = [];
beforeEach(() => { w = captureWarnings(); });
afterEach(async () => { w.restore(); for (const e of ends.splice(0).reverse()) await e(); });

const DOORS: Kind[] = ['critical', 'workKey', 'raw'];

describe.each(journalStores(ends))('K-7b B103: every input shape, three doors — %s', (_store, make) => {
  for (const [name, shape] of Object.entries(SHAPES)) {
    for (const door of DOORS) {
      // One run, started with `x`, suspended at its first step; then a resume with other input.
      const attempt = async (next: () => unknown) => {
        const j = await make();
        const gnl = createGnl({ journal: j, ...presetOf(door), workflows: { wf: askWorkflow([]) } as never } as never);
        const o = optsOf(door, unique());
        const first = await settle(gnl.runWorkflow('wf', shape.x() as never, o as never));
        expect(first.status, 'the first call suspends at its first step').toBe('suspended');
        w.clear();
        const input = next();
        const r = await settle(gnl.runWorkflow('wf', input as never, { ...o, resume: { ok: true } } as never));
        expect(r.status, 'UNCHANGED (as on the base): the resume is admitted and completes').toBe('completed');
        return w.k7b();
      };

      if (!shape.sameDoors || shape.sameDoors.includes(door as Door)) {
        it(`${name} / ${door}: the same content in process — no warning`, async () => {
          expect(await attempt(shape.same ?? shape.x), 'same content: silent').toEqual([]);
        });
      }

      if (jsonOf(shape.x()) !== undefined) {
        it(`${name} / ${door}: the same content round-tripped through JSON — no warning`, async () => {
          expect(await attempt(() => jsonOf(shape.x())!.json), 'what a JSON door hands back is the same content: silent').toEqual([]);
        });
      }

      const expected = shape.silentOn?.includes(door as Door) ? 0 : (shape.warns ?? 1);
      it(`${name} / ${door}: really different content — ${expected === 0 ? 'no warning (named silence)' : 'ONE warning'}`, async () => {
        const said = await attempt(shape.y);
        expect(said.length, expected === 0 ? 'a silence B39/B95/B102 name' : 'other content: warned once').toBe(expected);
      });
    }
  }
});
