// K-7b B102 (13th pass): on `critical` / `workKey` a resume with input is compared as the store keeps the content, with
// no false warning. Plain start + same plain resume: silent. Plain start + different plain resume: ONE warning.
// Date start + the same content as JSON text: silent. Date start + truly different content: ONE warning.
// ACCEPTED SILENCE (B95/B102): a plain recorded input resumed with a non-plain one (a Date) says nothing.
import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import { createGnl } from '../src/registry.js';
import { captureWarnings, type Captured } from './k7b2/warnings.js';
import { expectNotFinishedSentence } from './k7b12/sentence.js';
import { askWorkflow, journalStores, optsOf, presetOf, settle, unique, type Kind } from './k7b15/rig.js';

let w: Captured;
const ends: Array<() => unknown> = [];
beforeEach(() => { w = captureWarnings(); });
afterEach(async () => { w.restore(); for (const e of ends.splice(0).reverse()) await e(); });

const roundTrip = <T>(v: T): T => JSON.parse(JSON.stringify(v));
const KINDS: Kind[] = ['critical', 'workKey'];

describe.each(journalStores(ends))('K-7b B102: no false warning, accepted silences on critical / workKey — %s', (_store, make) => {
  for (const kind of KINDS) {
    const start = async (first: unknown) => {
      const j = await make();
      const gnl = createGnl({ journal: j, ...presetOf(kind), workflows: { wf: askWorkflow([]) } as never } as never);
      const o = optsOf(kind, unique());
      const r1 = await settle(gnl.runWorkflow('wf', first as never, o as never));
      expect(r1.status).toBe('suspended');
      w.clear();
      const resume = (input: unknown) => settle(gnl.runWorkflow('wf', input as never, { ...o, resume: { ok: true } } as never));
      return { resume, o };
    };

    it(`${kind}: plain start + the same plain resume — no warning`, async () => {
      const { resume } = await start({ amount: 5, note: 'a' });
      const r = await resume({ amount: 5, note: 'a' });
      expect(r.status).toBe('completed');
      expect(w.k7b(), 'nothing new: silent').toEqual([]);
    });

    it(`${kind}: plain start + a different plain resume — ONE warning`, async () => {
      const { resume, o } = await start({ amount: 5, note: 'a' });
      const r = await resume({ amount: 6, note: 'a' });
      expect(r.status, 'admitted as on the base').toBe('completed');
      const said = w.k7b();
      expect(said.length, 'other content: warned once').toBe(1);
      expectNotFinishedSentence(said[0]!, (o as { runId?: string }).runId ?? r.runId ?? '');
    });

    it(`${kind}: Date start + the same content round-tripped through JSON — no warning`, async () => {
      const { resume } = await start({ amount: 5, at: new Date(0) });
      const r = await resume(roundTrip({ amount: 5, at: new Date(0) }));
      expect(r.status).toBe('completed');
      expect(w.k7b(), 'a Date and its ISO text are the same content: silent').toEqual([]);
    });

    it(`${kind}: Date start + truly different content — ONE warning`, async () => {
      const { resume, o } = await start({ amount: 5, at: new Date(0) });
      const r = await resume(roundTrip({ amount: 5, at: new Date(1e12) }));
      expect(r.status).toBe('completed');
      const said = w.k7b();
      expect(said.length, 'other content: warned once').toBe(1);
      expectNotFinishedSentence(said[0]!, (o as { runId?: string }).runId ?? r.runId ?? '');
    });

    it(`${kind}: plain recorded + a non-plain resume (a Date) — no warning (accepted silence)`, async () => {
      const { resume } = await start({ amount: 5, at: '1970-01-01T00:00:00.000Z' });
      const r = await resume({ amount: 5, at: new Date(0) });
      expect(r.status).toBe('completed');
      expect(w.k7b(), 'B95/B102 accepted silence: cannot compare a plain record with a non-plain input, so nothing is said').toEqual([]);
    });
  }
});
