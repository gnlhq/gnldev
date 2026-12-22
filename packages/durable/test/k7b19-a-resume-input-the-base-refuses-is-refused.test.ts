// K-7b round 15, B110 (finding 1 of `k7b-dogrulama-8.md`; B106): on a `critical` / `workKey` RESUME that brings input, the
// base's `argsHash` of the new input is taken as the base takes it, so an input the base refuses to digest — a `toJSON` that
// returns itself (TypeError), nesting deeper than `argsHash` goes (~1100 levels: RangeError) — is refused with the same error
// type and no step runs, and nothing is warned. Measured on the K-7a base `eec73f07` and on main `7cfef901` (own detached
// worktrees, `.verify8/resume8.mts` and `deep8.mts`): every cell below throws exactly these error types, `seen` stays empty.
// A run STARTED with non-plain input (a Date: the record keeps the JSON-form `inputHash`) is the case the tip gets wrong:
// `workflowResumeChanged` takes the JSON fingerprint, which succeeds, and never takes `argsHash`, so the step runs and the call
// is warned. A run started with plain input already behaves as the base (those cells are green on the tip).
// A run started with NO input keeps neither digest on its record: the base's digest of the resume input is the last line of
// `workflowResumeChanged` (mutation M7 of the verifier deletes it; the cells 'started with no input' are the ones that turn red).
// Resume with a normal different input still gives ONE warning; the same content gives none.
// EXPECTED RED on the tip 80c08134: every cell whose run was started with a Date input (the base refuses, the tip resumes); the no-input and plain cells are green on the tip.
import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import { createGnl } from '../src/registry.js';
import { captureWarnings, type Captured } from './k7b2/warnings.js';
import { askWorkflow, journalStores, optsOf, presetOf, settle, unique, type Kind } from './k7b15/rig.js';

let w: Captured;
const ends: Array<() => unknown> = [];
beforeEach(() => { w = captureWarnings(); });
afterEach(async () => { w.restore(); for (const e of ends.splice(0).reverse()) await e(); });

const selfToJSON = () => { const o: any = { a: 1 }; o.toJSON = function () { return this; }; return { t: o }; };
const deep = (n: number) => { let o: any = { leaf: 1 }; for (let i = 0; i < n; i++) o = { c: o }; return o; };
/** The error type the base (and K-7a) give for each input `argsHash` refuses, measured. */
const REFUSED: Array<[string, () => unknown, string]> = [
  ['a toJSON that returns itself', selfToJSON, 'TypeError'],
  ['1500 levels of nesting', () => deep(1500), 'RangeError'],
  ['2500 levels of nesting', () => deep(2500), 'RangeError'],
];
const STARTS: Array<[string, () => unknown]> = [['no input', () => undefined], ['plain input', () => ({ a: 1 })], ['a Date in the input', () => ({ at: new Date(0) })]];
const DOORS: Kind[] = ['critical', 'workKey'];

describe.each(journalStores(ends))('K-7b B110: a resume the base refuses is refused — %s', (_store, make) => {
  for (const door of DOORS) {
    for (const [startName, start] of STARTS) {
      for (const [what, bad, errorName] of REFUSED) {
        it(`${door}, started with ${startName}, resumed with ${what}: ${errorName}, no step runs, no warning`, async () => {
          const seen: unknown[] = [];
          const gnl = createGnl({ journal: await make(), ...presetOf(door), workflows: { wf: askWorkflow(seen) } as never } as never);
          const o = optsOf(door, unique());
          expect((await settle(gnl.runWorkflow('wf', start() as never, o as never))).status, 'the first call suspends at its first step').toBe('suspended');
          w.clear();
          const r = await settle(gnl.runWorkflow('wf', bad() as never, { ...o, resume: { ok: true } } as never));
          expect(r, 'as on the base: the input is refused, with its error type').toEqual({ status: 'error', error: errorName });
          expect(seen, 'no step ran for the refused call').toEqual([]);
          expect(w.k7b(), 'a refused call says nothing').toEqual([]);
        });
      }
    }

    it(`${door}: after the refused resume the run is still there — a normal resume completes`, async () => {
      const seen: unknown[] = [];
      const gnl = createGnl({ journal: await make(), ...presetOf(door), workflows: { wf: askWorkflow(seen) } as never } as never);
      const o = optsOf(door, unique());
      await settle(gnl.runWorkflow('wf', { at: new Date(0) } as never, o as never));
      expect((await settle(gnl.runWorkflow('wf', selfToJSON() as never, { ...o, resume: { ok: true } } as never))).error).toBe('TypeError');
      const ok = await settle(gnl.runWorkflow('wf', { at: new Date(0) } as never, { ...o, resume: { ok: true } } as never));
      expect(ok.status).toBe('completed');
    });

    for (const [startName, start, differs, same] of [
      ['plain input', () => ({ amount: 1 }), () => ({ amount: 2 }), () => ({ amount: 1 })],
      ['a Date in the input', () => ({ amount: 1, at: new Date(0) }), () => ({ amount: 1, at: new Date(5) }), () => JSON.parse(JSON.stringify({ amount: 1, at: new Date(0) }))],
    ] as Array<[string, () => unknown, () => unknown, () => unknown]>) {
      it(`${door}, started with ${startName}: a normal different input on resume is still warned once`, async () => {
        const gnl = createGnl({ journal: await make(), ...presetOf(door), workflows: { wf: askWorkflow([]) } as never } as never);
        const o = optsOf(door, unique());
        await settle(gnl.runWorkflow('wf', start() as never, o as never));
        w.clear();
        expect((await settle(gnl.runWorkflow('wf', differs() as never, { ...o, resume: { ok: true } } as never))).status).toBe('completed');
        expect(w.k7b().length, 'other content: one warning').toBe(1);
      });
      it(`${door}, started with ${startName}: the same content on resume says nothing`, async () => {
        const gnl = createGnl({ journal: await make(), ...presetOf(door), workflows: { wf: askWorkflow([]) } as never } as never);
        const o = optsOf(door, unique());
        await settle(gnl.runWorkflow('wf', start() as never, o as never));
        w.clear();
        expect((await settle(gnl.runWorkflow('wf', same() as never, { ...o, resume: { ok: true } } as never))).status).toBe('completed');
        expect(w.k7b(), 'same content: silent').toEqual([]);
      });
    }
  }
});
