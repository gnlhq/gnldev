// A loop out of rounds, on every store: the run ends `failed`, never `completed`; the same runId with a higher
// `maxIters` goes on from the rounds the store holds; a loop an earlier version recorded as finished at the limit
// keeps its output. The full contract, on the local stores: a-loop-that-runs-out-of-rounds-fails-the-run.test.ts.
//
//   GNL_PG_URL=… GNL_MYSQL_URL=… GNL_MARIADB_URL=… GNL_MONGO_URL=… npx vitest run packages/workflow/test/a-loop-that-runs-out-of-rounds-on-every-store.test.ts
import { describe, it, expect, afterAll } from 'vitest';
import { workflow, step, getWorkflowRunStatus, type JournalLike } from '../src/index.js';
import type { Storage } from '../../durable/src/index.js';
import { SqliteStorage } from '../../durable/src/sqlite-storage.js';
import { PostgresStorage } from '../../durable/src/postgres-storage.js';
import { toJournal } from '../../durable/src/storage.js';
import { mysqlStores, mongoStores, freshPostgresDatabase } from '../../durable/test/real-backends.js';
import { landOutput, outputOf, stepsOf } from './fixtures/store-journal.js';

const ends: Array<() => Promise<unknown>> = [];
afterAll(async () => { for (const e of ends.reverse()) await e(); });

const STORES: Array<[string, () => Promise<Storage>]> = [['sqlite', async () => new SqliteStorage(':memory:')]];
const PG_URL = process.env.GNL_PG_URL;
if (PG_URL) {
  STORES.push(['postgres (real)', async () => {
    const s = new PostgresStorage({ connectionString: await freshPostgresDatabase(PG_URL) });
    ends.push(() => s.close());
    return s;
  }]);
}
for (const [name, make] of [...mysqlStores(' (real)'), ...mongoStores(' (real)')]) STORES.push([name.toLowerCase(), async () => { const s = await make(); ends.push(() => s.close()); return s; }]);

const listed = async (storage: Storage, runId: string) =>
  (await storage.runs.listRuns({ limit: 50 } as never)).items.find((r) => r.runId === runId)?.status;

describe.each(STORES)('a loop out of rounds — %s', (_name, make) => {
  describe.each(['run', 'runResumable'] as const)('%s', (door) => {
    async function rig() {
      const storage = await make();
      const journal = toJournal(storage.runs as never) as unknown as JournalLike;
      const rounds: number[] = [];
      const after: number[] = [];
      const build = (maxIters: number) => workflow<number>()
        .loop(async (x, iter) => { rounds.push(iter); return x + 1; }, (x) => x < 5, { id: 'poll', maxIters })
        .then(step('after', async (x: number) => { after.push(x); return x; }));
      const go = (maxIters: number): Promise<unknown> => (door === 'run'
        ? build(maxIters).run(0, { runId: 'r', journal }).then((output) => ({ status: 'completed', output }))
        : build(maxIters).runResumable(0, { runId: 'r', journal })).catch((e: unknown) => e);
      return { storage, journal, rounds, after, build, go };
    }

    it('the run ends failed; with a higher maxIters it goes on from its finished rounds and completes', async () => {
      const { storage, journal, rounds, after, go } = await rig();
      expect(await go(3)).toMatchObject({ name: 'LoopExhaustedError', stepId: 'poll', maxIters: 3 });
      expect(after).toEqual([]);
      expect(await listed(storage, 'r')).toBe('failed');
      expect((await getWorkflowRunStatus(journal, 'r'))?.status).not.toBe('completed');
      expect(await outputOf(journal, 'r', 'poll')).toBeUndefined();

      expect(await go(10)).toEqual({ status: 'completed', output: 5 });
      expect(rounds).toEqual([0, 1, 2, 3, 4]);
      expect(after).toEqual([5]);
      expect(await listed(storage, 'r')).toBe('completed');
      expect((await getWorkflowRunStatus(journal, 'r'))?.status).toBe('completed');
    });

    it('GUARD: a loop an earlier version recorded as finished at the limit returns its recorded output', async () => {
      const { storage, journal, rounds, after, build, go } = await rig();
      await build(3).runResumable(0, { runId: 'r', journal }, { maxSteps: 0 }); // begins the run, runs no step
      for (const n of [1, 2, 3]) await landOutput(journal, 'r', `poll#${n - 1}`, n);
      await landOutput(journal, 'r', 'poll', 3);
      expect(await stepsOf(journal, 'r')).toEqual(new Map([['poll#0', 1], ['poll#1', 2], ['poll#2', 3], ['poll', 3]]));

      expect(await go(3)).toEqual({ status: 'completed', output: 3 });
      expect(rounds).toEqual([]);
      expect(after).toEqual([3]);
      expect(await listed(storage, 'r')).toBe('completed');
    });
  });
});
