// K2-28 (decision K-2, round 6), the REST door: a request's `limits` that carries an OWN `__proto__` or `constructor`
// key (a raw JSON body: `JSON.parse` makes `"__proto__"` an own property) is answered 400 with
// `code: "invalid_limits"` and a message that names the key as not a limit — never "is the server's to set" — and
// nothing is written: on /run and /stream no run is left behind; on /resume the run's record is exactly as it was and
// nothing ran.
// Measured on f5757273 (k2-dogrulama-3.md D2, probe-k2v3-rest.test.ts): 400 and nothing written, but no `code`, and
// the message "`limits.__proto__` is the server's to set": `k in LIMIT_MERGE` is true for any key the prototype of
// `LIMIT_MERGE` has (`__proto__`, `constructor`).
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
  ['SqliteStorage', true, () => new SqliteStorage(join(mkdtempSync(join(tmpdir(), 'k2-rest-proto-')), 'runs.db')) as unknown as Storage],
  ['PostgresStorage', !!PG, () => { const n = `k2restproto_${process.pid}_${Date.now().toString(36)}_${dbs.length}`; dbs.push(n); return new PostgresStorage({ connectionString: createDatabaseSync(n) }) as unknown as Storage; }],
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
const bodyOf = (text: string) => { try { return JSON.parse(text); } catch { return {}; } };

/** [the raw JSON of `limits`, the key the answer must name]. */
const BODIES: Array<[string, string]> = [
  ['{"__proto__":{"maxToolCalls":1}}', '__proto__'],
  ['{"maxToolCalls":2,"__proto__":null}', '__proto__'],
  ['{"constructor":{"maxToolCalls":1}}', 'constructor'],
  ['{"maxToolCalls":2,"constructor":"x"}', 'constructor'],
];

describe.each(engines)('a REST limits with an own __proto__ or constructor key (%s)', (_name, on, mk) => {
  const gate = it.skipIf(!on);
  for (const [raw, key] of BODIES) {
    gate(`limits: ${raw} → 400 invalid_limits naming \`limits.${key}\` (not "the server's to set") on /run, /stream and /resume; nothing written`, { timeout: 60_000 }, async () => {
      const storage: any = mk();
      try {
        let charged = 0;
        const charge = gnlTool(tool({ description: 'charge', inputSchema: z.object({ item: z.string() }), execute: async () => { charged++; return {}; } }),
          { sideEffect: true, confirm: (a: { item: string }) => a.item === 'i0', recover: async () => ({ done: false as const }) } as any);
        // The server holds its own protections, so LIMIT_MERGE has entries (the path that misnamed the key).
        const api = createRestApi({ storage, agents: { a: { model, tools: { charge }, maxSteps: 3 } } } as never,
          { allowOpenAccess: true, protectionsBanner: false, limits: { maxToolCalls: 3, sideEffectDuplicates: 'block', taintedSideEffects: 'block' } } as never);
        const born: any = await (await post(api, '/agents/a/run', '{"runId":"rx","prompt":"go","limits":{"maxToolCalls":2}}')).json();
        expect(born.interrupts?.length, 'the existing run parks on its first charge').toBe(1);
        const before = await records(storage, 'rx');
        expect([before.input, before.cfgLimits], 'setup: the rows of the run exist, so unchanged compares something').not.toContain(null);
        const answer = (status: number, text: string) => {
          const b = bodyOf(text);
          const msg = String(b.error ?? '');
          return { status, code: b.code, namesKey: msg.includes(`limits.${key}`), saysServerOwns: msg.includes("server's to set") };
        };
        const got: unknown[] = [];
        for (const route of ['run', 'stream'] as const) {
          const res = await post(api, `/agents/a/${route}`, `{"runId":"nb-${route}","prompt":"go","limits":${raw}}`);
          got.push({ route, ...answer(res.status, await res.text()), left: await records(storage, `nb-${route}`) });
        }
        const res = await post(api, '/agents/a/resume', `{"runId":"rx","approvals":${JSON.stringify({ [born.interrupts[0].toolCallId]: true })},"limits":${raw}}`);
        got.push({ route: 'resume', ...answer(res.status, await res.text()), left: await records(storage, 'rx') });
        const refused = { status: 400, code: 'invalid_limits', namesKey: true, saysServerOwns: false };
        const none = { input: null, cfgLimits: null };
        expect({ got, charged }).toEqual({
          got: [
            { route: 'run', ...refused, left: none },
            { route: 'stream', ...refused, left: none },
            { route: 'resume', ...refused, left: before },
          ],
          charged: 0,
        });
      } finally { await storage.close?.(); }
    });
  }
});
