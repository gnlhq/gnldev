// Ruling T3 (K-1 round 5; finding O2) and Q5 of round 4. In-process (InMemoryStorage, real createGnl): the claim is
// about the SHAPE of what the parent hands back and what pendingWork lists, not about a process boundary.
//
// Scenario: `ward` delegates to `medic`, whose side-effecting `pay` lands its effect and throws (outcome unknown);
// and a nested one: ward -> medic -> clerk, clerk's `pay` throws. The child's call has an outcome question open.
//
// What T3 says: at the PARENT the interrupt for that question carries `outcome: { key }` (the child call's record
// key, as `pendingWork().inDoubt[].key` gives it) and `delegatedTo` (with the `via` chain for depth 2), and NO
// `needs`; `pendingWork` lists the child call in `inDoubt` and does not list the parent run as awaiting an
// approval for it (no approval answers it).
//
// U3 (round 5): the question is listed ONCE in pendingWork, at the run that owns the call (inDoubt.runId = the leaf's
// run), no ancestor is listed as awaiting an approval for it, and it is discoverable from every ancestor: re-driving
// the ancestor's run (same runId) hands back an interrupt with `outcome.key` = the inDoubt key and the `delegatedTo`
// chain (the discoverability form A4 pins in a-parent-whose-child-waits-on-an-outcome-question-suspends).
//
// Control (green today): a child whose tool has an ordinary `confirm` question surfaces with `needs: 'confirm'` and
// no `outcome`, and its parent IS awaiting an approval.
//
// Direct entry (no sub-agent): `gnl.run` of an agent whose own tool threw does not hand back interrupts at all, it
// throws OutcomeUnknownError (measured). Nothing new is pinned for it here; the queue's `ctx.run` shape is pinned
// by the R25 queue test.
import { describe, it, expect } from 'vitest';
import { z } from 'zod';
import { InMemoryStorage, createGnl, gnlTool, pendingWork } from '../src/index.js';
import { createMockModel, toolCallResult, finalTextResult } from './mock.js';

const calls = (name: string, input: object) =>
  createMockModel(async ({ prompt }: any) => (prompt.some((m: any) => m.role === 'tool') ? finalTextResult('ok') : toolCallResult(name, 'call_0', input)));

function world(kind: 'outcome' | 'confirm', depth: 1 | 2) {
  const storage = new InMemoryStorage();
  let bodies = 0;
  const pay = gnlTool(
    { description: 'pay', inputSchema: z.object({}).passthrough(), execute: async () => { bodies++; if (kind === 'outcome') throw new Error('gateway 502 after charge'); return { paid: true }; } } as any,
    (kind === 'outcome' ? { sideEffect: true } : { sideEffect: true, confirm: true }) as any,
  );
  const agents: Record<string, any> = depth === 1
    ? { ward: { model: calls('agent_medic', { task: 'pay' }), agents: ['medic'] }, medic: { model: calls('pay', { p: 'P-1' }), tools: { pay } } }
    : {
        ward: { model: calls('agent_medic', { task: 'pay' }), agents: ['medic'] },
        medic: { model: calls('agent_clerk', { task: 'pay' }), agents: ['clerk'] },
        clerk: { model: calls('pay', { p: 'P-1' }), tools: { pay } },
      };
  const gnl: any = createGnl({ storage, agents } as any);
  return { storage, gnl, bodies: () => bodies };
}

for (const depth of [1, 2] as const) {
  describe(`depth ${depth}: ${depth === 1 ? 'ward -> medic' : 'ward -> medic -> clerk'}`, () => {
    it('the child call\'s outcome question surfaces at the parent with `outcome`, `delegatedTo`, no `needs`', async () => {
      const { storage, gnl, bodies } = world('outcome', depth);
      const r = await gnl.run('ward', { runId: `w-${depth}`, prompt: 'go' });
      expect(bodies(), 'setup: the body ran once and threw').toBe(1);
      const p = await pendingWork(storage.runs as any);
      expect(p.inDoubt, 'setup: pendingWork lists the child call in doubt').toHaveLength(1);
      const key = p.inDoubt[0]!.key;
      expect(r.interrupts, 'one interrupt at the parent').toHaveLength(1);
      const i = r.interrupts[0];
      expect(i.outcome, 'the interrupt names the call whose outcome is asked').toEqual({ key });
      expect(i.needs, 'an outcome question has no `needs`').toBeUndefined();
      expect('needs' in i).toBe(false);
      expect(i.delegatedTo?.agent).toBe('medic');
      if (depth === 2) expect(i.delegatedTo?.via?.agent, 'the nested `via` chain names the next hop').toBe('clerk');
    });

    it('pendingWork lists the child call in doubt and no parent run as awaiting an approval for it', async () => {
      const { storage, gnl } = world('outcome', depth);
      await gnl.run('ward', { runId: `w-${depth}`, prompt: 'go' });
      const p = await pendingWork(storage.runs as any);
      expect(p.inDoubt).toHaveLength(1);
      expect(p.awaitingApproval, 'no approval answers an outcome question').toEqual([]);
    });

    it('U3: listed once at the run that owns the call, no ancestor awaits an approval, discoverable from every ancestor', async () => {
      const { storage, gnl } = world('outcome', depth);
      const first = await gnl.run('ward', { runId: `w-${depth}`, prompt: 'go' });
      const p = await pendingWork(storage.runs as any);
      expect(p.inDoubt, 'exactly one entry').toHaveLength(1);
      const call = p.inDoubt[0]!;
      expect(call.agent, 'the run that owns the call is the leaf').toBe(depth === 1 ? 'medic' : 'clerk');
      expect(call.runId).not.toBe(`w-${depth}`);
      expect.soft(p.awaitingApproval.filter((a) => a.runId !== call.runId), 'no ancestor (ward, medic) is awaiting an approval').toEqual([]);
      // The chain ward surfaces names the runs: medic's run, and (depth 2) clerk's run, where the question is listed.
      const chain = first.interrupts?.[0]?.delegatedTo;
      expect.soft(chain?.runId, "delegatedTo.runId is medic's run").toBeDefined();
      expect.soft(depth === 2 ? chain?.via?.runId : chain?.runId, "the chain ends at the run that owns the call (pendingWork's inDoubt.runId)").toBe(call.runId);
      // Ancestors: ward (by its runId) and, at depth 2, medic (the run id the interrupt's delegatedTo names).
      const ancestors: Array<[string, string]> = [['ward', `w-${depth}`]];
      if (depth === 2) ancestors.push(['medic', first.interrupts[0].delegatedTo.runId]);
      for (const [agent, runId] of ancestors) {
        const again = await gnl.run(agent, { runId, prompt: 'go' });
        const i = again.interrupts?.[0];
        expect.soft(i?.outcome, `discoverable from ${agent}`).toEqual({ key: call.key });
        expect.soft(i?.needs).toBeUndefined();
        expect(i?.delegatedTo?.agent, `${agent}: delegatedTo chain`).toBe(agent === 'ward' ? 'medic' : 'clerk');
        if (agent === 'ward' && depth === 2) expect(i?.delegatedTo?.via?.agent).toBe('clerk');
      }
    });

    it('CONTROL (green): an ordinary confirm question surfaces with `needs: \'confirm\'`, and the parent IS awaiting an approval', async () => {
      const { storage, gnl, bodies } = world('confirm', depth);
      const r = await gnl.run('ward', { runId: `w-${depth}`, prompt: 'go' });
      expect(bodies()).toBe(0);
      expect(r.interrupts).toHaveLength(1);
      expect(r.interrupts[0].needs).toBe('confirm');
      expect(r.interrupts[0].outcome).toBeUndefined();
      expect(r.interrupts[0].delegatedTo?.agent).toBe('medic');
      const p = await pendingWork(storage.runs as any);
      expect(p.inDoubt).toEqual([]);
      expect(p.awaitingApproval.some((a) => a.runId === `w-${depth}`), 'the parent awaits an approval').toBe(true);
    });
  });
}
