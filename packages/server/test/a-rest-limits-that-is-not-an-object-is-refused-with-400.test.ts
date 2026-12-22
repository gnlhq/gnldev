// K2-26 (decision K-2, round 5), the REST door: a request's `limits` that is not an object — an array, a string, a
// number, a boolean — is answered 400 with `code: "invalid_limits"` and nothing is written: on /run and /stream no
// run is left behind; on /resume the run's record is exactly as it was and nothing ran.
// Measured on f982209e (k2-dogrulama-2.md D2): 400 with no `code` ("`limits` must be an object"), nothing written.
// Real stores: a SQLite file and Postgres (GNL_PG_URL); the door is the real `createRestApi`.
import { describe, it, expect, afterAll } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { tool } from 'ai';
import { gnlTool, runOwnerOf, toJournal, type Storage } from '@gnldev/durable';
import { scopeOf } from '../../durable/dist/store-scope.js';
import { SqliteStorage } from '@gnldev/durable/sqlite';
import { PostgresStorage } from '@gnldev/durable/postgres';
import { createDatabaseSync, dropDatabaseSync } from '../../../test/support/pg-admin.js';
import { createRestApi } from '../src/index.js';
import { call } from './call.js';

const PG = process.env.GNL_PG_URL;
const dbs: string[] = [];
afterAll(() => { dbs.forEach(dropDatabaseSync); });
const engines: [string, boolean, () => Storage][] = [
  ['SqliteStorage', true, () => new SqliteStorage(join(mkdtempSync(join(tmpdir(), 'k2-rest-notobj-')), 'runs.db')) as unknown as Storage],
  ['PostgresStorage', !!PG, () => { const n = `k2restnotobj_${process.pid}_${Date.now().toString(36)}_${dbs.length}`; dbs.push(n); return new PostgresStorage({ connectionString: createDatabaseSync(n) }) as unknown as Storage; }],
];
const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 1, text: 1, reasoning: undefined } };
const step = (prompt: any[]) => (prompt ?? []).filter((m: any) => m?.role === 'tool').length;
const callOf = (prompt: any[]) => ({ type: 'tool-call', toolCallId: `k${step(prompt)}`, toolName: 'charge', input: JSON.stringify({ item: `i${step(prompt)}` }) });
const model: any = {
  specificationVersion: 'v4', provider: 'mock', modelId: 'm', supportedUrls: {},
  doGenerate: async ({ prompt }: any) => ({ content: [callOf(prompt)], finishReason: { unified: 'tool-calls', raw: 'tool-calls' }, usage, warnings: [] }),
  doStream: async ({ prompt }: any) => ({ stream: new ReadableStream({ start(c) { c.enqueue({ type: 'stream-start', warnings: [] }); c.enqueue(callOf(prompt)); c.enqueue({ type: 'finish', finishReason: { unified: 'tool-calls', raw: 'tool-calls' }, usage }); c.close(); } }) }),
};
const post = (api: any, path: string, body: string) => call(api, path, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
// A run's birth and limits are the store's: the owner record rebuilt from the `runs`/`run_details` columns is what `:input` was,
// and the run's limit columns are what `cfg:limits` was. `null` when the run was never born.
const records = async (storage: any, runId: string) => {
  const o = await runOwnerOf(toJournal(storage.runs) as never, runId);
  const s = await scopeOf(storage.runs, 'limits-refused');
  return { input: o.state === 'owned' ? o.record ?? null : null, cfgLimits: (await s.store.admission.readRunLimits({ ...s.at, runId })) ?? null };
};
const codeOf = (text: string) => { try { return JSON.parse(text).code; } catch { return undefined; } };

describe.each(engines)('a REST limits that is not an object (%s)', (_name, on, mk) => {
  const gate = it.skipIf(!on);
  for (const raw of ['[]', '"x"', '5', 'true']) {
    gate(`limits: ${raw} → 400 invalid_limits on /run, /stream and /resume; nothing written`, { timeout: 60_000 }, async () => {
      const storage: any = mk();
      try {
        let charged = 0;
        const charge = gnlTool(tool({ description: 'charge', inputSchema: z.object({ item: z.string() }), execute: async () => { charged++; return {}; } }),
          { sideEffect: true, confirm: (a: { item: string }) => a.item === 'i0', recover: async () => ({ done: false as const }) } as any);
        const api = createRestApi({ storage, agents: { a: { model, tools: { charge }, maxSteps: 3 } } } as never, { allowOpenAccess: true, protectionsBanner: false } as never);
        const born: any = await (await post(api, '/agents/a/run', '{"runId":"rx","prompt":"go","limits":{"maxToolCalls":2}}')).json();
        expect(born.interrupts?.length, 'the existing run parks on its first charge').toBe(1);
        const before = await records(storage, 'rx');
        expect([before.input, before.cfgLimits], 'setup: the rows of the run exist, so unchanged compares something').not.toContain(null);
        const got: unknown[] = [];
        for (const route of ['run', 'stream'] as const) {
          const res = await post(api, `/agents/a/${route}`, `{"runId":"nb-${route}","prompt":"go","limits":${raw}}`);
          got.push({ route, status: res.status, code: codeOf(await res.text()), left: await records(storage, `nb-${route}`) });
        }
        const res = await post(api, '/agents/a/resume', `{"runId":"rx","approvals":${JSON.stringify({ [born.interrupts[0].toolCallId]: true })},"limits":${raw}}`);
        got.push({ route: 'resume', status: res.status, code: codeOf(await res.text()), left: await records(storage, 'rx') });
        expect({ got, charged }).toEqual({
          got: [
            { route: 'run', status: 400, code: 'invalid_limits', left: { input: null, cfgLimits: null } },
            { route: 'stream', status: 400, code: 'invalid_limits', left: { input: null, cfgLimits: null } },
            { route: 'resume', status: 400, code: 'invalid_limits', left: before },
          ],
          charged: 0,
        });
      } finally { await storage.close?.(); }
    });
  }
});
