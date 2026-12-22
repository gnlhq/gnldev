// A network run writes its ending (CHANGELOG 0.19: "A network run writes its ending (`runNetwork`,
// `gnl.runNetwork`; before, it read `running` after it ended): `completed` when the router answers, `failed` with the
// error when it fails (its setup included), `canceled` when canceled; a run whose member waits reads `suspended`
// (below). Counted as that ending, as an agent run's." with "A parent reads `suspended` while a child down its chain is
// suspended", and "A run is admitted when it starts [...] a network run at
// its start (`runNetwork`, `gnl.runNetwork`; a queued job's or a fire's record included)").
// Each case on a fresh run id and on a record opened ahead of it (`birthIfMissing`, read `pending` first). In memory,
// SQLite, and every real server configured.
import { describe, it, expect, afterAll } from 'vitest';
import { InMemoryStorage, gnlTool, type Storage } from '../src/index.js';
import { SqliteStorage } from '../src/sqlite-storage.js';
import { PostgresStorage } from '../src/postgres-storage.js';
import { runNetwork } from '../src/network.js';
import { createGnl } from '../src/registry.js';
import { cancelAgentRun } from '../src/cancel.js';
import { readRunOutcome } from '../src/outcome.js';
import { birthIfMissing, user } from '../src/run-identity.js';
import { z } from 'zod';
import { createMockModel, finalTextResult, toolCallResult } from './mock.js';
import { mysqlStores, mongoStores, freshPostgresDatabase } from './real-backends.js';

const ends: Array<() => Promise<unknown>> = [];
afterAll(async () => { for (const e of ends.reverse()) await e(); });

const STORES: Array<[string, () => Promise<Storage>]> = [
  ['in-memory', async () => new InMemoryStorage()],
  ['sqlite', async () => new SqliteStorage(':memory:')],
];
const PG_URL = process.env.GNL_PG_URL;
if (PG_URL) {
  STORES.push(['postgres (real)', async () => {
    const s = new PostgresStorage({ connectionString: await freshPostgresDatabase(PG_URL) });
    ends.push(() => s.close());
    return s;
  }]);
}
for (const [name, make] of [...mysqlStores(' (real)'), ...mongoStores(' (real)')]) STORES.push([name.toLowerCase(), async () => { const s = await make(); ends.push(() => s.close()); return s; }]);

const answers = () => createMockModel(async () => finalTextResult(JSON.stringify({ action: 'final', answer: 'done' })));
const garbles = () => createMockModel(async () => finalTextResult('not json'));
const routesOnce = () => { let n = 0; return createMockModel(async () => finalTextResult(JSON.stringify(n++ === 0 ? { action: 'route', agent: 'a', task: 't' } : { action: 'final', answer: 'done' }))); };
const ann = user('ann');

async function listed(storage: Storage, runId: string): Promise<string | undefined> {
  const out: Array<{ runId: string; status: string }> = [];
  let cursor: string | undefined;
  do {
    const p = await storage.runs.listRuns({ limit: 50, ...(cursor ? { cursor } : {}) } as never);
    out.push(...(p.items as never[]));
    cursor = p.nextCursor;
  } while (cursor);
  return out.find((r) => r.runId === runId)?.status;
}
async function counts(storage: Storage): Promise<Record<string, number>> {
  const c = await (storage.runs as unknown as { countRunsByStatus(): Promise<Record<string, number>> }).countRunsByStatus();
  for (const [k, n] of Object.entries(c)) expect(n, `count of ${k}`).toBeGreaterThanOrEqual(0);
  return Object.fromEntries(Object.entries(c).filter(([, n]) => n !== 0));
}
/** A record opened ahead of the run: it reads `pending` until the network starts. */
async function opened(storage: Storage, runId: string): Promise<void> {
  await birthIfMissing(storage.runs as never, runId, ann, {});
  expect(await listed(storage, runId)).toBe('pending');
}

describe.each(STORES)('a network run writes its ending — %s', (_name, make) => {
  for (const pre of [false, true]) {
    const on = pre ? 'on a record opened ahead of it' : 'on a fresh id';
    it(`runNetwork ${on}: \`completed\` when the router answers`, async () => {
      const storage = await make();
      if (pre) await opened(storage, 'c');
      let during: string | undefined;
      await runNetwork({ runId: 'c', journal: storage.runs as never, routerModel: routesOnce(), caller: ann, task: 't',
        agents: { a: { description: 'a', run: async () => { during = await listed(storage, 'c'); return { text: 'a' }; } } } });
      expect(during).toBe('running');
      expect(await listed(storage, 'c')).toBe('completed');
      expect(await counts(storage)).toMatchObject({ completed: 1 });
      expect((await counts(storage)).running ?? 0).toBe(0);
      expect((await counts(storage)).pending ?? 0).toBe(0);
    });

    it(`runNetwork ${on}: \`failed\` with the error when the router fails`, async () => {
      const storage = await make();
      if (pre) await opened(storage, 'x');
      const err = await runNetwork({ runId: 'x', journal: storage.runs as never, routerModel: garbles(), caller: ann, task: 't',
        agents: { a: { description: 'a', run: async () => ({ text: 'a' }) } } }).then(() => undefined, (e: unknown) => e as Error);
      expect(err).toBeInstanceOf(Error);
      expect(await listed(storage, 'x')).toBe('failed');
      const o = await readRunOutcome(storage.runs as never, 'x');
      expect(o).toMatchObject({ status: 'failed' });
      expect(JSON.stringify(o)).toContain(err!.message.slice(0, 20));
      expect(await counts(storage)).toEqual({ failed: 1 });
    });

    it(`runNetwork ${on}: canceled while a member runs, it stays \`canceled\``, async () => {
      const storage = await make();
      if (pre) await opened(storage, 'k');
      await runNetwork({ runId: 'k', journal: storage.runs as never, routerModel: routesOnce(), caller: ann, task: 't',
        agents: { a: { description: 'a', run: async () => { await cancelAgentRun(storage.runs as never, 'k'); return { text: 'a' }; } } } }).catch(() => undefined);
      expect(await listed(storage, 'k')).toBe('canceled');
      expect(await counts(storage)).toEqual({ canceled: 1 });
    });

    it(`gnl.runNetwork ${on}: a member waiting on a person makes the network run \`suspended\`; answered, \`completed\``, async () => {
      const storage = await make();
      if (pre) await opened(storage, 'h');
      // A REAL member run: a registered agent whose tool waits on a person's confirmation.
      const paid: string[] = [];
      const pay = gnlTool({ description: 'pay', inputSchema: z.object({}).passthrough(), execute: async () => { paid.push('pay'); return { ok: true }; } }, { sideEffect: true, confirm: true } as never);
      const member = createMockModel(async ({ prompt }: any) => (prompt.some((m: any) => m.role === 'tool') ? finalTextResult('paid') : toolCallResult('pay', 'call_0', {})));
      const gnl = createGnl({ journal: storage.runs, agents: { a: { model: member, tools: { pay } } }, networks: { n: { router: routesOnce(), agents: ['a'] } } } as never);
      const r = await gnl.runNetwork('n', { runId: 'h', task: 't', caller: ann } as never);
      expect(r.interrupts).toHaveLength(1);
      expect(await listed(storage, 'h')).toBe('suspended');
      expect(await counts(storage)).toEqual({ suspended: 2 }); // the network and its member
      const r2 = await gnl.runNetwork('n', { runId: 'h', task: 't', caller: ann, approvals: { [r.interrupts[0]!.toolCallId]: true } } as never);
      expect(r2.interrupts).toEqual([]);
      expect(paid).toEqual(['pay']);
      expect(await listed(storage, 'h')).toBe('completed');
      expect(await counts(storage)).toEqual({ completed: 2 });
    });

    it(`gnl.runNetwork ${on}: \`completed\`; \`failed\` for a router failure and for a setup error (an unregistered member)`, async () => {
      const storage = await make();
      if (pre) for (const id of ['g1', 'g2', 'g3']) await opened(storage, id);
      const gnl = createGnl({ journal: storage.runs, agents: { a: { model: createMockModel(async () => finalTextResult('x')) } },
        networks: { n: { router: answers(), agents: ['a'] }, bad: { router: garbles(), agents: ['a'] }, ghost: { router: answers(), agents: ['nope'] } } } as never);
      await gnl.runNetwork('n', { runId: 'g1', task: 'x', caller: ann } as never);
      expect(await listed(storage, 'g1')).toBe('completed');
      await expect(gnl.runNetwork('bad', { runId: 'g2', task: 'x', caller: ann } as never)).rejects.toThrow();
      expect(await listed(storage, 'g2')).toBe('failed');
      const setup = await gnl.runNetwork('ghost', { runId: 'g3', task: 'x', caller: ann } as never).then(() => undefined, (e: unknown) => e as Error);
      expect(setup).toBeInstanceOf(Error);
      expect(await listed(storage, 'g3')).toBe('failed');
      expect(JSON.stringify(await readRunOutcome(storage.runs as never, 'g3'))).toContain(setup!.message.slice(0, 20));
      expect(await counts(storage)).toEqual({ completed: 1, failed: 2 });
      // A replay of the completed run stays `completed` and counts once.
      await gnl.runNetwork('n', { runId: 'g1', task: 'x', caller: ann } as never);
      expect(await listed(storage, 'g1')).toBe('completed');
      expect(await counts(storage)).toEqual({ completed: 1, failed: 2 });
    });
  }
});
