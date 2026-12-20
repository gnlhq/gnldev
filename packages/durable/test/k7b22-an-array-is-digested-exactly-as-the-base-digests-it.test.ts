// K-7b B120 (after `k7b-dogrulama-11.md`, findings 1 and 2; B113). B117 is WITHDRAWN: the array branch calls `value.map(cb)` exactly
// as the K-7a base `eec73f07` did. For every array input the user code that runs is the base's — the same `map` reads, the same
// `call` reads (none), the same function-Proxy traps — and the digest is the base's, or the failure is the base's error name AND
// message. The base side is MEASURED (`k7b22/base-observations.ts`).
// EXPECTED RED on the tip c29c3f4e (measured): ownMapOwnCall / ownMapProtoCall / nestedOwnMapOwnCall run the user's `call` instead of
// `map` and digest differently; mapFnProxy takes an extra `get:call` trap; mapUndefined / map5 / nullProtoArray fail with
// "Cannot read properties of undefined (reading 'call')" or "map.call is not a function" instead of "value.map is not a function"
// (directly and as the `critical` / `workKey` start's error).
import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import { captureWarnings, type Captured } from './k7b2/capture.js';
import { journalStores } from './k7b15/rig.js';
import { PARITY, PARITY_ERRORS, direct, gate, jsonOf, type Log } from './k7b22/shapes.js';
import { BASE } from './k7b22/base-observations.js';
import { contentFingerprint } from '../src/hash.js';

let w: Captured;
const ends: Array<() => unknown> = [];
beforeEach(() => { w = captureWarnings(); });
afterEach(async () => { w.restore(); for (const e of ends.splice(0).reverse()) await e(); });

/** Events of the input Proxies (`arr.*`, `obj.*`): a non-plain start may add the reads of one JSON-form digest (`contentFingerprint`, B102/B110). */
const isProxyEvent = (e: string) => e.startsWith('arr.') || e.startsWith('obj.');
const outsideProxy = (log: Log) => log.filter((e) => !isProxyEvent(e));
const jsonFormDigestLog = (name: string): Log => { const log: Log = []; try { contentFingerprint(PARITY[name]!(log)); } catch { /* the reads are what count */ } return log; };
const count = (log: Log) => log.reduce<Record<string, number>>((m, e) => ({ ...m, [e]: (m[e] ?? 0) + 1 }), {});

describe('K-7b B120/B113: argsHash and stableStringify run the base\'s user code on every array input and give its digest or its error', () => {
  for (const name of Object.keys(PARITY)) {
    it(`${name}: same result and the same user code, in order, as the base`, () => {
      const got = direct(PARITY[name]!);
      expect(got.argsHash, `${name}: argsHash`).toEqual(BASE[name]!.direct.argsHash);
      expect(got.stableStringify, `${name}: stableStringify`).toEqual(BASE[name]!.direct.stableStringify);
    });
  }
  it('the base\'s message for an array without a callable map is "value.map is not a function"', () => {
    for (const name of PARITY_ERRORS) expect(BASE[name]!.direct.argsHash.result, name).toBe('ERR TypeError: value.map is not a function');
  });
  it('no `call` is read off the map function: the user\'s own `call` and a prototype `call` never run', () => {
    for (const name of ['ownMapOwnCall', 'ownMapProtoCall', 'nestedOwnMapOwnCall']) {
      const log = direct(PARITY[name]!).argsHash.log;
      expect(log, `${name}: map ran, as on the base`).toContain('map');
      expect(log.filter((e) => e === 'ownCall' || e === 'protoCall'), `${name}: no call ran`).toEqual([]);
    }
    expect(direct(PARITY.mapFnProxy!).argsHash.log, 'mapFnProxy: only the apply trap, as on the base').toEqual(['mapFn.apply']);
  });
});

describe.each(journalStores(ends))('K-7b B120/B113: the critical and workKey doors run the base\'s user code on these arrays — %s', (_store, make) => {
  for (const door of ['critical', 'workKey'] as const) {
    for (const name of Object.keys(PARITY)) {
      it(`${door}, ${name}: start and resume end as on the base, with the base's error text; the same content never warns`, async () => {
        for (const mode of ['json', 'same'] as const) {
          const x = PARITY[name]!;
          const got = await gate(make, door, x, mode === 'json' ? () => jsonOf(x([])) : x, w);
          const want = BASE[name]!.gate[`${door}/${mode}`]!;
          const at = `${door} ${name} ${mode}`;
          expect({ start: got.start, resume: got.resume, steps: got.steps }, `${at}: outcome, error text and steps as on the base`).toEqual({ start: want.start, resume: want.resume, steps: want.steps });
          expect(got.warnings, `${at}: the same content does not warn`).toBe(0);
          // user code outside the input Proxy: exactly the base's (the JSON form never touches `map` or its function)
          expect(outsideProxy(got.startLog), `${at}: start runs the base's user code`).toEqual(outsideProxy(want.startLog));
          expect(outsideProxy(got.resumeLog), `${at}: resume runs the base's user code`).toEqual(outsideProxy(want.resumeLog));
          // the input Proxy's traps: the base's, plus at most one JSON-form digest's (non-plain input, B102/B110)
          const j = count(jsonFormDigestLog(name));
          for (const [side, g, b] of [['start', got.startLog, want.startLog], ['resume', got.resumeLog, want.resumeLog]] as const) {
            const gc = count(g.filter(isProxyEvent)), bc = count(b.filter(isProxyEvent));
            for (const [ev, n] of Object.entries(gc)) expect(n, `${at}: ${side} trap ${ev} at most the base plus one JSON-form digest`).toBeLessThanOrEqual((bc[ev] ?? 0) + (j[ev] ?? 0));
          }
        }
      });
    }
  }
});
