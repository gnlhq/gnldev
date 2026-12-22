// Ruling T3 (K-1 round 5; finding O2) at the REST door. In-process: real `createRestApi` over InMemoryStorage; the
// claim is about the shape of the response, not about a process boundary.
//
// `POST /agents/ward/run`, `ward` delegating to `medic` whose side-effecting `pay` threw after its effect: the
// `interrupts` entry carries `outcome` and `delegatedTo` and NO `needs`. Control (green): a child with an ordinary
// `confirm` question has `needs: 'confirm'`. Sibling (green today): sending an approval for the outcome entry runs
// nothing — the effect count stays 1 — because no approval answers an outcome question.
import { describe, it, expect } from 'vitest';
import { z } from 'zod';
import { InMemoryStorage, gnlTool } from '@gnldev/durable';
import { createRestApi } from '../src/index.js';
import { createMockModel, toolCallResult, finalTextResult } from '../../durable/test/mock.js';

const calls = (name: string, input: object) =>
  createMockModel(async ({ prompt }: any) => (prompt.some((m: any) => m.role === 'tool') ? finalTextResult('ok') : toolCallResult(name, 'call_0', input)));

function server(kind: 'outcome' | 'confirm') {
  let bodies = 0;
  const pay = gnlTool(
    { description: 'pay', inputSchema: z.object({}).passthrough(), execute: async () => { bodies++; if (kind === 'outcome') throw new Error('gateway 502 after charge'); return { paid: true }; } } as any,
    (kind === 'outcome' ? { sideEffect: true } : { sideEffect: true, confirm: true }) as any,
  );
  const api: any = createRestApi(
    { storage: new InMemoryStorage(), agents: { ward: { model: calls('agent_medic', { task: 'pay' }), agents: ['medic'] }, medic: { model: calls('pay', { p: 'P-1' }), tools: { pay } } } } as any,
    { allowOpenAccess: true, protectionsBanner: false } as any,
  );
  const post = async (path: string, body: unknown) => {
    const res = await (api.fetch ?? api)(new Request(`http://x${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }));
    return { status: res.status, json: (await res.json().catch(() => ({}))) as any };
  };
  return { post, bodies: () => bodies };
}

describe('REST: a sub-agent\'s outcome question', () => {
  it('the `interrupts` entry has `outcome` and `delegatedTo`, and no `needs`', async () => {
    const s = server('outcome');
    const r = await s.post('/agents/ward/run', { runId: 'w-out', prompt: 'go' });
    expect(r.status).toBe(200);
    expect(s.bodies(), 'setup: the body ran once and threw').toBe(1);
    expect(r.json.interrupts).toHaveLength(1);
    const i = r.json.interrupts[0];
    expect(i.outcome, 'the entry names the call whose outcome is asked').toEqual({ key: expect.any(String) });
    expect(i.delegatedTo?.agent).toBe('medic');
    expect('needs' in i, 'an outcome question has no `needs`').toBe(false);
  });

  it('SIBLING (green today): an approval sent for that entry runs nothing', async () => {
    const s = server('outcome');
    const r = await s.post('/agents/ward/run', { runId: 'w-out', prompt: 'go' });
    const id = r.json.interrupts[0].toolCallId;
    const r2 = await s.post('/agents/ward/resume', { runId: 'w-out', approvals: { [id]: true } });
    expect(r2.status).toBe(200);
    expect(s.bodies(), 'the effect count is unchanged').toBe(1);
  });

  it('CONTROL (green): an ordinary confirm question has `needs: \'confirm\'`', async () => {
    const s = server('confirm');
    const r = await s.post('/agents/ward/run', { runId: 'w-ok', prompt: 'go' });
    expect(r.json.interrupts).toHaveLength(1);
    expect(r.json.interrupts[0].needs).toBe('confirm');
    expect(r.json.interrupts[0].outcome).toBeUndefined();
    expect(s.bodies()).toBe(0);
  });
});
