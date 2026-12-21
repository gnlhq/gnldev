// K2-12 and K2-16 (decision K-2, round 3), the REST door: a request whose `limits` carry a value that is not a limit
// (a number limit must be a finite number above 0; `maxToolCalls` and `loopDetection.maxRepeats` whole numbers) is
// answered 400 with `code: "invalid_limits"` BEFORE anything is written:
//   - on /run and /stream (a birth): no run is left behind — no owner record, no frozen-limits copy, nothing ran;
//   - on /resume (an existing run): the run's record is exactly as it was, nothing ran, and the run still continues
//     under its recorded limits when it is resumed properly afterwards.
// The server's own bound (`createRestApi({ limits })`) caps whatever a request asks for; a string never lifts it.
//
// Measured on e174197b (k2-dogrulama-1.md Y2 and D1): a resume carrying `maxTokens: "x"` ran 8 side effects where the
// recorded `maxTokens: 120` allows 3, and wrote `null` into the record (the run is then refused for good); a birth
// with `maxTokens: "x"` or `-5` was born, recorded the bad value, and answered 400 with no `code`.
//
// Real stores: a SQLite file and a Postgres database (GNL_PG_URL); the door is the real `createRestApi`.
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
  ['SqliteStorage', true, () => new SqliteStorage(join(mkdtempSync(join(tmpdir(), 'k2-rest-invalid-')), 'runs.db')) as unknown as Storage],
  ['PostgresStorage', !!PG, () => { const n = `k2restinv_${process.pid}_${Date.now().toString(36)}_${dbs.length}`; dbs.push(n); return new PostgresStorage({ connectionString: createDatabaseSync(n) }) as unknown as Storage; }],
];

/** What can arrive in a JSON body and is not a limit. `1e400` parses to Infinity. */
const BAD: Array<[string, string]> = [
  ['a string where a number belongs', '{"maxTokens":"x"}'],
  ['a numeric string', '{"maxToolCalls":"9"}'],
  ['an object where a number belongs', '{"maxCostUsd":{}}'],
  ['a number too large to be finite', '{"maxCostUsd":1e400}'],
  ['a negative number', '{"maxTokens":-5}'],
  ['zero', '{"maxToolCalls":0}'],
  ['a fraction where a count belongs', '{"maxToolCalls":1.5}'],
  ['a fraction of repeats', '{"loopDetection":{"maxRepeats":2.5}}'],
];

// Each step reports 50 tokens, so a run born with maxTokens 120 makes 3 side effects (the check runs after a step).
const usage = { inputTokens: { total: 50, noCache: 50, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 0, text: 0, reasoning: undefined } };
const step = (prompt: any[]) => (prompt ?? []).filter((m: any) => m?.role === 'tool').length;
/** A model that asks for a new charge every step, for ever (generate and stream). */
const model: any = {
  specificationVersion: 'v4', provider: 'mock', modelId: 'gpt-4o-mini', supportedUrls: {},
  doGenerate: async ({ prompt }: any) => ({ content: [{ type: 'tool-call', toolCallId: `k${step(prompt)}`, toolName: 'charge', input: JSON.stringify({ item: `i${step(prompt)}` }) }], finishReason: { unified: 'tool-calls', raw: 'tool-calls' }, usage, warnings: [] }),
  doStream: async ({ prompt }: any) => ({ stream: new ReadableStream({ start(c) {
    c.enqueue({ type: 'stream-start', warnings: [] });
    c.enqueue({ type: 'tool-call', toolCallId: `k${step(prompt)}`, toolName: 'charge', input: JSON.stringify({ item: `i${step(prompt)}` }) });
    c.enqueue({ type: 'finish', finishReason: { unified: 'tool-calls', raw: 'tool-calls' }, usage });
    c.close();
  } }) }),
};
/** The body is spliced as text so a value JSON cannot make from a JS object (1e400) still arrives. */
const postRaw = (api: any, path: string, body: string) => call(api, path, { method: 'POST', headers: { 'content-type': 'application/json' }, body });

function setup(storage: Storage, bound?: Record<string, unknown>) {
  const seen = { charged: 0 };
  const charge = gnlTool(tool({ description: 'charge', inputSchema: z.object({ item: z.string() }), execute: async ({ item }: { item: string }) => { seen.charged++; return { item }; } }),
    { sideEffect: true, confirm: (a: { item: string }) => a.item === 'i0', recover: async () => ({ done: false as const }) } as any);
  const api = createRestApi({ storage, agents: { a: { model, tools: { charge }, maxSteps: 8 } } } as never, { allowOpenAccess: true, ...(bound ? { limits: bound } : {}), protectionsBanner: false } as never);
  return { api, seen };
}
// A run's birth and limits are the store's: the owner record rebuilt from the `runs`/`run_details` columns is what `:input` was,
// and the run's limit columns are what `cfg:limits` was. `null` when the run was never born.
const recordsOf = async (storage: any, runId: string) => {
  const o = await runOwnerOf(toJournal(storage.runs) as never, runId);
  const s = await scopeOf(storage.runs, 'limits-refused');
  return { input: o.state === 'owned' ? o.record ?? null : null, cfgLimits: (await s.store.admission.readRunLimits({ ...s.at, runId })) ?? null };
};

describe.each(engines)('a REST request whose limits are not limits (%s)', (_name, on, mk) => {
  const gate = it.skipIf(!on);

  gate('a birth on /run or /stream is answered 400 invalid_limits and leaves no run', { timeout: 60_000 }, async () => {
    const storage: any = mk();
    try {
      const t = setup(storage);
      let i = 0;
      for (const [why, limits] of BAD) {
        for (const route of ['run', 'stream'] as const) {
          const runId = `nb${i++}`;
          const res = await postRaw(t.api, `/agents/a/${route}`, `{"runId":"${runId}","prompt":"go","limits":${limits}}`);
          const body: any = await res.json().catch(() => ({}));
          // One assertion, so a red run shows both halves: the answer, and what the request left in the store.
          expect({ status: res.status, code: body.code, left: await recordsOf(storage, runId) }, `/${route} with ${why} ${limits}: answered ${res.status} ${JSON.stringify(body).slice(0, 200)}`)
            .toEqual({ status: 400, code: 'invalid_limits', left: { input: null, cfgLimits: null } });
        }
      }
      expect(t.seen.charged, 'nothing ran').toBe(0);
    } finally { await storage.close?.(); }
  });

  gate('a resume on /resume is answered 400 invalid_limits; the run is unchanged and still holds its recorded limit afterwards', { timeout: 60_000 }, async () => {
    const storage: any = mk();
    try {
      const t = setup(storage);
      const born = await postRaw(t.api, '/agents/a/run', '{"runId":"rx1","prompt":"go","limits":{"maxTokens":120}}');
      const bornBody: any = await born.json();
      expect(bornBody.interrupts?.length, `the run waits for its first charge's approval (${born.status} ${JSON.stringify(bornBody).slice(0, 160)})`).toBe(1);
      const approvals = JSON.stringify({ [bornBody.interrupts[0].toolCallId]: true });
      const before = await recordsOf(storage, 'rx1');
        expect([before.input, before.cfgLimits], 'setup: the rows of the run exist, so unchanged compares something').not.toContain(null);
      expect(before.input?.limits, 'the birth recorded the limit').toEqual({ maxTokens: 120 });
      for (const [why, limits] of BAD) {
        const res = await postRaw(t.api, '/agents/a/resume', `{"runId":"rx1","approvals":${approvals},"limits":${limits}}`);
        const body: any = await res.json().catch(() => ({}));
        expect({ status: res.status, code: body.code }, `/resume with ${why} ${limits}: answered ${res.status} ${JSON.stringify(body).slice(0, 200)}; ${t.seen.charged} side effects so far`).toEqual({ status: 400, code: 'invalid_limits' });
        expect(await recordsOf(storage, 'rx1'), `after the refused ${why}: the run's record is exactly as it was`).toEqual(before);
        expect(t.seen.charged, `after the refused ${why}: nothing ran`).toBe(0);
      }
      // The run was not broken: a resume with the approval alone continues it, under the recorded maxTokens 120.
      const ok = await postRaw(t.api, '/agents/a/resume', `{"runId":"rx1","approvals":${approvals}}`);
      expect(t.seen.charged, `the run continued after the refused requests (resume answered ${ok.status})`).toBeGreaterThan(0);
      expect(t.seen.charged, 'and stayed under its recorded maxTokens: 120 (3 side effects at 50 tokens a step)').toBeLessThanOrEqual(3);
    } finally { await storage.close?.(); }
  });

  gate("the server's bound is never lifted by a value that is not a limit: maxCostUsd bound, a resume carrying maxCostUsd \"x\"", { timeout: 60_000 }, async () => {
    const storage: any = mk();
    try {
      // Bound $0.00002; gpt-4o-mini at 50 input tokens a step is $0.0000075 a step → 3 side effects under the bound.
      const t = setup(storage, { maxCostUsd: 0.00002 });
      const born = await postRaw(t.api, '/agents/a/run', '{"runId":"rb1","prompt":"go"}');
      const bornBody: any = await born.json();
      expect(bornBody.interrupts?.length).toBe(1);
      const res = await postRaw(t.api, '/agents/a/resume', `{"runId":"rb1","approvals":${JSON.stringify({ [bornBody.interrupts[0].toolCallId]: true })},"limits":{"maxCostUsd":"x"}}`);
      const body: any = await res.json().catch(() => ({}));
      expect(t.seen.charged, `side effects (the bound allows 3; resume answered ${res.status} ${JSON.stringify(body).slice(0, 160)})`).toBeLessThanOrEqual(3);
      expect({ status: res.status, code: body.code }).toEqual({ status: 400, code: 'invalid_limits' });
    } finally { await storage.close?.(); }
  });
});
