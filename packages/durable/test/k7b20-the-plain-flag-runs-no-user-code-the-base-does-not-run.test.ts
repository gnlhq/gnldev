// K-7b round 16, B113 (finding 1 of `k7b-dogrulama-9.md`; B103, B110, B111): the "plain" flag that K-7b takes in `argsHash`'s one
// walk runs NO user code the base does not run. On the tip 0844932e it reads `Symbol.toStringTag` (via `Object.prototype.toString`)
// and `toJSON` on every object, before the built-in branches, so an input the K-7a base `eec73f07` digests without trouble is
// refused: a throwing `Symbol.toStringTag` getter, a Date or Map whose `toJSON` is a throwing getter, a Proxy that throws only on
// `Symbol.toStringTag`; a revoked Proxy is refused with another message ("Object.prototype.toString" for "getPrototypeOf"); and a
// `toJSON` getter is read twice where the base reads it once, a `Symbol.toStringTag` getter once where the base never reads it.
// This hits `argsHash` / `stableStringify` directly (tool keys, MCP keys, cache, scheduler, lab all digest through them) and the
// `critical` / `workKey` workflow doors; the raw-id door takes no digest on the base and must not refuse anything either.
//
// What "as the base" means here, all MEASURED on `eec73f07` (`base-observations.ts`, the same `observe.ts` run on a detached
// worktree of K-7a): the digest (or the error NAME AND MESSAGE) and the getter call counts of `argsHash` / `stableStringify` are
// identical; on `critical` / `workKey`, start and resume (four ways: same input twice, input then plain, plain then input,
// none then input) end the same way with the same steps run, no `Symbol.toStringTag` getter or trap ever runs, and the hooks run
// as often as the base ran them — for input the digest sees as plain exactly; for input that is non-plain by its type (a Date, a
// Map) at most that plus the reads of ONE `JSON.stringify` of the same input, the single extra JSON-form digest B102/B110 allow.
// The raw-id door refuses nothing, runs no `Symbol.toStringTag` getter, and reads `toJSON` at most as often as one `JSON.stringify`
// (the K-7a fingerprint of that door, B85; its other reads are not B113's business).
//
// EXPECTED RED on the tip 0844932e (measured): the direct cells of tagThrows, dateToJSONGetterThrows, mapToJSONGetterThrows,
// proxyThrowTag, tagThrowsTop (digest refused), revoked (message), toJSONGetterCount, proxyCountAll (toJSON read twice) and every
// shape with a counted tag getter or trap (tagGetterCount, tagString, dateTagGetterCount, proxyDateCountAll, proxyCountAll); the
// critical / workKey cells of the same shapes (the run is refused instead of suspending, a tag getter runs).
// proxyCountGopd goes one step past the verifier's probes, on B113's own words ("runs NO user code the base does not run"): the
// tip's `hasOwnProperty('__proto__')` calls a Proxy's `getOwnPropertyDescriptor` trap for a key the base never asks about (base 1
// call, for `a`; tip 2); the correct fix notes a `__proto__` key in the key loop the digest already runs.
// The old suite does not see it (verifier mutation N15, a try/catch around the tag read, left 2458 tests green): the cells that
// separate the correct fix (no user code run) from a try/catch that swallows the error are the call counts, see k7b-testler.md "16. tur".
import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import { captureWarnings, type Captured } from './k7b2/warnings.js';
import { journalStores, type Kind } from './k7b15/rig.js';
import { COMBOS, SHAPES, direct, gate, zero } from './k7b20/observe.js';
import { BASE } from './k7b20/base-observations.js';

let w: Captured;
const ends: Array<() => unknown> = [];
beforeEach(() => { w = captureWarnings(); });
afterEach(async () => { w.restore(); for (const e of ends.splice(0).reverse()) await e(); });

const NAMES = Object.keys(SHAPES);
/**
 * Non-plain by its type: a Date or a Map is tagged in the digest, so K-7b takes the one extra JSON-form digest for it. Since B120
 * revised an object Proxy is non-plain too (the object allow-list: not a Proxy, checked first), so every object Proxy shape here
 * gets the same budget — the base's reads plus one `JSON.stringify` (B102/B110). The existing rule, applied to a newly non-plain shape.
 */
const NON_PLAIN = new Set(['dateToJSONGetterThrows', 'mapToJSONGetterThrows', 'dateTagGetterCount', 'dateToJSONGetterCount', 'proxyDateCountAll', 'date',
  'proxyThrowTag', 'revoked', 'proxyThrowToJSON', 'proxyCountAll', 'proxyCountGopd',
  // B121: an own `toJSON` of any kind (here an own getter) is non-plain — the same budget
  'toJSONGetterCount']);
/** The reads one `JSON.stringify` of a fresh copy of the input makes (the JSON-form digest's own cost). */
const jsonReads = (name: string) => { const c = zero(); try { JSON.stringify(SHAPES[name]!(c)); } catch { /* the reads are what counts */ } return c; };

describe('K-7b B113: argsHash and stableStringify digest what the base digests, running what the base runs', () => {
  for (const name of NAMES) {
    it(`${name}: same result (or error name and message) and same hook call counts as the base`, () => {
      expect(direct(name)).toEqual(BASE[name]!.direct);
    });
  }
  it('a revoked Proxy keeps the base message: the base refuses it at its first check, not at a K-7b one', () => {
    const r = Proxy.revocable({ a: 1 }, {}); r.revoke();
    let reference = '';
    try { Object.getPrototypeOf(r.proxy); } catch (e) { reference = (e as Error).message; }
    expect(reference).not.toBe('');
    expect(BASE.revoked!.direct.argsHash.result).toBe(`ERR TypeError: ${reference}`);
    expect(direct('revoked').argsHash.result).toBe(`ERR TypeError: ${reference}`);
  });
});

describe.each(journalStores(ends))('K-7b B113: the workflow doors take what the base takes, running what the base runs — %s', (_store, make) => {
  for (const door of ['critical', 'workKey', 'raw'] as Kind[]) {
    for (const name of NAMES) {
      it(`${door}, ${name}: start and resume end as on the base; no tag getter runs; hooks run no more often than the base allows`, async () => {
        const j = jsonReads(name);
        for (const combo of COMBOS) {
          const got = await gate(make, door, combo, name, w);
          const at = `${door} ${name} ${combo}`;
          expect(got.startCalls.tag, `${at}: no Symbol.toStringTag getter or trap runs on start`).toBe(0);
          expect(got.resumeCalls.tag, `${at}: no Symbol.toStringTag getter or trap runs on resume`).toBe(0);
          if (door === 'raw') {
            const want = BASE[name]!.raw[combo]!;
            expect({ start: got.start, resume: got.resume, steps: got.steps }, `${at}: the raw-id door refuses nothing, as on the base`).toEqual(want);
            for (const c of [got.startCalls, got.resumeCalls]) {
              expect(c.toJSON, `${at}: toJSON read at most as often as one JSON.stringify reads it`).toBeLessThanOrEqual(j.toJSON);
            }
            continue;
          }
          const want = BASE[name]!.gate[combo]!;
          expect({ start: got.start, resume: got.resume, steps: got.steps }, `${at}: outcome, error name AND message, steps as on the base`).toEqual({ start: want.start, resume: want.resume, steps: want.steps });
          for (const [side, g, b] of [['start', got.startCalls, want.startCalls], ['resume', got.resumeCalls, want.resumeCalls]] as const) {
            for (const hook of ['toJSON', 'get'] as const) {
              if (NON_PLAIN.has(name)) expect(g[hook], `${at}: ${side} reads ${hook} at most as the base plus one JSON.stringify`).toBeLessThanOrEqual(b[hook] + j[hook]);
              else expect(g[hook], `${at}: ${side} reads ${hook} exactly as often as the base`).toBe(b[hook]);
            }
          }
        }
      });
    }
  }
});
