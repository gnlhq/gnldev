// A model whose calls are scripted to their last part: a call that fails, an error part, an ending that only says `error`,
// a stream cut before it said it ended. Asked per call with how many tool results the prompt holds. No import of
// @gnldev/durable: a test of any package uses it, whichever build of the engine that package is tested against.
import { z } from 'zod';

const usage = { inputTokens: { total: 5, noCache: 5, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 5, text: 5, reasoning: undefined } };
const noUsage = { inputTokens: { total: undefined }, outputTokens: { total: undefined } };

/** One model call: what it says, the tool it asks for (`true`: `look`), and how it ends. `cut`: it closes without saying that it ended;
 *  `length`: at the model's output limit; `odd`: with a word of the provider's own, which the SDK calls `other`.
 *  `endsAfter`: a stream sends its ending (and with it the tokens it used) only then. */
export interface Turn { say?: string; call?: boolean | { tool: string; input: unknown }; end?: 'stop' | 'length' | 'tool-calls' | 'error' | 'cut' | 'odd'; fails?: Error; errorPart?: Error; endsAfter?: Promise<void> }

const contentOf = (t: Turn, n: number) => [
  ...(t.say !== undefined ? [{ type: 'text', text: t.say }] : []),
  ...(t.call ? [{ type: 'tool-call', toolCallId: `call_${n}`, ...(t.call === true ? { toolName: 'look', input: JSON.stringify({ n }) } : { toolName: t.call.tool, input: JSON.stringify(t.call.input) }) }] : []),
];
const endOf = (t: Turn) => t.end ?? (t.call ? 'tool-calls' : 'stop');
const finishOf = (t: Turn) => (endOf(t) === 'cut' ? { finishReason: { unified: 'other', raw: undefined }, usage: noUsage } : { finishReason: { unified: endOf(t) === 'odd' ? 'other' : endOf(t), raw: endOf(t) }, usage });

export function scriptedModel(script: (toolResults: number) => Turn, prompts: any[] = []): any {
  const next = (o: any) => {
    prompts.push(o.prompt);
    const t = script((o.prompt as any[]).filter((m) => m.role === 'tool').length);
    if (t.fails) throw t.fails;
    return { t, content: contentOf(t, prompts.length) };
  };
  return {
    specificationVersion: 'v4', provider: 'mock', modelId: 'mock-model', supportedUrls: {},
    doGenerate: async (o: any) => {
      const { t, content } = next(o);
      if (t.errorPart) throw t.errorPart; // a call that is not streamed has no parts: the provider's error is thrown
      return { content, ...finishOf(t), warnings: [] };
    },
    doStream: async (o: any) => {
      const { t, content } = next(o);
      const parts: any[] = [{ type: 'stream-start', warnings: [] }];
      for (const c of content as any[]) {
        if (c.type !== 'text') { parts.push(c); continue; }
        parts.push({ type: 'text-start', id: 't' }, ...c.text.match(/.{1,5}/gs).map((delta: string) => ({ type: 'text-delta', id: 't', delta })), { type: 'text-end', id: 't' });
      }
      if (t.errorPart) parts.push({ type: 'error', error: t.errorPart });
      if (endOf(t) !== 'cut') parts.push({ type: 'finish', ...finishOf(t) });
      return { stream: new ReadableStream({ async start(c) { for (const p of parts) { if (p.type === 'finish') await t.endsAfter; c.enqueue(p); } c.close(); } }) };
    },
  };
}

/** The tool a scripted call asks for. */
export const lookTool = (body: (n: number) => void = () => {}) => ({ look: { description: 'look', inputSchema: z.object({ n: z.number() }), idempotent: true, execute: async (i: { n: number }) => { body(i.n); return 'seen'; } } });
