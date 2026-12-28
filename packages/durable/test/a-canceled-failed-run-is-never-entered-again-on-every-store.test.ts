// A run that carries a cancel flag over an outcome that does not say `canceled` is never entered again, whatever its
// kind: over `failed` (a failed child its parent's cancel reached, or a flag an older version wrote) and over `running`
// (what an older version left at a re-entry). Agent, network, workflow and batch-item doors refuse it, and
// nothing is written: every column of every row, the attempt's number included. A batch goes on to its
// other items; an item whose tool had run before its run was canceled still reads `replayed`. A cancel of a flagged
// `running` run writes the ending the row lacks, `canceled` (a workflow's own status with it), and keeps the first reason.
import { describe, it, expect } from 'vitest';
import { workflow, step } from '@gnldev/workflow';
import { createGnl, toJournal, runDurable, runNetwork, createBatch, cancelAgentRun, type Storage } from '../src/index.js';
import { RunCanceledError } from '../src/cancel.js';
import { createMockModel, finalTextResult, toolCallResult } from './mock.js';
import { STORES } from './cancel-test-stores.js';
import { everything, flagRun, rowsOfRun, runRow } from './flagged-run.js';

const latch = () => { let enter!: () => void; let open!: () => void; const entered = new Promise<void>((r) => { enter = r; }); const opened = new Promise<void>((r) => { open = r; }); return { entered, enter, opened, open }; };
const caught = (p: Promise<unknown>) => p.then((v) => ({ answered: v }), (e: unknown) => e);

async function rig(make: () => Promise<Storage>) {
  const storage = await make();
  const journal = toJournal(storage.runs as never) as never;
  const st = { fail: true, worked: [] as string[] };
  const model = createMockModel(async () => { st.worked.push('model'); if (st.fail) throw new Error('declined'); return finalTextResult(JSON.stringify({ action: 'final', answer: 'done' })); });
  const w = workflow().then(step('s', async () => { st.worked.push('step'); if (st.fail) throw new Error('declined'); return 'out'; }));
  const gnl = createGnl({ storage, agents: { a: { model } }, workflows: { w }, networks: { n: { router: model, agents: ['a'] } } } as never) as any;
  return { storage, journal, st, gnl, model, w };
}
type Rig = Awaited<ReturnType<typeof rig>>;

const DOORS: Array<[string, (r: Rig) => Promise<unknown>]> = [
  ['gnl.run (agent)', (r) => r.gnl.run('a', { runId: 'x', prompt: 'p' })],
  ['runDurable (agent)', (r) => runDurable({ runId: 'x', journal: r.journal, model: r.model, prompt: 'p' } as never)],
  ['gnl.runNetwork', (r) => r.gnl.runNetwork('n', { runId: 'x', task: 't' })],
  ['runNetwork', (r) => runNetwork({ runId: 'x', journal: r.journal, task: 't', routerModel: r.model, agents: { a: { description: 'a', run: async () => ({ text: 'x' }) } } } as never)],
  ['gnl.runWorkflow', (r) => r.gnl.runWorkflow('w', {}, { runId: 'x' })],
  ['workflow.runResumable', (r) => r.w.runResumable({}, { runId: 'x', journal: r.journal })],
  ['workflow.run', (r) => r.w.run({}, { runId: 'x', journal: r.journal })],
];

describe.each(STORES)('a canceled run whose outcome is failed or running — %s', (_name, make) => {
  it.each(DOORS)('over failed, %s: not entered, nothing written', async (door, go) => {
    const r = await rig(make);
    await expect(go(r)).rejects.toThrow('declined');
    await flagRun(r.journal, 'x');
    const before = await everything(r.journal);
    expect(await runRow(r.journal, 'x')).toMatchObject({ outcome: 'failed', status: 'failed', canceled_by: 'caller', cancel_reason: { json: 'older version' } });
    r.st.fail = false;
    r.st.worked.length = 0;
    const got = await caught(go(r));
    // `run` and `runResumable` throw @gnldev/workflow's own class of the same name and code; every other door the engine's.
    if (!door.startsWith('workflow.')) expect(got).toBeInstanceOf(RunCanceledError);
    expect(got).toMatchObject({ name: 'RunCanceledError', code: 'run_canceled', runId: 'x', reason: 'older version' });
    expect(r.st.worked).toEqual([]);
    expect(await everything(r.journal)).toEqual(before);
  });

  const refusedOverRunning = async (_door: string, go: (r: Rig) => Promise<unknown>) => {
    const r = await rig(make);
    await expect(go(r)).rejects.toThrow('declined');
    await flagRun(r.journal, 'x', { outcome: 'running' });
    const before = await everything(r.journal);
    r.st.fail = false;
    r.st.worked.length = 0;
    expect(await caught(go(r))).toMatchObject({ name: 'RunCanceledError', code: 'run_canceled', runId: 'x', reason: 'older version' });
    expect(r.st.worked).toEqual([]);
    expect(await everything(r.journal)).toEqual(before);
  };
  it.each(DOORS)('over running, %s: refused, nothing written', refusedOverRunning);

  it.each(['agent', 'workflow'] as const)('over running, a cancel of an %s run writes its ending `canceled` and keeps the first reason and its moment', async (kind) => {
    const r = await rig(make);
    await expect(kind === 'agent' ? r.gnl.run('a', { runId: 'x', prompt: 'p' }) : r.gnl.runWorkflow('w', {}, { runId: 'x' })).rejects.toThrow('declined');
    await flagRun(r.journal, 'x', { outcome: 'running' });
    const before = (await runRow(r.journal, 'x'))!;
    expect(before).toMatchObject({ outcome: 'running', status: 'running' });
    expect(await cancelAgentRun(r.journal, 'x', { reason: 'second' })).toEqual({ canceled: true });
    expect(await runRow(r.journal, 'x')).toEqual({ ...before, outcome: 'canceled', status: 'canceled', ended_at: expect.any(Number), ...(kind === 'workflow' ? { wf_status: 'canceled' } : {}) });
  });

  describe('a REAL cancel of a parent that reached its failed sub-agent', () => {
    it('the child keeps `failed` under its parent\'s cancel; its own doors refuse it and nothing is written', async () => {
      const storage = await make();
      const journal = toJournal(storage.runs as never) as never;
      const g = latch();
      let childCalls = 0;
      const parent = createMockModel(async ({ prompt }: any) => {
        if (!prompt.some((m: any) => m.role === 'tool')) return toolCallResult('agent_kid', 'call_0', { task: 't' });
        g.enter(); await g.opened;
        return finalTextResult('done');
      });
      const kid = createMockModel(async () => { childCalls++; throw new Error('declined'); });
      const gnl = createGnl({ storage, agents: { boss: { model: parent, agents: ['kid'] }, kid: { model: kid } } } as never) as any;
      const p = caught(gnl.run('boss', { runId: 'p', prompt: 'go' }));
      await g.entered;
      const list = (await storage.runs.listRuns({ limit: 50 } as never)).items as Array<{ runId: string; parentRunId?: string }>;
      const child = list.find((x) => x.parentRunId === 'p')!.runId;
      expect(await runRow(journal, child)).toMatchObject({ outcome: 'failed', canceled_at: null });
      expect(await cancelAgentRun(journal, 'p', { reason: 'stop' })).toEqual({ canceled: true });
      g.open();
      await p;
      expect(await runRow(journal, 'p')).toMatchObject({ outcome: 'canceled', canceled_by: 'caller' });
      expect(await runRow(journal, child)).toMatchObject({ outcome: 'failed', status: 'failed', canceled_by: 'parent', cancel_reason: { json: { kind: 'parent_canceled' } } });

      const calls = childCalls;
      const before = await everything(journal);
      expect(await caught(gnl.run('kid', { runId: child, prompt: 't' }))).toMatchObject({ name: 'RunCanceledError', runId: child });
      expect(await caught(gnl.run('boss', { runId: 'p', prompt: 'go' }))).toMatchObject({ name: 'RunCanceledError', runId: 'p' });
      expect(await cancelAgentRun(journal, child)).toEqual({ canceled: false, ended: 'failed' });
      expect(childCalls).toBe(calls);
      expect(await everything(journal)).toEqual(before);
    });
  });

  describe('a batch', () => {
    const items = [{ k: 'a' }, { k: 'b' }];
    async function batchRig() {
      const storage = await make();
      const journal = toJournal(storage.runs as never) as never;
      const st = { fail: true, ran: [] as string[], gate: undefined as ReturnType<typeof latch> | undefined };
      const tool = { sideEffect: false, idempotent: true, execute: async (i: { k: string }) => {
        st.ran.push(i.k);
        if (st.gate && i.k === 'a') { st.gate.enter(); await st.gate.opened; }
        if (st.fail && i.k === 'a') throw new Error('declined');
        return { ok: i.k };
      } };
      const b = createBatch(journal, { toolName: 't', tool: tool as never, itemKey: (i: any) => i.k });
      const run = async () => (await b.run('L', items, { planToken: (await b.preflight('L', items)).token })).items.map((x: any) => ({ itemKey: x.itemKey, outcome: x.outcome, ...(x.detail ? { detail: x.detail } : {}) }));
      return { journal, st, run };
    }

    it.each([['failed', {}], ['running', { outcome: 'running' }]] as const)('an item whose run is flagged over %s is reported canceled with the refusal, its rows untouched; the batch goes on to the other item', async (_over, flag) => {
      const { journal, st, run } = await batchRig();
      expect((await run()).map((x) => x.outcome)).toEqual(['failed', 'done']);
      await flagRun(journal, 'batch:L:a', flag);
      // The batch's own record of the item takes the refusal's words, and the run's feed is told of the item's birth asked
      // again; the run's row, its calls and every other row of it are compared whole.
      const ofTheRun = async () => (await rowsOfRun(journal, 'batch:L:a')).filter((l) => !/^(batch_items|run_changes)\|/.test(l));
      const before = await ofTheRun();
      expect(before.map((l) => l.slice(0, l.indexOf('|')))).toContain('runs');
      st.fail = false;
      st.ran.length = 0;
      expect(await run()).toEqual([{ itemKey: 'a', outcome: 'canceled', detail: expect.stringContaining("run 'batch:L:a' was canceled") }, { itemKey: 'b', outcome: 'replayed' }]);
      expect(st.ran).toEqual([]);
      expect(await ofTheRun()).toEqual(before);
      expect(await runRow(journal, 'batch:L:b')).toMatchObject({ outcome: 'completed' });
    });

    it('an item whose tool had run before its run was canceled still reads `replayed`, its run canceled', async () => {
      const { journal, st, run } = await batchRig();
      st.fail = false;
      st.gate = latch();
      const first = run();
      await st.gate.entered;
      expect(await cancelAgentRun(journal, 'batch:L:a', { reason: 'live' })).toEqual({ canceled: true });
      st.gate.open();
      expect(await first).toEqual([{ itemKey: 'a', outcome: 'done' }, { itemKey: 'b', outcome: 'done' }]);
      expect(await run()).toEqual([{ itemKey: 'a', outcome: 'replayed' }, { itemKey: 'b', outcome: 'replayed' }]);
      expect(st.ran).toEqual(['a', 'b']);
      expect(await runRow(journal, 'batch:L:a')).toMatchObject({ outcome: 'canceled', status: 'canceled', cancel_reason: { json: 'live' } });
    });
  });
});
