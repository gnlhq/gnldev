// Ruling T3 (K-1 round 5; finding O2) at the chat-adapter. In-process: the nested record is a real one, written by a
// real `createGnl` run over InMemoryStorage and read through the store's `readRun`; the claim is about the masked shape.
//
// PROPOSED SURFACE (smallest truthful value; the full surface is K-4): `maskSentinelOutput(...).display.pending` is
// `'outcome'` — not `'approval'` — when every interrupt the suspend surfaces is an outcome question (carries
// `outcome: { key }`, no `needs`). Reason: today it shows `{ pending: 'approval', ... }`, which tells the UI "an
// approval releases this", and none does: the answer is "did the effect happen?" given in `gnl pending`
// (declareInDoubtDone / declareInDoubtNotDone). `display` stays `{ pending, toolName, reason }`; `interrupts` still
// lists the surfaced question(s). The existing type: `display: unknown` and `pending: 'approval'` written inline in
// packages/chat-adapter/src/sentinel-mask.ts (`MaskedToolOutput`); no string union exists, so `'outcome'` is a new
// literal, not a widened type.
//
// Entries: DIRECT (the run's own call in doubt: a suspend whose interrupt is the outcome question itself, the shape
// the queue's `ctx.run` hands back; written by hand because `gnl.run` throws OutcomeUnknownError for a direct call)
// and NESTED (a parent whose child's call is in doubt; a real journal record). Control (green): an ordinary approval
// is still `'approval'`.
import { describe, it, expect } from 'vitest';
import { z } from 'zod';
import { InMemoryStorage, createGnl, gnlTool } from '@gnldev/durable';
import { maskSentinelOutput } from '../src/index.js';
import { createMockModel, toolCallResult, finalTextResult } from '../../durable/test/mock.js';

const calls = (name: string, input: object) =>
  createMockModel(async ({ prompt }: any) => (prompt.some((m: any) => m.role === 'tool') ? finalTextResult('ok') : toolCallResult(name, 'call_0', input)));

async function parentRecord(kind: 'outcome' | 'confirm') {
  const storage = new InMemoryStorage();
  const pay = gnlTool(
    { description: 'pay', inputSchema: z.object({}).passthrough(), execute: async () => { if (kind === 'outcome') throw new Error('gateway 502 after charge'); return { paid: true }; } } as any,
    (kind === 'outcome' ? { sideEffect: true } : { sideEffect: true, confirm: true }) as any,
  );
  const gnl: any = createGnl({ storage, agents: { ward: { model: calls('agent_medic', { task: 'pay' }), agents: ['medic'] }, medic: { model: calls('pay', { p: 'P-1' }), tools: { pay } } } } as any);
  await gnl.run('ward', { runId: 'w', prompt: 'go' });
  const tools = (await storage.runs.readRun('w')).filter((e) => e.kind === 'tool');
  expect(tools, 'setup: the parent has one tool record').toHaveLength(1);
  return tools[0]!.value as any;
}

describe('chat-adapter: an outcome question is not shown as an approval', () => {
  it('DIRECT: the run\'s own call in doubt is not `pending: "approval"`, it is `"outcome"`', () => {
    const q = { toolCallId: 'c1', toolName: 'pay', reason: 'threw after its body started', outcome: { key: 'r:tool:c1' } };
    const { display, interrupts } = maskSentinelOutput({ __gnl_suspend: q });
    expect((display as any).pending).not.toBe('approval');
    expect((display as any).pending).toBe('outcome');
    expect(interrupts).toEqual([q]);
  });

  it('NESTED: a parent whose child\'s call is in doubt is not `pending: "approval"`, it is `"outcome"`', async () => {
    const rec = await parentRecord('outcome');
    const { display, interrupts } = maskSentinelOutput(rec.output, 'agent_medic');
    expect((display as any).pending).not.toBe('approval');
    expect((display as any).pending).toBe('outcome');
    expect(interrupts).toHaveLength(1);
    expect(interrupts![0]!.outcome).toEqual({ key: expect.any(String) });
  });

  it('CONTROL (green): an ordinary approval is still `"approval"`, direct and nested', async () => {
    const direct = maskSentinelOutput({ __gnl_suspend: { toolCallId: 'c1', toolName: 'pay', reason: 'needs approval', needs: 'confirm' } });
    expect((direct.display as any).pending).toBe('approval');
    const rec = await parentRecord('confirm');
    const nested = maskSentinelOutput(rec.output, 'agent_medic');
    expect((nested.display as any).pending).toBe('approval');
    expect(nested.interrupts![0]!.needs).toBe('confirm');
  });
});
