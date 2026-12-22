// K-7b round 13, B96 (finding 3; B89) + the guard for mutation W2 (B99): a canceled run resumed with other input on the
// `critical` and `workKey` paths hears "the run was canceled; no step runs for the new input" — as on the raw-id path —
// because the warning is now given after admission, from the cancel flag the engine already read. And the sentence
// is chosen only from what was known when the call BEGAN: a cancel that arrives in the middle of a call does not choose it
// (the B75 sentence is said — true in every case; B86/B89, `k7b-dogrulama-6.md` W2).
// Measured on the base: no warning at all. EXPECTED RED on the tip 7466225b: the B96 cells for `critical` and `workKey`
// (they hear the B75 sentence); the raw-id cell and the mid-call cells are green there.
import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import { cancelWorkflowRun } from '@gnldev/workflow';
import { createGnl } from '../src/registry.js';
import { captureWarnings, type Captured } from './k7b2/warnings.js';
import { expectNotFinishedSentence } from './k7b12/sentence.js';
import { expectCanceledSentence } from './k7b14/sentences.js';
import { askWorkflow, journalStores, optsOf, presetOf, settle, sleep, unique, viewFor, type Kind } from './k7b15/rig.js';

let w: Captured;
const ends: Array<() => unknown> = [];
beforeEach(() => { w = captureWarnings(); });
afterEach(async () => { w.restore(); for (const e of ends.splice(0).reverse()) await e(); });
const KINDS: Kind[] = ['critical', 'workKey', 'raw'];

describe.each(journalStores(ends))('K-7b B96: a canceled run resumed with other input — %s', (_store, make) => {
  for (const kind of KINDS) {
    it(`${kind}: the cancel sentence, once; no step runs; the call returns canceled as on the base`, async () => {
      const seen: unknown[] = []; const j = await make();
      const gnl = createGnl({ journal: j, ...presetOf(kind), workflows: { wf: askWorkflow(seen) } as never } as never);
      const o = optsOf(kind, unique());
      const r1 = await settle(gnl.runWorkflow('wf', { amount: 5 }, o as never));
      expect(r1.status).toBe('suspended');
      const id = r1.runId!;
      await cancelWorkflowRun(viewFor(j, o), id, 'operator');
      w.clear();
      const r2 = await settle(gnl.runWorkflow('wf', { amount: 500 }, { ...o, resume: { ok: true } } as never));
      expect(r2.status, 'UNCHANGED: the run stays canceled').toBe('canceled');
      expect(seen, 'UNCHANGED: no step ran for the new input').toEqual([]);
      const said = w.k7b();
      expect(said.length, 'warned once').toBe(1);
      expectCanceledSentence(said[0]!, id);
    });
  }
});

describe.each(journalStores(ends))('K-7b B99 (W2): a cancel that arrives in the middle of the call does not choose the sentence — %s', (_store, make) => {
  for (const kind of KINDS) {
    it(`${kind}: resumed with other input, canceled while its slow step runs — the B75 sentence (not "the run was canceled")`, async () => {
      const seen: unknown[] = []; const j = await make();
      const gnl = createGnl({ journal: j, ...presetOf(kind), workflows: { wf: askWorkflow(seen, 400) } as never } as never);
      const o = optsOf(kind, unique());
      const r1 = await settle(gnl.runWorkflow('wf', { amount: 5 }, o as never));
      expect(r1.status).toBe('suspended');
      const id = r1.runId!;
      w.clear();
      const p = settle(gnl.runWorkflow('wf', { amount: 500 }, { ...o, resume: { ok: true } } as never));
      await sleep(150);
      await cancelWorkflowRun(viewFor(j, o), id, 'operator');
      const r2 = await p;
      expect(seen.some((s) => (s as { ask?: unknown }).ask === 500), 'precondition: the resume ran its first step with the new input').toBe(true);
      expect(r2.status, 'the call ended (canceled at the next boundary, or completed): never an error').not.toBe('error');
      const said = w.k7b();
      expect(said.length, 'warned once').toBe(1);
      expectNotFinishedSentence(said[0]!, id);
      expect(said[0], 'the cancel was not known when the call began').not.toMatch(/\bthe run was canceled\b|\bno step runs for the new input\b/i);
    });
  }
});
