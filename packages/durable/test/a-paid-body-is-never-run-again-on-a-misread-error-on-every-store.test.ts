// MONEY: a side-effect body that paid is run again only when a person or `recover()` says so. What it threw is read as the word of ITS OWN
// body only: an error that came from another body (a child run, a nested workflow, an agent), a busy run, a wait, a blocked retry or an
// error object two runs share does not tell the engine "I did not run". Each case calls the run twice with the same id: the body paid once and
// a person is asked, or (where the error is honestly "not run") the second call runs it again. Every store of the harness.
import { describe, it, expect, vi, beforeAll } from 'vitest';
import { workflow, step, retry, waitForResume, suspendWorkflow, StepDidNotRunError, getWorkflowRunStatus } from '@gnldev/workflow';
import { createGnl, toJournal, type Storage } from '../src/index.js';
import { STORES } from './cancel-test-stores.js';
import { signal } from './karar-a/rig.js';

beforeAll(() => { vi.spyOn(console, 'warn').mockImplementation(() => undefined); });

const S = { sideEffect: true };
const named = (name: string, extra: object = {}) => Object.assign(new Error(name), { name, ...extra });
const busy = () => named('RunBusyError', { runId: 'zz', atLockAcquisition: true });

describe.each(STORES)('a body that paid is not run again on a misread error — %s', (_name, make) => {
  async function rig() {
    const storage: Storage = await make();
    const journal = toJournal(storage.runs as never) as never;
    const go = (gnl: any, id = 'r') => gnl.runWorkflow('flow', {}, { runId: id }).then((x: any) => x.output ?? (x.suspended ? 'suspended' : x.status), (e: Error) => `threw ${e.name}`);
    const status = async (id = 'r') => (await getWorkflowRunStatus(journal, id))?.status;
    return { journal, go, status, gnl: (workflows: object) => createGnl({ journal, workflows } as never) as any };
  }

  it('a child run that says "I did not run", called by a body that paid: the body paid once, a person is asked', async () => {
    const r = await rig(); let paid = 0; let gnl: any;
    const child = workflow().then(step('c', async () => { throw new StepDidNotRunError('no connection'); }));
    const flow = workflow().then(step('pay', async () => { paid++; await gnl.runWorkflow('child', {}, { runId: `ch${paid}` }); return 1; }, S));
    gnl = r.gnl({ flow, child });
    expect([await r.go(gnl), await r.status(), await r.go(gnl), paid]).toEqual(['suspended', 'suspended', 'suspended', 1]);
  });

  it('a nested workflow run by hand inside the body: the same', async () => {
    const r = await rig(); let paid = 0;
    const inner = workflow().then(step('c', async () => { throw new StepDidNotRunError('no'); }));
    const flow = workflow().then(step('pay', async (i: unknown, ctx: any) => { paid++; await inner.run(i, { ...ctx, keyPrefix: 'in:' }); return 1; }, S));
    const gnl = r.gnl({ flow });
    expect([await r.go(gnl), await r.go(gnl), paid]).toEqual(['suspended', 'suspended', 1]);
  });

  it('the body\'s OWN "I did not run", even after it called a child: the body runs again on the next call', async () => {
    const r = await rig(); let paid = 0; let gnl: any;
    const child = workflow().then(step('c', async () => 1));
    const flow = workflow().then(step('pay', async () => { paid++; await gnl.runWorkflow('child', {}, { runId: 'ch' }); if (paid === 1) throw new StepDidNotRunError('refused'); return 'rc'; }, S));
    gnl = r.gnl({ flow, child });
    expect([await r.go(gnl), await r.status(), await r.go(gnl), paid]).toEqual(['threw StepDidNotRunError', 'failed', 'rc', 2]);
  });

  it('one error object two legs share and throw as "I did not run" (a module constant): it cannot be told apart from another body\'s, so each leg that paid is in doubt and a person is asked; neither runs again', async () => {
    const r = await rig(); const NO = new StepDidNotRunError('no'); let n = 0;
    const flow = workflow().parallel([step('a', async () => { if (n++ < 2) throw NO; return 'a'; }, S), step('b', async () => { if (n++ < 2) throw NO; return 'b'; }, S)], 'p');
    const gnl = r.gnl({ flow });
    expect([await r.go(gnl), await r.go(gnl), n]).toEqual(['suspended', 'suspended', 2]);
  });

  it('a body that paid and then met a child run that waits: paid once, a person is asked', async () => {
    const r = await rig(); let paid = 0;
    const other = workflow().then(waitForResume('ok'));
    const flow = workflow().then(step('pay', async (i: unknown, ctx: any) => { paid++; await other.run(i, { journal: ctx.journal, runId: 'other' }); return 1; }, S));
    const gnl = r.gnl({ flow });
    expect([await r.go(gnl), await r.go(gnl), paid]).toEqual(['suspended', 'suspended', 1]);
  });

  it('a body\'s OWN wait is its own: the body runs again once, and ends', async () => {
    const r = await rig(); let ran = 0;
    const flow = workflow().then(step('gate', async () => { ran++; if (ran === 1) suspendWorkflow('x'); return 'ok'; }, S));
    const gnl = r.gnl({ flow });
    expect([await r.go(gnl), await r.go(gnl), ran]).toEqual(['suspended', 'ok', 2]);
  });

  it.each([
    ['an agent whose outcome is unknown', () => named('OutcomeUnknownError', { detail: { key: 'child:tool:1' } })],
    ['a retry of another step that gave up', null],
    ['a retry blocked by another call', () => named('StepRetryBlockedError', { detail: { state: 'in-flight', runId: 'zz' } })],
  ])('a body that paid and then met %s: paid once, a person is asked', async (_what, make) => {
    const r = await rig(); let paid = 0;
    const q = retry(step('q', async () => { throw new StepDidNotRunError('q'); }, S), { attempts: 1 });
    const flow = workflow().then(step('pay', async (i: unknown, ctx: any) => { paid++; if (make) throw make(); await q.run(i, ctx); return 1; }, S));
    const gnl = r.gnl({ flow });
    expect([await r.go(gnl), await r.go(gnl), paid]).toEqual(['suspended', 'suspended', 1]);
  });

  it('a body that paid and then met a busy run, in a retry with a fallback: paid once, the fallback never runs', async () => {
    const r = await rig(); let paid = 0; let fb = 0;
    const flow = workflow().then(retry(step('pay', async () => { paid++; throw busy(); }, S), { attempts: 3, fallback: step('fb', async () => { fb++; return 1; }) }));
    const gnl = r.gnl({ flow });
    expect([await r.go(gnl), await r.go(gnl), paid, fb]).toEqual(['suspended', 'suspended', 1, 0]);
  });

  it('a plain step (no side effect) that met a busy run once runs again; so does a body whose recover() says it did not happen', async () => {
    const r = await rig(); let n = 0;
    const plain = workflow().then(retry(step('s', async () => { n++; if (n === 1) throw busy(); return 'done'; }), { attempts: 1 }));
    const g1 = r.gnl({ flow: plain });
    expect([await r.go(g1), n]).toEqual(['threw RunBusyError', 1]);
    expect([await r.go(g1), n]).toEqual(['done', 2]);
    const r2 = await rig(); let paid = 0;
    const flow = workflow().then(step('pay', async () => { paid++; if (paid === 1) throw busy(); return 'rc'; }, { ...S, recover: async () => ({ done: false }) }));
    const g2 = r2.gnl({ flow });
    expect([await r2.go(g2), await r2.go(g2), paid]).toEqual(['threw RunBusyError', 'rc', 2]);
  });

  it('one error object thrown by two steps of a run, and by two runs at once: each fails at its own step', async () => {
    const r = await rig(); const E = new Error('same'); const g = signal();
    const one = workflow().then(step('one', async () => { await g.fired; throw E; }));
    const two = workflow().then(step('two', async () => { await g.fired; throw E; }));
    const gnl = r.gnl({ one, two });
    const p = ['one', 'two'].map((n) => gnl.runWorkflow(n, {}, { runId: n }).catch((e: Error) => e));
    const q = one.run({}, { journal: r.journal, runId: 'three' }).catch((e: Error) => e);
    await new Promise((res) => setTimeout(res, 20)); g.fire();
    expect((await Promise.all([...p, q])).every((e) => e === E)).toBe(true);
    const failedAt = async (id: string) => (await getWorkflowRunStatus(r.journal, id) as any)?.failedSteps?.map((x: { stepId: string }) => x.stepId);
    expect([await failedAt('one'), await failedAt('two'), await failedAt('three')]).toEqual([['one'], ['two'], ['one']]);
    expect(Reflect.ownKeys(E).filter((k) => String(k).includes('workflow')), 'the engine left nothing on the error').toEqual([]);
  });
});
