// The scenario behind the "a parent whose child waits on an outcome question" tests: a PARENT agent that
// delegates to a CHILD agent (tool `agent_child`), whose only tool is the side-effecting `pay` of
// scenario.ts, and a scripted parent model that calls the child once and then answers in text.
//
// `pay` has no recover(), is not idempotent and has no question of its own (`confirm` only in the control).
// Its body lands the effect in the same table as scenario.ts (no unique constraint) and, when told to,
// dies by SIGKILL of its own pid right after.
import { z } from 'zod';
import { EFFECTS_TABLE, scriptedModel, type Crash } from './scenario.js';

export const PARENT_ID = 'parent';
export const CHILD_ID = 'child';

const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 1, text: 1, reasoning: undefined } };

/** The parent: calls `agent_child` once (fixed call id), then answers in text. */
export function parentModel(): any {
  const turn = (prompt: any[]) => ((prompt ?? []).filter((m: any) => m.role === 'tool').length === 0
    ? { content: [{ type: 'tool-call', toolCallId: 'call-deleg', toolName: 'agent_child', input: JSON.stringify({ task: 'pay order A-1' }) }], finishReason: { unified: 'tool-calls', raw: 'tool-calls' } }
    : { content: [{ type: 'text', text: 'delegated' }], finishReason: { unified: 'stop', raw: 'stop' } });
  return {
    specificationVersion: 'v3', provider: 'scripted', modelId: 'outcome-unknown-parent', supportedUrls: {},
    doGenerate: async ({ prompt }: any) => ({ ...turn(prompt), usage, warnings: [] }),
    doStream: async ({ prompt }: any) => {
      const t = turn(prompt);
      return { stream: new ReadableStream({ start(c) {
        c.enqueue({ type: 'stream-start', warnings: [] });
        for (const part of t.content as any[]) {
          if (part.type === 'tool-call') c.enqueue(part);
          else { c.enqueue({ type: 'text-start', id: 't' }); c.enqueue({ type: 'text-delta', id: 't', delta: part.text }); c.enqueue({ type: 'text-end', id: 't' }); }
        }
        c.enqueue({ type: 'finish', finishReason: t.finishReason, usage });
        c.close();
      } }) };
    },
  };
}

export interface DelegationDeps {
  gnlTool: (t: any, opts: any) => any;
  pool: { query(sql: string, params?: unknown[]): Promise<{ rows: any[]; rowCount: number | null }> };
  /** Read at the moment the body runs. */
  crash: () => Crash;
  /** The control: `pay` asks a person first (tool `confirm`), the ordinary approval the ruling compares against. */
  confirm?: boolean;
}

/** The `agents` map of the app: a child that pays, and a parent that delegates to it. */
export function delegationAgents(d: DelegationDeps): Record<string, any> {
  const body = async () => {
    await d.pool.query(`INSERT INTO ${EFFECTS_TABLE} (pid) VALUES ($1)`, [process.pid]);
    if (d.crash() === 'after') { process.kill(process.pid, 'SIGKILL'); await new Promise(() => {}); }
    return { paid: true };
  };
  const pay = d.gnlTool({ description: 'Charges an order.', inputSchema: z.object({ order: z.string(), amount: z.number() }), execute: body }, { sideEffect: true, ...(d.confirm ? { confirm: true } : {}) });
  return {
    [CHILD_ID]: { model: scriptedModel('confirm'), tools: { pay }, maxSteps: 4 },
    [PARENT_ID]: { model: parentModel(), tools: {}, agents: [CHILD_ID], maxSteps: 4 },
  };
}
