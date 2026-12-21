// K-7b round 13, B95 (finding 2 of `k7b-dogrulama-6.md`; B36, B39) + the guard for mutation R4 (B99): a workflow resume that
// brings input is compared on the `critical` and `workKey` paths against the same thing as the raw-id path — the content
// as the store keeps it (the fingerprint of its serialised form), never `argsHash` of the live object. A `Date` and its
// ISO text are the same content: no warning. The same content again is not warned either (R4). Truly different content:
// ONE warning. A run whose only record is the base's (`argsHash` of the first live input, no content fingerprint): the
// engine cannot be sure — it says NOTHING. Measured on the base: no resume is ever compared, so never a warning.
// EXPECTED RED on the tip 7466225b: the Date/ISO cells and the base-record-only cell (they compare `argsHash`).
import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import { createGnl } from '../src/registry.js';
import { scopeOf } from '../src/store-scope.js';
import { engineOf } from '../src/store/port.js';
import type { MongoEngine } from '../src/store/mongo-engine.js';
import { rowOf } from './store/admission/fixture.js';
import { captureWarnings, type Captured } from './k7b2/warnings.js';
import { expectNotFinishedSentence } from './k7b12/sentence.js';
import { askWorkflow, journalStores, optsOf, presetOf, settle, unique, viewFor, type Kind } from './k7b15/rig.js';

let w: Captured;
const ends: Array<() => unknown> = [];
beforeEach(() => { w = captureWarnings(); });
afterEach(async () => { w.restore(); for (const e of ends.splice(0).reverse()) await e(); });

const KINDS: Kind[] = ['critical', 'workKey', 'raw'];
const roundTrip = <T>(v: T): T => JSON.parse(JSON.stringify(v));

describe.each(journalStores(ends))('K-7b B95: a resume with input is compared as the store keeps the content — %s', (_store, make) => {
  for (const kind of KINDS) {
    const rig = async (seen: unknown[]) => {
      const j = await make();
      const gnl = createGnl({ journal: j, ...presetOf(kind), workflows: { wf: askWorkflow(seen) } as never } as never);
      const o = optsOf(kind, unique());
      return { j, gnl, o };
    };

    it(`${kind}: started with a Date, resumed with the same content as JSON text — no warning, the resume completes`, async () => {
      const seen: unknown[] = []; const { gnl, o } = await rig(seen);
      const at = new Date(0);
      const r1 = await settle(gnl.runWorkflow('wf', { amount: 5, at }, o as never));
      expect(r1.status).toBe('suspended');
      w.clear();
      const r2 = await settle(gnl.runWorkflow('wf', roundTrip({ amount: 5, at }), { ...o, resume: { ok: true } } as never));
      expect(r2.status, 'UNCHANGED (as on the base): the resume completes').toBe('completed');
      expect(r2.output).toEqual({ charged: 5 });
      expect(w.k7b(), 'B39/B95: a Date and its ISO text are the same content — no warning').toEqual([]);
    });

    it(`${kind}: resumed with the very same content — no warning (what a same-input resume must never be told)`, async () => {
      const seen: unknown[] = []; const { gnl, o } = await rig(seen);
      await settle(gnl.runWorkflow('wf', { amount: 5, note: 'a' }, o as never));
      w.clear();
      const r2 = await settle(gnl.runWorkflow('wf', { amount: 5, note: 'a' }, { ...o, resume: { ok: true } } as never));
      expect(r2.status).toBe('completed');
      expect(w.k7b(), 'B36: nothing new — no warning').toEqual([]);
    });

    it(`${kind}: started with a Date, resumed with truly different content — ONE warning, the B75 sentence`, async () => {
      const seen: unknown[] = []; const { gnl, o } = await rig(seen);
      await settle(gnl.runWorkflow('wf', { amount: 5, at: new Date(0) }, o as never));
      w.clear();
      const r2 = await settle(gnl.runWorkflow('wf', roundTrip({ amount: 5, at: new Date(1e12) }), { ...o, resume: { ok: true } } as never));
      expect(r2.status, 'UNCHANGED: admitted as on the base').toBe('completed');
      const said = w.k7b();
      expect(said.length, 'B95: other content — warned once').toBe(1);
      expectNotFinishedSentence(said[0]!, (o as { runId?: string }).runId ?? r2.runId ?? '');
      // once per identity per process
      await settle(gnl.runWorkflow('wf', { amount: 9 }, { ...o, resume: { ok: true } } as never));
      expect(w.k7b().length, 'B2: one warning per identity').toBe(1);
    });
  }

  for (const kind of ['critical', 'workKey'] as const) {
    it(`${kind}: a run whose only record is the base's (no content fingerprint): the engine cannot be sure — no warning, even for a Date's ISO text`, async () => {
      const seen: unknown[] = []; const j = await make();
      const gnl = createGnl({ journal: j, ...presetOf(kind), workflows: { wf: askWorkflow(seen) } as never } as never);
      const o = optsOf(kind, unique());
      const r1 = await settle(gnl.runWorkflow('wf', { amount: 5, at: new Date(0) }, o as never));
      const id = r1.runId!;
      // Make the run look like one the base wrote: the workflow start's own fingerprint (`run_details.wf_input_hash`) stays,
      // the K-7b content fingerprint on the birth record (`run_details.input_hash` and its form) goes.
      const sc = await scopeOf(viewFor(j, o), 't'); // a run born under an organization lives in that organization's scope
      const orgId = (o as { context?: { __gnl_orgId?: string } }).context?.__gnl_orgId ?? ''; // a bound view carries no `at.orgId`: the row's org is the run's
      const cols = { input_hash_form: 'text', input_hash: 'bytes', wf_input_hash: 'bytes' } as const;
      const hashes = async () => rowOf(sc.store, 'run_details', { org_id: orgId, run_id: id }, cols);
      expect(await hashes(), 'precondition: the run\'s detail row exists in the scope read').toBeDefined();
      expect((await hashes())?.input_hash, 'precondition: the K-7b content fingerprint is on the birth').toBeTruthy();
      const e = engineOf(sc.store);
      if (e.family === 'sql') {
        await e.query(`UPDATE ${e.dialect.table('run_details')} SET input_hash = NULL, input_hash_form = NULL WHERE org_id = $1 AND run_id = $2`, [orgId, id]);
      } else {
        await (e as MongoEngine).coll('run_details').updateOne({ org_id: orgId, run_id: id }, { $set: { input_hash: null, input_hash_form: null } });
      }
      expect((await hashes())?.input_hash, 'the content fingerprint is gone').toBeNull();
      expect((await hashes())?.wf_input_hash, 'precondition: the base record (the workflow start\'s own fingerprint) stays').toBeTruthy();
      w.clear();
      const r2 = await settle(gnl.runWorkflow('wf', roundTrip({ amount: 5, at: new Date(0) }), { ...o, resume: { ok: true } } as never));
      expect(r2.status).toBe('completed');
      expect(w.k7b(), 'B95: a false warning is worse than a missing one — only the base record: nothing is said').toEqual([]);
    });
  }
});
