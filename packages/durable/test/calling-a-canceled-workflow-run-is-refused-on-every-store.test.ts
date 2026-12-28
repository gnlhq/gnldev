// A workflow run that is ALREADY canceled is not run again (the owner's decision): every door refuses it with
// `RunCanceledError` (`run_canceled`) and writes nothing, not one column of one row, whichever cancel ended it and wherever
// the run stood then. A run canceled WHILE the call executes it still answers its canceled result. What follows from it is
// here too: `retry` spends no attempt on a canceled run and lets no fallback stand in for it; a parent whose step called a
// canceled run ends `failed` and is not left `running`; a workflow given to a model as a tool says `{ canceled: true }`.
//
// ORDER, NOT TIMING: a cancel is made from inside a step, or while a step waits on a latch.
import { describe, it, expect } from 'vitest';
import { workflow, step, asStep, retry, waitForResume, cancelWorkflowRun, getWorkflowRunStatus } from '@gnldev/workflow';
import { createGnl, toJournal, withOrg, cancelAgentRun, type Storage } from '../src/index.js';
import { scopeOf } from '../src/store-scope.js';
import type { Store } from '../src/store/port.js';
import { createMockModel, finalTextResult, toolCallResult } from './mock.js';
import { STORES } from './cancel-test-stores.js';
import { everything, runRow } from './flagged-run.js';
import { runCounts } from './store/admission/fixture.js';

const latch = () => { let enter!: () => void; let open!: () => void; const entered = new Promise<void>((r) => { enter = r; }); const opened = new Promise<void>((r) => { open = r; }); return { entered, enter, opened, open }; };
const caught = (p: Promise<unknown>) => p.then((v) => ({ answered: v }), (e: unknown) => e);
const REFUSED = { name: 'RunCanceledError', code: 'run_canceled', runId: 'x', reason: 'stop' };

async function rig(make: () => Promise<Storage>) {
  const storage = await make();
  const journal = toJournal(storage.runs as never) as any;
  const scope = await scopeOf(journal, 'canceled-again-test');
  const ran: string[] = [];
  const st: { act?: (step: string) => Promise<unknown> } = {};
  const mark = (id: string) => step(id, async () => { ran.push(id); await st.act?.(id); return id; });
  const w = workflow().then(mark('a')).then(waitForResume('ok')).then(mark('z'));
  const two = workflow().then(mark('a')).then(mark('z'));
  const gnl = createGnl({ storage, workflows: { w, two } } as never) as any;
  const critical = createGnl({ storage, preset: 'critical', workflows: { w, two } } as never) as any;
  return { storage, journal, store: scope.store as unknown as Store, org: (scope.at as { orgId?: string }).orgId ?? '', ran, st, mark, w, two, gnl, critical };
}
type Rig = Awaited<ReturnType<typeof rig>>;
type Name = 'w' | 'two';

const DOORS: Array<[string, (r: Rig, n: Name) => Promise<unknown>]> = [
  ['run', (r, n) => r[n].run({}, { runId: 'x', journal: r.journal })],
  ['runResumable', (r, n) => r[n].runResumable({}, { runId: 'x', journal: r.journal })],
  ['runResumable with an answer', (r, n) => r[n].runResumable({}, { runId: 'x', journal: r.journal }, { resume: { ok: 1 } })],
  ['gnl.runWorkflow', (r, n) => r.gnl.runWorkflow(n, {}, { runId: 'x' })],
  ['gnl.runWorkflow with an answer', (r, n) => r.gnl.runWorkflow(n, {}, { runId: 'x', resume: { ok: 1 } })],
  ['gnl.runWorkflow of the critical preset', (r, n) => r.critical.runWorkflow(n, {}, { runId: 'x' })],
];
const CANCELS: Array<[string, (r: Rig) => Promise<unknown>, unknown]> = [
  ['cancelWorkflowRun', (r) => cancelWorkflowRun(r.journal, 'x', { reason: 'stop' }), true],
  ['cancelAgentRun', (r) => cancelAgentRun(r.journal, 'x', { reason: 'stop' }), { canceled: true }],
];
/** Where run `x` stood when it was canceled: the workflow it runs, and what brings it there. */
const STOOD: Array<[string, Name, (r: Rig, cancel: () => Promise<unknown>) => Promise<unknown>]> = [
  ['waiting on an answer', 'w', async (r, cancel) => {
    expect(await r.w.runResumable({}, { runId: 'x', journal: r.journal })).toMatchObject({ status: 'suspended' });
    await cancel();
  }],
  ['executing its first step', 'two', async (r, cancel) => {
    r.st.act = async (id) => { if (id === 'a') await cancel(); };
    expect(await r.two.runResumable({}, { runId: 'x', journal: r.journal })).toEqual({ status: 'canceled', stepId: 'z', reason: 'stop' });
  }],
];

describe.each(STORES)('a workflow run that is already canceled — %s', (_name, make) => {
  describe.each(CANCELS)('by %s', (_by, cancel, says) => {
    describe.each(STOOD)('while %s', (_where, name, stand) => {
      it.each(DOORS)('%s: refused, no step runs, nothing written; and again', async (_door, call) => {
        const r = await rig(make);
        await stand(r, async () => expect(await cancel(r)).toEqual(says));
        r.st.act = undefined;
        expect(await runRow(r.journal, 'x')).toMatchObject({ outcome: 'canceled', status: 'canceled', wf_status: 'canceled', cancel_reason: { json: 'stop' } });
        expect((await getWorkflowRunStatus(r.journal, 'x'))?.status).toBe('canceled');
        const before = await everything(r.journal);
        r.ran.length = 0;
        for (const _again of [1, 2]) expect(await caught(call(r, name))).toMatchObject(REFUSED);
        expect(r.ran).toEqual([]);
        expect(await everything(r.journal)).toEqual(before);
        expect(await runCounts(r.store, r.org)).toEqual({ canceled: 1 });
      });
    });

    it.each(['a', 'z'])('canceled WHILE a call executes step `%s`: `runResumable` and `gnl.runWorkflow` answer canceled, `run` throws it; the row agrees', async (at) => {
      for (const door of ['run', 'runResumable', 'gnl.runWorkflow'] as const) {
        const r = await rig(make);
        const g = latch();
        r.st.act = async (id) => { if (id === at) { g.enter(); await g.opened; } };
        const p = caught(DOORS.find(([d]) => d === door)![1](r, 'two'));
        await g.entered;
        expect(await cancel(r)).toEqual(says);
        g.open();
        const got = await p;
        const next = at === 'a' ? { stepId: 'z' } : {};
        if (door === 'run') expect(got).toMatchObject(REFUSED);
        else if (door === 'runResumable') expect(got).toEqual({ answered: { status: 'canceled', reason: 'stop', ...next } });
        else expect(got).toMatchObject({ answered: { runId: 'x', canceled: true, suspended: false, reason: 'stop', ...next } });
        expect(r.ran).toEqual(at === 'a' ? ['a'] : ['a', 'z']);
        expect(await runRow(r.journal, 'x')).toMatchObject({ outcome: 'canceled', status: 'canceled', wf_status: 'canceled' });
      }
    });
  });

  it('a cancel of a waiting run ends its wait with it: nothing waits, nothing is due, the counts say canceled once', async () => {
    const r = await rig(make);
    await r.gnl.runWorkflow('w', {}, { runId: 'x' });
    expect(await runCounts(r.store, r.org)).toEqual({ suspended: 1 });
    await cancelAgentRun(r.journal, 'x', { reason: 'stop' });
    const waits = (await everything(r.journal)).filter((l) => l.startsWith('run_waits|'));
    expect(waits).toHaveLength(1);
    expect(waits[0]).toContain('state=canceled');
    expect(await runCounts(r.store, r.org)).toEqual({ canceled: 1 });
  });

  it('a completed run is not one of them: a late cancel changes nothing and it answers its recorded result', async () => {
    const r = await rig(make);
    await r.gnl.runWorkflow('two', {}, { runId: 'x' });
    expect(await cancelAgentRun(r.journal, 'x', { reason: 'late' })).toEqual({ canceled: false, ended: 'completed' });
    r.ran.length = 0;
    expect(await r.two.run({}, { runId: 'x', journal: r.journal })).toBe('z');
    expect(await r.gnl.runWorkflow('two', {}, { runId: 'x' })).toMatchObject({ output: 'z' });
    expect(r.ran).toEqual([]);
  });

  it('another organization\'s canceled run is a run that does not exist: the same id runs there as a new one, and the canceled one keeps every row', async () => {
    const r = await rig(make);
    const acme = withOrg(r.journal, 'acme') as never; const beta = withOrg(r.journal, 'beta') as never;
    await r.w.runResumable({}, { runId: 'x', journal: acme });
    await cancelWorkflowRun(acme, 'x', { reason: 'stop' });
    const ofAcme = async () => (await everything(r.journal)).filter((l) => l.includes('org_id=acme'));
    const before = await ofAcme();
    const again = await r.w.runResumable({}, { runId: 'x', journal: beta });
    expect(again).toEqual(await r.w.runResumable({}, { runId: 'missing', journal: beta }));
    expect(again).toMatchObject({ status: 'suspended', stepId: 'ok' });
    expect(await ofAcme()).toEqual(before);
    await expect(r.w.runResumable({}, { runId: 'x', journal: acme })).rejects.toMatchObject(REFUSED);
  });

  describe('a workflow nested in a run (`asStep`) starts no run of its own', () => {
    it.each([['before it', ['o']], ['inside the step that then runs it', ['o']]] as const)('the run canceled %s: the run answers canceled, never a refusal', async (where, ran) => {
      const r = await rig(make);
      const cancel = () => cancelAgentRun(r.journal, 'x', { reason: 'stop' });
      const nested = asStep('n', workflow().then(r.mark('i')));
      const outer = where === 'before it'
        ? workflow().then(r.mark('o')).then(nested)
        : workflow().then(r.mark('o')).then({ id: 'n', run: async (i: unknown, c: unknown) => { await cancel(); return (nested as any).run(i, c); } } as never);
      r.st.act = async (id) => { if (id === 'o' && where === 'before it') await cancel(); };
      // the answer names the step the cancel met: `n` in both cases (a cancel is read before every step that has not run, nested ones too)
      expect(await outer.runResumable({}, { runId: 'x', journal: r.journal })).toEqual({ status: 'canceled', reason: 'stop', stepId: 'n' });
      expect(r.ran).toEqual(ran); // the nested step `i` never runs
    });
  });

  describe('a step that calls a run already canceled', () => {
    /** `x`: canceled while it waited. */
    const canceled = async (r: Rig) => { await r.gnl.runWorkflow('w', {}, { runId: 'x' }); await cancelAgentRun(r.journal, 'x', { reason: 'stop' }); r.ran.length = 0; };

    it.each(['run', 'runResumable', 'gnl.runWorkflow'] as const)('its own run, through %s, ends failed with that error, not running; run again, it is a new attempt', async (door) => {
      const r = await rig(make);
      await canceled(r);
      let mended = false;
      const parent = workflow().then(r.mark('p')).then(step('call', async () => (mended ? 'mended' : r.gnl.runWorkflow('w', {}, { runId: 'x' }))));
      const gnl = createGnl({ storage: r.storage, workflows: { parent } } as never) as any;
      const go = (): Promise<unknown> => (door === 'gnl.runWorkflow' ? gnl.runWorkflow('parent', {}, { runId: 'par' }) : (parent as any)[door]({}, { runId: 'par', journal: r.journal }));
      expect(await caught(go())).toMatchObject(REFUSED);
      expect(await runRow(r.journal, 'par')).toMatchObject({ outcome: 'failed', status: 'failed', canceled_at: null, ended_at: expect.any(Number) });
      expect(await runCounts(r.store, r.org)).toEqual({ canceled: 1, failed: 1 });
      mended = true;
      await go();
      expect(await runRow(r.journal, 'par')).toMatchObject({ outcome: 'completed', status: 'completed' });
      expect(r.ran).toEqual(['p']);
    });

    it('`retry`: called once, no attempt spent, the fallback does not run', async () => {
      const r = await rig(make);
      await canceled(r);
      let tries = 0; let fell = 0;
      const parent = workflow().then(retry(step('call', async () => { tries++; return r.gnl.runWorkflow('w', {}, { runId: 'x' }); }), { attempts: 3, fallback: step('fb', async () => { fell++; return 0; }) } as never));
      expect(await caught(parent.runResumable({}, { runId: 'par', journal: r.journal }))).toMatchObject(REFUSED);
      expect({ tries, fell }).toEqual({ tries: 1, fell: 0 });
      const row = await r.store.workflow.readStep({ orgId: r.org, runId: 'par', stepKey: 'wf:call' } as never) as { attempts?: number; fallbackStepKey?: string } | undefined;
      expect(row?.attempts ?? 0).toBe(0);
      expect(row?.fallbackStepKey).toBeUndefined();
      expect(await runRow(r.journal, 'par')).toMatchObject({ outcome: 'failed' });
    });

    it('`retry` over an ordinary failure still spends its attempts and falls back', async () => {
      const r = await rig(make);
      let tries = 0;
      const parent = workflow().then(retry(step('call', async () => { tries++; throw new Error('declined'); }), { attempts: 3, fallback: step('fb', async () => 'fell') } as never));
      expect(await parent.runResumable({}, { runId: 'par', journal: r.journal })).toEqual({ status: 'completed', output: 'fell' });
      expect(tries).toBe(3);
    });
  });

  it('a workflow given to a model as a tool, canceled while it runs: the model reads `{ canceled: true }`, no output, and its run goes on', async () => {
    const r = await rig(make);
    const told: unknown[] = [];
    const model = createMockModel(async ({ prompt }: any) => {
      const results = prompt.filter((m: any) => m.role === 'tool').flatMap((m: any) => m.content);
      if (!results.length) return toolCallResult('workflow_two', 'call_0', { input: {} });
      told.push(...results.map((x: any) => x.output.value));
      return finalTextResult('done');
    });
    const childId = async () => ((await r.storage.runs.listRuns({ limit: 50 } as never)).items as Array<{ runId: string }>).find((x) => x.runId !== 'boss')!.runId;
    r.st.act = async (id) => { if (id === 'a') expect(await cancelAgentRun(r.journal, await childId(), { reason: 'stop' })).toEqual({ canceled: true }); };
    const gnl = createGnl({ storage: r.storage, workflows: { two: r.two }, agents: { boss: { model, workflows: ['two'] } } } as never) as any;
    expect((await gnl.run('boss', { runId: 'boss', prompt: 'go' })).text).toBe('done');
    const child = await childId();
    expect(told).toEqual([{ canceled: true, reason: 'stop', runId: child }]);
    expect(r.ran).toEqual(['a']);
    expect(await runRow(r.journal, child)).toMatchObject({ outcome: 'canceled' });
    expect(await runRow(r.journal, 'boss')).toMatchObject({ outcome: 'completed' });
  });
});
