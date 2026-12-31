// By default, earlier Claude reasoning with a signature or redaction stays in the thread and is omitted from the prompt.
// Other providers retain their own fields. Notes inside one run go back unchanged. Fix: src/signed-reasoning.ts, used by prepareMemoryContext (src/run.ts).
import { describe, it, expect, beforeEach } from 'vitest';
import { z } from 'zod';
import { InMemoryJournal } from '../src/journal.js';
import { BasicMemory } from '../src/memory.js';
import { runDurable, streamDurable } from '../src/run.js';

type Part = any;
const usage = { inputTokens: { total: 5, noCache: 5, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 5, text: 5, reasoning: undefined } };
const SIGNED = { anthropic: { signature: 'sig1' } };

/** A model that records every prompt and answers with `script(callNumber, prompt)` (content parts; a tool-call part ends the step with `tool-calls`). */
function model(script: (n: number, prompt: any[]) => Part[], prompts: any[][]): any {
  const next = (o: any) => {
    prompts.push(JSON.parse(JSON.stringify(o.prompt)));
    const content = script(prompts.length, o.prompt);
    return { content, finishReason: { unified: content.some((p) => p.type === 'tool-call') ? 'tool-calls' : 'stop', raw: 'x' }, usage };
  };
  return {
    specificationVersion: 'v4', provider: 'mock', modelId: 'mock-model', supportedUrls: {},
    doGenerate: async (o: any) => ({ ...next(o), warnings: [] }),
    doStream: async (o: any) => {
      const { content, finishReason } = next(o);
      const parts: any[] = [{ type: 'stream-start', warnings: [] }];
      content.forEach((c: Part, i: number) => {
        if (c.type === 'reasoning') parts.push({ type: 'reasoning-start', id: `r${i}`, ...(c.providerMetadata ? { providerMetadata: c.providerMetadata } : {}) }, { type: 'reasoning-delta', id: `r${i}`, delta: c.text }, { type: 'reasoning-end', id: `r${i}`, ...(c.providerMetadata ? { providerMetadata: c.providerMetadata } : {}) });
        else if (c.type === 'text') parts.push({ type: 'text-start', id: `t${i}` }, { type: 'text-delta', id: `t${i}`, delta: c.text }, { type: 'text-end', id: `t${i}` });
        else parts.push(c);
      });
      parts.push({ type: 'finish', finishReason, usage });
      return { stream: new ReadableStream({ start(c) { for (const p of parts) c.enqueue(p); c.close(); } }) };
    },
  };
}
const reasoning = (providerMetadata?: any): Part => ({ type: 'reasoning', text: 'thinking', ...(providerMetadata ? { providerMetadata } : {}) });
const say = (text: string): Part => ({ type: 'text', text });
const types = (prompt: any[]) => prompt.filter((m) => m.role !== 'system').map((m) => `${m.role}:${typeof m.content === 'string' ? 'text' : m.content.map((p: any) => p.type).join('+')}`);
const reasoningOf = (prompt: any[]) => prompt.flatMap((m) => (Array.isArray(m.content) ? m.content : [])).filter((p: any) => p.type === 'reasoning');

// BasicMemory here; @gnldev/memory's AgentMemory runs the same cells in packages/memory/test (it needs the built engine, not src).
function memoryOf(_kind: string): { memory: any; journal: any; read: (t: string) => Promise<any[]> } {
  const journal = new InMemoryJournal(); const memory = new BasicMemory(journal); return { memory, journal, read: (t) => memory.getMessages(t) };
}

for (const kind of ['basic'] as string[]) for (const how of ['run', 'stream'] as const) {
  describe(`${kind} memory, ${how}Durable`, () => {
    let prompts: any[][];
    beforeEach(() => { prompts = []; });
    const go = async (args: any) => {
      if (how === 'run') return runDurable(args);
      const r = await streamDurable(args);
      await r.consumeStream();
      return r;
    };
    const send = (ctx: ReturnType<typeof memoryOf>, runId: string, prompt: string, m: any, extra: any = {}) =>
      go({ runId, journal: ctx.journal, memory: ctx.memory, threadId: 'th', resourceId: 'u', model: m, prompt, ...extra });

    it('the second and third message go without the signed note; the thread keeps it', async () => {
      const ctx = memoryOf(kind);
      const m = model(() => [reasoning(SIGNED), say('answer')], prompts);
      await send(ctx, 'r1', 'Q1', m);
      await send(ctx, 'r2', 'Q2', m);
      expect(types(prompts[1]!)).toEqual(['user:text', 'assistant:text', 'user:text']);
      expect(reasoningOf(prompts[1]!)).toEqual([]);
      const held = JSON.stringify(await ctx.read('th'));
      expect(held).toContain('sig1');
      expect(held.match(/thinking/g)!.length).toBe(2);
      await send(ctx, 'r3', 'Q3', m);
      expect(types(prompts[2]!)).toEqual(['user:text', 'assistant:text', 'user:text', 'assistant:text', 'user:text']);
      expect(reasoningOf(prompts[2]!)).toEqual([]);
    });

    it('Anthropic redactions and Bedrock signatures are left out too', async () => {
      for (const meta of [{ anthropic: { redactedData: 'abc' } }, { bedrock: { signature: 'sigB' } }]) {
        prompts = [];
        const ctx = memoryOf(kind);
        const m = model(() => [reasoning(meta), say('answer')], prompts);
        await send(ctx, 'r1', 'Q1', m);
        await send(ctx, 'r2', 'Q2', m);
        expect(reasoningOf(prompts[1]!)).toEqual([]);
        expect(types(prompts[1]!)).toEqual(['user:text', 'assistant:text', 'user:text']);
      }
    });

    it('a custom provider keeps its own signature and redactedData fields on the next turn', async () => {
      const ctx = memoryOf(kind);
      const notes = [{ custom: { signature: 'ticket' } }, { custom: { redactedData: 'reference' } }];
      const m = model(() => [...notes.map(reasoning), say('answer')], prompts);
      m.provider = 'custom';
      await send(ctx, 'r1', 'Q1', m);
      await send(ctx, 'r2', 'Q2', m);
      expect(reasoningOf(prompts[1]!).map(p => p.providerOptions)).toEqual(notes);
    });

    it('an explicit Claude drop_block request leaves the previous signature for the provider to validate', async () => {
      const ctx = memoryOf(kind);
      const m = model(() => [reasoning(SIGNED), say('answer')], prompts);
      m.provider = 'anthropic.messages';
      m.modelId = 'claude-sonnet-5-5';
      await send(ctx, 'r1', 'Q1', m);
      const thinking = { type: 'adaptive', blockBinding: { prefixMismatchBehavior: 'drop_block' } };
      await send(ctx, 'r2', 'Q2', m, { providerOptions: { anthropic: { thinking } } });
      expect(reasoningOf(prompts[1]!).map(p => p.providerOptions)).toEqual([SIGNED]);
    });

    it('reasoning without a signature is still sent, unchanged', async () => {
      const ctx = memoryOf(kind);
      const m = model(() => [reasoning({ openai: { itemId: 'rs_1' } }), say('answer')], prompts);
      await send(ctx, 'r1', 'Q1', m);
      await send(ctx, 'r2', 'Q2', m);
      const sent = reasoningOf(prompts[1]!);
      expect(sent).toHaveLength(1);
      expect(JSON.stringify(sent[0])).toContain('rs_1');
      expect(types(prompts[1]!)).toEqual(['user:text', 'assistant:reasoning+text', 'user:text']);
    });

    it('inside one run with a tool call the second step still holds the first step\'s signed note', async () => {
      const ctx = memoryOf(kind);
      const tools = { look: { description: 'look', inputSchema: z.object({ n: z.number() }), idempotent: true, execute: async () => 'seen' } };
      const m = model((n, p) => (p.some((x: any) => x.role === 'tool') ? [say('done')] : [reasoning(SIGNED), { type: 'tool-call', toolCallId: `c${n}`, toolName: 'look', input: JSON.stringify({ n: 1 }) }]), prompts);
      await send(ctx, 'r1', 'Q1', m, { tools });
      expect(prompts).toHaveLength(2);
      const second = reasoningOf(prompts[1]!);
      expect(second).toHaveLength(1);
      expect(JSON.stringify(second[0])).toContain('sig1');
    });

    it('an earlier assistant message with only signed reasoning is left out whole; tool calls of an earlier turn stay paired', async () => {
      const ctx = memoryOf(kind);
      const tools = { look: { description: 'look', inputSchema: z.object({ n: z.number() }), idempotent: true, execute: async () => 'seen' } };
      // Turn 1: step 1 = signed note + tool call; step 2 = signed note only (nothing else); no text.
      const m1 = model((n, p) => (p.some((x: any) => x.role === 'tool') ? [reasoning(SIGNED)] : [reasoning(SIGNED), { type: 'tool-call', toolCallId: `c${n}`, toolName: 'look', input: JSON.stringify({ n: 1 }) }]), prompts);
      await send(ctx, 'r1', 'Q1', m1, { tools });
      const m2 = model(() => [say('fine')], prompts);
      await send(ctx, 'r2', 'Q2', m2, { tools });
      const p = prompts[prompts.length - 1]!;
      expect(reasoningOf(p)).toEqual([]);
      expect(p.filter((x: any) => x.role === 'assistant' && Array.isArray(x.content) && x.content.length === 0)).toEqual([]);
      const calls = p.flatMap((x: any) => (Array.isArray(x.content) ? x.content : [])).filter((x: any) => x.type === 'tool-call').map((x: any) => x.toolCallId);
      const results = p.flatMap((x: any) => (Array.isArray(x.content) ? x.content : [])).filter((x: any) => x.type === 'tool-result').map((x: any) => x.toolCallId);
      expect(calls.length).toBeGreaterThan(0);
      expect(results).toEqual(calls);
      expect(p[p.length - 1].role).toBe('user');
    });

    it('a client that echoes the full history back does not get it twice, in the prompt or in the thread', async () => {
      const ctx = memoryOf(kind);
      const m = model(() => [reasoning(SIGNED), say('answer')], prompts);
      await send(ctx, 'r1', 'Q1', m);
      const stored = await ctx.read('th');
      const before = stored.length;
      const assistant = stored.find((x: any) => x.role === 'assistant');
      expect(JSON.stringify(assistant)).toContain('sig1');
      await go({ runId: 'r2', journal: ctx.journal, memory: ctx.memory, threadId: 'th', resourceId: 'u', model: m,
        messages: [{ role: 'user', content: 'Q1' }, assistant, { role: 'user', content: 'Q2' }] });
      expect(types(prompts[1]!)).toEqual(['user:text', 'assistant:text', 'user:text']);
      expect(reasoningOf(prompts[1]!)).toEqual([]);
      const after = await ctx.read('th');
      expect(after.length).toBe(before + 2);
      expect(after.filter((x: any) => x.role === 'user')).toHaveLength(2);
      expect(after.filter((x: any) => x.role === 'assistant')).toHaveLength(2);
    });
  });
}
