// K2-21 (decision K-2, round 4; completes K2-12 on the REST door): every field of `RunLimits` is validated where it
// enters. Over REST a limit value enters in two places, and every field gets a cell at the one it can reach:
//   - the SERVER's own bound, `createRestApi(config, { limits })`: every field enters here. A value the field's type
//     cannot take — an enum value outside the enum, a non-object where an object belongs, a part of an object field
//     outside its own type — must be refused at construction with the typed `InvalidLimitsError` (`invalid_limits`);
//   - a REQUEST body (`limits` on /agents/a/run, /stream, /resume): only the fields a request may tighten enter here
//     (maxCostUsd, maxTokens, maxToolCalls, maxConcurrency, loopDetection.maxRepeats — server/src/index.ts
//     REQUEST_LIMITS). An invalid value of one of those is answered 400 with `code: "invalid_limits"` before anything
//     is written: on /run and /stream no run is left behind; on /resume the run's record is exactly as it was.
//     Every other field is the server's to set: a request that names it is refused BY NAME (400, no run, nothing
//     written) whatever its value. Those cells pin that refusal and that nothing was written; they do not ask for
//     `invalid_limits`, because a valid value of the same field is refused the same way (measured on cb3d8ce2).
// The cells are the embedded suite's (packages/durable/test/fixtures/run-limits-invalid-values.ts), one or more per
// field of the type, read from its source.
//
// Real stores: a SQLite file and a Postgres database (GNL_PG_URL); the door is the real `createRestApi`.
import { describe, it, expect, afterAll, vi } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { tool } from 'ai';
import { gnlTool, toJournal, type Storage } from '@gnldev/durable';
import { scopeOf } from '../../durable/src/store-scope.js';
import { countRows } from '../../durable/test/store/owners/fixture.js';
import { rowOf } from '../../durable/test/store/admission/fixture.js';
import { SqliteStorage } from '../../durable/src/sqlite-storage.js';
import { PostgresStorage } from '../../durable/src/postgres-storage.js';
import { createDatabaseSync, dropDatabaseSync } from '../../../test/support/pg-admin.js';
import { createRestApi } from '../src/index.js';
import { call } from './call.js';
import { runLimitsFields, FIELD_TYPES, INVALID_CELLS, isInvalidLimits, describeErr } from '../../durable/test/fixtures/run-limits-invalid-values.js';

// ONE copy of durable: the storages made here, the store read below and the door under test share one store link.
vi.mock('@gnldev/durable', async () => await import('../../durable/src/index.js'));

const PG = process.env.GNL_PG_URL;
const dbs: string[] = [];
afterAll(() => { dbs.forEach(dropDatabaseSync); });
const engines: [string, boolean, () => Storage][] = [
  ['SqliteStorage', true, () => new SqliteStorage(join(mkdtempSync(join(tmpdir(), 'k2-rest-fields-')), 'runs.db')) as unknown as Storage],
  ['PostgresStorage', !!PG, () => { const n = `k2restfld_${process.pid}_${Date.now().toString(36)}_${dbs.length}`; dbs.push(n); return new PostgresStorage({ connectionString: createDatabaseSync(n) }) as unknown as Storage; }],
];

const usage = { inputTokens: { total: 10, noCache: 10, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 5, text: 5, reasoning: undefined } };
const step = (prompt: any[]) => (prompt ?? []).filter((m: any) => m?.role === 'tool').length;
function setup(storage: Storage) {
  const seen = { model: 0, charged: 0 };
  const callOf = (prompt: any[]) => ({ type: 'tool-call', toolCallId: `k${step(prompt)}`, toolName: 'charge', input: JSON.stringify({ item: `i${step(prompt)}` }) });
  const model: any = {
    specificationVersion: 'v4', provider: 'mock', modelId: 'm', supportedUrls: {},
    doGenerate: async ({ prompt }: any) => { seen.model++; return { content: [callOf(prompt)], finishReason: { unified: 'tool-calls', raw: 'tool-calls' }, usage, warnings: [] }; },
    doStream: async ({ prompt }: any) => { seen.model++; return { stream: new ReadableStream({ start(c) {
      c.enqueue({ type: 'stream-start', warnings: [] }); c.enqueue(callOf(prompt));
      c.enqueue({ type: 'finish', finishReason: { unified: 'tool-calls', raw: 'tool-calls' }, usage }); c.close();
    } }) }; },
  };
  // The first charge waits for a person: the /resume cells have a parked run to send their bad limits to.
  const charge = gnlTool(tool({ description: 'charge', inputSchema: z.object({ item: z.string() }), execute: async ({ item }: { item: string }) => { seen.charged++; return { item }; } }),
    { sideEffect: true, confirm: (a: { item: string }) => a.item === 'i0', recover: async () => ({ done: false as const }) } as any);
  const api = createRestApi({ storage, agents: { a: { model, tools: { charge }, maxSteps: 3 } } } as never, { allowOpenAccess: true, protectionsBanner: false } as never);
  return { api, seen };
}
/** What a request may tighten (server/src/index.ts REQUEST_LIMITS; of loopDetection only maxRepeats). */
const REQUEST_FIELDS = ['maxCostUsd', 'maxTokens', 'maxToolCalls', 'maxConcurrency', 'loopDetection'];
const NOTHING = { runRows: 0, details: null };
const requestable = (limits: Record<string, unknown>): boolean => Object.keys(limits).every((k) => REQUEST_FIELDS.includes(k)) && (() => {
  const loop = limits.loopDetection;
  return loop === undefined || typeof loop !== 'object' || loop === null || Object.keys(loop).every((k) => k === 'maxRepeats');
})();
const postJson = (api: any, path: string, body: unknown) => call(api, path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
/** What the store holds of a run: whether its run row exists, and its details row (the frozen input and where its limits came from). */
const recordsOf = async (storage: any, runId: string) => {
  const sc = await scopeOf(toJournal(storage), 'recordsOf');
  const key = { org_id: sc.at.orgId ?? '', run_id: runId };
  return {
    runRows: await countRows(sc.store, 'runs', key),
    details: (await rowOf(sc.store, 'run_details', key, { input: 'json', limits_source: 'text' })) ?? null,
  };
};

it('every field of RunLimits has a cell (read from packages/durable/src/limits.ts)', () => {
  expect([...new Set(INVALID_CELLS.map(([f]) => f))].sort()).toEqual(runLimitsFields().sort());
});

describe("the server's own bound: createRestApi(config, { limits }) refuses a value a RunLimits field cannot take", () => {
  for (const [field, why, limits] of INVALID_CELLS) {
    it(`${field}: ${why} ${JSON.stringify(limits)} → InvalidLimitsError (invalid_limits) at construction`, async () => {
      const storage: any = new SqliteStorage(':memory:');
      let e: unknown;
      try { createRestApi({ storage, agents: { a: { model: {} as any, tools: {}, maxSteps: 3 } } } as never, { allowOpenAccess: true, limits, protectionsBanner: false } as never); } catch (x) { e = x; }
      await storage.close?.();
      expect(isInvalidLimits(e), `${field} takes ${FIELD_TYPES[field]}; createRestApi answered: ${describeErr(e)}`).toBe(true);
    });
  }
});

describe.each(engines)('a REST request whose limits carry a value a RunLimits field cannot take (%s)', (_name, on, mk) => {
  const gate = it.skipIf(!on);

  for (const [field, why, limits] of INVALID_CELLS.filter(([, , l]) => !requestable(l))) {
    gate(`${field}: ${why} ${JSON.stringify(limits)} in a request — the field is the server's to set: /run, /stream and /resume answer 400 and nothing is written`, { timeout: 60_000 }, async () => {
      const storage: any = mk();
      try {
        const t = setup(storage);
        const born = await postJson(t.api, '/agents/a/run', { runId: 'rx', prompt: 'go', limits: { maxToolCalls: 2 } });
        const bornBody: any = await born.json();
        expect(bornBody.interrupts?.length, `the run waits for its first charge's approval (${born.status} ${JSON.stringify(bornBody).slice(0, 160)})`).toBe(1);
        const before = await recordsOf(storage, 'rx');
        expect({ runRows: before.runRows, frozen: before.details !== null }, 'the parked run has rows, so "unchanged" compares something').toEqual({ runRows: 1, frozen: true });
        const steps = t.seen.model;
        const got: unknown[] = [];
        for (const route of ['run', 'stream'] as const) {
          const res = await postJson(t.api, `/agents/a/${route}`, { runId: `nb-${route}`, prompt: 'go', limits });
          got.push({ route, status: res.status, left: await recordsOf(storage, `nb-${route}`) });
        }
        const res = await postJson(t.api, '/agents/a/resume', { runId: 'rx', approvals: { [bornBody.interrupts[0].toolCallId]: true }, limits });
        got.push({ route: 'resume', status: res.status, left: await recordsOf(storage, 'rx') });
        expect({ answers: got, modelSteps: t.seen.model - steps, sideEffects: t.seen.charged })
          .toEqual({ answers: [
            { route: 'run', status: 400, left: NOTHING },
            { route: 'stream', status: 400, left: NOTHING },
            { route: 'resume', status: 400, left: before },
          ], modelSteps: 0, sideEffects: 0 });
      } finally { await storage.close?.(); }
    });
  }

  for (const [field, why, limits] of INVALID_CELLS.filter(([, , l]) => requestable(l))) {
    gate(`${field}: ${why} ${JSON.stringify(limits)} — /run and /stream answer 400 invalid_limits and leave no run`, { timeout: 60_000 }, async () => {
      const storage: any = mk();
      try {
        const t = setup(storage);
        const got: unknown[] = [];
        for (const route of ['run', 'stream'] as const) {
          const runId = `nb-${route}`;
          const res = await postJson(t.api, `/agents/a/${route}`, { runId, prompt: 'go', limits });
          const text = await res.text();
          let code: unknown; try { code = JSON.parse(text).code; } catch { code = undefined; }
          got.push({ route, status: res.status, code, left: await recordsOf(storage, runId), answer: text.slice(0, 140) });
        }
        // One assertion, so a red cell shows every route's answer and what it left in the store.
        const expected = ['run', 'stream'].map((route) => ({ route, status: 400, code: 'invalid_limits', left: NOTHING }));
        expect({ answers: got.map(({ answer: _a, ...g }: any) => g), modelSteps: t.seen.model, sideEffects: t.seen.charged }, `${field} takes ${FIELD_TYPES[field]}; answers: ${JSON.stringify(got.map((g: any) => g.answer))}`)
          .toEqual({ answers: expected, modelSteps: 0, sideEffects: 0 });
      } finally { await storage.close?.(); }
    });

    gate(`${field}: ${why} ${JSON.stringify(limits)} — /resume of an existing run answers 400 invalid_limits; the run's record is unchanged and nothing ran`, { timeout: 60_000 }, async () => {
      const storage: any = mk();
      try {
        const t = setup(storage);
        const born = await postJson(t.api, '/agents/a/run', { runId: 'rx', prompt: 'go', limits: { maxToolCalls: 2 } });
        const bornBody: any = await born.json();
        expect(bornBody.interrupts?.length, `the run waits for its first charge's approval (${born.status} ${JSON.stringify(bornBody).slice(0, 160)})`).toBe(1);
        const before = await recordsOf(storage, 'rx');
        expect({ runRows: before.runRows, frozen: before.details !== null }, 'the parked run has rows, so "unchanged" compares something').toEqual({ runRows: 1, frozen: true });
        const res = await postJson(t.api, '/agents/a/resume', { runId: 'rx', approvals: { [bornBody.interrupts[0].toolCallId]: true }, limits });
        const text = await res.text();
        let code: unknown; try { code = JSON.parse(text).code; } catch { code = undefined; }
        expect({ status: res.status, code, record: await recordsOf(storage, 'rx'), sideEffects: t.seen.charged }, `${field} takes ${FIELD_TYPES[field]}; /resume answered ${res.status} ${text.slice(0, 160)}`)
          .toEqual({ status: 400, code: 'invalid_limits', record: before, sideEffects: 0 });
      } finally { await storage.close?.(); }
    });
  }
});
