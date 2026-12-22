// The scenario behind "a run waiting on an approval AND an outcome question lists both" (ruling R20):
// two tools, `pay` (side-effecting: its body lands its effect in a table with NO unique constraint, then
// throws, or kills its own process) and `ship` (side-effecting, `confirm: true`: it asks a person before it
// runs). Shapes of the run:
//   parallel  — ONE model step calls `pay` and `ship` together (the sibling is born in the same step)
//   parallel-ship-first — the same step with the calls in the other order (`ship`, then `pay`)
//   two-step  — step 0 calls `pay`; the model goes on; step 1 calls `ship` (the shape 0.18 wrote)
//   pay-only  — `pay` alone (control: only an outcome question)
// Effects are rows of `outcome_unknown_sibling_effects(tool, pid)`, so a second execution of a body is a
// second row whatever the engine believes. `pay` fails on its FIRST execution only (counted by rows, so it
// holds across processes); the second one succeeds.
//
// The durable module is passed in, not imported (the worker runs @gnldev/durable's sources and a tool must
// come from the same copy as the engine that runs it; the same file runs on a 0.18.0 checkout).
import { z } from 'zod';

export const SIB_EFFECTS = 'outcome_unknown_sibling_effects';
export const CREATE_SIB_TABLES = [
  `CREATE TABLE IF NOT EXISTS ${SIB_EFFECTS} (id bigserial PRIMARY KEY, tool text NOT NULL, pid int NOT NULL)`,
];

export type Shape = 'parallel' | 'parallel-ship-first' | 'two-step' | 'pay-only';
export type PayFail = 'none' | 'throw' | 'crash';
export interface SibCfg {
  shape: Shape;
  payFail: PayFail;
  /** `pay` declares nothing (no sideEffect, no idempotent): the interim rule treats it as side-effecting. */
  undeclared?: boolean;
  /** Crash only: the run id whose `ship` suspended record the dying body waits for, so the state is deterministic. */
  waitForShipOf?: string;
}

const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 1, text: 1, reasoning: undefined } };
const call = (id: string, name: string) => ({ type: 'tool-call', toolCallId: id, toolName: name, input: JSON.stringify({ order: 'A-1' }) });

export function scriptedSiblingModel(cfg: SibCfg): any {
  const turn = (prompt: any[]) => {
    const results = (prompt ?? []).filter((m: any) => m.role === 'tool').flatMap((m: any) => (Array.isArray(m.content) ? m.content : [])).filter((p: any) => p?.type === 'tool-result').length;
    const calls = (...c: any[]) => ({ content: c, finishReason: { unified: 'tool-calls', raw: 'tool-calls' } });
    if (cfg.shape === 'parallel' && results === 0) return calls(call('call-pay', 'pay'), call('call-ship', 'ship'));
    if (cfg.shape === 'parallel-ship-first' && results === 0) return calls(call('call-ship', 'ship'), call('call-pay', 'pay'));
    if (cfg.shape === 'two-step' && results === 0) return calls(call('call-pay', 'pay'));
    if (cfg.shape === 'two-step' && results === 1) return calls(call('call-ship', 'ship'));
    if (cfg.shape === 'pay-only' && results === 0) return calls(call('call-pay', 'pay'));
    return { content: [{ type: 'text', text: 'finished' }], finishReason: { unified: 'stop', raw: 'stop' } };
  };
  return {
    specificationVersion: 'v3', provider: 'scripted', modelId: `outcome-unknown-sibling-${cfg.shape}`, supportedUrls: {},
    doGenerate: async ({ prompt }: any) => ({ ...turn(prompt), usage, warnings: [] }),
    doStream: async ({ prompt }: any) => {
      const t = turn(prompt);
      return {
        stream: new ReadableStream({
          start(c) {
            c.enqueue({ type: 'stream-start', warnings: [] });
            for (const part of t.content as any[]) {
              if (part.type === 'tool-call') c.enqueue(part);
              else { c.enqueue({ type: 'text-start', id: 't' }); c.enqueue({ type: 'text-delta', id: 't', delta: part.text }); c.enqueue({ type: 'text-end', id: 't' }); }
            }
            c.enqueue({ type: 'finish', finishReason: t.finishReason, usage });
            c.close();
          },
        }),
      };
    },
  };
}

export interface SibDeps {
  gnlTool: (t: any, opts: any) => any;
  pool: { query(sql: string, params?: unknown[]): Promise<{ rows: any[]; rowCount: number | null }> };
}

export function agentForSibling(cfg: SibCfg, d: SibDeps): { model: any; tools: Record<string, any> } {
  const count = async (tool: string) => Number((await d.pool.query(`SELECT count(*)::int AS n FROM ${SIB_EFFECTS} WHERE tool = $1`, [tool])).rows[0].n);
  const insert = (tool: string) => d.pool.query(`INSERT INTO ${SIB_EFFECTS} (tool, pid) VALUES ($1, $2)`, [tool, process.pid]);
  const pay = async () => {
    const before = await count('pay');
    await insert('pay');
    if (before === 0 && cfg.payFail === 'crash') {
      // The effect has landed. Wait until the sibling's question is on record, so the state a person finds
      // after the crash does not depend on timing; then die with nothing after the effect running.
      if (cfg.waitForShipOf) {
        const end = Date.now() + 25_000;
        // The sibling's question is on record when the store holds a pending question of its call (the store's `questions`).
        while (Date.now() < end && Number((await d.pool.query(`SELECT count(*)::int AS n FROM gnl_questions WHERE run_id = $1 AND question_id LIKE 'call-ship%' AND status = 'pending'`, [cfg.waitForShipOf])).rows[0].n) === 0) {
          await new Promise((r) => setTimeout(r, 100));
        }
      }
      process.kill(process.pid, 'SIGKILL');
      await new Promise(() => {});
    }
    if (before === 0 && cfg.payFail === 'throw') throw new Error('gateway 502 after the charge');
    return { paid: true };
  };
  const payOpts = cfg.undeclared ? {} : { sideEffect: true };
  return {
    model: scriptedSiblingModel(cfg),
    tools: {
      pay: d.gnlTool({ description: 'Charges an order.', inputSchema: z.object({ order: z.string() }), execute: pay }, payOpts),
      ship: d.gnlTool({ description: 'Ships an order.', inputSchema: z.object({ order: z.string() }), execute: async () => { await insert('ship'); return { shipped: true }; } }, { sideEffect: true, confirm: true }),
    },
  };
}
