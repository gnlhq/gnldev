// Test-only world for the K-1 round-6 ruling Y8(b): `ward` delegates to `medic`, and medic's ONE model step calls
// two tools at once:
//   `pay`  side-effecting, its body lands the effect and THROWS (the outcome of that call is unknown: an outcome question)
//   `ship` `confirm: true`, not yet approved (an approval question)
// Both are open at the same time in the same child run. In-process over InMemoryStorage; the model is scripted and the
// effects are counted by the tools themselves.
//
// PROPOSED SURFACE: none (helper only).
import { z } from 'zod';
import { InMemoryStorage, createGnl, gnlTool } from '@gnldev/durable';
import { createMockModel, toolCallResult, finalTextResult } from '../mock.js';

const finish = (r: string) => ({ unified: r, raw: r });
const usage = { inputTokens: { total: 1, noCache: 1 }, outputTokens: { total: 1, text: 1 } };
const hasToolResult = (prompt: any[]) => prompt.some((m: any) => m.role === 'tool');

export function childWithBothWorld() {
  const effects = { pay: 0, ship: 0 };
  const pay = gnlTool(
    { description: 'pay', inputSchema: z.object({}).passthrough(), execute: async () => { effects.pay++; throw new Error('gateway 502 after charge'); } } as any,
    { sideEffect: true } as any,
  );
  const ship = gnlTool(
    { description: 'ship', inputSchema: z.object({}).passthrough(), execute: async () => { effects.ship++; return { shipped: true }; } } as any,
    { sideEffect: true, confirm: true } as any,
  );
  const ward = createMockModel(async ({ prompt }: any) => (hasToolResult(prompt) ? finalTextResult('ok') : toolCallResult('agent_medic', 'call_0', { task: 'pay and ship' })));
  const medic = createMockModel(async ({ prompt }: any) => hasToolResult(prompt)
    ? finalTextResult('ok')
    : {
        content: [
          { type: 'tool-call', toolCallId: 'call_pay', toolName: 'pay', input: JSON.stringify({ p: 'P-1' }) },
          { type: 'tool-call', toolCallId: 'call_ship', toolName: 'ship', input: JSON.stringify({ s: 'S-1' }) },
        ],
        finishReason: finish('tool-calls'), usage, warnings: [] as unknown[],
      });
  const storage = new InMemoryStorage();
  const config: any = { storage, agents: { ward: { model: ward, agents: ['medic'] }, medic: { model: medic, tools: { pay, ship } } } };
  return { config, storage, effects, journal: storage.runs as any, gnl: () => createGnl(config) as any };
}
