// K-7b round 17 (tenth verification, `k7b-dogrulama-10.md`; rulings B117, B118).
//
// B117 (finding 1): an array whose `map` is user code — a subclass overriding `map`, a Proxy lying on `map`, a Proxy lying on
// `has` — is NON-plain: the digest reads it through `map` / `has`, JSON reads it by index, so the digest and the JSON form of the
// same content differ. A start with such input and a resume with the SAME content JSON-round-tripped (what the store keeps) must
// not warn on any door (`critical`, `workKey`, raw id); content that really differs warns exactly once. Detecting it must not run
// more user code than the base: trap and getter counts equal the K-7a base `eec73f07` (`base-observations.ts`, measured there).
// EXPECTED RED on the tip 973dd7a1 (measured): the `json` cells of arrMapOverride, pxArrGetMap, pxArrLyingHas on `critical` and
// `workKey` (one warning for the same content). The raw-id door never warned for them.
//
// B118 (finding 2): when `toJSON` is a FUNCTION behind a counting getter / trap, it is read exactly as often as the base reads it
// (direct digest: equal; on a door: the base plus the one `JSON.stringify` the non-plain JSON-form digest costs, B102/B110). The
// k7b20 shapes all returned `undefined` from the getter, so mutation M8 (a second read of `toJSON` in that branch of `hash.ts`)
// stayed green; these cells enter that branch and turn it red (see `k7b-testler.md` "17. tur").
import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import { captureWarnings, type Captured } from './k7b2/warnings.js';
import { journalStores, type Kind } from './k7b15/rig.js';
import { MODES, SHAPES, direct, gate, jsonReads, zero, type Counts } from './k7b21/observe.js';
import { BASE } from './k7b21/base-observations.js';

let w: Captured;
const ends: Array<() => unknown> = [];
beforeEach(() => { w = captureWarnings(); });
afterEach(async () => { w.restore(); for (const e of ends.splice(0).reverse()) await e(); });

const NAMES = Object.keys(SHAPES);
const HOOKS = Object.keys(zero()) as Array<keyof Counts>;
/** The shapes whose same-content JSON-form resume must not warn (every one: plain or not, the content is the same). */
const USER_MAP = ['arrMapOverride', 'pxArrGetMap', 'pxArrLyingHas'];
const TO_JSON_FN = ['toJSONFnGetter', 'proxyToJSONFn'];

describe('K-7b B117/B118: argsHash and stableStringify run what the base runs on these inputs', () => {
  for (const name of NAMES) {
    it(`${name}: same digest and exactly the base's trap / getter counts`, () => {
      expect(direct(name)).toEqual(BASE[name]!.direct);
    });
  }
  it('B118: a toJSON that is a function is read once, as on the base (not twice)', () => {
    for (const name of TO_JSON_FN) {
      expect(BASE[name]!.direct.argsHash.calls.toJSON, `${name}: the base reads it once`).toBe(1);
      expect(direct(name).argsHash.calls.toJSON, `${name}: argsHash reads it once`).toBe(1);
      expect(direct(name).stableStringify.calls.toJSON, `${name}: stableStringify reads it once`).toBe(1);
    }
  });
});

describe.each(journalStores(ends))('K-7b B117/B118: the workflow doors — %s', (_store, make) => {
  for (const door of ['critical', 'workKey', 'raw'] as Kind[]) {
    for (const name of NAMES) {
      it(`${door}, ${name}: same content (JSON round-tripped or live) never warns; other content warns once; hooks run as on the base`, async () => {
        const j = jsonReads(name);
        for (const mode of MODES) {
          const got = await gate(make, door, mode, name, w);
          const want = BASE[name]!.gate[`${door}/${mode}`]!;
          const at = `${door} ${name} ${mode}`;
          expect({ start: got.start, resume: got.resume, steps: got.steps }, `${at}: outcome and steps as on the base`).toEqual({ start: want.start, resume: want.resume, steps: want.steps });
          expect(got.warnings, `${at}: ${mode === 'differs' ? 'content that really differs warns once' : 'the same content does not warn'}`).toBe(mode === 'differs' ? 1 : 0);
          const sides = mode === 'json' ? ([['start', got.startCalls, want.startCalls]] as const) : ([['start', got.startCalls, want.startCalls], ['resume', got.resumeCalls, want.resumeCalls]] as const);
          for (const [side, g, b] of sides) {
            for (const hook of HOOKS) {
              if (door === 'raw') expect(g[hook], `${at}: ${side} reads ${hook} at most as often as one JSON.stringify (the raw-id fingerprint, B85)`).toBeLessThanOrEqual(j[hook]);
              else if (USER_MAP.includes(name) && (hook === 'map' || hook === 'has' || hook === 'ownKeys' || hook === 'gopd')) expect(g[hook], `${at}: ${side} runs the ${hook} trap exactly as often as the base`).toBe(b[hook]);
              else expect(g[hook], `${at}: ${side} reads ${hook} at most as the base plus one JSON.stringify`).toBeLessThanOrEqual(b[hook] + j[hook]);
            }
          }
        }
        // Three modes, each a start + resume (+ a second run) on one store: the first cell on a real database pays its cold start too.
      }, 120_000);
    }
  }
});
