// K-7b round 13, B96 (finding 3; B89) + the guard for mutation W2 (B99): a canceled run resumed with other input on the
// `critical` and `workKey` paths is refused with `RunCanceledError` — as on the raw-id path — so it is told the run was
// canceled by the refusal itself, and nothing is warned about its input. And the sentence of a call that ran
// is chosen only from what was known when the call BEGAN: a cancel that arrives in the middle of a call does not choose it
// (the B75 sentence is said — true in every case; B86/B89, `k7b-dogrulama-6.md` W2).
import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import { cancelWorkflowRun } from '@gnldev/workflow';
import { createGnl } from '../src/registry.js';
import { captureWarnings, type Captured } from './k7b2/warnings.js';
import { expectNotFinishedSentence } from './k7b12/sentence.js';
import { askWorkflow, journalStores, optsOf, presetOf, settle, slowGate, unique, viewFor, type Kind } from './k7b15/rig.js';

let w: Captured;
const ends: Array<() => unknown> = [];
beforeEach(() => { w = captureWarnings(); });
afterEach(async () => { w.restore(); for (const e of ends.splice(0).reverse()) await e(); });
const KINDS: Kind[] = ['critical', 'workKey', 'raw'];

describe.each(journalStores(ends))('K-7b B96: a canceled run resumed with other input — %s', (_store, make) => {
  for (const kind of KINDS) {
    it(`${kind}: refused as canceled; no step runs; no word about the input`, async () => {
      const seen: unknown[] = []; const j = await make();
      const gnl = createGnl({ journal: j, ...presetOf(kind), workflows: { wf: askWorkflow(seen) } as never } as never);
      const o = optsOf(kind, unique());
      const r1 = await settle(gnl.runWorkflow('wf', { amount: 5 }, o as never));
      expect(r1.status).toBe('suspended');
      const id = r1.runId!;
      await cancelWorkflowRun(viewFor(j, o), id, 'operator');
      w.clear();
      const r2 = await settle(gnl.runWorkflow('wf', { amount: 500 }, { ...o, resume: { ok: true } } as never));
      expect(r2, 'refused: the run was canceled').toEqual({ status: 'error', error: 'RunCanceledError' });
      expect(seen, 'UNCHANGED: no step ran for the new input').toEqual([]);
      expect(w.k7b(), 'the refusal is the answer: no warning about the input beside it').toEqual([]);
    });
  }
});

describe.each(journalStores(ends))('K-7b B99 (W2): a cancel that arrives in the middle of the call does not choose the sentence — %s', (_store, make) => {
  for (const kind of KINDS) {
    it(`${kind}: resumed with other input, canceled while its slow step runs — the B75 sentence (not "the run was canceled")`, async () => {
      const seen: unknown[] = []; const j = await make(); const gate = slowGate();
      const gnl = createGnl({ journal: j, ...presetOf(kind), workflows: { wf: askWorkflow(seen, 0, gate) } as never } as never);
      const o = optsOf(kind, unique());
      const r1 = await settle(gnl.runWorkflow('wf', { amount: 5 }, o as never));
      expect(r1.status).toBe('suspended');
      const id = r1.runId!;
      w.clear();
      const p = settle(gnl.runWorkflow('wf', { amount: 500 }, { ...o, resume: { ok: true } } as never));
      // Order, not time: cancel only once the resume is inside its `slow` step, and hold the step open until then.
      let r2: Awaited<typeof p>;
      try {
        const first = await Promise.race([gate.started.then(() => 'slow-started' as const), p.then((r) => ({ settledFirst: r }))]);
        if (first !== 'slow-started') throw new Error(`the resume call settled (${JSON.stringify(first.settledFirst)}) before its slow step started`);
        await cancelWorkflowRun(viewFor(j, o), id, 'operator');
      } finally { gate.release(); }
      r2 = await p;
      expect(seen.some((s) => (s as { ask?: unknown }).ask === 500), 'precondition: the resume ran its first step with the new input').toBe(true);
      expect(r2.status, 'the call ended (canceled at the next boundary, or completed): never an error').not.toBe('error');
      const said = w.k7b();
      expect(said.length, 'warned once').toBe(1);
      expectNotFinishedSentence(said[0]!, id);
      expect(said[0], 'the cancel was not known when the call began').not.toMatch(/\bthe run was canceled\b|\bno step runs for the new input\b/i);
    });
  }
});
