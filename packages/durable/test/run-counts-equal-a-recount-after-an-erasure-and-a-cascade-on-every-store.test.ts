// The organization's run counts (`org_run_counts`, what `countRunsByStatus` answers) equal a recount of its runs' rows
// after a person is erased, after a cancel's cascade, and after a purge, whatever waits on what. A run that waits only
// through its child reads `suspended`; the child's own removal or ending takes that wait off it and moves its status and
// its count. Both paths used to settle the parent again from the status read before that, and the counts kept a run that
// was gone (`running` 1) with a negative one beside it (`suspended` -1).
//
// Two trees of three runs, whose lowest one's tool asks a person. AGENTS, the engine's own delegation: each parent waits
// on a question of its own that stands for its child's. CHILDREN ONLY: the parents have no question (as a network has
// none), so their whole wait is their child's, and leaves with it.
import { describe, it, expect } from 'vitest';
import { tool } from 'ai';
import { z } from 'zod';
import { createGnl, toJournal, cancelAgentRun, eraseSubject, failRunOnStore, runDurable, type Storage } from '../src/index.js';
import { scopeOf } from '../src/store-scope.js';
import type { Store } from '../src/store/port.js';
import { createMockModel, finalTextResult, toolCallResult } from './mock.js';
import { STORES } from './cancel-test-stores.js';
import { everything, runRow } from './flagged-run.js';
import { runCounts } from './store/admission/fixture.js';

const SHAPES = ['agents', 'children only'] as const;
type Shape = (typeof SHAPES)[number];
type Row = { id: string; parent: string; status: string; outcome: string };

async function rig(make: () => Promise<Storage>) {
  const storage = await make();
  const journal = toJournal(storage.runs as never) as never;
  const scope = await scopeOf(journal as object, 'counts-test');
  const store = scope.store as unknown as Store;
  const org = (scope.at as { orgId?: string }).orgId ?? '';
  const calls = (name: string) => createMockModel(async ({ prompt }: any) => (prompt.some((m: any) => m.role === 'tool') ? finalTextResult('done') : toolCallResult(name, 'call_0', name === 'pay' ? { amount: 1 } : { task: 't' })));
  const pay = tool({ description: 'pay', inputSchema: z.object({ amount: z.number() }), execute: async () => 'paid' } as never);
  const gnl = createGnl({ storage, agents: {
    lead: { model: calls('agent_mid'), agents: ['mid'] }, mid: { model: calls('agent_low'), agents: ['low'] }, low: { model: calls('pay'), tools: { pay }, guard: () => ({ action: 'require-approval', reason: 'a person decides' }) },
    plain: { model: createMockModel(async () => finalTextResult('out')) },
  } } as never) as any;
  const rows = async (): Promise<Row[]> => (await everything(journal)).filter((l) => l.startsWith('runs|')).map((l) => {
    const cell = (c: string) => l.slice(5).split(' ¦ ').find((x) => x.startsWith(`${c}=`))!.slice(c.length + 1);
    return { id: cell('run_id'), parent: cell('parent_run_id'), status: cell('status'), outcome: cell('outcome') };
  });
  const childOf = async (id: string) => (await rows()).find((x) => x.parent === id)!;
  /** The counts the store keeps, held to a recount of the rows; none negative. The recount. */
  const exact = async () => {
    const recount: Record<string, number> = {};
    for (const x of await rows()) recount[x.status] = (recount[x.status] ?? 0) + 1;
    const kept = await runCounts(store, org);
    expect(kept).toEqual(recount);
    for (const n of Object.values(kept)) expect(n).toBeGreaterThan(0);
    const listed = await (storage.runs as unknown as { countRunsByStatus(): Promise<Record<string, number>> }).countRunsByStatus();
    expect(Object.fromEntries(Object.entries(listed).filter(([, n]) => n !== 0))).toEqual(recount);
    return recount;
  };
  /** `p` over `mid` over `low`, which waits on a person; all three read suspended. */
  const waiting = async (shape: Shape, p = 'p', who = 'ann') => {
    if (shape === 'agents') {
      await gnl.run('lead', { runId: p, prompt: 'go', resourceId: who });
      const mid = await childOf(p);
      return { mid, low: await childOf(mid.id) };
    }
    const caller = { kind: 'user' as const, id: who };
    const born = (runId: string, parent?: string) => store.admission.admit({ orgId: org, runId, caller, kind: 'agent', entityName: 'b', startedBy: parent ? 'sub_agent' : 'direct', ...(parent ? { parentRunId: parent, requestRootId: p, familyRootId: p } : {}) } as never);
    await born(p); await born(`${p}.mid`, p); await born(`${p}.mid.low`, `${p}.mid`);
    await runDurable({ runId: `${p}.mid.low`, journal, caller, model: calls('pay'), tools: { pay }, guard: () => ({ action: 'require-approval', reason: 'a person decides' }), prompt: 'go' } as never);
    return { mid: { id: `${p}.mid` }, low: { id: `${p}.mid.low` } };
  };
  const fail = async (x: { id: string }) => expect(await failRunOnStore(journal, x.id, (await runRow(journal, x.id))!.attempt_epoch as number, new Error('declined'))).toBe('failed');
  return { storage, journal, store, org, gnl, rows, exact, waiting, fail };
}

describe.each(STORES)('the run counts equal a recount of the rows — %s', (_name, make) => {
  describe.each(SHAPES)('%s', (shape) => {
    it('a person erased, whose run waits through a waiting child: nothing is left counted; another person\'s run is still counted', async () => {
      const r = await rig(make);
      await r.waiting(shape);
      await r.gnl.run('plain', { runId: 'other', prompt: 'p', resourceId: 'bob' });
      expect(await r.exact()).toEqual({ suspended: 3, completed: 1 });
      await eraseSubject(r.storage, 'ann');
      expect(await r.exact()).toEqual({ completed: 1 });
      expect((await r.rows()).map((x) => x.id)).toEqual(['other']);
    });

    it('a person erased, whose waiting run\'s middle run had failed and waits only through its child', async () => {
      const r = await rig(make);
      const { mid } = await r.waiting(shape);
      await r.fail(mid);
      // The middle run ended `failed`: it reads its own ending, whatever waits under it. A run over it that waits through a call of its own still waits.
      expect(await r.exact()).toEqual(shape === 'agents' ? { suspended: 2, failed: 1 } : { running: 1, failed: 1, suspended: 1 });
      await eraseSubject(r.storage, 'ann');
      expect(await r.exact()).toEqual({});
    });

    it('two trees of the person in one erasure, a third of somebody else waiting: only hers leave the counts', async () => {
      const r = await rig(make);
      await r.waiting(shape, 'p1');
      await r.waiting(shape, 'p2');
      await r.waiting(shape, 'q', 'bob');
      expect(await r.exact()).toEqual({ suspended: 9 });
      await eraseSubject(r.storage, 'ann');
      expect(await r.exact()).toEqual({ suspended: 3 });
    });

    it('only the run that waits on the person is erased: its parents are counted as they then read', async () => {
      const r = await rig(make);
      const { mid, low } = await r.waiting(shape);
      await r.fail(mid);
      await r.store.cancel.eraseRuns({ orgId: r.org, runIds: [low.id] });
      // An agent keeps its own question for the child's; a wait that was only the child's is over.
      expect(await r.exact()).toEqual(shape === 'agents' ? { suspended: 1, failed: 1 } : { running: 1, failed: 1 });
    });

    it('a cancel whose cascade meets a failed run that waits through its child: it reads failed again, and is counted so', async () => {
      const r = await rig(make);
      const { mid, low } = await r.waiting(shape);
      await r.fail(mid);
      // The middle run ended `failed`: it reads its own ending, whatever waits under it. A run over it that waits through a call of its own still waits.
      expect(await r.exact()).toEqual(shape === 'agents' ? { suspended: 2, failed: 1 } : { running: 1, failed: 1, suspended: 1 });
      expect(await cancelAgentRun(r.journal, 'p', { reason: 'stop' })).toEqual({ canceled: true });
      expect(await r.exact()).toEqual({ canceled: 2, failed: 1 });
      const by = Object.fromEntries((await r.rows()).map((x) => [x.id, x.status]));
      expect(by).toEqual({ p: 'canceled', [mid.id]: 'failed', [low.id]: 'canceled' });
    });

    it('a cancel over a tree that waits: all canceled, and counted once; canceled again, no count moves', async () => {
      const r = await rig(make);
      await r.waiting(shape);
      await cancelAgentRun(r.journal, 'p', { reason: 'stop' });
      expect(await r.exact()).toEqual({ canceled: 3 });
      await cancelAgentRun(r.journal, 'p', { reason: 'again' });
      expect(await r.exact()).toEqual({ canceled: 3 });
    });

    it.each(['a waiting tree', 'a tree whose middle run failed'])('a purge of %s leaves no count', async (what) => {
      const r = await rig(make);
      const { mid } = await r.waiting(shape);
      if (what !== 'a waiting tree') await r.fail(mid);
      expect((await r.store.cancel.purgeRun({ orgId: r.org, runId: 'p', allowUnfinished: true } as never)).deleted).toHaveLength(3);
      expect(await r.exact()).toEqual({});
    });
  });
});
