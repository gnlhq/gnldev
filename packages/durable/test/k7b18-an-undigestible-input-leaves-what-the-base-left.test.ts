// K-7b round 14, B106 (finding 4 of `k7b-dogrulama-7.md`): an input that cannot be digested (a cycle, a top-level function, a
// top-level symbol) behaves on the `critical` / `workKey` path exactly as on the base 2cf7b992 — the same owner record is left
// behind and the same error types are thrown. Measured on the base (`.verify7/b78own.mts`, `b78prec.mts`, here):
//   * the first call throws `TypeError` AFTER the owner record (`<run>:input`) was written, so the run stays with its caller:
//     a foreign caller is then refused with `RunOwnerMismatchError`, the first caller carries on;
//   * a foreign caller who comes with an undigestible input to a run somebody else owns gets `RunOwnerMismatchError`,
//     never `TypeError`.
// The digest may move only if all of this holds. EXPECTED RED on the tip 97fb333a (measured): the digest is taken before
// `enterWorkflowRun`, so the failing first call leaves no owner record (`bob` gets the run, `alice` is then refused), and a
// foreign caller with such an input gets `TypeError`.
import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import { createGnl } from '../src/registry.js';
import { workflow, step } from '@gnldev/workflow';
import { scopeOf } from '../src/store-scope.js';
import { withOrg } from '../src/organization.js';
import { captureWarnings, type Captured } from './k7b2/warnings.js';
import { journalStores, settle, unique } from './k7b15/rig.js';

let w: Captured;
const ends: Array<() => unknown> = [];
beforeEach(() => { w = captureWarnings(); });
afterEach(async () => { w.restore(); for (const e of ends.splice(0).reverse()) await e(); });

const cyc = () => { const o: any = { a: 1 }; o.self = o; return o; };
const BAD: Array<[string, () => unknown]> = [['a cycle', cyc], ['a top-level function', () => () => 1], ['a top-level symbol', () => Symbol('s')]];
const wf = () => workflow<any>().then(step('s', async (x: any) => ({ got: x?.v ?? null })));
/**
 * The runs a journal's store holds (PL135: once the keys of the run records, `<id>:input` the owner record among them; the
 * owner record is now the run's `runs` row), the engine's own bookkeeping (`__…`) left out. Read from the store's run list.
 */
const keysOf = async (j: any): Promise<string[]> => {
  const s = await scopeOf(j, 't');
  return (await s.store.admission.listRuns({ ...s.at })).items.map((r) => r.runId).filter((k) => !/^__/.test(k)).sort();
};

describe.each(journalStores(ends))('K-7b B106: an input that cannot be digested — %s', (_store, make) => {
  for (const [what, bad] of BAD) {
    describe(`critical, ${what}`, () => {
      const rig = async () => {
        const j = await make();
        const gnl = createGnl({ journal: j, preset: 'critical', workflows: { wf: wf() } as never } as never);
        return { j, gnl, id: `k7b18-bad-${unique()}` };
      };

      it('the failing first call throws TypeError and leaves the owner record; a foreign caller is refused, the first caller carries on', async () => {
        const { j, gnl, id } = await rig();
        expect(await settle(gnl.runWorkflow('wf', bad() as never, { runId: id, resourceId: 'alice' } as never)), 'the first call fails on the input').toEqual({ status: 'error', error: 'TypeError' });
        expect(await keysOf(j), 'UNCHANGED (as on the base): the owner record is left').toEqual([id]);
        expect(await settle(gnl.runWorkflow('wf', { v: 1 } as never, { runId: id, resourceId: 'bob' } as never)), 'a foreign caller is refused').toEqual({ status: 'error', error: 'RunOwnerMismatchError' });
        const again = await settle(gnl.runWorkflow('wf', { v: 2 } as never, { runId: id, resourceId: 'alice' } as never));
        expect(again.status, 'the run stayed with its caller').toBe('completed');
        expect(again.output).toEqual({ got: 2 });
      });

      it('a foreign caller with such an input to a run somebody else owns is refused as a foreign caller (RunOwnerMismatchError), not TypeError', async () => {
        const { gnl, id } = await rig();
        expect((await settle(gnl.runWorkflow('wf', { v: 1 } as never, { runId: id, resourceId: 'alice' } as never))).status).toBe('completed');
        expect(await settle(gnl.runWorkflow('wf', bad() as never, { runId: id, resourceId: 'bob' } as never))).toEqual({ status: 'error', error: 'RunOwnerMismatchError' });
      });

      it('the owner herself with such an input to her own run gets TypeError, as on the base', async () => {
        const { gnl, id } = await rig();
        expect((await settle(gnl.runWorkflow('wf', { v: 1 } as never, { runId: id, resourceId: 'alice' } as never))).status).toBe('completed');
        expect(await settle(gnl.runWorkflow('wf', bad() as never, { runId: id, resourceId: 'alice' } as never))).toEqual({ status: 'error', error: 'TypeError' });
      });
    });

    describe(`workKey, ${what}`, () => {
      const rig = async (workScope: 'org' | 'resource') => {
        const j = await make();
        const gnl = createGnl({ journal: j, workflows: { wf: wf() } as never } as never);
        const tag = unique();
        const o = (actor: string) => ({ workKey: `bad-${tag}`, workScope, resourceId: actor, context: { __gnl_orgId: `org-${tag}` } });
        return { j, gnl, o };
      };

      for (const scope of ['org', 'resource'] as const) {
        it(`${scope} scope: the failing first call throws TypeError and leaves the owner record the base leaves`, async () => {
          const { j, gnl, o } = await rig(scope);
          expect(await settle(gnl.runWorkflow('wf', bad() as never, o('alice') as never))).toEqual({ status: 'error', error: 'TypeError' });
          // a caller carrying an organization is born in that organization's scope: read the run list through its view
          const keys = await keysOf(withOrg(j, o('alice').context.__gnl_orgId));
          expect(keys.length, 'UNCHANGED (as on the base): one owner record').toBe(1);
          expect(keys[0], 'on the derived run id').toMatch(/^run1_[0-9a-f]+$/);
        });

        it(`${scope} scope: after the failing first call another caller and the first caller behave as on the base`, async () => {
          const { gnl, o } = await rig(scope);
          expect(await settle(gnl.runWorkflow('wf', bad() as never, o('alice') as never))).toEqual({ status: 'error', error: 'TypeError' });
          const bob = await settle(gnl.runWorkflow('wf', { v: 1 } as never, o('bob') as never));
          const alice = await settle(gnl.runWorkflow('wf', { v: 2 } as never, o('alice') as never));
          if (scope === 'org') {
            // measured on the base: the org-wide id is one run, and it stays with the first caller
            expect(bob, 'the run stayed with its caller: a foreign caller is refused').toEqual({ status: 'error', error: 'RunOwnerMismatchError' });
            expect(alice.status).toBe('completed');
            expect(alice.output).toEqual({ got: 2 });
          } else {
            // measured on the base: `resource` scope derives one id per caller, so each carries on in its own run
            expect([bob.status, alice.status]).toEqual(['completed', 'completed']);
          }
        });

        it(`${scope} scope: a foreign caller with such an input to a started run is refused as a foreign caller (RunOwnerMismatchError)`, async () => {
          const { gnl, o } = await rig(scope);
          expect((await settle(gnl.runWorkflow('wf', { v: 1 } as never, o('alice') as never))).status).toBe('completed');
          const foreign = await settle(gnl.runWorkflow('wf', bad() as never, o('bob') as never));
          // measured on the base: `org` scope — the one run is alice's; `resource` scope — bob's own id has no run, so the
          // input fails on its own (a first call)
          expect(foreign).toEqual(scope === 'org' ? { status: 'error', error: 'RunOwnerMismatchError' } : { status: 'error', error: 'TypeError' });
        });
      }
    });
  }
});
