// toUIMessages: journal entries (+ optional seed, mirroring reconstructState's own fabrication pattern
// from packages/durable/test/time-travel.test.ts) → useChat-compatible UIMessage[].
import { describe, it, expect, vi } from 'vitest';
import { InMemoryStorage } from '@gnldev/durable';
import { toUIMessages } from '../src/index.js';
import { seedModelStep, seedToolCall } from '../../durable/test/store-seed.js';
import { scopeOf } from '../../durable/src/store-scope.js';

// ONE copy of durable: the store this file makes, the helpers that seed it and the code under test must share one
// store link (a second copy refuses the first copy's journal by design).
vi.mock('@gnldev/durable', async () => await import('../../durable/src/index.js'));

// The run's history is written through the STORE's own operations (what the engine writes); `readRun` is how the
// store reads it back (the old `<run>:model:<n>` / `<run>:tool:<id>` journal keys are not read any more).
const model = (journal: object, runId: string, step: number, record: object) =>
  seedModelStep(journal, runId, record, { step, end: 'none' });

/** A tool call of `runId` ended through the store with `ending` (the sentinel a tool's output carries rides in `result`). */
async function endCall(journal: object, runId: string, epoch: number, toolCallId: string, toolName: string, ending: { state: 'denied' | 'reflected' | 'refused'; result: unknown }) {
  const s = await scopeOf(journal, 'messages.test');
  const call = { callId: `c-${runId}-${toolCallId}`, toolCallId, toolName, callAddress: `${runId}:tool:${toolCallId}`, argsHash: '0000000000000007', sideEffect: true };
  const taken = await s.store.toolCalls.takeClaim({ ...s.at, runId, attemptEpoch: epoch, call, claimTtlMs: 60_000, holdId: `h-${call.callId}` } as never);
  if ((taken as { outcome: string }).outcome !== 'taken') throw new Error(`the claim was not taken: ${JSON.stringify(taken)}`);
  await s.store.toolCalls.endCall({ ...s.at, runId, holder: (taken as { holder: unknown }).holder, ending } as never);
}

describe('@gnldev/chat-adapter toUIMessages', () => {
  it('maps [user, assistant(tool output-available), assistant(text)] from journal entries + seed', async () => {
    const j = new InMemoryStorage().runs;
    const epoch = await model(j, 'r1', 0, {
      content: [{ type: 'tool-call', toolCallId: 'c1', toolName: 'pay', input: '{"amount":10}' }],
      finishReason: 'tool-calls',
    });
    await seedToolCall(j, 'r1', epoch, 'c1', { paid: true });
    await model(j, 'r1', 1, { content: [{ type: 'text', text: 'done' }], finishReason: 'stop' });
    const entries = await j.readRun('r1');

    const msgs = toUIMessages(entries, { seed: { prompt: 'pay please' }, runId: 'r1' });
    expect(msgs).toHaveLength(3); // seed user + assistant(tool-call) + assistant(text) — the 'tool' journal
    // entry is merged into the assistant message's tool part, not emitted as its own UIMessage.

    expect(msgs[0].role).toBe('user');
    expect(msgs[0].parts[0]).toMatchObject({ type: 'text', text: 'pay please' });

    expect(msgs[1].role).toBe('assistant');
    const toolPart = (msgs[1].parts as any[]).find((p) => p.type === 'tool-pay');
    expect(toolPart).toMatchObject({ toolCallId: 'c1', state: 'output-available', input: { amount: 10 }, output: { paid: true } });

    expect(msgs[2].role).toBe('assistant');
    expect(msgs[2].parts[0]).toMatchObject({ type: 'text', text: 'done' });

    // Deterministic ids, prefixed with the given runId.
    expect(msgs[0].id).toBe('r1:msg:0');
  });

  it('sentinel-masks a SUSPENDED tool in history (no __gnl_suspend leak; pending-approval shape)', async () => {
    const j = new InMemoryStorage().runs;
    const epoch = await model(j, 'r2', 0, {
      content: [{ type: 'tool-call', toolCallId: 'c2', toolName: 'chargeCard', input: '{"amount":5000}' }],
      finishReason: 'tool-calls',
    });
    // The call asked a person (an approval), as the engine's gate does: the store keeps the suspend sentinel it was given.
    const s = await scopeOf(j, 'messages.test');
    const call = { callId: 'c-r2-c2', toolCallId: 'c2', toolName: 'chargeCard', callAddress: 'r2:tool:c2', argsHash: '0000000000000007', sideEffect: true };
    await s.store.toolCalls.askPerson({
      ...s.at, runId: 'r2', attemptEpoch: epoch, call, pass: 'before-claim', kind: 'confirm', needs: 'confirm', questionId: 'c2',
      prompt: { title: 'ok?' },
      sentinel: { __gnl_suspend: { toolCallId: 'c2', toolName: 'chargeCard', args: { amount: 5000 }, reason: 'needs approval' } },
      denialReason: 'Confirmation denied.',
    } as never);
    const entries = await j.readRun('r2');

    const msgs = toUIMessages(entries, { runId: 'r2' });
    expect(msgs).toHaveLength(1); // only the assistant message (no seed, no separate tool message)
    expect(msgs[0].role).toBe('assistant');
    const toolPart = (msgs[0].parts as any[]).find((p) => p.type === 'tool-chargeCard');
    expect(toolPart.state).toBe('output-available');
    expect(toolPart.output).toMatchObject({ pending: 'approval', toolName: 'chargeCard', reason: 'needs approval' });
    expect(JSON.stringify(msgs)).not.toContain('__gnl_suspend');
  });

  // The other two sentinels reach history through the same reconstruction, and had no test on this
  // path either — the suspend case above was standing in for all three.
  it('sentinel-masks a BLOCKED tool in history, without carrying its internal detail across', async () => {
    const j = new InMemoryStorage().runs;
    const epoch = await model(j, 'r4', 0, {
      content: [{ type: 'tool-call', toolCallId: 'c4', toolName: 'chargeCard', input: '{"amount":10}' }],
      finishReason: 'tool-calls',
    });
    await endCall(j, 'r4', epoch, 'c4', 'chargeCard', {
      state: 'reflected',
      result: { __gnl_blocked: { code: 'side_effect_retry_blocked', message: 'refused', detail: { raw: 'INTERNAL' } } },
    });
    const msgs = toUIMessages(await j.readRun('r4'), { runId: 'r4' });

    const toolPart = (msgs[0].parts as any[]).find((p) => p.type === 'tool-chargeCard');
    expect(toolPart.output).toEqual({ blocked: true, code: 'side_effect_retry_blocked', message: 'refused' });
    const wire = JSON.stringify(msgs);
    expect(wire).not.toContain('__gnl_blocked');
    expect(wire, 'the internal detail must not ride along').not.toContain('INTERNAL');
  });

  it('sentinel-masks a LIMIT-EXCEEDED tool in history', async () => {
    const j = new InMemoryStorage().runs;
    const epoch = await model(j, 'r5', 0, {
      content: [{ type: 'tool-call', toolCallId: 'c5', toolName: 'search', input: '{"q":"x"}' }],
      finishReason: 'tool-calls',
    });
    await endCall(j, 'r5', epoch, 'c5', 'search', {
      state: 'reflected',
      result: { __gnl_limit_exceeded: { kind: 'tool_loop', message: 'too many calls', detail: { seen: 'INTERNAL' } } },
    });
    const msgs = toUIMessages(await j.readRun('r5'), { runId: 'r5' });

    const toolPart = (msgs[0].parts as any[]).find((p) => p.type === 'tool-search');
    expect(toolPart.output).toEqual({ blocked: true, code: 'tool_loop', message: 'too many calls' });
    const wire = JSON.stringify(msgs);
    expect(wire).not.toContain('__gnl_limit_exceeded');
    expect(wire).not.toContain('INTERNAL');
  });

  it('a tool-call with no journaled result yet is state input-available (not output-available)', async () => {
    const j = new InMemoryStorage().runs;
    await model(j, 'r3', 0, {
      content: [{ type: 'tool-call', toolCallId: 'c3', toolName: 'lookup', input: '{"q":"x"}' }],
      finishReason: 'tool-calls',
    });
    const entries = await j.readRun('r3');
    const msgs = toUIMessages(entries, { runId: 'r3' });
    const toolPart = (msgs[0].parts as any[]).find((p) => p.type === 'tool-lookup');
    expect(toolPart.state).toBe('input-available');
    expect(toolPart.output).toBeUndefined();
  });

  it('handles STREAMED journal entries ({parts, rest} shape) — text + reasoning accumulate correctly', async () => {
    const j = new InMemoryStorage().runs;
    await model(j, 'r4', 0, {
      parts: [
        { type: 'stream-start', warnings: [] },
        { type: 'reasoning-start', id: 'rs' },
        { type: 'reasoning-delta', id: 'rs', delta: 'thinking ' },
        { type: 'reasoning-delta', id: 'rs', delta: 'more' },
        { type: 'reasoning-end', id: 'rs' },
        { type: 'text-start', id: 't1' },
        { type: 'text-delta', id: 't1', delta: 'Hello ' },
        { type: 'text-delta', id: 't1', delta: 'world' },
        { type: 'text-end', id: 't1' },
        { type: 'finish', finishReason: 'stop', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } },
      ],
      rest: { finishReason: 'stop' },
    });
    const entries = await j.readRun('r4');
    const msgs = toUIMessages(entries, { runId: 'r4' });
    expect(msgs).toHaveLength(1);
    const reasoningPart = (msgs[0].parts as any[]).find((p) => p.type === 'reasoning');
    expect(reasoningPart.text).toBe('thinking more');
    const textPart = (msgs[0].parts as any[]).find((p) => p.type === 'text');
    expect(textPart.text).toBe('Hello world');
  });
});
