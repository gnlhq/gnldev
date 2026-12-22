// The app of the "a workflow whose agent waits on an outcome question" scenarios: a workflow `bill → after`
// whose step `bill` runs an agent (README "Agents inside a workflow graph": `runDurable` with the step's
// journal and a runId derived from the step) that calls the side-effecting `pay` once.
//
// `pay` has no recover(), is not idempotent and has no question of its own (`confirm` only in the control).
// Its body INSERTs into a table with no unique constraint and, when told to, dies by SIGKILL of its own pid.
//
// The step is the README's agent step. With `suspendOnInterrupts` (the approval CONTROL only) it also does what
// a step author does for an agent that asked: it suspends the workflow (`suspendWorkflow`) with the interrupts
// as the reason. It reads the approvals a caller delivered through `runResumable`'s `resume` payload
// (`ctx.resumeData('approvals')`). The outcome-question case uses the step WITHOUT any suspend handling: the
// engine carries the question, not the step author.
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { workflow, step, suspendWorkflow, type StepCtx } from '../../src/index.js';
import { runDurable, gnlTool } from '../../../durable/dist/index.js';

// @gnldev/workflow has no schema library of its own: the tool's input schema comes from the copy @gnldev/durable resolves.
const durableRequire = createRequire(join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'durable', 'package.json'));
const { z } = await import(pathToFileURL(durableRequire.resolve('zod')).href);

export const EFFECTS_TABLE = 'outcome_unknown_wf_effects';
export const CREATE_EFFECTS = `CREATE TABLE IF NOT EXISTS ${EFFECTS_TABLE} (id bigserial PRIMARY KEY, pid int NOT NULL, at timestamptz NOT NULL DEFAULT clock_timestamp())`;
export const WORKFLOW_RUN_ID = 'ou-wf';

const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 1, text: 1, reasoning: undefined } };
/** Calls `pay` once (fixed call id), then answers in text. */
function payModel(): any {
  const turn = (prompt: any[]) => ((prompt ?? []).filter((m: any) => m.role === 'tool').length === 0
    ? { content: [{ type: 'tool-call', toolCallId: 'call-pay', toolName: 'pay', input: JSON.stringify({ order: 'A-1', amount: 20 }) }], finishReason: { unified: 'tool-calls', raw: 'tool-calls' } }
    : { content: [{ type: 'text', text: 'paid' }], finishReason: { unified: 'stop', raw: 'stop' } });
  return {
    specificationVersion: 'v3', provider: 'scripted', modelId: 'outcome-unknown-wf', supportedUrls: {},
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

export interface AppDeps {
  pool: { query(sql: string, params?: unknown[]): Promise<unknown> };
  crash: () => 'after' | 'none';
  confirm?: boolean;
  /** The control's step suspends the workflow when its agent asks; the README's step (default) does not know about questions. */
  suspendOnInterrupts?: boolean;
}

export function buildWorkflow(d: AppDeps) {
  const body = async () => {
    await d.pool.query(`INSERT INTO ${EFFECTS_TABLE} (pid) VALUES ($1)`, [process.pid]);
    if (d.crash() === 'after') { process.kill(process.pid, 'SIGKILL'); await new Promise(() => {}); }
    return { paid: true };
  };
  const pay = gnlTool({ description: 'Charges an order.', inputSchema: z.object({ order: z.string(), amount: z.number() }), execute: body } as any, { sideEffect: true, ...(d.confirm ? { confirm: true } : {}) });
  const bill = step('bill', async (input: object, ctx: StepCtx) => {
    const approvals = (await ctx.resumeData?.<Record<string, boolean>>('approvals')) ?? undefined;
    const res: any = await runDurable({
      runId: `${ctx.keyPrefix ?? ''}${ctx.runId}:bill`,
      journal: ctx.journal as never,
      model: payModel(),
      tools: { pay },
      prompt: 'pay order A-1',
      ...(approvals ? { approvals } : {}),
    } as never);
    if (d.suspendOnInterrupts && res.interrupts?.length) suspendWorkflow('bill-approval', { kind: 'approval', interrupts: res.interrupts.map((i: any) => ({ toolCallId: i.toolCallId, toolName: i.toolName })) });
    return { ...input, text: res.text as string };
  });
  return workflow<object>().then(bill).then(step('after', async (i: object) => ({ ...i, after: true })));
}
