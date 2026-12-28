// SMALL: answers a person gives while a run works. A step that changes the answer it was given does not loop; an equal second answer
// satisfies the wait; a question that reads answered for ever stops at the bound of 100 rounds; a stored error text is at most 2000
// characters and a key across the cut stays masked. Every store of the harness.
import { describe, it, expect, vi, beforeAll } from 'vitest';
import { workflow, step, WorkflowSuspended, suspendWorkflow, getWorkflowRunStatus } from '@gnldev/workflow';
import { createGnl, toJournal } from '../src/index.js';
import { scopeOf } from '../src/store-scope.js';
import { STORES } from './cancel-test-stores.js';
import { latch, signal } from './karar-a/rig.js';

beforeAll(() => { vi.spyOn(console, 'warn').mockImplementation(() => undefined); });
const say = (p: Promise<any>) => p.then((r) => r.output ?? (r.suspended ? 'suspended' : r.status), (e: Error) => `threw ${e.name}: ${e.message}`);

describe.each(STORES)('answers given while a run works — %s', (_name, make) => {
  const open = async () => { const storage = await make(); return toJournal(storage.runs as never) as never; };

  it.each([['equal', 'no', 'no'], ['other', 'no', 'yes'], ['equal object, other key order', { a: 2, b: 1 }, { b: 1, a: 2 }]])(
    'a second answer (%s) while the first call works: the second is told the run works, the first call ends done after 3 asks', async (_n, first, second) => {
      const journal = await open(); const g = latch(); const inside = signal(); let asks = 0; let working = false; const got: unknown[] = [];
      const flow = workflow().parallel([
        step('gate', async (_i: unknown, ctx: any) => { asks++; const a = await ctx.resumeData('ok'); got.push(a); if (a === undefined || got.filter((x) => x !== undefined).length < 2) suspendWorkflow('ok'); return 'done'; }),
        step('slow', async () => { if (working) { inside.fire(); await g.opened; } else throw new WorkflowSuspended('s'); return 1; })], 'p');
      const gnl = createGnl({ journal, workflows: { flow } } as never) as any;
      const run = (resume?: unknown) => say(gnl.runWorkflow('flow', {}, { runId: 'r', ...(resume !== undefined ? { resume: { ok: resume } } : {}) }));
      expect(await run()).toBe('suspended'); working = true;
      const p = run(first); await inside.fired;
      const told = await run(second); g.open();
      expect(told, 'the second call is told another call works on it').toContain('already running');
      expect(await p, 'the first call ends with the answers it had').toEqual({ gate: 'done', slow: 1 });
      expect(asks).toBe(3);
    });

  it('a step that changes its answer to an answer given while it works does not loop: the same answers given again are used once, then it waits', async () => {
    const journal = await open(); const g = latch(); const inside = signal(); let asks = 0; let working = false;
    const flow = workflow().parallel([
      step('gate', async (_i: unknown, ctx: any) => { asks++; await ctx.resumeData('ok'); suspendWorkflow('ok'); }),
      step('slow', async () => { if (working) { inside.fire(); await g.opened; } else throw new WorkflowSuspended('s'); return 1; })], 'p');
    const gnl = createGnl({ journal, workflows: { flow } } as never) as any;
    const run = (r?: string) => say(gnl.runWorkflow('flow', {}, { runId: 'r', ...(r ? { resume: { ok: r } } : {}) }));
    await run(); working = true; const p = run('no'); await inside.fired; await run('no'); await run('no'); g.open();
    expect(await p).toBe('suspended');
    expect(asks, 'one ask for the first start, and one for each of the three calls').toBe(3);
    expect((await getWorkflowRunStatus(journal, 'r'))?.status).toBe('suspended');
  });

  it('a question that reads answered for ever stops at the bound of 100 rounds, suspended', async () => {
    const journal = await open(); let ran = 0;
    const flow = workflow().then(step('gate', async () => { ran++; suspendWorkflow('w', { kind: 'outcome', stepKey: 'wf:other' } as never); }));
    const gnl = createGnl({ journal, workflows: { flow } } as never) as any;
    expect(await say(gnl.runWorkflow('flow', {}, { runId: 'r' }))).toBe('suspended');
    const s = await scopeOf(journal, 'x');
    await (s.store.workflow as any).countAttempt({ ...s.at, runId: 'r', stepKey: 'wf:other' });
    ran = 0;
    expect([await say(gnl.runWorkflow('flow', {}, { runId: 'r' })), ran, (await getWorkflowRunStatus(journal, 'r'))?.status]).toEqual(['suspended', 101, 'suspended']);
  });

  it('a stored error text is at most 2000 characters, and a key across the cut stays masked', async () => {
    const journal = await open(); const key = `sk-proj-${'a1B2c3D4'.repeat(6)}`;
    const flow = workflow().parallel([
      step('a', async () => { throw new Error(`${'x'.repeat(1975)} ${key}`); }),
      step('b', async () => { throw new Error('A'.repeat(5e6)); }),
      step('w', async () => { throw new Error(`${'x'.repeat(1975)} ${key}`); }, { sideEffect: true })], 'p');
    await say((createGnl({ journal, workflows: { flow } } as never) as any).runWorkflow('flow', {}, { runId: 'r' }));
    const status = JSON.stringify(await getWorkflowRunStatus(journal, 'r'));
    expect(status.length, 'the status of a run with a 5 MB error text').toBeLessThan(20_000);
    const texts = [...status.matchAll(/"[A-Za-z]+":"((?:[^"\\]|\\.)*)"/g)].map((m) => m[1]!.length);
    expect(texts.some((n) => n >= 1900), 'the cut text is in the status (the check below is not vacuous)').toBe(true);
    const longest = Math.max(...texts);
    expect(longest, 'no stored error text is longer than 2000 characters').toBeLessThanOrEqual(2_000);
    expect(status, 'the key across the cut is masked, no part of it is kept').not.toContain('sk-proj-a');
  });
});
