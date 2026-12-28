// MONEY: a `ToolDidNotRunError` is read as "I did not run" only as the word of the tool body that threw it. One that reaches a tool's body
// from another tool, a workflow or an agent after the body paid leaves the call in doubt (OutcomeUnknownError, the body ran once, a person is
// asked); the body's own word still counts (it runs again); a module-constant error counts only when that body started no engine work.
// Called twice with the same call id on every store.
import { describe, it, expect, vi, beforeAll } from 'vitest';
import { workflow, step, StepDidNotRunError, getWorkflowRunStatus } from '@gnldev/workflow';
import { createGnl, durableTool, toJournal, ToolDidNotRunError } from '../src/index.js';
import { STORES } from './cancel-test-stores.js';

beforeAll(() => { vi.spyOn(console, 'warn').mockImplementation(() => undefined); });
const E = (m = 'refused') => new ToolDidNotRunError(m);
const CONST = E('constant');
const O = { toolCallId: 'c1', messages: [] };
const verdict = (p: Promise<unknown>) => p.then(() => 'returned', (e: Error) => e.name);

describe.each(STORES)('a ToolDidNotRunError is the word of its own body — %s', (_name, make) => {
  async function rig() { const storage = await make(); const journal = toJournal(storage.runs as never) as never; return { journal }; }
  /** Calls a side-effect tool twice with one call id; its body pays (counts) and then does what `exec` says. */
  async function twice(exec: (journal: never) => Promise<unknown>) {
    const { journal } = await rig(); let paid = 0;
    const mk = () => durableTool({ sideEffect: true, execute: async () => { paid++; return exec(journal); } } as never, { runId: 'r', journal } as never, 'pay') as any;
    const a = await verdict(mk().execute({}, O)); const b = await verdict(mk().execute({}, O));
    return { a, b, paid };
  }
  const inner = (journal: never, err: () => Error) => (durableTool({ sideEffect: true, execute: async () => { throw err(); } } as never, { runId: 'r', journal } as never, 'inner') as any).execute({}, { toolCallId: 'c2', messages: [] });

  it.each([
    ['its own word', async () => { throw E(); }],
  ])('%s: it did not run, so it runs again (2 bodies)', async (_w, exec) => {
    expect(await twice(exec as never)).toEqual({ a: 'ToolDidNotRunError', b: 'ToolDidNotRunError', paid: 2 });
  });

  it('its own word as a module constant: it cannot be told apart from another body\'s, so the effect is in doubt and somebody is asked (the body ran once)', async () => {
    expect(await twice(async () => { throw CONST; })).toEqual({ a: 'OutcomeUnknownError', b: 'OutcomeUnknownError', paid: 1 });
  });

  it.each([
    ['another tool\'s word', (j: never) => inner(j, E)],
    ['another tool\'s word, a module constant', (j: never) => inner(j, () => CONST)],
    ['a workflow\'s step word (run)', (j: never) => workflow().then(step('s', async () => { throw E(); })).run({}, { journal: j, runId: 'w' } as never)],
    ['a workflow\'s step word, a constant (registry)', (j: never) => (createGnl({ journal: j, workflows: { f: workflow().then(step('s', async () => { throw CONST; })) } } as never) as any).runWorkflow('f', {}, { runId: 'w' })],
  ])('%s that reaches the body after it paid: the call is in doubt, the body ran once', async (_w, exec) => {
    expect(await twice(exec as never)).toEqual({ a: 'OutcomeUnknownError', b: 'OutcomeUnknownError', paid: 1 });
  });

  it('another tool\'s word that the body then answers with its OWN word: its own word counts, it runs again', async () => {
    const got = await twice(async (j) => { try { await inner(j as never, E); } catch (cause) { throw new ToolDidNotRunError('nothing sent', { cause } as never); } });
    expect(got).toEqual({ a: 'ToolDidNotRunError', b: 'ToolDidNotRunError', paid: 2 });
  });

  it('an agent run whose model fails with it, started inside the body after it paid: the call is in doubt, the body ran once', async () => {
    const got = await twice(async (j) => (createGnl({ journal: j, agents: { a: { model: { specificationVersion: 'v2', provider: 'p', modelId: 'm', supportedUrls: {}, doGenerate: async () => { throw E(); }, doStream: async () => { throw E(); } } } } } as never) as any).run('a', { runId: 'ag', prompt: 'x' }));
    expect(got).toEqual({ a: 'OutcomeUnknownError', b: 'OutcomeUnknownError', paid: 1 });
  });

  it('a step whose tool throws StepDidNotRunError after the step paid: the step is in doubt, the body ran once', async () => {
    const { journal } = await rig(); let paid = 0;
    const flow = workflow().then(step('pay', async () => { paid++; await (durableTool({ sideEffect: true, execute: async () => { throw new StepDidNotRunError('inner'); } } as never, { runId: 'r', journal } as never, 'inner') as any).execute({}, { toolCallId: 'c2', messages: [] }); }, { sideEffect: true }));
    const gnl = createGnl({ journal, workflows: { flow } } as never) as any;
    const go = () => gnl.runWorkflow('flow', {}, { runId: 'r' }).then((r: any) => (r.suspended ? 'suspended' : r.output));
    expect([await go(), await go(), paid]).toEqual(['suspended', 'suspended', 1]);
  });

  it('a step inside a tool body: the step\'s word is its own, the tool is in doubt', async () => {
    const { journal } = await rig(); let paid = 0;
    const flow = workflow().then(step('pay', async () => { paid++; throw new StepDidNotRunError('own'); }, { sideEffect: true }));
    const t = durableTool({ sideEffect: true, execute: async () => { paid++; await (createGnl({ journal, workflows: { flow } } as never) as any).runWorkflow('flow', {}, { runId: `w${paid}` }); } } as never, { runId: 'r', journal } as never, 'outer') as any;
    expect(await verdict(t.execute({}, O))).toBe('OutcomeUnknownError');
    expect((await getWorkflowRunStatus(journal, 'w1'))?.status, 'the step failed as a step whose own word it was').toBe('failed');
  });
});
