// A step that calls the run it belongs to is refused, once, coded `run_inside_itself` (RunInsideItselfError, 500): nothing is run, the
// step fails as any step does. Through every door (registry, run, runResumable, resume), alone and in a parallel. What has its own id or
// prefix is not touched: asStep, a nested workflow by hand, a child run with its own id, an adapter, a workflow as an agent's tool.
import { describe, it, expect, vi, beforeAll } from 'vitest';
import { workflow, step, asStep, getWorkflowRunStatus } from '@gnldev/workflow';
import { createGnl, toJournal, endAnswerOf } from '../src/index.js';
import { STORES } from './cancel-test-stores.js';

beforeAll(() => { vi.spyOn(console, 'warn').mockImplementation(() => undefined); });

describe.each(STORES)('a step that calls its own run — %s', (_name, make) => {
  const open = async () => toJournal((await make()).runs as never) as never;
  const outcome = (p: Promise<any>) => p.then((r) => `returned ${JSON.stringify(r?.output ?? r)}`, (e: any) => `threw ${e.name}`);

  describe.each(['registry', 'run', 'runResumable', 'resume'] as const)('through %s', (door) => {
    it.each([true, false])('in a parallel: %s: refused with the code, nothing else of the run is lost', async (par) => {
      const journal = await open(); let mailed = 0; let code: unknown; let err: any; let gnl: any; let flow: any;
      const self = step('again', async (_i: unknown, ctx: any) => {
        try {
          return door === 'run' ? await flow.run({}, { journal, runId: 'r' }) : door === 'runResumable' ? await flow.runResumable({}, { journal: ctx.journal, runId: 'r' })
            : await gnl.runWorkflow('flow', {}, { runId: 'r', ...(door === 'resume' ? { resume: { ok: 1 } } : {}) });
        } catch (e: any) { code = e.code; err = e; throw e; }
      });
      const mail = step('mail', async () => { mailed++; return 's'; });
      flow = par ? workflow().parallel([self, mail], 'p') : workflow().then(mail).then(self);
      gnl = createGnl({ journal, workflows: { flow } } as never);
      expect(await outcome(gnl.runWorkflow('flow', {}, { runId: 'r' }))).toBe('threw RunInsideItselfError');
      expect(code).toBe('run_inside_itself');
      expect(endAnswerOf(err)).toMatchObject({ status: 500, code: 'run_inside_itself' });
      expect(mailed, 'the other step ran once').toBe(1);
      expect((await getWorkflowRunStatus(journal, 'r') as any)?.failedSteps?.map((x: { stepId: string }) => x.stepId)).toEqual(['again']);
    });
  });

  it('asStep, nested twice, in a parallel: not refused', async () => {
    const journal = await open();
    const a = workflow().then(step('x', async () => 1)); const b = workflow().then(asStep('a', a as never));
    const gnl = createGnl({ journal, workflows: { flow: workflow().parallel([asStep('b', b as never), step('y', async () => 2)], 'p') } } as never) as any;
    expect(await outcome(gnl.runWorkflow('flow', {}, { runId: 'r' }))).toBe('returned {"b":1,"y":2}');
  });

  it('a workflow nested by hand with its own prefix, a child run with its own id, and an adapter around an engine workflow: not refused', async () => {
    const journal = await open(); let gnl: any;
    const a = workflow().then(step('x', async () => 1));
    const byHand = workflow().then(step('s', async (i: unknown, ctx: any) => a.run(i, { ...ctx, keyPrefix: 'in:' })));
    const child = workflow().then(step('c', async () => 'c'));
    const parent = workflow().then(step('s', async (_i: unknown, ctx: any) => (await gnl.runWorkflow('child', {}, { runId: `${ctx.runId}:c` })).output));
    const inner = workflow().then(step('c', async () => 'in'));
    const adapter = { build: () => [{ id: 'c' }], run: (i: unknown, ctx: unknown) => inner.run(i, ctx as never) };
    gnl = createGnl({ journal, workflows: { byHand, parent, child, adapter } } as never);
    expect([await outcome(gnl.runWorkflow('byHand', {}, { runId: 'r1' })), await outcome(gnl.runWorkflow('parent', {}, { runId: 'r2' })), await outcome(gnl.runWorkflow('adapter', {}, { runId: 'r3' }))])
      .toEqual(['returned 1', 'returned "c"', 'returned "in"']);
  });

  it('a workflow as an agent\'s tool, run by a step of another run: not refused, the child ran once', async () => {
    const journal = await open(); let n = 0; let ran = 0; let gnl: any;
    const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
    const model = { specificationVersion: 'v2', provider: 'p', modelId: 'm', supportedUrls: {}, doGenerate: async () => (n++ === 0
      ? { content: [{ type: 'tool-call', toolCallId: 'c1', toolName: 'wf_child', input: '{"input":{}}' }, { type: 'tool-call', toolCallId: 'c2', toolName: 'workflow_child', input: '{"input":{}}' }], finishReason: 'tool-calls', usage, warnings: [] }
      : { content: [{ type: 'text', text: 'done' }], finishReason: 'stop', usage, warnings: [] }) };
    const child = workflow().then(step('c', async () => { ran++; return 'c'; }));
    const flow = workflow().then(step('s', async (_i: unknown, ctx: any) => (await gnl.run('a', { runId: `${ctx.runId}:a`, prompt: 'x' })).text));
    gnl = createGnl({ journal, agents: { a: { model, workflows: ['child'] } }, workflows: { flow, child } } as never);
    expect(await outcome(gnl.runWorkflow('flow', {}, { runId: 'r' }))).toBe('returned "done"');
    expect(ran, 'the child ran once').toBe(1);
  });
});
