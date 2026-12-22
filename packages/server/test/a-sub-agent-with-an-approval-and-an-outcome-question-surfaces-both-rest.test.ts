// Ruling Y8(b) (K-1 round 6) at the REST door: `POST /agents/ward/run`, `ward` delegating to `medic` whose ONE step
// waits on an approval (`ship`, `confirm: true`) AND an outcome question (`pay` threw after its effect). The response's
// `interrupts` carry both: the approval entry with `needs: 'confirm'` (no `outcome`) and the outcome entry with
// `outcome: { key }` (no `needs`). MEASURED on the tip: only the outcome entry is there; the approval is visible
// only in `pendingWork().awaitingApproval`.
//
// In-process: real `createRestApi` over InMemoryStorage; the claim is about the shape of the response.
//
// PROPOSED SURFACE: none.
import { describe, it, expect } from 'vitest';
import { createRestApi } from '../src/index.js';
import { pendingWork } from '@gnldev/durable';
import { childWithBothWorld } from '../../durable/test/fixtures/a-sub-agent-with-an-approval-and-an-outcome-question-world.js';

describe('REST: a sub-agent with an approval and an outcome question in one step', () => {
  it('`interrupts` carry the approval (needs: confirm) and the outcome question (outcome.key), once each', async () => {
    const w = childWithBothWorld();
    const api: any = createRestApi(w.config, { allowOpenAccess: true, protectionsBanner: false } as any);
    const res = await (api.fetch ?? api)(new Request('http://x/agents/ward/run', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ runId: 'w-rest', prompt: 'go' }) }));
    expect(res.status).toBe(200);
    const json: any = await res.json();
    expect(w.effects, 'setup: pay ran once and threw, ship has not run').toEqual({ pay: 1, ship: 0 });
    const p = await pendingWork(w.journal);
    expect(p.inDoubt, 'setup: the outcome question is listed').toHaveLength(1);
    expect(p.awaitingApproval.filter((a) => a.toolName === 'ship'), 'setup: the approval is listed').toHaveLength(1);
    const list = (json.interrupts ?? []) as any[];
    const approval = list.filter((i) => i.needs === 'confirm');
    const outcome = list.filter((i) => i.outcome !== undefined);
    expect(
      { approvals: approval.length, outcomes: outcome.length, total: list.length },
      `the response must carry both; interrupts=${JSON.stringify(list.map((i) => ({ tool: i.toolName, needs: i.needs, outcome: i.outcome })))}`,
    ).toEqual({ approvals: 1, outcomes: 1, total: 2 });
    expect(approval[0].toolName).toBe('ship');
    expect(approval[0].outcome).toBeUndefined();
    expect(approval[0].delegatedTo?.agent).toBe('medic');
    expect(outcome[0].outcome).toEqual({ key: expect.any(String) });
    expect('needs' in outcome[0]).toBe(false);
  });
});
