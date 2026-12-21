// The store's SQL against real SQL: SQLite locally, and the real Postgres server when GNL_PG_URL is set (pg-mem is
// refused by name, so its cells are these two). Full runDurable + crash/resume, exactly-once over each.
import { describe, it, expect } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { tool, stepCountIs } from 'ai';
import { z } from 'zod';
import { PostgresStorage } from '../src/postgres-storage.js';
import { SqliteStorage } from '../src/sqlite-storage.js';
import { freshPostgresDatabase } from './real-backends.js';
import { runDurable } from '../src/run.js';
import { seedModelStep, seedToolCall } from './store-seed.js';
import { createMockModel, countToolResults, toolCallResult, finalTextResult } from './mock.js';

type Cell = { name: string; make: () => Promise<{ st: PostgresStorage | SqliteStorage; done: () => Promise<void> }> };
const cells: Cell[] = [
  { name: 'SQLite', make: async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gnl-pgmem-'));
    const st = new SqliteStorage(join(dir, 'a.db'));
    return { st, done: async () => { await st.close(); rmSync(dir, { recursive: true, force: true }); } };
  } },
  ...(process.env.GNL_PG_URL ? [{ name: 'Postgres (real)', make: async () => {
    const st = new PostgresStorage({ connectionString: await freshPostgresDatabase(process.env.GNL_PG_URL!) });
    return { st, done: () => st.close() };
  } } as Cell] : []),
];

describe.each(cells)('the store on real SQL — $name', ({ make }) => {
  it('seeded rows + a retried call row + readRun over real SQL', async () => {
    const { st: b, done } = await make();
    const journal = b.runs;
    const epoch = await seedModelStep(journal, 'o1', { when: new Date('2026-06-19T00:00:00.000Z') }, { end: 'none' });
    await seedToolCall(journal, 'o1', epoch, 'c1', 1, { failFirst: true }); // written twice: a failed attempt, then the success over it
    const got = (await journal.readRun('o1')).find((e) => e.key === 'o1:tool:c1')!.value as any;
    expect(got.status).toBe('succeeded');
    const entries = await journal.readRun('o1');
    expect(entries.map((e) => e.kind)).toEqual(['model', 'tool']);
    expect((entries[0]!.value as any).when instanceof Date).toBe(true);
    await done();
  });

  it('full runDurable cycle + crash/resume → charge=1', async () => {
    const { st: b, done } = await make();
    const journal = b.runs;
    const counter = { charges: 0 };
    const tools = () => ({
      chargeCard: tool({
        description: 'charge',
        inputSchema: z.object({ amount: z.number() }),
        execute: async ({ amount }) => {
          counter.charges++;
          return { charged: amount };
        },
      }),
    });
    const crash = { active: true };
    const model = () =>
      createMockModel(async ({ prompt }: any) => {
        const done = countToolResults(prompt);
        if (done === 0) return toolCallResult('chargeCard', 'call-c', { amount: 20 });
        if (crash.active && done === 1) throw new Error('CRASH');
        return finalTextResult('Charged.');
      });

    await expect(
      runDurable({ runId: 'pg1', journal, model: model(), tools: tools(), prompt: 'charge', stopWhen: stepCountIs(6) }),
    ).rejects.toThrow('CRASH');
    expect(counter.charges).toBe(1);

    crash.active = false;
    const res = await runDurable({ runId: 'pg1', journal, model: model(), tools: tools(), prompt: 'charge', stopWhen: stepCountIs(6) });
    expect(counter.charges).toBe(1); // exactly-once holds over Postgres too
    expect(res.text).toContain('Charged');
    await done();
  });
});
