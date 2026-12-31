// NOT part of decision K-2. A reproduction written down so a separate finding can be decided on facts: a run that
// ENDS ON A LIMIT ERROR, in the same process, with no crash and no takeover — what does every place that says
// "how is this run doing" say afterwards?
//   - the outcome record (`<run>:outcome`, readRunOutcome)
//   - the run row (`gnl_runs.status` and `.outcome`, the store's index)
//   - the executor's record of the run (the run's executor row on the store; present while someone carries the run)
//   - the REST API: GET /runs/:id (the run's records; its outcome record is read from them) and GET /runs (the listing)
// Each is read after the run ended; the test asserts they all say it ended. Streaming (the case noticed) and,
// for contrast, a run made with `/run`. Real Postgres (GNL_PG_URL, as the other Postgres tests); the model never
// stops asking for a tool, `maxToolCalls: 2` ends the run with a limit error.
import { describe, it, expect, afterAll } from 'vitest';
import { z } from 'zod';
import { tool } from 'ai';
import { scopeOf } from '../../durable/dist/store-scope.js';
import { gnlTool, readRunOutcome } from '@gnldev/durable';
import { PostgresStorage } from '@gnldev/durable/postgres';
import { createRestApi } from '../src/index.js';
import { createDatabaseSync, dropDatabaseSync } from '../../../test/support/pg-admin.js';
import { call } from './call.js';

const PG = process.env.GNL_PG_URL;
const TERMINAL = new Set(['completed', 'failed', 'canceled', 'cancelled']);
const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 1, text: 1, reasoning: undefined } };
const step = (prompt: any[]) => `k${(prompt ?? []).filter((m: any) => m?.role === 'tool').length}`;
const model: any = {
  specificationVersion: 'v4', provider: 'mock', modelId: 'm', supportedUrls: {},
  doGenerate: async ({ prompt }: any) => ({ content: [{ type: 'tool-call', toolCallId: step(prompt), toolName: 'charge', input: JSON.stringify({ item: step(prompt) }) }], finishReason: { unified: 'tool-calls', raw: 'tool-calls' }, usage, warnings: [] }),
  doStream: async ({ prompt }: any) => ({ stream: new ReadableStream({ start(c) {
    c.enqueue({ type: 'stream-start', warnings: [] });
    c.enqueue({ type: 'tool-call', toolCallId: step(prompt), toolName: 'charge', input: JSON.stringify({ item: step(prompt) }) });
    c.enqueue({ type: 'finish', finishReason: { unified: 'tool-calls', raw: 'tool-calls' }, usage });
    c.close();
  } }) }),
};
const charge = gnlTool(tool({ description: 'charge', inputSchema: z.object({ item: z.string() }), execute: async ({ item }: { item: string }) => ({ item }) }),
  { sideEffect: true, recover: async () => ({ done: false as const }) } as any);

const names: string[] = [];
afterAll(() => { names.forEach(dropDatabaseSync); });

async function observe(how: 'stream' | 'run') {
  const name = `k2end_${process.pid}_${how}_${Date.now().toString(36)}`; names.push(name);
  const url = createDatabaseSync(name);
  const storage: any = new PostgresStorage({ connectionString: url });
  try {
    const api = createRestApi({ storage, agents: { a: { model, tools: { charge }, maxSteps: 8 } } } as never, { allowOpenAccess: true, protectionsBanner: false } as never) as (r: Request) => Promise<Response>;
    const res = await call(api, `/agents/a/${how}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ runId: 'e1', prompt: 'go', limits: { maxToolCalls: 2 } }) });
    const answer = (await res.text()).slice(-200);
    // Everything the run does after its last answer: wait until every record has caught up (the assertions below still judge each one).
    const execSc0 = await scopeOf(storage.runs, 'limit-end');
    const caughtUp = async () => {
      const o: any = await readRunOutcome(storage.runs, 'e1');
      const rows = ((await storage.runs.listRuns({ limit: 100 })).items as any[]).find((r) => r.runId === 'e1');
      const ex = (await execSc0.store.reads.readExecutions({ via: execSc0.at.via })).find((r) => r.runId === 'e1');
      return TERMINAL.has(String(o?.status)) && TERMINAL.has(String(rows?.status)) && ex === undefined;
    };
    for (let i = 0; i < 400 && !(await caughtUp()); i++) await new Promise((r) => setTimeout(r, 25));
    const outcome: any = await readRunOutcome(storage.runs, 'e1');
    // The run's row on the store, as the run list reads it.
    const summary = ((await storage.runs.listRuns({ limit: 100 })).items as any[]).find((r) => r.runId === 'e1');
    const row = summary ? { status: summary.status, outcome: outcome?.status } : undefined;
    const execSc = await scopeOf(storage.runs, 'limit-end');
    const exec = (await execSc.store.reads.readExecutions({ via: execSc.at.via })).find((r) => r.runId === 'e1');
    const one: any = await (await call(api, '/runs/e1')).json();
    const list: any = await (await call(api, '/runs')).json();
    const listed = (Array.isArray(list) ? list : list.runs ?? list.items ?? []).find((r: any) => (r.runId ?? r.id) === 'e1');
    return { httpStatus: res.status, answerEnd: answer, outcomeRecord: outcome?.status ?? null, runRowStatus: row?.status ?? null, runRowOutcome: row?.outcome ?? null, execRecord: exec ? exec.execStatus : null, apiRun: (Array.isArray(one) ? (one.find((r: any) => r.key === 'e1:outcome')?.value?.json?.status ?? one.find((r: any) => r.key === 'e1:outcome')?.value?.status) : one?.status) ?? null, apiList: listed ? (listed.status ?? listed.outcome ?? JSON.stringify(listed).slice(0, 120)) : null };
  } finally { await storage.close(); }
}

describe.skipIf(!PG)('a run that ended on a limit error says it ended — everywhere, in the process that ran it', () => {
  for (const how of ['stream', 'run'] as const) {
    // Decision K-4 landed (finding F-07): a run stopped by a limit says it ended in every record, so this is a plain test now.
    it(`${how}: outcome record, run row, executor record, API run and API list all say the run ended`, { timeout: 60_000 }, async () => {
      const seen = await observe(how);
      // Printed whole so the observed values are on record whichever way each assertion goes.
      console.log(`observed (${how}):`, JSON.stringify(seen));
      expect({
        outcomeRecord: TERMINAL.has(String(seen.outcomeRecord)),
        runRowStatus: TERMINAL.has(String(seen.runRowStatus)),
        execRecordGone: seen.execRecord === null,
        apiRun: seen.apiRun === null || TERMINAL.has(String(seen.apiRun)), // GET /runs/:id lists records, none of them the outcome: null = it says nothing
        apiList: seen.apiList === null || TERMINAL.has(String(seen.apiList)),
      }, `which records say "ended" (observed: ${JSON.stringify(seen)})`).toEqual({ outcomeRecord: true, runRowStatus: true, execRecordGone: true, apiRun: true, apiList: true });
    });
  }
});
