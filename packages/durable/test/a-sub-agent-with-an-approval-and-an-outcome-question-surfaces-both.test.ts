// Ruling Y8(b) (K-1 round 6; found by X7, with R25/T3): a sub-agent that waits in ONE step on an approval (`confirm`)
// AND an outcome question (a side-effecting call that threw) surfaces BOTH at the parent: the approval entry with
// `needs: 'confirm'` (no `outcome`) and the outcome entry with `outcome: { key }` (no `needs`), each naming the child
// through `delegatedTo`. `pendingWork` lists the approval in `awaitingApproval` at the child's run and the outcome in
// `inDoubt`, once each.
//
// MEASURED on the tip (`.impl/t6-y8ab-measure.log`, Y8B-TIP line): `gnl.run('ward')` hands back ONE interrupt, the
// outcome question; the approval for `ship` is visible only in `pendingWork().awaitingApproval` — a client that reads
// `interrupts` never learns that an approval is waiting. `pendingWork` itself is right.
//
// In-process (InMemoryStorage, real createGnl): the claim is about the shape of what the parent hands back and what
// pendingWork lists, not about a process boundary. The REST form of the same claim is
// packages/server/test/a-sub-agent-with-an-approval-and-an-outcome-question-surfaces-both-rest.test.ts.
//
// PROPOSED SURFACE: none — the entries are the ones that exist (`needs`, `outcome`, `delegatedTo`).
import { describe, it, expect } from 'vitest';
import { pendingWork } from '@gnldev/durable';
import { childWithBothWorld } from './fixtures/a-sub-agent-with-an-approval-and-an-outcome-question-world.js';

describe('Y8(b): a child with an approval and an outcome question in one step', () => {
  it('pendingWork lists the approval (at the child run) and the outcome question (in doubt), once each', async () => {
    const w = childWithBothWorld();
    await w.gnl().run('ward', { runId: 'w-1', prompt: 'go' });
    expect(w.effects, 'setup: pay ran once and threw, ship has not run').toEqual({ pay: 1, ship: 0 });
    const p = await pendingWork(w.storage);
    expect(p.inDoubt, 'the outcome question, once').toHaveLength(1);
    expect(p.inDoubt[0]!.toolName).toBe('pay');
    expect(p.awaitingApproval.filter((a) => a.toolName === 'ship'), 'the approval, once').toHaveLength(1);
    expect(p.awaitingApproval[0]!.runId, 'at the child run, the run that owns the call').toBe(p.inDoubt[0]!.runId);
    expect(p.awaitingApproval.some((a) => a.runId === 'w-1'), 'the parent is not listed a second time').toBe(false);
  });

  it('the parent\'s `interrupts` carry both: an approval entry (needs: confirm, no outcome) and an outcome entry (outcome.key, no needs)', async () => {
    const w = childWithBothWorld();
    const r = await w.gnl().run('ward', { runId: 'w-1', prompt: 'go' });
    const p = await pendingWork(w.storage);
    const list = (r.interrupts ?? []) as any[];
    const approval = list.filter((i) => i.needs === 'confirm');
    const outcome = list.filter((i) => i.outcome !== undefined);
    expect(
      { approvals: approval.length, outcomes: outcome.length, total: list.length },
      `pendingWork has an approval waiting (${p.awaitingApproval.map((a) => a.toolName)}) and an outcome question (${p.inDoubt.map((c) => c.toolName)}); the parent's interrupts are ${JSON.stringify(list.map((i) => ({ tool: i.toolName, needs: i.needs, outcome: i.outcome })))}`,
    ).toEqual({ approvals: 1, outcomes: 1, total: 2 });
    expect(approval[0].toolName).toBe('ship');
    expect(approval[0].outcome, 'an approval names no outcome').toBeUndefined();
    expect(approval[0].delegatedTo?.agent).toBe('medic');
    expect(outcome[0].outcome).toEqual({ key: p.inDoubt[0]!.key });
    expect('needs' in outcome[0], 'an outcome question has no `needs`').toBe(false);
    expect(outcome[0].delegatedTo?.agent).toBe('medic');
    expect(approval[0].delegatedTo?.runId, 'both name the same child run').toBe(outcome[0].delegatedTo?.runId);
  });
});
