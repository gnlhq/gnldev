// K2-21 (decision K-2, round 4; completes K2-12): every field of `RunLimits` is validated where it enters, not only the
// number limits. A value the field's type cannot take — an enum value outside the enum, a non-object where an object
// belongs, a part of an object field outside its own type — is refused with the typed `InvalidLimitsError`
// (`invalid_limits`) BEFORE anything is written.
//
// The entries here: `createGnl({ limits })` and `gnl.run` (a new run: nothing is born — no owner record, no
// frozen-limits copy, no model step, no side effect). The REST door has its own file in @gnldev/server, on the same
// cells (fixtures/run-limits-invalid-values.ts). The fields are read from src/limits.ts, so a field added to the
// type without a cell turns the first test red.
//
// Real stores for the run entry: a SQLite file and a Postgres database (GNL_PG_URL).
import { describe, it, expect, afterAll } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { tool } from 'ai';
import { createGnl, gnlTool, toJournal } from '../src/index.js';
import { runOwnerOf, frozenRequestOf } from '../src/run-identity.js';
import { scopeOf } from '../src/store-scope.js';
import { SqliteStorage } from '../src/sqlite-storage.js';
import { PostgresStorage } from '../src/postgres-storage.js';
import { createDatabaseSync, dropDatabaseSync } from '../../../test/support/pg-admin.js';
import { runLimitsFields, FIELD_TYPES, INVALID_CELLS, isInvalidLimits, describeErr } from './fixtures/run-limits-invalid-values.js';

const PG = process.env.GNL_PG_URL;
const dbs: string[] = [];
afterAll(() => { dbs.forEach(dropDatabaseSync); });
const STORES: Array<[string, boolean, () => any]> = [
  ['sqlite', true, () => new SqliteStorage(join(mkdtempSync(join(tmpdir(), 'k2-fields-')), 'runs.db'))],
  ['postgres', !!PG, () => { const n = `k2fld_${process.pid}_${Date.now().toString(36)}_${dbs.length}`; dbs.push(n); return new PostgresStorage({ connectionString: createDatabaseSync(n) }); }],
];

const usage = { inputTokens: { total: 10, noCache: 10, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 5, text: 5, reasoning: undefined } };
function rig(storage: any) {
  const seen = { model: 0, charged: 0 };
  const model: any = {
    specificationVersion: 'v4', provider: 'mock', modelId: 'm', supportedUrls: {},
    doGenerate: async () => { seen.model++; return { content: [{ type: 'tool-call', toolCallId: 'k0', toolName: 'charge', input: JSON.stringify({ item: 'i0' }) }], finishReason: { unified: 'tool-calls', raw: 'tool-calls' }, usage, warnings: [] }; },
  };
  const charge = gnlTool(tool({ description: 'charge', inputSchema: z.object({ item: z.string() }), execute: async ({ item }: { item: string }) => { seen.charged++; return { item }; } }),
    { sideEffect: true, recover: async () => ({ done: false as const }) } as any);
  const agents = { a: { model, tools: { charge }, maxSteps: 3 } };
  return { seen, agents, journal: toJournal(storage.runs) };
}
// What a run leaves on the store: its owner row, its frozen request (`run_details`), its limit columns.
const recordsOf = async (journal: any, runId: string) => {
  const s = await scopeOf(journal, 'recordsOf');
  return { owner: (await runOwnerOf(journal, runId)).state, frozen: (await frozenRequestOf(journal, runId)) ?? null, limits: (await s.store.admission.readRunLimits({ ...s.at, runId })) ?? null };
};

describe('every field of RunLimits has a refused-value cell', () => {
  it('the fields read from src/limits.ts are exactly the fields the cells cover', () => {
    const fields = runLimitsFields();
    expect(fields.length, 'RunLimits fields parsed from the source').toBeGreaterThan(5);
    expect([...new Set(INVALID_CELLS.map(([f]) => f))].sort(), 'fields with at least one cell').toEqual([...fields].sort());
    expect(Object.keys(FIELD_TYPES).sort(), 'fields whose allowed type is written down').toEqual([...fields].sort());
  });
});

describe('createGnl({ limits }) refuses a value a RunLimits field cannot take', () => {
  for (const [field, why, limits] of INVALID_CELLS) {
    it(`${field}: ${why} ${JSON.stringify(limits)} → InvalidLimitsError (invalid_limits)`, () => {
      const storage = new SqliteStorage(':memory:');
      const t = rig(storage);
      const e = (() => { try { createGnl({ storage, limits, agents: t.agents } as never); return undefined; } catch (x) { return x; } })();
      expect(isInvalidLimits(e), `${field} takes ${FIELD_TYPES[field]}; createGnl answered: ${describeErr(e)}`).toBe(true);
    });
  }
});

describe('the reads that show "nothing written" do see a run that was born', () => {
  it('a valid limits value: the owner row and the frozen request exist (the control for the cells below)', async () => {
    const storage = new SqliteStorage(':memory:');
    try {
      const t = rig(storage);
      const gnl = createGnl({ storage, agents: t.agents } as never);
      await gnl.run('a', { runId: 'ok1', prompt: 'go', limits: { maxTokens: 1000 }, resourceId: 'u1' } as any).catch(() => undefined);
      const left = await recordsOf(t.journal, 'ok1');
      expect(left.owner, 'the run of a valid call has an owner row').toBe('owned');
      expect(left.frozen, 'and a frozen request').not.toBeNull();
    } finally { await storage.close?.(); }
  });
});

describe.each(STORES)('gnl.run refuses a value a RunLimits field cannot take, and no run is born (%s)', (_kind, on, mk) => {
  const gate = it.skipIf(!on);
  for (const [field, why, limits] of INVALID_CELLS) {
    gate(`${field}: ${why} ${JSON.stringify(limits)} → InvalidLimitsError (invalid_limits), nothing written`, { timeout: 30_000 }, async () => {
      const storage = mk();
      try {
        const t = rig(storage);
        const gnl = createGnl({ storage, agents: t.agents } as never);
        let e: unknown;
        try { await gnl.run('a', { runId: 'f1', prompt: 'go', limits, resourceId: 'u1' } as any); } catch (x) { e = x; }
        // One assertion, so a red cell shows both halves: the refusal, and what the call left behind.
        expect({ refusedAsInvalidLimits: isInvalidLimits(e), left: await recordsOf(t.journal, 'f1'), modelSteps: t.seen.model, sideEffects: t.seen.charged }, `gnl.run with ${field} ${why} (${field} takes ${FIELD_TYPES[field]}): ${describeErr(e)}`)
          .toEqual({ refusedAsInvalidLimits: true, left: { owner: 'missing', frozen: null, limits: null }, modelSteps: 0, sideEffects: 0 });
      } finally { await storage.close?.(); }
    });
  }
});
