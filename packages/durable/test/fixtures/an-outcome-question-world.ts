// Test-only world for the K-1 round-6 ruling X7: a run that has an OUTCOME question open ("did this call's
// effect happen?") and, for `mixed`, an approval open beside it. In-process over InMemoryStorage: the claim of
// every test that uses it is about what a door presents and what its approve path does, not about a process
// boundary. The model is scripted; the effects are counted by the tools themselves.
//
//   outcome  ward delegates to medic; medic's side-effecting `pay` THREW after its body started (effect 1).
//            The parent's `interrupts` carry one entry: `outcome: { key }`, no `needs`.
//   confirm  the same shape with an ordinary `confirm: true` tool that has not run: an approval, `needs: 'confirm'`.
//   mixed    ward calls medic (pay threw) AND its own `ship` (`confirm: true`) in one step: both are open.
//   direct   ward's OWN `pay` threw: the run refuses with OutcomeUnknownError (no `interrupts` entry exists).
//
// PROPOSED SURFACE: none (helper only).
import { z } from 'zod';
import { InMemoryStorage, gnlTool } from '@gnldev/durable';
import { createMockModel, toolCallResult, finalTextResult } from '../mock.js';

export type WorldKind = 'outcome' | 'confirm' | 'mixed' | 'direct';

const finish = (r: string) => ({ unified: r, raw: r });
const usage = { inputTokens: { total: 1, noCache: 1 }, outputTokens: { total: 1, text: 1 } };
const hasToolResult = (prompt: any[]) => prompt.some((m: any) => m.role === 'tool');
const one = (name: string, input: object) =>
  createMockModel(async ({ prompt }: any) => (hasToolResult(prompt) ? finalTextResult('ok') : toolCallResult(name, 'call_0', input)));
const wardMixed = createMockModel(async ({ prompt }: any) => hasToolResult(prompt)
  ? finalTextResult('ok')
  : {
      content: [
        { type: 'tool-call', toolCallId: 'call_med', toolName: 'agent_medic', input: JSON.stringify({ task: 'pay' }) },
        { type: 'tool-call', toolCallId: 'call_ship', toolName: 'ship', input: JSON.stringify({ s: 'S-1' }) },
      ],
      finishReason: finish('tool-calls'), usage, warnings: [] as unknown[],
    });

export function outcomeWorld(kind: WorldKind) {
  const effects = { pay: 0, ship: 0 };
  const pay = gnlTool(
    { description: 'pay', inputSchema: z.object({}).passthrough(), execute: async () => { effects.pay++; if (kind !== 'confirm') throw new Error('gateway 502 after charge'); return { paid: true }; } } as any,
    (kind === 'confirm' ? { sideEffect: true, confirm: true } : { sideEffect: true }) as any,
  );
  const ship = gnlTool(
    { description: 'ship', inputSchema: z.object({}).passthrough(), execute: async () => { effects.ship++; return { shipped: true }; } } as any,
    { sideEffect: true, confirm: true } as any,
  );
  const storage = new InMemoryStorage();
  const medic = { model: one('pay', { p: 'P-1' }), tools: { pay } };
  const config: any = kind === 'direct'
    ? { storage, agents: { ward: medic } }
    : kind === 'mixed'
      ? { storage, agents: { ward: { model: wardMixed, agents: ['medic'], tools: { ship } }, medic } }
      : { storage, agents: { ward: { model: one('agent_medic', { task: 'pay' }), agents: ['medic'] }, medic } };
  return { config, storage, effects, journal: storage.runs as any, medic };
}

/** An entry is an outcome question: it names its call's record and asks no `needs` (the predicate's own reading, spelled out). */
export const isOutcomeEntry = (i: any): boolean => typeof i?.outcome?.key === 'string' && i.needs === undefined;
