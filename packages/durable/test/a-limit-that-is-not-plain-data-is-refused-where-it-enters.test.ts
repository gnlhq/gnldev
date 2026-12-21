// K2-25 and K2-26 (decision K-2, round 5), the embedded entries:
//   K2-25 `createAgentTool` validates `maxSteps` like every other entry point: 0, -1, 2.5, "x" and NaN are refused
//         with `InvalidLimitsError` (`invalid_limits`). Measured on f982209e (k2-dogrulama-2.md O2): every one of
//         them was accepted, and the sub-agent ran until its own model stopped (40 steps, 39 side effects).
//   K2-26 a limits object must be a plain object whose values are OWN DATA properties. A value on its prototype (a
//         class with a getter, `Object.create({ … })`) or an own accessor is refused with `invalid_limits`, nothing
//         written. Measured on f982209e (D1): the first execution applied the inherited value but `runDurable` wrote
//         `{}` into the record, and a resume with no limits then ran 8 tool calls where the plain object holds 2.
// The REST half of K2-26 (a `limits` that is not an object) is in @gnldev/server
// (a-rest-limits-that-is-not-an-object-is-refused-with-400.test.ts). Real store: a SQLite file (and Postgres).
import { describe, it, expect, afterAll } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { tool, stepCountIs } from 'ai';
import { createAgentTool, createGnl, gnlTool, runDurable, resumeRun, toJournal, STAFF } from '../src/index.js';
import { runOwnerOf } from '../src/run-identity.js';
import { scopeOf } from '../src/store-scope.js';
import { SqliteStorage } from '../src/sqlite-storage.js';
import { PostgresStorage } from '../src/postgres-storage.js';
import { createDatabaseSync, dropDatabaseSync } from '../../../test/support/pg-admin.js';
import { isInvalidLimits, describeErr } from './fixtures/run-limits-invalid-values.js';

const PG = process.env.GNL_PG_URL;
const dbs: string[] = [];
afterAll(() => { dbs.forEach(dropDatabaseSync); });
const STORES: Array<[string, boolean, () => any]> = [
  ['sqlite', true, () => new SqliteStorage(join(mkdtempSync(join(tmpdir(), 'k2-plain-')), 'runs.db'))],
  ['postgres', !!PG, () => { const n = `k2plain_${process.pid}_${Date.now().toString(36)}_${dbs.length}`; dbs.push(n); return new PostgresStorage({ connectionString: createDatabaseSync(n) }); }],
];
const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 1, text: 1, reasoning: undefined } };
const step = (prompt: any[]) => (prompt ?? []).filter((m: any) => m?.role === 'tool').length;

describe('K2-25: createAgentTool refuses a maxSteps that is not a step bound', () => {
  for (const maxSteps of [0, -1, 2.5, 'x', Number.NaN] as unknown[]) {
    it(`maxSteps ${String(maxSteps)} → InvalidLimitsError (invalid_limits)`, async () => {
      const storage: any = new SqliteStorage(':memory:');
      const model: any = { specificationVersion: 'v4', provider: 'mock', modelId: 's', supportedUrls: {}, doGenerate: async () => ({ content: [{ type: 'text', text: 'done' }], finishReason: { unified: 'stop', raw: 'stop' }, usage, warnings: [] }) };
      let e: unknown;
      try { createAgentTool({ journal: toJournal(storage.runs), model, tools: {}, maxSteps } as any); } catch (x) { e = x; }
      await storage.close?.();
      expect(isInvalidLimits(e), `createAgentTool({ maxSteps: ${String(maxSteps)} }): ${describeErr(e)}`).toBe(true);
    });
  }
});

/** Limits objects whose values are not own data properties, each the same `maxToolCalls: 2` a plain object would say. */
const NOT_PLAIN: Array<[string, () => object]> = [
  ['a class instance whose maxToolCalls is a getter on its prototype', () => new (class { get maxToolCalls() { return 2; } })()],
  ['Object.create({ maxToolCalls: 2 }) (the value on the prototype)', () => Object.create({ maxToolCalls: 2 })],
  ['a plain object whose maxToolCalls is an own accessor', () => Object.defineProperty({}, 'maxToolCalls', { get: () => 2, enumerable: true })],
];

describe.each(STORES)('K2-26: a limits object whose values are not own data properties is refused, nothing written (%s)', (_kind, on, mk) => {
  const gate = it.skipIf(!on);
  for (const [why, make] of NOT_PLAIN) {
    gate(`${why}: createGnl, gnl.run, runDurable and resumeRun refuse it with invalid_limits and write nothing`, { timeout: 60_000 }, async () => {
      const storage = mk();
      try {
        const seen = { work: 0 };
        const model: any = { specificationVersion: 'v4', provider: 'mock', modelId: 'm', supportedUrls: {}, doGenerate: async ({ prompt }: any) => {
          const d = step(prompt);
          const c = d === 0 ? { id: 'g0', name: 'gate', input: {} } : { id: `w${d}`, name: 'work', input: { n: d } };
          return { content: [{ type: 'tool-call', toolCallId: c.id, toolName: c.name, input: JSON.stringify(c.input) }], finishReason: { unified: 'tool-calls', raw: 'tool-calls' }, usage, warnings: [] };
        } };
        const gateTool = gnlTool(tool({ description: 'gate', inputSchema: z.object({}), execute: async () => ({ ok: true }) }), { confirm: () => true } as any);
        const work = gnlTool(tool({ description: 'work', inputSchema: z.object({ n: z.number() }), execute: async () => { seen.work++; return { ok: true }; } }), { sideEffect: true, recover: async () => ({ done: false as const }) } as any);
        const tools = { gate: gateTool, work };
        const journal = toJournal(storage.runs);
        // A run's birth and limits are the store's: the owner record rebuilt from the run's columns is what `:input` was, the limit columns what `cfg:limits` was.
        const records = async (runId: string) => {
          const o = await runOwnerOf(journal, runId);
          const sc = await scopeOf(journal, 'a-limit-that-is-not-plain-data');
          return { input: (o.state === 'owned' ? o.record : undefined) ?? null, cfgLimits: (await sc.store.admission.readRunLimits({ ...sc.at, runId })) ?? null };
        };
        const errorOf = async (f: () => unknown) => { try { await f(); return undefined; } catch (x) { return x; } };
        const results: Record<string, unknown> = {};

        results.createGnl = isInvalidLimits(await errorOf(() => createGnl({ storage, limits: make(), agents: { a: { model, tools, maxSteps: 10 } } } as never))) || describeErr(undefined);
        const gnl = createGnl({ storage, agents: { a: { model, tools, maxSteps: 10 } } } as never);
        const eRun = await errorOf(() => gnl.run('a', { runId: 'n1', prompt: 'go', limits: make(), resourceId: 'u1' } as any));
        results['gnl.run'] = { refused: isInvalidLimits(eRun), left: await records('n1') };
        const eDur = await errorOf(() => runDurable({ runId: 'n2', journal, model, tools, prompt: 'go', limits: make(), stopWhen: stepCountIs(10), caller: STAFF } as any));
        results.runDurable = { refused: isInvalidLimits(eDur), left: await records('n2') };
        // An existing run (born with plain limits, parked on its gate): a resume carrying the non-plain object is refused, its record unchanged.
        const born: any = await gnl.run('a', { runId: 'n3', prompt: 'go', limits: { maxToolCalls: 2 }, resourceId: 'u1' } as any);
        const before = await records('n3');
        const eRes = await errorOf(() => resumeRun('n3', { journal, model, tools, limits: make(), approvals: { [born.interrupts[0].toolCallId]: true }, resourceId: 'u1' } as any));
        results.resumeRun = { refused: isInvalidLimits(eRes), unchanged: JSON.stringify(await records('n3')) === JSON.stringify(before) };
        expect({ results, work: seen.work }, `answers: gnl.run ${describeErr(eRun)}; runDurable ${describeErr(eDur)}; resumeRun ${describeErr(eRes)}`).toEqual({
          results: {
            createGnl: true,
            'gnl.run': { refused: true, left: { input: null, cfgLimits: null } },
            runDurable: { refused: true, left: { input: null, cfgLimits: null } },
            resumeRun: { refused: true, unchanged: true },
          },
          work: 0,
        });
      } finally { await storage.close?.(); }
    });
  }
});
