// Switching entry points must preserve who executed a tool, its answer, and each content part's
// provider data. Only the provider is simulated. The SDK chooses whether to call the local tool.
import { STORES } from './cancel-test-stores.js';
import { describe, expect, it, vi } from 'vitest';
import { generateText, stepCountIs, streamText } from 'ai';
import type { LanguageModelV4, LanguageModelV4Content, LanguageModelV4StreamPart } from '@ai-sdk/provider';
import { z } from 'zod';
import { withDurableModel } from '../src/durable-model.js';
import { durableTools } from '../src/durable-tool.js';
import { streamable } from '../src/generate-as-stream.js';
import { runIdentity, STAFF } from '../src/run-identity.js';
import { toJournal } from '../src/storage.js';
import { InMemoryJournal } from '../src/journal.js';
import { runDurable, streamDurable } from '../src/run.js';

async function collect(stream: ReadableStream<LanguageModelV4StreamPart>) {
  const reader = stream.getReader();
  const parts: LanguageModelV4StreamPart[] = [];
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return parts;
    parts.push(value);
  }
}

const modelInfo = { specificationVersion: 'v4', modelId: 'lookup', provider: 'test', supportedUrls: {} } as const;
const finish = {
  finishReason: { unified: 'stop', raw: 'stop' } as const,
  usage: {
    inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined },
    outputTokens: { total: 2, text: 1, reasoning: 1 },
  },
  providerMetadata: { test: { request: 'response-1' } },
};
const toolParts = [
  { type: 'tool-call', toolCallId: 'read-1', toolName: 'read', input: '{}', providerExecuted: true, providerMetadata: { test: { id: 'call' } } },
  { type: 'tool-result', toolCallId: 'read-1', toolName: 'read', result: 'remote', providerMetadata: { test: { id: 'result' } } },
] satisfies LanguageModelV4Content[];

function fromStream(parts: LanguageModelV4StreamPart[]) {
  return {
    ...modelInfo,
    doGenerate: vi.fn(async (): Promise<never> => { throw new Error('the replay called the model'); }),
    doStream: vi.fn(async () => ({
      stream: new ReadableStream<LanguageModelV4StreamPart>({
        start(controller) {
          controller.enqueue({ type: 'stream-start', warnings: [] });
          for (const part of parts) controller.enqueue(part);
          controller.enqueue({ type: 'finish', ...finish });
          controller.close();
        },
      }),
    })),
  } satisfies LanguageModelV4;
}

for (const [backend, open] of STORES) describe(`provider-executed tools replayed through generate on ${backend}`, () => {
  it.each(['composed', 'runDurable'])('%s returns the original result without invoking a local namesake', async path => {
    const ctx = { journal: toJournal(await open()), runId: 'remote-tool' };
    const model = fromStream(toolParts);
    const execute = vi.fn(async () => 'local');
    const tools = { read: { description: 'Read', inputSchema: z.object({}), idempotent: true, execute } };
    const args = { prompt: 'read', maxRetries: 0, stopWhen: stepCountIs(1) };
    const durable = { ...ctx, identity: runIdentity(STAFF, ctx.runId) };
    const composed = () => ({ ...args, model: withDurableModel(model, durable), tools: durableTools(tools, durable) });
    const first = path === 'composed' ? streamText(composed()) : await streamDurable({ ...args, ...ctx, model, tools });
    await first.consumeStream();
    const [call] = await first.toolCalls;
    expect(call.providerExecuted).toBe(true);
    expect(await first.toolResults).toMatchObject([{ toolCallId: call.toolCallId, output: 'remote' }]);
    expect(execute).not.toHaveBeenCalled();

    const replay = path === 'composed' ? await generateText(composed()) : await runDurable({ ...args, ...ctx, model, tools });
    expect(model.doGenerate).not.toHaveBeenCalled();
    expect(model.doStream).toHaveBeenCalledTimes(1);
    expect(execute).not.toHaveBeenCalled();
    expect(replay.toolCalls).toMatchObject([{ toolCallId: call.toolCallId, providerExecuted: true }]);
    expect(replay.toolResults).toMatchObject([{ toolCallId: call.toolCallId, output: 'remote' }]);
  });
});

const source = { type: 'source', sourceType: 'url', id: 's', url: 'https://example.org/', providerMetadata: { test: { rank: 1 } } } as const;
const citations = [{ source, startIndex: 0, endIndex: 2 }];
const note = { type: 'reasoning', text: 'note', providerMetadata: { anthropic: { signature: 'signed' } } } as const;
const text = { type: 'text', text: 'OK', citations, providerMetadata: { google: { thoughtSignature: 'text-id' } } } as const;
const other = [
  source,
  { type: 'file', mediaType: 'text/plain', data: { type: 'data', data: 'YQ==' }, providerMetadata: { test: { id: 'file' } } },
  { type: 'custom', kind: 'test.trace', providerMetadata: { test: { id: 'trace' } } },
] satisfies LanguageModelV4Content[];

describe('content at the model boundary', () => {
  it('stream to generate preserves part order, late signatures, citations and provider tool pairs', async () => {
    const ctx = { journal: new InMemoryJournal(), runId: 'stream-record', identity: runIdentity(STAFF, 'stream-record') };
    const model = fromStream([
      { type: 'reasoning-start', id: 'r' },
      { type: 'reasoning-delta', id: 'r', delta: 'note' },
      { type: 'reasoning-end', id: 'r', providerMetadata: note.providerMetadata },
      { type: 'text-start', id: 't', providerMetadata: text.providerMetadata },
      { type: 'text-delta', id: 't', delta: 'OK' },
      { type: 'text-end', id: 't', citations },
      ...other, ...toolParts,
    ]);
    const original = await withDurableModel(model, ctx).doStream({ prompt: [] });
    // GNL mints its own tool IDs. Compare to the first invocation, not the provider's raw IDs.
    const recorded = await collect(original.stream);
    const tools = recorded.filter(p => p.type === 'tool-call' || p.type === 'tool-result');
    expect(tools).toHaveLength(2);
    const replay = await withDurableModel(model, ctx).doGenerate({ prompt: [] });
    expect(replay.providerMetadata).toEqual(finish.providerMetadata);
    expect(replay.content).toEqual([note, text, ...other, ...tools]);
    expect(model.doGenerate).not.toHaveBeenCalled();
    expect(model.doStream).toHaveBeenCalledTimes(1);
  });

  it.each(['recorded', 'generate only'])('%s model streams the original metadata on its own parts', async path => {
    const ctx = { journal: new InMemoryJournal(), runId: 'generate-record', identity: runIdentity(STAFF, 'generate-record') };
    const content = [note, text, ...other, ...toolParts];
    const doGenerate = vi.fn(async () => ({ content, ...finish, warnings: [] }));
    const model = { ...modelInfo, doGenerate, doStream: fromStream([]).doStream };
    const original = path === 'recorded' ? await withDurableModel(model, ctx).doGenerate({ prompt: [] }) : { content };
    const reader: Partial<LanguageModelV4> = path === 'recorded'
      ? withDurableModel(model, ctx)
      : streamable({ ...modelInfo, doGenerate });
    if (!reader.doStream) throw new Error('missing stream adapter');
    const { stream } = await reader.doStream({ prompt: [] });
    const parts = await collect(stream);
    expect(doGenerate).toHaveBeenCalledTimes(1);
    expect(model.doStream).not.toHaveBeenCalled();
    expect(parts.filter(p => ['source', 'file', 'custom', 'tool-call', 'tool-result'].includes(p.type))).toEqual(original.content.slice(2));
    for (const part of [note, text]) {
      const metadata = parts.filter(p => p.type.startsWith(part.type + '-') && 'providerMetadata' in p);
      expect(metadata).toContainEqual(expect.objectContaining({ providerMetadata: part.providerMetadata }));
    }
    expect(parts.find(p => p.type === 'text-end')).toMatchObject({ citations });
    expect(parts.find(p => p.type === 'finish')).toMatchObject({ providerMetadata: finish.providerMetadata });
  });
});
