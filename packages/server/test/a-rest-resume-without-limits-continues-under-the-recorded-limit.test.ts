// OBSERVATION written as an expectation (decision K-2, answer 1, the open part): through the REST door a request may
// only TIGHTEN the server's upper bound (`limits` on /run and /resume are merged with `createRestApi`'s
// `limits`, index.ts requestLimits). A run born with a request limit tighter than the server's bound, then a
// REST `resume` whose body carries no `limits`: under which limit does it continue — the tighter recorded one,
// or the server's looser bound the resume route now passes as the caller's?
//
// The expectation written here is "the recorded tighter limit still holds". What the run does is the fact the
// report states. Server bound: maxToolCalls 5. Request at birth: maxToolCalls 2. The first charge waits for an
// approval, so the run is born, suspends, and is continued by a REST resume that sends only the approval.
import { describe, it, expect, afterAll } from 'vitest';
import { z } from 'zod';
import { tool } from 'ai';
import { InMemoryStorage, gnlTool, type Storage } from '@gnldev/durable';
import { SqliteStorage } from '@gnldev/durable/sqlite';
import { PostgresStorage } from '@gnldev/durable/postgres';
import { createDatabaseSync, dropDatabaseSync } from '../../../test/support/pg-admin.js';
import { createRestApi } from '../src/index.js';
import { call } from './call.js';

const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 1, text: 1, reasoning: undefined } };
/** A model that asks for a new charge every step, for ever. */
const model: any = {
  specificationVersion: 'v4', provider: 'mock', modelId: 'm', supportedUrls: {},
  doGenerate: async ({ prompt }: any) => {
    const done = (prompt ?? []).filter((m: any) => m?.role === 'tool').length;
    return { content: [{ type: 'tool-call', toolCallId: `k${done}`, toolName: 'charge', input: JSON.stringify({ item: `i${done}` }) }], finishReason: { unified: 'tool-calls', raw: 'tool-calls' }, usage, warnings: [] };
  },
};

const post = (api: any, path: string, body: unknown) =>
  call(api, path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

const PG = process.env.GNL_PG_URL;
const dbs: string[] = [];
afterAll(() => { dbs.forEach(dropDatabaseSync); });
const engines: [string, boolean, () => Storage][] = [
  ['InMemoryStorage', true, () => new InMemoryStorage()],
  ['SqliteStorage', true, () => new SqliteStorage(':memory:') as unknown as Storage],
  ['PostgresStorage', !!PG, () => { const n = `k2rest_${process.pid}_${Date.now().toString(36)}`; dbs.push(n); return new PostgresStorage({ connectionString: createDatabaseSync(n) }) as unknown as Storage; }],
];

describe.each(engines)('a REST resume that carries no limits (%s)', (_name, on, mk) => {
  it.skipIf(!on)('continues under the tighter limit the run was born with, not the server\'s looser bound', async () => {
    let charged = 0;
    const charge = gnlTool(tool({ description: 'charge', inputSchema: z.object({ item: z.string() }), execute: async ({ item }: { item: string }) => { charged++; return { item }; } }),
      { sideEffect: true, confirm: (a: { item: string }) => a.item === 'i0', recover: async () => ({ done: false as const }) } as any);
    const storage: any = mk();
    try {
      const api = createRestApi({ storage, agents: { a: { model, tools: { charge }, maxSteps: 8 } } } as never, { allowOpenAccess: true, limits: { maxToolCalls: 5 }, protectionsBanner: false } as never);

      const born = await post(api, '/agents/a/run', { runId: 'rr1', prompt: 'go', limits: { maxToolCalls: 2 } });
      const bornBody: any = await born.json();
      expect(bornBody.interrupts?.length, `the run waits for the first charge's approval (response ${born.status} ${JSON.stringify(bornBody).slice(0, 200)})`).toBe(1);
      expect(charged, 'nothing ran before the approval').toBe(0);

      const resumed = await post(api, '/agents/a/resume', { runId: 'rr1', approvals: { [bornBody.interrupts[0].toolCallId]: true } });
      const resumedBody: any = await resumed.json().catch(() => ({}));
      // The limit hit ends the resume with an error answer: that is the held limit working, not a failure of the test.
      expect(charged, `side effects after the REST resume (it answered ${resumed.status} ${JSON.stringify(resumedBody).slice(0, 160)}); born with 2, server bound 5`).toBeLessThanOrEqual(2);
    } finally { await storage.close?.(); }
  });
});
