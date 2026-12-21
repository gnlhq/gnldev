// K2-16 (decision K-2, round 3), rollover: `rolloverRun` closes a period of a long-lived run and seeds the next
// period's run id with the old one's messages — the next period is the same work continued, not new work. The limits
// the run was born with belong to the run, so the new period carries them: its record names them, and an entry that
// continues it without passing limits (the documented `resumeRun(newRunId, …)`) is held to them.
//
// MEASURED on e174197b before this test was written (report k2-testler-3.md): the new period's seed (`rollover.ts`
// seed object) has no `limits`; the new period's record has none, and `resumeRun(newRunId)` with no limits ran
// without any — the numbers are in the report.
//
// What carries over is the limit VALUES (maxToolCalls 2 here), not the usage: the new period has a fresh journal and
// its own count — exactly what a continuation run of the same request is held to.
// Real stores: a SQLite file and a Postgres database (GNL_PG_URL).
import { describe, it, expect, afterAll } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { tool, stepCountIs } from 'ai';
import { z } from 'zod';
import { runDurable, resumeRun, rolloverRun, toJournal, STAFF } from '../src/index.js';
import { runOwnerOf } from '../src/run-identity.js';
import { SqliteStorage } from '../src/sqlite-storage.js';
import { PostgresStorage } from '../src/postgres-storage.js';
import { createDatabaseSync, dropDatabaseSync } from '../../../test/support/pg-admin.js';
import { createMockModel, countToolResults, toolCallResult, finalTextResult } from './mock.js';

const PG = process.env.GNL_PG_URL;
const dbs: string[] = [];
afterAll(() => { dbs.forEach(dropDatabaseSync); });
const STORES: Array<[string, boolean, () => any]> = [
  ['sqlite', true, () => new SqliteStorage(join(mkdtempSync(join(tmpdir(), 'k2-rollover-')), 'runs.db'))],
  ['postgres', !!PG, () => { const n = `k2roll_${process.pid}_${Date.now().toString(36)}_${dbs.length}`; dbs.push(n); return new PostgresStorage({ connectionString: createDatabaseSync(n) }); }],
];

describe.each(STORES)('a new period of a rolled-over run (%s)', (_kind, on, mk) => {
  it.skipIf(!on)('born with maxToolCalls: 2; the new period\'s record names that limit, and resumeRun(newRunId) with no limits stops at 2 side effects', { timeout: 60_000 }, async () => {
    const storage = mk();
    try {
      const journal = toJournal(storage.runs);
      let charged = 0;
      const tools = { charge: tool({ description: 'charge', inputSchema: z.object({ n: z.number() }), execute: async () => { charged++; return { ok: true }; } }) };
      // Period 1 answers at once (it ends cleanly, so it can be closed); period 2 asks for a new charge every step, for ever.
      let period = 1;
      const model = createMockModel(async ({ prompt }: any) => {
        if (period === 1) return finalTextResult('period one done');
        const done = countToolResults(prompt);
        return toolCallResult('charge', `c${done}`, { n: done });
      });
      await runDurable({ runId: 'lived', journal, model, tools, prompt: 'start', limits: { maxToolCalls: 2 }, stopWhen: stepCountIs(10), caller: STAFF } as any);
      // A run's limits are the store's `run_details` columns (B3); the owner record rebuilt from them is what `:input` was.
      const recordOf = async (id: string): Promise<any> => { const o = await runOwnerOf(journal as any, id); return o.state === 'owned' ? o.record : undefined; };
      expect((await recordOf('lived'))?.limits, 'period 1 was born with its limit').toEqual({ maxToolCalls: 2 });

      const r = await rolloverRun(journal, 'lived');
      period = 2;
      const seed: any = await recordOf(r.newRunId);
      const out = await resumeRun(r.newRunId, { journal, model, tools, stopWhen: stepCountIs(10), caller: STAFF } as any).then(() => 'completed', (e: any) => e?.name);
      expect({ recordedLimits: seed?.limits ?? null, sideEffects: charged }, `the new period '${r.newRunId}' (its resume ended: ${out})`)
        .toEqual({ recordedLimits: { maxToolCalls: 2 }, sideEffects: 2 });
    } finally { await storage.close?.(); }
  });
});
