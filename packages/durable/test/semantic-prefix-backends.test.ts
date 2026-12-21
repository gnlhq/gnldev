// The semantic gate's cross-tool and cross-thread filters rest on a claim about STORAGE, so the claim
// is measured on storage rather than argued from one journal. The semantic records of a call are the store's `sem` rows,
// named by their columns (thread, tool, argument digest) and listed by equality on those columns (`listSemRows`): there
// is no key prefix to widen any more (CHANGELOG: "A tool call's exactly-once records are read and written only through
// the store"; the `xthr:<thread>:sem-…` journal keys are no longer read). What stays true, and is pinned here on each store:
//
//   1) A thread's listing of a tool is exact: asking for tool "order" never returns tool "order-cancel", and a thread
//      whose NAME contains another thread's name and a tool prefix ('a:sem-order-x') is never a candidate of 'a'. A
//      thread id is frequently an id from somebody else's system, so a wildcard ('_', '%', '*') smuggled into one must
//      never read another tenant's rows.
//   2) The candidate scan (`findSemanticCandidate`) agrees: a cancellation is not a candidate for an order, another
//      thread's record is not a candidate, and the same thread and tool's record IS (a positive control, so "none" is not
//      only an empty store).
// Stores: InMemory and Sqlite; with GNL_PG_URL a real Postgres, one fresh database per store.
import { describe, it, expect } from 'vitest';
import { InMemoryStorage } from '../src/index.js';
import { SqliteStorage } from '../src/sqlite-storage.js';
import { PostgresStorage } from '../src/postgres-storage.js';
import { scopeOf } from '../src/store-scope.js';
import { findSemanticCandidate, extractSemFields, canonicalTextOf, semDraftOf } from '../src/semantic-dup.js';
import type { SemPlan, SemanticIdentity } from '../src/semantic-dup.js';
import { semDraftValues, semRowSource } from '../src/side-rows.js';
import { seedRun, seedRunningCall } from './store-seed.js';
import { freshPostgresDatabase } from './real-backends.js';

const constEmbed = async (texts: string[]): Promise<number[][]> => texts.map(() => [1, 0, 0, 0]);
const id: SemanticIdentity = { keys: ['sku'] };

function planOf(threadId: string, toolName: string, args: unknown, hash: string): SemPlan {
  const fields = extractSemFields(id, args);
  return {
    cfg: { embed: constEmbed, embedModelId: 'm1' },
    id, threadId, toolName, argsHash: hash, fields,
    canonical: canonicalTextOf(id, toolName, args, fields),
  };
}

const backends: [string, () => Promise<{ runs: any }>][] = [
  ['InMemoryStorage', async () => new InMemoryStorage()],
  ['SqliteStorage', async () => new SqliteStorage(':memory:')],
];
const PG_URL = process.env.GNL_PG_URL;
if (PG_URL) {
  backends.push(['REAL Postgres', async () => new PostgresStorage({ connectionString: await freshPostgresDatabase(PG_URL) })]);
}

let n = 0;
/** A run that holds a running call, and the semantic record of `plan` written for it through the store (provisional: its call's outcome is open). */
async function writeSem(journal: object, plan: SemPlan): Promise<void> {
  const runId = `sem-run-${++n}`;
  const epoch = await seedRun(journal, runId, { threadId: plan.threadId });
  await seedRunningCall(journal, runId, epoch, 'call-1', { toolName: plan.toolName });
  const s = await scopeOf(journal, 'test');
  const { draft } = await semDraftOf(plan);
  const w = await s.store.toolCalls.writeSemProvisional({
    ...s.at, runId, callId: `c-${runId}-call-1`, toolCallId: 'call-1', threadId: plan.threadId, toolName: plan.toolName, draft: semDraftValues(draft),
  } as never);
  expect(w, 'the semantic row was written').toBeTruthy();
}
const listed = async (journal: object, threadId: string, toolName: string): Promise<string[]> => {
  const s = await scopeOf(journal, 'test');
  return (await s.store.toolCalls.listSemRows({ ...s.at, threadId, toolName } as never)).map((r: any) => `${r.scopeId}|${r.toolName}`).sort();
};
const scan = async (journal: object, plan: SemPlan) => {
  const s = await scopeOf(journal, 'test');
  return (await findSemanticCandidate(journal as never, plan, undefined, undefined, semRowSource(s))).kind;
};

for (const [name, make] of backends) {
  describe(`semantic records by thread and tool — ${name}`, () => {
    it('the listing is EXACT: asking for tool "order" returns tool "order" only, never "order-cancel"', async () => {
      const storage = await make();
      const j = storage.runs;
      await writeSem(j, planOf('th', 'order-cancel', { sku: 'A' }, '0000000000000001'));
      await writeSem(j, planOf('th', 'order', { sku: 'B' }, '0000000000000002'));
      expect(await listed(j, 'th', 'order-cancel')).toEqual(['th|order-cancel']);
      expect(await listed(j, 'th', 'order')).toEqual(['th|order']);
    });

    it('and the scan agrees: a cancellation is not a candidate for an order, the same tool is (positive control)', async () => {
      const storage = await make();
      const j = storage.runs;
      await writeSem(j, planOf('th', 'order-cancel', { sku: 'A' }, '0000000000000001'));
      expect(await scan(j, planOf('th', 'order', { sku: 'A' }, '0000000000000002'))).toBe('none');
      await writeSem(j, planOf('th', 'order', { sku: 'A' }, '0000000000000003'));
      expect(await scan(j, planOf('th', 'order', { sku: 'A' }, '0000000000000004'))).toBe('suspend');
    });

    it('cross-THREAD: a thread whose NAME contains the other thread and a tool prefix is not a candidate', async () => {
      const storage = await make();
      const j = storage.runs;
      await writeSem(j, planOf('a:sem-order-x', 'order', { sku: 'A' }, '0000000000000001'));
      expect(await listed(j, 'a:sem-order-x', 'order')).toEqual(['a:sem-order-x|order']);
      expect(await listed(j, 'a', 'order')).toEqual([]);
      expect(await scan(j, planOf('a', 'order', { sku: 'A' }, '0000000000000002'))).toBe('none');
      expect(await scan(j, planOf('a:sem-order-x', 'order', { sku: 'A' }, '0000000000000002'))).toBe('suspend');
    });

    it('a thread id is compared as is: a glob or LIKE metacharacter never widens it', async () => {
      const storage = await make();
      const j = storage.runs;
      await writeSem(j, planOf('axb', 'tool', { sku: 'A' }, '0000000000000001'));
      await writeSem(j, planOf('a%b', 'tool', { sku: 'A' }, '0000000000000002'));
      await writeSem(j, planOf('a*b', 'tool', { sku: 'A' }, '0000000000000003'));
      expect(await listed(j, 'a*b', 'tool')).toEqual(['a*b|tool']);
      expect(await listed(j, 'a_b', 'tool')).toEqual([]);
      expect(await listed(j, 'a%b', 'tool')).toEqual(['a%b|tool']);
    });
  });
}
