// KARAR K6: a run that ended reads its own ending (`failed`, `completed`) while a run it delegated still waits, and says how many
// wait (`waitingChildren`); a run that has not ended still waits with its child. Agents and workflows alike. Status, the filters,
// `countRunsByStatus` and `waitingChildren` agree with a recount of the rows after each of: the ending, the child leaving the wait
// (answered, canceled), the parent's own parent leaving the wait, a failed run started again over the waiting child, and a seeded
// random run of operations. Reasoned on the old code for the groups, the old status was `suspended` (24-4.before.out).
import { describe, it, expect } from 'vitest';
import { cancelWorkflowRun, getWorkflowRunStatus } from '../src/index.js';
import { runDurable, cancelAgentRun, createGnl, completeRunOnStore, currentAttemptEpoch, purgeRun, sweepRuns, type Storage } from '../../durable/src/index.js';
import { STORES } from '../../durable/test/cancel-test-stores.js';
import { createMockModel, finalTextResult, toolCallResult } from '../../durable/test/mock.js';
import { askingFlow, asker, childOf, pay, settled, worldOf, type World } from './fixtures/endings-rig.js';

type Ending = 'failed' | 'completed';
const model = (fn: (o: any) => Promise<any>) => createMockModel(fn);
const latch = () => { let open!: () => void; const p = new Promise<void>((r) => { open = r; }); return { p, open }; };

/** A workflow `W` that asked a person through a child run and ended `ending`; the child waits. */
async function workflowParent(w: World, ending: Ending, id = 'W'): Promise<{ parent: string; child: string }> {
  await settled(askingFlow(w.journal, () => ending).runResumable({}, { runId: id, journal: w.journal } as never));
  return { parent: id, child: childOf(id) };
}
/** An agent run `P` that delegated to a sub-agent which asks a person, then was given the ending `ending` (the way a run's own ending is written). */
async function agentParent(w: World, ending: Ending, id = 'P'): Promise<{ parent: string; child: string }> {
  const sub = asker(w.journal);
  await runDurable({ runId: id, journal: w.journal, prompt: 'x', maxRetries: 0, tools: { low: sub }, model: model(async () => toolCallResult('low', 'm', { task: 't' })) } as never);
  const child = (await w.runs()).find((r) => r.parentRunId === id)!.runId;
  if (ending === 'failed') await w.fail(id); else expect(await completeRunOnStore(w.journal as never, id, await currentAttemptEpoch(w.journal as never, id))).toBe('completed');
  return { parent: id, child };
}
const PARENTS = { workflow: workflowParent, agent: agentParent } as const;

describe.each(STORES)('an ended run over a waiting child reads its own ending — %s', (_name, make) => {
  describe.each(Object.entries(PARENTS))('a %s parent', (_kind, parentOf) => {
    describe.each(['failed', 'completed'] as const)('ended %s', (ending) => {
      it('status, the filters, the counts and `waitingChildren` all say: ended, and one child waits', async () => {
        const w = await worldOf(make); const { parent, child } = await parentOf(w, ending);
        expect(await w.statusOf(parent)).toBe(ending);
        expect(await w.statusOf(child)).toBe('suspended');
        expect(await w.waitingOf(parent)).toBe(1);
        expect(await w.waitingOf(child)).toBe(0);
        const by = async (status: string) => ((await w.storage.runs.listRuns({ status, limit: 50 } as never)).items as Array<{ runId: string }>).map((r) => r.runId).sort();
        expect(await by(ending), `listed as ${ending}`).toEqual([parent]);
        expect(await by('suspended'), 'listed as suspended: only the run that waits').toEqual([child]);
        expect(await (w.storage.runs as any).countRunsByStatus()).toEqual({ [ending]: 1, suspended: 1 });
        expect(await w.wrongs()).toEqual([]);
        if (_kind === 'workflow') expect(await getWorkflowRunStatus(w.journal, parent)).toMatchObject({ status: ending });
      });

      it('the child leaves the wait (answered, or canceled): the parent keeps its ending, waits for nothing, and the counts follow', async () => {
        for (const how of ['answered', 'canceled'] as const) {
          const w = await worldOf(make); const { parent, child } = await parentOf(w, ending);
          if (how === 'canceled') expect(await cancelAgentRun(w.journal as never, child, { reason: 'x' } as never)).toMatchObject({ canceled: true });
          else {
            const again = await settled(runDurable({ runId: child, journal: w.journal, prompt: 't', tools: { pay }, approvals: { k: true }, maxRetries: 0, model: model(async ({ prompt }: any) => (prompt.some((m: any) => m.role === 'tool') ? finalTextResult('done') : toolCallResult('pay', 'k', {}))) } as never));
            expect(again, 'the answer reached the child').toHaveProperty('answered');
          }
          expect(await w.statusOf(parent), how).toBe(ending);
          expect(await w.waitingOf(parent), how).toBe(0);
          expect(await w.statusOf(child), how).toBe(how === 'canceled' ? 'canceled' : 'completed');
          expect(await w.wrongs(), how).toEqual([]);
        }
      });
    });
  });

  it('a run waits through a child that ended while a run under THAT child waits: the middle run reads failed, its own parent no longer waits through it', async () => {
    const w = await worldOf(make);
    const calls = (name: string) => model(async ({ prompt }: any) => (prompt.some((m: any) => m.role === 'tool') ? finalTextResult('done') : toolCallResult(name, 'call_0', name === 'pay' ? {} : { task: 't' })));
    const gnl = createGnl({ storage: w.storage as Storage, agents: {
      lead: { model: calls('agent_mid'), agents: ['mid'] }, mid: { model: calls('agent_low'), agents: ['low'] }, low: { model: calls('pay'), tools: { pay }, guard: () => ({ action: 'require-approval', reason: 'a person decides' }) },
    } } as never) as any;
    await gnl.run('lead', { runId: 'p', prompt: 'go', resourceId: 'ann' });
    const all = await w.runs(); const mid = all.find((r) => r.parentRunId === 'p')!; const low = all.find((r) => r.parentRunId === mid.runId)!;
    expect([await w.statusOf('p'), mid.status, low.status]).toEqual(['suspended', 'suspended', 'suspended']);
    expect(await w.waitingOf('p')).toBe(1); expect(await w.waitingOf(mid.runId)).toBe(1);
    await w.fail(mid.runId);
    expect(await w.statusOf(mid.runId), 'the middle run reads its own ending').toBe('failed');
    expect(await w.waitingOf(mid.runId), 'and says one run under it waits').toBe(1);
    expect(await w.waitingOf('p'), 'its parent no longer waits through it').toBe(0);
    expect(await w.wrongs()).toEqual([]);
  });

  it('a failed run started again over the waiting child: while it runs it waits with its child, when it ends it reads its ending; the counts equal a recount at every point', async () => {
    const w = await worldOf(make);
    await settled(askingFlow(w.journal, () => 'failed').runResumable({}, { runId: 'W', journal: w.journal } as never));
    expect(await w.statusOf('W')).toBe('failed'); expect(await w.wrongs()).toEqual([]);
    const held = latch(); const inside = latch();
    const again = settled(askingFlow(w.journal, () => 'hold', async () => { inside.open(); await held.p; }).runResumable({}, { runId: 'W', journal: w.journal } as never));
    await Promise.race([inside.p, again]);
    expect(await w.statusOf('W'), 'not ended: it waits with its child, as before').toBe('suspended');
    expect(await w.waitingOf('W')).toBe(1);
    expect(await w.wrongs()).toEqual([]);
    held.open();
    expect(await again).toMatchObject({ answered: { status: 'completed' } });
    expect(await w.statusOf('W')).toBe('completed'); expect(await w.waitingOf('W')).toBe(1);
    expect(await w.wrongs()).toEqual([]);
  });

  it.each([7, 1234])('seeded random operations (%i): the stored counts and `waitingChildren` equal a recount after every one', async (seed0) => {
    const w = await worldOf(make); let seed = seed0; const rnd = (n: number) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
    const ids: string[] = []; const said: Record<string, number> = {}; const wrong: string[] = [];
    const answer = (kid: string) => runDurable({ runId: kid, journal: w.journal, prompt: 't', tools: { pay }, approvals: { k: true }, maxRetries: 0, model: model(async ({ prompt }: any) => (prompt.some((m: any) => m.role === 'tool') ? finalTextResult('done') : toolCallResult('pay', 'k', {}))) } as never);
    for (let i = 0; i < 250; i++) {
      const id = ids.length && rnd(3) ? ids[rnd(ids.length)]! : (ids.push(`w${ids.length}`), ids[ids.length - 1]!);
      const what = ['run', 'cancel', 'cancel-child', 'answer', 'fail-child', 'sweep', 'purge-child'][rnd(7)]!; const kid = childOf(id); const end: Ending = rnd(2) ? 'failed' : 'completed';
      if (what === 'sweep' && rnd(6)) continue; if (what === 'purge-child' && rnd(5)) continue;
      if (what === 'run') await settled(askingFlow(w.journal, () => end).runResumable({}, { runId: id, journal: w.journal } as never));
      else if (what === 'cancel') await settled(cancelWorkflowRun(w.journal, id, 'x' as never));
      else if (what === 'cancel-child') await settled(cancelAgentRun(w.journal as never, kid));
      else if (what === 'answer') await settled(answer(kid));
      else if (what === 'fail-child') await settled(currentAttemptEpoch(w.journal as never, kid).then((e) => w.fail(kid).then(() => e)));
      else if (what === 'sweep') await settled(sweepRuns(w.journal as never, { olderThanMs: 1, now: Date.now() + 5e9, ...(rnd(2) ? { suspendedTtlMs: 1 } : {}) } as never));
      else await settled(purgeRun(w.journal as never, kid, undefined, { allowUnfinished: true } as never));
      said[what] = (said[what] ?? 0) + 1;
      const bad = await w.wrongs(); if (bad.length) wrong.push(`after ${what} ${id}: ${bad.join('; ')}`);
    }
    expect(Object.keys(said).length, `the operations that ran: ${JSON.stringify(said)}`).toBeGreaterThanOrEqual(5);
    expect(wrong.slice(0, 5)).toEqual([]);
  });
});
