// K-7b round 14, B104 (finding 2 of `k7b-dogrulama-7.md`; B71, B98): once a call with other input is ADMITTED and the workflow's
// body has started, the "different input" warning is given however the body ends — a plain Error, but also a canceled inner run
// (`RunCanceledError`), a compensated one (`CompensatedRunError`), an owner conflict of a nested call
// (`RunOwnerMismatchError`) and every other error. Only a refusal BEFORE the body runs says nothing (B98) and keeps the warning
// for the next admitted call. Base 2cf7b992: never warns (it never compares a resume); the error each call ends with is the same.
// EXPECTED RED on the tip 97fb333a (measured): the catch in `runWorkflowInner` skips the warning for every error the engine
// classes `not-a-failure` — `RunCanceledError`, `CompensatedRunError`, `RunOwnerMismatchError`, `RunErasedError`, `RunDrainedError`.
// Mutation R12 (that filter put back in a copy that has it removed) turns these red: see `k7b-testler.md`, round 14.
import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import { createGnl } from '../src/registry.js';
import { acquireRunLock, RunCanceledError, CompensatedRunError, RunOwnerMismatchError, RunBusyError, RunErasedError, RunDrainedError } from '../src/index.js';
import { workflow, step, suspendWorkflow } from '@gnldev/workflow';
import { captureWarnings, type Captured } from './k7b2/warnings.js';
import { expectNotFinishedSentence } from './k7b12/sentence.js';
import { journalStores, optsOf, presetOf, settle, unique, type Kind } from './k7b15/rig.js';

let w: Captured;
const ends: Array<() => unknown> = [];
beforeEach(() => { w = captureWarnings(); });
afterEach(async () => { w.restore(); for (const e of ends.splice(0).reverse()) await e(); });

const ERRORS: Array<[string, () => Error]> = [
  ['Error', () => new Error('boom')],
  ['RunCanceledError', () => new RunCanceledError('inner-run', 'operator')],
  ['CompensatedRunError', () => new CompensatedRunError('inner-run')],
  ['RunOwnerMismatchError', () => new RunOwnerMismatchError('inner run belongs to someone else', { runId: 'inner-run', owner: 'x', requested: 'y' })],
  ['RunErasedError', () => new RunErasedError('inner-run')],
  ['RunDrainedError', () => new RunDrainedError('inner-run')],
  // thrown from INSIDE the body (not at the lock): the run's own executor was fenced out mid-flight
  ['RunBusyError', () => new RunBusyError('fenced out mid-flight')],
];
const KINDS: Kind[] = ['raw', 'critical', 'workKey'];

/** Suspends at `ask` until resumed; then charges the amount it was given and throws `mk()` when that amount is 500. */
const throwingWorkflow = (seen: unknown[], mk: () => Error) => workflow<any>().then(step('ask', async (i: any, ctx: any) => {
  const ok = ctx?.resumeData ? await ctx.resumeData('ok') : undefined;
  if (ok === undefined) suspendWorkflow('ok', {});
  seen.push({ charged: i?.amount });
  if (i?.amount === 500) throw mk();
  return { charged: i?.amount };
}));

describe.each(journalStores(ends))('K-7b B104: the warning follows the body however it ends — %s', (_store, make) => {
  for (const kind of KINDS) {
    for (const [errName, mk] of ERRORS) {
      it(`${kind}: the body runs with the new input and throws ${errName} — the call ends with that error, ONE warning`, async () => {
        const j = await make(); const seen: unknown[] = [];
        const gnl = createGnl({ journal: j, ...presetOf(kind), workflows: { wf: throwingWorkflow(seen, mk) } as never } as never);
        const o = optsOf(kind, unique());
        expect((await settle(gnl.runWorkflow('wf', { amount: 5 }, o as never))).status).toBe('suspended');
        w.clear();
        const r = await settle(gnl.runWorkflow('wf', { amount: 500 }, { ...o, resume: { ok: true } } as never));
        expect(r, 'UNCHANGED (as on the base): the call ends with the body\'s own error').toEqual({ status: 'error', error: errName });
        expect(seen, 'precondition: the body ran with the NEW input').toContainEqual({ charged: 500 });
        const said = w.k7b();
        expect(said.length, `B104: admitted, the body started, ended in ${errName} — warned exactly once`).toBe(1);
        expectNotFinishedSentence(said[0]!, '');
        // once per identity per process (B2): the same identity called again with yet other input adds nothing
        await settle(gnl.runWorkflow('wf', { amount: 500, again: true }, { ...o, resume: { ok: true } } as never));
        expect(w.k7b().length, 'B2: still one warning for this identity').toBe(1);
      });
    }
  }

  it('a body that ends normally with the new input — ONE warning (control)', async () => {
    const j = await make(); const seen: unknown[] = [];
    const gnl = createGnl({ journal: j, preset: 'critical', workflows: { wf: throwingWorkflow(seen, () => new Error('never')) } as never } as never);
    const id = `k7b18-ok-${unique()}`;
    await gnl.runWorkflow('wf', { amount: 5 }, { runId: id } as never);
    w.clear();
    const r = await settle(gnl.runWorkflow('wf', { amount: 6 }, { runId: id, resume: { ok: true } } as never));
    expect(r.status).toBe('completed');
    expect(w.k7b().length).toBe(1);
  });

  // REFUSED BEFORE THE BODY — silent, and the warning is kept for the next admitted call (B71/B98).
  it('critical: refused at the run lock (RunBusyError) — no warning; the admitted retry is warned once', async () => {
    const j = await make(); const seen: unknown[] = [];
    const gnl = createGnl({ journal: j, preset: 'critical', workflows: { wf: throwingWorkflow(seen, () => new Error('never')) } as never } as never);
    const id = `k7b18-busy-${unique()}`;
    await gnl.runWorkflow('wf', { amount: 5 }, { runId: id } as never);
    const lock = await acquireRunLock(j, id, 'holder', 60_000);
    expect(lock, 'precondition: the lock was taken').not.toBeNull();
    w.clear();
    expect(await settle(gnl.runWorkflow('wf', { amount: 6 }, { runId: id, resume: { ok: true } } as never))).toEqual({ status: 'error', error: 'RunBusyError' });
    expect(w.k7b(), 'a refusal before the body says nothing').toEqual([]);
    await lock!.release();
    expect((await settle(gnl.runWorkflow('wf', { amount: 6 }, { runId: id, resume: { ok: true } } as never))).status).toBe('completed');
    expect(w.k7b().length, 'the refusal did not use up the warning').toBe(1);
  });

  it('critical: a caller who does not own the run is refused (RunOwnerMismatchError) — no warning, and the owner\'s own retry is warned once', async () => {
    const j = await make(); const seen: unknown[] = [];
    const gnl = createGnl({ journal: j, preset: 'critical', workflows: { wf: throwingWorkflow(seen, () => new Error('never')) } as never } as never);
    const id = `k7b18-own-${unique()}`;
    await gnl.runWorkflow('wf', { amount: 5 }, { runId: id, resourceId: 'alice' } as never);
    w.clear();
    const refused = await settle(gnl.runWorkflow('wf', { amount: 6 }, { runId: id, resourceId: 'bob', resume: { ok: true } } as never));
    expect(refused, 'UNCHANGED (as on the base): a foreign caller is refused').toEqual({ status: 'error', error: 'RunOwnerMismatchError' });
    expect(seen.filter((s) => (s as { charged?: number }).charged === 6), 'the refused caller\'s input ran nothing').toEqual([]);
    expect(w.k7b(), 'a refusal before the body says nothing').toEqual([]);
    const owner = await settle(gnl.runWorkflow('wf', { amount: 6 }, { runId: id, resourceId: 'alice', resume: { ok: true } } as never));
    expect(owner.status).toBe('completed');
    expect(w.k7b().length, 'the refusal did not use up the warning').toBe(1);
  });
});
