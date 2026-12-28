// K-7b ruling B75 (replaces B68/B73/B74, whose step facts are WITHDRAWN; the cells of the k7b11 workflow files): a workflow
// run that had NOT finished, called again with the same runId and DIFFERENT input, is told the one sentence that is certain
// when the call is admitted — "A workflow continues from its recorded steps: steps already recorded keep their results, and
// steps that had not completed may run with the new input. To start fresh with new input, use a new runId, e.g. …" — and
// never which steps ran or took the input. B93: on the `gnl.runWorkflow` path the engine cannot know before the call that a run
// is finished, so a FINISHED run called again with other input hears this same sentence (it is true for a finished run too).
// States: every one the verifiers used — step threw (first / second), asStep
// first step, side-effect step blocked, `recover()` "done", paused, waiting at a gate, a step that reads the input and
// suspends (`suspendWorkflow`), a `waitFor` that reads the input, parallel and foreach first steps, a foreach over fixed
// items. (Canceled runs moved to B89: k7b14-workflow-sentence-is-chosen-from-what-was-known.) Behaviour unchanged: each call ends as on the base (statuses MEASURED on 2cf7b992, `.impl/t-k7b12-wf-base.log`).
// B76: a plain `WorkflowLike` adapter that passes a derived input to an inner workflow is never warned on its first call,
// takes one fingerprint per start, and a real second-call mismatch warns once. B77: a workflow resume bringing other
// input is compared (warned once), behaviour unchanged.
import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import { workflow, step, asStep, waitForResume, waitFor, suspendWorkflow, cancelWorkflowRun } from '@gnldev/workflow';
import { InMemoryStorage, toJournal } from '../src/index.js';
import { SqliteStorage } from '../src/sqlite-storage.js';
import { createGnl } from '../src/registry.js';
import { captureWarnings, type Captured } from './k7b2/warnings.js';
import { expectNotFinishedSentence } from './k7b12/sentence.js';

let w: Captured;
const ends: Array<() => unknown> = [];
beforeEach(() => { w = captureWarnings(); });
afterEach(async () => { w.restore(); for (const e of ends.splice(0).reverse()) await e(); });
const STORES: Array<[string, () => any]> = [
  ['in-memory', () => toJournal(new InMemoryStorage().runs)],
  ['sqlite', () => { const s = new SqliteStorage(':memory:'); ends.push(() => s.close()); return toJournal(s.runs); }],
];
const unique = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const OLD = { v: 1, id: 'o1', amount: 5 }; const NEW = { v: 2, id: 'o2', amount: 500 };
const settle = (p: Promise<any>) => p.then((r: any) => ({ status: r?.status ?? (r?.suspended ? 'suspended' : r?.canceled ? 'canceled' : r?.paused ? 'paused' : 'completed'), output: r?.output ?? r }), (e: any) => ({ status: 'error', error: e?.name }));

type Case = { name: string; status: string; build: () => any; first: (call: (i: any, o?: any) => Promise<any>, j: any, id: string) => Promise<unknown>; second?: (call: (i: any, o?: any) => Promise<any>) => Promise<any> };
const failOnce = () => { let f = true; return () => { if (f) { f = false; throw new Error('boom'); } }; };
const CASES: Case[] = [
  { name: 'first step threw once', status: 'completed', build: () => { const f = failOnce(); return workflow<any>().then(step('a', async (i: any) => { f(); return i; })).then(step('b', async (i: any) => i)); }, first: (c) => settle(c(OLD)) },
  { name: 'second step threw once', status: 'completed', build: () => { const f = failOnce(); return workflow<any>().then(step('a', async (i: any) => i)).then(step('b', async (i: any) => { f(); return i; })); }, first: (c) => settle(c(OLD)) },
  { name: 'asStep first step, its inner second step failed once', status: 'completed', build: () => { const f = failOnce(); return workflow<any>().then(asStep('sub', workflow<any>().then(step('c1', async (i: any) => i)).then(step('c2', async (i: any) => { f(); return i; })))); }, first: (c) => settle(c(OLD)) },
  { name: 'side-effect first step threw once, no recover (the run waits for an answer)', status: 'suspended', build: () => { const f = failOnce(); return workflow<any>().then(step('pay', async (i: any) => { f(); return i; }, { sideEffect: true })); }, first: (c) => settle(c(OLD)) },
  { name: 'side-effect first step threw once, recover() says done', status: 'completed', build: () => { const f = failOnce(); return workflow<any>().then(step('pay', async (i: any) => { f(); return i; }, { sideEffect: true, recover: async () => ({ done: true, output: { paid: 'earlier' } }) })); }, first: (c) => settle(c(OLD)) },
  { name: 'paused (maxSteps: 1), then maxSteps: 0', status: 'paused', build: () => workflow<any>().then(step('a', async (i: any) => i)).then(step('b', async (i: any) => i)), first: (c) => settle(c(OLD, { maxSteps: 1 })), second: (c) => settle(c(NEW, { maxSteps: 0 })) },
  { name: 'waiting at a gate after a recorded step', status: 'suspended', build: () => workflow<any>().then(step('a', async (i: any) => i)).then(waitForResume('gate')), first: (c) => settle(c(OLD)) },
  { name: 'a step that reads the input and suspends (suspendWorkflow)', status: 'suspended', build: () => workflow<any>().then(step('ask', async (i: any, ctx: any) => { if (!ctx?.resumeData || (await ctx.resumeData('ok')) === undefined) suspendWorkflow('ok', { amount: i.amount }); return i; })), first: (c) => settle(c(OLD)) },
  { name: 'a waitFor that reads the input', status: 'suspended', build: () => workflow<any>().then(waitFor('paid', (i: any) => (i?.id === 'never' ? i : null))), first: (c) => settle(c(OLD)) },
  { name: 'parallel first step, leg B failed once', status: 'completed', build: () => { const f = failOnce(); return workflow<any>().parallel([step('A', async (i: any) => i.v), step('B', async (i: any) => { f(); return i.v; })], 'par'); }, first: (c) => settle(c(OLD)) },
  { name: 'foreach first step, item 1 failed once', status: 'completed', build: () => { const f = failOnce(); return workflow<any>().foreach((i: any) => [i.v, i.v + 1], async (x: number, idx: number) => { if (idx === 1) f(); return x; }, 'each'); }, first: (c) => settle(c(OLD)) },
  { name: 'foreach over fixed items, item 1 failed once', status: 'completed', build: () => { const f = failOnce(); return workflow<any>().foreach(() => ['A', 'B'], async (x: string, idx: number) => { if (idx === 1) f(); return x; }, 'each'); }, first: (c) => settle(c(OLD)) },
];

describe.each(STORES)('K-7b B75: a workflow run not finished, called again with other input — %s', (_s, make) => {
  for (const door of ['gnl.runWorkflow', 'wf.runResumable'] as const) for (const c of CASES) {
    it(`${door}: ${c.name}`, async () => {
      const j = make(); const wf = c.build(); const id = `k7b12-wf-${unique()}`;
      const gnl = createGnl({ journal: j, workflows: { wf } as never });
      const call = (input: any, o: any = {}) => (door === 'gnl.runWorkflow' ? gnl.runWorkflow('wf', input, { runId: id, ...o } as never) : wf.runResumable(input, { runId: id, journal: j }, o));
      await c.first(call, j, id);
      const r2 = c.second ? await c.second(call) : await settle(call(NEW));
      w.restore();
      process.stdout.write(`K7B12-WF ${JSON.stringify({ door, case: c.name, status: r2.status })}\n`);
      expect(r2.status, 'UNCHANGED behaviour: the call ends as on the base').toBe(c.status);
      const said = w.about(id);
      expect(said.length, 'warned once').toBe(1);
      expectNotFinishedSentence(said[0]!, id);
    });
  }

  it('a FINISHED run, other input: output unchanged, warned once with the B75 sentence (never "returns its recorded output")', async () => {
    const j = make(); const id = `k7b12-done-${unique()}`;
    const gnl = createGnl({ journal: j, workflows: { wf: workflow<any>().then(step('a', async (i: any) => ({ got: i.v }))) } as never });
    await gnl.runWorkflow('wf', OLD, { runId: id } as never);
    expect((await gnl.runWorkflow('wf', NEW, { runId: id } as never)).output).toEqual({ got: 1 });
    const said = w.about(id);
    expect(said.length, 'warned once').toBe(1);
    expectNotFinishedSentence(said[0]!, id);
    expect(said[0]).not.toMatch(/\breturns its recorded output\b/i);
  });

  it('a plain WorkflowLike, other input: warned once, and it claims nothing about steps', async () => {
    const j = make(); const id = `k7b12-plain-${unique()}`;
    const gnl = createGnl({ journal: j, workflows: { wf: { build: () => [{ id: 'echo' }], run: async (i: unknown) => ({ echo: i }) } } as never });
    await gnl.runWorkflow('wf', OLD, { runId: id } as never);
    await gnl.runWorkflow('wf', NEW, { runId: id } as never);
    const said = w.about(id);
    expect(said.length).toBe(1);
    expect(said[0]).not.toMatch(/\bran with it\b|\breplayed from its record\b|\bsteps that ran in this call\b|\bran no step\b|\bnew input was (not )?used\b/i);
  });
});

// ── B76: a plain WorkflowLike adapter around an engine workflow, passing a DERIVED input ────────────────────────────
const realStringify = JSON.stringify;
/** Fingerprints of marker-carrying content during `fn` (the fingerprint serialises with a replacer function). */
async function fingerprints(marker: string, fn: () => Promise<unknown>): Promise<number> {
  let n = 0;
  (JSON as { stringify: unknown }).stringify = function (value: unknown, replacer?: unknown, space?: unknown) {
    if (typeof replacer === 'function') { let s: string | undefined; try { s = realStringify(value); } catch { s = undefined; } if (s?.includes(marker)) n++; }
    return realStringify(value, replacer as never, space as never);
  };
  try { await fn(); } finally { JSON.stringify = realStringify; }
  return n;
}
describe.each(STORES)('K-7b B76: a plain WorkflowLike adapter passing a derived input — %s', (_s, make) => {
  for (const [label, adapt] of [
    ['picks a field', (inner: any) => ({ build: () => inner.build(), run: (i: any, c: any) => inner.run(i.order, c) })],
    ['adds a default', (inner: any) => ({ build: () => inner.build(), run: (i: any, c: any) => inner.run({ currency: 'EUR', ...i }, c) })],
  ] as const) {
    it(`${label}: no warning on the first call, one fingerprint per start; a real mismatch later warns once`, async () => {
      const j = make(); const id = `k7b12-adapt-${unique()}`; const runs = { n: 0 };
      const inner = workflow<any>().then(step('charge', async (i: any) => { runs.n++; return { charged: i }; }));
      const gnl = createGnl({ journal: j, workflows: { wf: (adapt as any)(inner) } as never });
      const M1 = `K7B12-ORDER-1-${unique()}`; const M2 = `K7B12-ORDER-2-${unique()}`;
      const n1 = await fingerprints(M1, () => gnl.runWorkflow('wf', { order: { ref: M1 } }, { runId: id } as never));
      expect(w.about(id), 'B76/B36: a first call is never warned').toEqual([]);
      expect(n1, 'B76/B37: one fingerprint per start (at the outer identity, not again inside)').toBe(1);
      const n2 = await fingerprints(M2, () => gnl.runWorkflow('wf', { order: { ref: M2 } }, { runId: id } as never));
      expect(w.about(id).length, 'a real mismatch on the second call warns once').toBe(1);
      expect(n2, 'one fingerprint for the second start too').toBe(1);
      expect(runs.n, 'UNCHANGED: the inner step ran once').toBe(1);
    });
  }
});

// ── B77: a workflow resume that brings other input ───────────────────────────────────────────────────────────────
describe.each(STORES)('K-7b B77: a workflow resume bringing other input is compared — %s', (_s, make) => {
  for (const door of ['gnl.runWorkflow', 'wf.runResumable'] as const) {
    it(`${door}: the step reads the input and suspends; resumed with { amount: 500 } — charged 500 (as on the base), warned once`, async () => {
      const j = make(); const id = `k7b12-res-${unique()}`;
      const wf = workflow<any>().then(step('ask', async (i: any, ctx: any) => { const ok = ctx?.resumeData ? await ctx.resumeData('ok') : undefined; if (ok === undefined) suspendWorkflow('ok', { amount: i.amount }); return { charged: i.amount }; }));
      const gnl = createGnl({ journal: j, workflows: { wf } as never });
      const call = (input: any, o: any = {}) => (door === 'gnl.runWorkflow' ? gnl.runWorkflow('wf', input, { runId: id, ...o } as never) : wf.runResumable(input, { runId: id, journal: j }, o));
      expect((await settle(call({ amount: 5 }))).status).toBe('suspended');
      const r = await settle(call({ amount: 500 }, { resume: { ok: true } }));
      expect(r, 'UNCHANGED behaviour (measured on the base)').toMatchObject({ status: 'completed', output: { charged: 500 } });
      expect(w.about(id).length, 'B77: the resume carried other input — warned once').toBe(1);
    });
  }
});
