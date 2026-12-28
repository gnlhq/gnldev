// MONEY: "I did not run" is believed only when it is plainly the word of the body that threw it. A MODULE-CONSTANT error, one REBUILT by name or
// by structuredClone, one thrown from a context LOST to the engine (a library queue, an emitter) after the body paid: the effect is in doubt and
// somebody is asked; the body is never run (paid) a second time. A marked step under retry(3) without recover(); a tool called twice.
import { describe, it, expect, vi, beforeAll } from 'vitest';
import { EventEmitter } from 'node:events';
import { workflow, step, retry, StepDidNotRunError, getWorkflowRunStatus } from '@gnldev/workflow';
import { createGnl, durableTool, toJournal, ToolDidNotRunError } from '../src/index.js';
import { STORES } from './cancel-test-stores.js';

beforeAll(() => { vi.spyOn(console, 'warn').mockImplementation(() => undefined); vi.spyOn(console, 'error').mockImplementation(() => undefined); });
const CONST = new StepDidNotRunError('module constant');
const failing = (mk: () => Error) => workflow().then(step('x', async () => { throw mk(); }));
/** A worker loop started outside every body (an old library's queue): it makes the call for the body, so the engine's context is lost. */
const lib = () => { const jobs: Array<() => void> = []; const ti = setInterval(() => jobs.shift()?.(), 5); return { call: <T>(f: () => Promise<T>) => new Promise<T>((ok, no) => jobs.push(() => f().then(ok, no))), stop: () => clearInterval(ti) }; };

describe.each(STORES)('a did-not-run word that is not plainly the body\'s own asks a person — %s', (_name, make) => {
  const open = async () => toJournal((await make()).runs as never) as never;
  /** A marked step under retry(3) with no recover(): `body(pay, attempt, gnl)`; what the run came to and how often it paid. */
  async function run(body: (pay: () => void, n: number, gnl: any) => Promise<unknown>, others: Record<string, unknown> = {}) {
    const journal = await open(); let paid = 0; let n = 0; let gnl: any;
    const flow = workflow().then(retry(step('pay', () => body(() => { paid++; }, ++n, gnl), { sideEffect: true }), { attempts: 3 }));
    gnl = createGnl({ journal, workflows: { flow, ...others } } as never);
    await gnl.runWorkflow('flow', {}, { runId: 'r' }).catch(() => undefined);
    return { paid, bodies: n, status: (await getWorkflowRunStatus(journal, 'r'))?.status };
  }
  const asked = { paid: 1, status: 'suspended' };

  it.each([
    ['an inner run throws a module constant', (pay: () => void, n: number, gnl: any) => { pay(); return gnl.runWorkflow('o', {}, { runId: `o${n}` }); }, { o: failing(() => CONST) }],
    ['an inner failed run replayed, a constant', (pay: () => void, _n: number, gnl: any) => { pay(); return gnl.runWorkflow('o', {}, { runId: 'o' }); }, { o: failing(() => CONST) }],
    ['rebuilt by structuredClone and its name', async (pay: () => void, n: number, gnl: any) => { pay(); try { await gnl.runWorkflow('o', {}, { runId: `o${n}` }); } catch (e: any) { const c = structuredClone(e); c.name = e.name; throw c; } }, { o: failing(() => new StepDidNotRunError()) }],
    ['the first of Promise.any\'s errors', async (pay: () => void, n: number, gnl: any) => { pay(); try { await Promise.any([gnl.runWorkflow('o', {}, { runId: `o${n}` })]); } catch (e: any) { throw e.errors[0]; } }, { o: failing(() => new StepDidNotRunError()) }],
  ])('%s: paid once, a person is asked', async (_w, body, others) => {
    expect(await run(body as never, others)).toMatchObject(asked);
  });

  it.each([['made new', () => new StepDidNotRunError()], ['a constant', () => CONST]])('the context is lost (a library queue makes the call), %s: paid once, a person is asked', async (_k, mk) => {
    const L = lib();
    try { expect(await run(async (pay, n, gnl) => { pay(); await L.call(() => gnl.runWorkflow('o', {}, { runId: `o${n}` })); }, { o: failing(mk) })).toMatchObject(asked); } finally { L.stop(); }
  });

  it('the context is lost to an emitter and the error is rebuilt by name: paid once, a person is asked', async () => {
    const L = lib(); const em = new EventEmitter(); em.on('go', (f) => L.call(f));
    try {
      expect(await run(async (pay, n, gnl) => { pay(); await new Promise((_, no) => em.emit('go', () => gnl.runWorkflow('o', {}, { runId: `o${n}` }).catch((e: Error) => { const c = new Error(e.message); c.name = e.name; no(c); }))); }, { o: failing(() => new StepDidNotRunError()) })).toMatchObject(asked);
    } finally { L.stop(); }
  });

  it('started in attempt 1 and awaited in attempt 2, a constant: paid at most once', async () => {
    let p: Promise<unknown> | undefined;
    const got = await run(async (pay, _n, gnl) => { if (!p) { p = gnl.runWorkflow('o', {}, { runId: 'o' }); p.catch(() => undefined); throw new StepDidNotRunError(); } pay(); await p; }, { o: failing(() => CONST) });
    expect(got.paid).toBeLessThanOrEqual(1);
  });

  it('honest controls: a body that paid nothing and says "I did not run" is believed (retried, never asked)', async () => {
    expect(await run(async () => { throw new StepDidNotRunError(); })).toMatchObject({ paid: 0, bodies: 3, status: 'failed' });
  });

  describe('a tool called twice with the same call id', () => {
    const ctxOf = (journal: never) => ({ journal, runId: 'r', identity: { kind: 'user', id: 'u', runId: 'r' } }) as never;
    const mk = (journal: never, f: (a: any) => Promise<unknown>, name: string) => durableTool({ description: 'x', sideEffect: true, execute: f } as never, ctxOf(journal), name) as any;
    const verdict = (p: Promise<unknown>) => p.then(() => 'returned', (e: Error) => e.name);
    const twice = async (body: (pay: () => void, inner: any, n: number, a: any) => Promise<unknown>, calls = 1) => {
      const journal = await open(); let paid = 0; let n = 0; const C = new ToolDidNotRunError('const');
      const inner = mk(journal, async () => { throw C; }, 'inner');
      const pay = mk(journal, (a) => body(() => { paid++; }, inner, ++n, a), 'pay');
      const run = () => Promise.all(Array.from({ length: calls }, (_, i) => verdict((async () => pay.execute({ i }, { toolCallId: `c${i}` }))())));
      const a = await run(); const b = await run();
      return { a, b, paid };
    };
    it('paid, then an inner tool throws a constant: asked, never paid again', async () => {
      expect(await twice(async (pay, inner) => { pay(); await inner.execute({}, { toolCallId: 'i' }); })).toEqual({ a: ['OutcomeUnknownError'], b: ['OutcomeUnknownError'], paid: 1 });
    });
    it('the context is lost to the inner tool, a constant: asked, never paid again', async () => {
      const L = lib();
      try { expect(await twice(async (pay, inner, n) => { pay(); await L.call(() => inner.execute({}, { toolCallId: `i${n}` })); })).toEqual({ a: ['OutcomeUnknownError'], b: ['OutcomeUnknownError'], paid: 1 }); } finally { L.stop(); }
    });
    it('two parallel calls, one shared error object: the one that paid is asked, the paid count is at most 1', async () => {
      let e: Error | undefined;
      const got = await twice(async (pay, _i, _n, a) => { if (a.i === 0) { e = new ToolDidNotRunError('nothing'); await new Promise((r) => setTimeout(r, 5)); throw e; } pay(); await new Promise((r) => setTimeout(r, 10)); throw e; }, 2);
      expect(got.paid).toBeLessThanOrEqual(1);
      expect(got.a[1], 'the call that paid').toBe('OutcomeUnknownError');
    });
  });
});
