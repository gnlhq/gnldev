// A REAL run written by the engine through a store: model steps, one succeeded tool call, one suspended call (a
// pending question) and one denied call. Parametric in `createGnl` so a test that loads durable from `dist` (the
// server's) and one that loads it from `src` share the one script. The run's call ids are the model's own.
import { z } from 'zod';
import { createMockModel, toolCallResult, finalTextResult, countToolResults } from './mock.js';

export interface RealRunShape {
  /** What the succeeded call is asked with. */
  okAmount?: number;
  /** The final text of the run (set once the one call that is still asked is answered; absent while it is open). */
  finalText?: string;
  /** Added to what the succeeded call returns (the one place two runs of the agent can differ with the same model steps). */
  okOffset?: number;
}

/**
 * Step 0 of the model asks three calls at once: `lookup` (runs, succeeds), `refund` (asks a question, stays suspended),
 * `wire` (asks a question, answered NO). The run ends suspended with `refund`'s question open.
 */
export function realRunAgent(shape: RealRunShape = {}) {
  const model = createMockModel(async ({ prompt }: any) => {
    if (countToolResults(prompt) > 0) return finalTextResult(shape.finalText ?? 'done');
    return {
      content: [
        { type: 'tool-call', toolCallId: 'call-ok', toolName: 'lookup', input: JSON.stringify({ amount: shape.okAmount ?? 5 }) },
        { type: 'tool-call', toolCallId: 'call-refund', toolName: 'refund', input: JSON.stringify({ amount: 7 }) },
        { type: 'tool-call', toolCallId: 'call-wire', toolName: 'wire', input: JSON.stringify({ amount: 9 }) },
      ],
      finishReason: 'tool-calls',
      usage: { inputTokens: 3, outputTokens: 2, totalTokens: 5 },
      warnings: [],
    } as any;
  });
  const input = z.object({ amount: z.number() });
  const tools = {
    lookup: { description: 'lookup', inputSchema: input, execute: async ({ amount }: any) => ({ found: amount + (shape.okOffset ?? 0) }) },
    refund: { description: 'refund', inputSchema: input, confirm: true, execute: async () => ({ refunded: true }) },
    wire: { description: 'wire', inputSchema: input, confirm: true, execute: async () => ({ wired: true }) },
  };
  return { model, tools, maxSteps: 6 };
}

/** Writes the run on `storage` through the engine; returns the interrupts it ended with. */
export async function writeRealRun(createGnl: (c: any) => any, storage: any, runId: string, shape: RealRunShape = {}): Promise<any> {
  const gnl = createGnl({ storage, agents: { a: realRunAgent(shape) } });
  const first = await gnl.run('a', { runId, prompt: 'go' });
  const wire = (first.interrupts ?? []).find((i: any) => /wire/.test(JSON.stringify(i)) || i.toolName === 'wire');
  if (!wire) throw new Error(`setup: no question for wire: ${JSON.stringify(first.interrupts)}`);
  return gnl.run('a', { runId, prompt: 'go', approvals: { [wire.toolCallId]: false } });
}
