// A PARENT READS `suspended` WHILE A CHILD DOWN ITS CHAIN IS SUSPENDED (CHANGELOG 0.19, "A parent reads `suspended`
// while a child down its chain is suspended (waiting for a person or for its time)": a network whose member, an agent
// whose sub-agent [...] reads `suspended` [...], at any depth, reads `suspended`, and leaves it when the child leaves
// it: answered, canceled, timed out, erased or swept, or the child ends [...] the run lists and their status filters,
// the per-organization counters [...] and the retention sweep (a parent kept like a suspended run; its preview models
// the drop when it deletes a waiting child) all read it.") and the upgrade ("A carried parent whose carried delegated
// child waits reads `suspended`, whichever of the two is carried first").
// Every child here is a REAL run the engine opens (a registered agent as a network member or a sub-agent), waiting on a
// person's confirmation; nothing fakes a member. In memory, SQLite, and every real server configured.
import { describe, it, expect, afterAll } from 'vitest';
import { z } from 'zod';
import { InMemoryStorage, createGnl, gnlTool, user, type Storage } from '../src/index.js';
import { SqliteStorage } from '../src/sqlite-storage.js';
import { PostgresStorage } from '../src/postgres-storage.js';
import { cancelAgentRun } from '../src/cancel.js';
import { previewSweepRuns, sweepRuns } from '../src/retention.js';
import { createMockModel, toolCallResult, finalTextResult } from './mock.js';
import { mysqlStores, mongoStores, freshPostgresDatabase } from './real-backends.js';
import { scopeOf } from '../src/store-scope.js';
import { setAgo } from './store/queue/fixture.js';
import { legacy018 } from './legacy-018.js';
import { DatabaseSync, served018 } from './store/upgrade/fixture.js';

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

const ann = user('ann');
const HOUR = 3_600_000;

/** Every run the store lists, by id: its status and its parent. */
async function listed(storage: Storage): Promise<Record<string, { status: string; parent?: string }>> {
  const out: Record<string, { status: string; parent?: string }> = {};
  let cursor: string | undefined;
  do {
    const p = await storage.runs.listRuns({ limit: 50, ...(cursor ? { cursor } : {}) } as never);
    for (const r of p.items as Array<{ runId: string; status: string; parentRunId?: string }>) out[r.runId] = { status: r.status, ...(r.parentRunId ? { parent: r.parentRunId } : {}) };
    cursor = p.nextCursor;
  } while (cursor);
  return out;
}
const statusOf = async (storage: Storage, runId: string) => (await listed(storage))[runId]?.status;
/** The ids the store lists under one status (the status filter). */
async function filtered(storage: Storage, status: string): Promise<string[]> {
  const p = await storage.runs.listRuns({ status, limit: 100 } as never);
  return (p.items as Array<{ runId: string }>).map((r) => r.runId).sort();
}
async function counts(storage: Storage): Promise<Record<string, number>> {
  const c = await (storage.runs as unknown as { countRunsByStatus(): Promise<Record<string, number>> }).countRunsByStatus();
  for (const [k, n] of Object.entries(c)) expect(n, `count of ${k}`).toBeGreaterThanOrEqual(0);
  return Object.fromEntries(Object.entries(c).filter(([, n]) => n !== 0));
}
/** The children the store lists under `parent`. */
async function childrenOf(storage: Storage, parent: string): Promise<string[]> {
  return Object.entries(await listed(storage)).filter(([, r]) => r.parent === parent).map(([id]) => id).sort();
}

/** A tool that waits on a person's confirmation before it runs; `done` counts its runs. */
function confirmTool(done: string[], name: string) {
  return gnlTool({ description: name, inputSchema: z.object({}).passthrough(), execute: async () => { done.push(name); return { ok: true }; } }, { sideEffect: true, confirm: true } as never);
}
/** A member/sub-agent's model: calls its one tool, then answers. */
const worker = (tool: string) => createMockModel(async ({ prompt }: any) => (prompt.some((m: any) => m.role === 'tool') ? finalTextResult(`${tool}: done`) : toolCallResult(tool, 'call_0', {})));
/** A sub-agent that hands its task to its own sub-agent `to`, then answers. */
const delegator = (to: string) => createMockModel(async ({ prompt }: any) => (prompt.some((m: any) => m.role === 'tool') ? finalTextResult('handed') : toolCallResult(`agent_${to}`, 'call_0', { task: 't' })));
/** A router that routes to `agent` once, then answers. */
function router(agent: string) {
  let routed = false;
  return createMockModel(async () => {
    const r =routed ? { action: 'final', answer: 'done' } : { action: 'route', agent, task: 't' };
    routed = true;
    return finalTextResult(JSON.stringify(r));
  });
}
/** A parent agent's model: one step that calls each of `agents` (in parallel), then answers. */
const parentModel = (agents: string[]) => createMockModel(async ({ prompt }: any) => {
  if (prompt.some((m: any) => m.role === 'tool')) return finalTextResult('all done');
  return {
    content: agents.map((a, i) => ({ type: 'tool-call', toolCallId: `p-${i}`, toolName: `agent_${a}`, input: JSON.stringify({ task: 't' }) })),
    finishReason: 'tool-calls', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 }, warnings: [],
  } as never;
});
const approve = (interrupts: Array<{ toolCallId: string }>) => Object.fromEntries(interrupts.map((i) => [i.toolCallId, true]));

describe.each(STORES)('a parent reads `suspended` while a child down its chain waits — %s', (_name, make) => {
  it('a network whose member waits on a person reads `suspended` (list, filter, counters); answered, both complete', async () => {
    const storage = await make();
    const done: string[] = [];
    const gnl = createGnl({ storage, agents: { a: { model: worker('pay'), tools: { pay: confirmTool(done, 'pay') } } }, networks: { n: { router: router('a'), agents: ['a'] } } } as never);
    const r1 = await gnl.runNetwork('n', { runId: 'nw', task: 'x', caller: ann } as never);
    expect(r1.interrupts).toHaveLength(1);
    const [member] = await childrenOf(storage, 'nw');
    expect(member).toBeDefined();
    expect(await listed(storage)).toEqual({ nw: { status: 'suspended' }, [member!]: { status: 'suspended', parent: 'nw' } });
    expect(await filtered(storage, 'suspended')).toEqual([member!, 'nw'].sort());
    expect(await filtered(storage, 'running')).toEqual([]);
    expect(await counts(storage)).toEqual({ suspended: 2 });

    const r2 = await gnl.runNetwork('n', { runId: 'nw', task: 'x', caller: ann, approvals: approve(r1.interrupts as never) } as never);
    expect(r2.interrupts).toEqual([]);
    expect(done).toEqual(['pay']);
    expect(await listed(storage)).toEqual({ nw: { status: 'completed' }, [member!]: { status: 'completed', parent: 'nw' } });
    expect(await filtered(storage, 'suspended')).toEqual([]);
    expect(await counts(storage)).toEqual({ completed: 2 });
  });

  it('an agent whose sub-agent waits on a person reads `suspended`; answered, both complete', async () => {
    const storage = await make();
    const done: string[] = [];
    const gnl = createGnl({ storage, agents: { parent: { model: parentModel(['a']), agents: ['a'] }, a: { model: worker('pay'), tools: { pay: confirmTool(done, 'pay') } } } } as never);
    const r1 = await gnl.run('parent', { runId: 'p1', prompt: 'go', caller: ann } as never);
    expect(r1.interrupts).toHaveLength(1);
    const [sub] = await childrenOf(storage, 'p1');
    expect(sub).toBeDefined();
    expect(await listed(storage)).toEqual({ p1: { status: 'suspended' }, [sub!]: { status: 'suspended', parent: 'p1' } });
    expect(await counts(storage)).toEqual({ suspended: 2 });

    const r2 = await gnl.run('parent', { runId: 'p1', prompt: 'go', caller: ann, approvals: approve(r1.interrupts as never) } as never);
    expect(r2.interrupts ?? []).toEqual([]);
    expect(done).toEqual(['pay']);
    expect(await listed(storage)).toEqual({ p1: { status: 'completed' }, [sub!]: { status: 'completed', parent: 'p1' } });
    expect(await counts(storage)).toEqual({ completed: 2 });
  });

  it('two sub-agents wait: one answered, the parent still reads `suspended`; the second answered, it completes', async () => {
    const storage = await make();
    const done: string[] = [];
    const gnl = createGnl({ storage, agents: {
      parent: { model: parentModel(['a', 'b']), agents: ['a', 'b'] },
      a: { model: worker('payA'), tools: { payA: confirmTool(done, 'payA') } },
      b: { model: worker('payB'), tools: { payB: confirmTool(done, 'payB') } },
    } } as never);
    const r1 = await gnl.run('parent', { runId: 'p2', prompt: 'go', caller: ann } as never);
    const ints = r1.interrupts as Array<{ toolCallId: string; toolName: string }>;
    expect(ints.map((i) => i.toolName).sort()).toEqual(['payA', 'payB']);
    const kids = await childrenOf(storage, 'p2');
    expect(kids).toHaveLength(2);
    expect(await counts(storage)).toEqual({ suspended: 3 });

    const first = ints.find((i) => i.toolName === 'payA')!;
    const r2 = await gnl.run('parent', { runId: 'p2', prompt: 'go', caller: ann, approvals: approve([first]) } as never);
    expect((r2.interrupts as Array<{ toolName: string }>).map((i) => i.toolName)).toEqual(['payB']);
    expect(done).toEqual(['payA']);
    const now = await listed(storage);
    expect(now.p2!.status).toBe('suspended');
    expect(kids.map((k) => now[k]!.status).sort()).toEqual(['completed', 'suspended']);
    expect(await counts(storage)).toEqual({ suspended: 2, completed: 1 });

    const r3 = await gnl.run('parent', { runId: 'p2', prompt: 'go', caller: ann, approvals: approve(r2.interrupts as never) } as never);
    expect(r3.interrupts ?? []).toEqual([]);
    expect(done.sort()).toEqual(['payA', 'payB']);
    expect(await statusOf(storage, 'p2')).toBe('completed');
    expect(await counts(storage)).toEqual({ completed: 3 });
  });

  it('a member canceled while it waits: the network leaves `suspended`', async () => {
    const storage = await make();
    const done: string[] = [];
    const gnl = createGnl({ storage, agents: { a: { model: worker('pay'), tools: { pay: confirmTool(done, 'pay') } } }, networks: { n: { router: router('a'), agents: ['a'] } } } as never);
    await gnl.runNetwork('n', { runId: 'nk', task: 'x', caller: ann } as never);
    const [member] = await childrenOf(storage, 'nk');
    expect(await statusOf(storage, 'nk')).toBe('suspended');
    await cancelAgentRun(storage.runs as never, member!);
    const now = await listed(storage);
    expect(now[member!]!.status).toBe('canceled');
    expect(now.nk!.status).toBe('running');
    expect(await filtered(storage, 'suspended')).toEqual([]);
    expect(await counts(storage)).toEqual({ canceled: 1, running: 1 });
    expect(done).toEqual([]);
  });

  it('depth 2 (network → agent → sub-agent): every level reads `suspended`; answered, every level completes', async () => {
    const storage = await make();
    const done: string[] = [];
    const gnl = createGnl({ storage, agents: {
      a: { model: delegator('b'), agents: ['b'] },
      b: { model: worker('pay'), tools: { pay: confirmTool(done, 'pay') } },
    }, networks: { n: { router: router('a'), agents: ['a'] } } } as never);
    const r1 = await gnl.runNetwork('n', { runId: 'n2', task: 'x', caller: ann } as never);
    expect(r1.interrupts).toHaveLength(1);
    const [mid] = await childrenOf(storage, 'n2');
    const [leaf] = await childrenOf(storage, mid!);
    expect(leaf).toBeDefined();
    expect(await listed(storage)).toEqual({
      n2: { status: 'suspended' }, [mid!]: { status: 'suspended', parent: 'n2' }, [leaf!]: { status: 'suspended', parent: mid! },
    });
    expect(await counts(storage)).toEqual({ suspended: 3 });

    const r2 = await gnl.runNetwork('n', { runId: 'n2', task: 'x', caller: ann, approvals: approve(r1.interrupts as never) } as never);
    expect(r2.interrupts).toEqual([]);
    expect(done).toEqual(['pay']);
    expect(await listed(storage)).toEqual({
      n2: { status: 'completed' }, [mid!]: { status: 'completed', parent: 'n2' }, [leaf!]: { status: 'completed', parent: mid! },
    });
    expect(await counts(storage)).toEqual({ completed: 3 });
  });

  for (const depth of [1, 2] as const) {
    it(`the sweep's preview equals the sweep when it deletes a waiting child (depth ${depth})`, async () => {
      const storage = await make();
      const done: string[] = [];
      const agents = depth === 1
        ? { a: { model: worker('pay'), tools: { pay: confirmTool(done, 'pay') } } }
        : { a: { model: delegator('b'), agents: ['b'] }, b: { model: worker('pay'), tools: { pay: confirmTool(done, 'pay') } } };
      const start = (runId: string) => createGnl({ storage, agents, networks: { n: { router: router('a'), agents: ['a'] } } } as never).runNetwork('n', { runId, task: 'x', caller: ann } as never);
      await start('ns');
      const chain = Object.keys(await listed(storage));
      const store = (await scopeOf(storage.runs, 'this test')).store;
      for (const id of chain) await setAgo(store as never, 'runs', { org_id: '', run_id: id }, 'last_activity_at', 2 * HOUR);
      await start('young');
      const before = await listed(storage);
      expect(Object.values(before).map((r) => r.status)).toEqual(Array(2 * (depth + 1)).fill('suspended'));
      // `ns` and its chain past the suspended TTL, inside the plain horizon: only the waiting picks hold. `young` past neither.
      const opts = { olderThanMs: 1_000 * HOUR, suspendedTtlMs: HOUR };
      const preview = await previewSweepRuns(storage.runs as never, opts);
      const swept = await sweepRuns(storage.runs as never, opts);
      expect(preview.wouldPurge.map((r) => r.runId)).toEqual(swept.purged);
      // Every run of the waiting chain is past its TTL: the network and its chain are deleted together, children first.
      expect([...swept.purged].sort()).toEqual([...chain].sort());
      expect(swept.purged[depth]).toBe('ns');
      // What the sweep left reads as it should: the young network and its chain still wait.
      const after = await listed(storage);
      for (const id of swept.purged) expect(after[id], id).toBeUndefined();
      expect(Object.keys(after)).toHaveLength(depth + 1);
      for (const [id, r] of Object.entries(after)) {
        expect(r.status, id).toBe('suspended');
      }
      const c = await counts(storage);
      expect(Object.values(c).reduce((a, b) => a + b, 0)).toBe(Object.keys(after).length);
    });
  }
});

// THE UPGRADE: a 0.18 network whose member waits on a person, written by the published 0.18 packages, carried by today's
// upgrade. The legacy runs are carried in their `gnl_runs` key order, so `aa` (before `net:aa:0`) carries the parent first
// and `nw` (after `net:nw:0`) the child first. SQLite; the other engines run the upgrade on the servers.
describe('the upgrade: a carried parent whose carried member waits reads `suspended`', () => {
  for (const [runId, order] of [['aa', 'the parent first'], ['nw', 'the child first']] as const) {
    it(`${order} (${runId}); its member canceled, it leaves \`suspended\``, async () => {
      let interrupts: Array<{ toolCallId: string }> = [];
      const w = await served018(async (_j, storage) => {
        const old = await legacy018();
        const pay = old.durable.gnlTool({ description: 'pay', inputSchema: z.object({}).passthrough(), execute: async () => ({ ok: true }) }, { sideEffect: true, confirm: true });
        const gnl = old.durable.createGnl({ storage, agents: { a: { model: worker('pay'), tools: { pay } } }, networks: { n: { router: router('a'), agents: ['a'] } } });
        const r = await gnl.runNetwork('n', { runId, task: 'x', caller: old.durable.user('ann') });
        interrupts = r.interrupts;
      });
      ends.push(() => w.close());
      expect(interrupts).toHaveLength(1);
      const member = `net:${runId}:0`;
      const order0 = [runId, member].sort();
      expect(order0[0]).toBe(order === 'the parent first' ? runId : member);
      expect(await listed(w.storage)).toEqual({ [runId]: { status: 'suspended' }, [member]: { status: 'suspended', parent: runId } });
      expect(await counts(w.storage)).toEqual({ suspended: 2 });
      // The parent's count is its child's (`waiting_children`), not a wait of its own.
      const path = (w.storage as unknown as { dbPath: string }).dbPath;
      expect(typeof path).toBe('string');
      const db = new DatabaseSync(path);
      try {
        expect(db.prepare(`SELECT run_id, suspended_count, waiting_children FROM gnl_runs WHERE run_id IN (?, ?) ORDER BY run_id`).all(runId, member))
          .toEqual([{ run_id: runId, suspended_count: 1, waiting_children: 1 }, { run_id: member, suspended_count: 1, waiting_children: 0 }].sort((a, b) => (a.run_id < b.run_id ? -1 : 1)));
      } finally { db.close(); }
      // It leaves `suspended` when its member does: the member canceled through today's API.
      await cancelAgentRun(w.storage.runs as never, member);
      // The status it falls back to is the carried record's own (0.18 wrote a network no outcome; the upgrade's rule for
      // that, not this promise), so only its leaving `suspended` is asserted here.
      const after = await listed(w.storage);
      expect(after[member]).toEqual({ status: 'canceled', parent: runId });
      expect(after[runId]!.status).not.toBe('suspended');
      expect(await filtered(w.storage, 'suspended')).toEqual([]);
      const c = await counts(w.storage);
      expect(c.suspended ?? 0).toBe(0);
      expect(c).toEqual({ canceled: 1, [after[runId]!.status]: 1 });
    });
  }
});
