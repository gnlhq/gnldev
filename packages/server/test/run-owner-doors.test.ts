// A refusal to an end user on a run route is 404 `run_not_found` — the answer an absent run gets
// (no-existence-oracle.test.ts); staff keep the 403 for a run that exists.
// The server's run gates read the engine's ONE answer (`runOwnerOf` + `decideRunAccess`) for every
// run kind (ADR-0002 point 3, R7/R8/R9). Each case below was a way to act on a run that exists and is
// not the caller's: an ownerless network or batch run adopted through the agent door, a shorter-prefix
// run hiding the owner's workflow, a fork that crashed before its owner record, a legacy run with rows
// but no record.
import { describe, it, expect, vi } from 'vitest';
import { InMemoryStorage, BasicMemory, createGnl, createBatch, forkRun, toJournal, STAFF, runOwnerOf } from '@gnldev/durable';
import { scopeOf } from '../../durable/src/store-scope.js';
import { engineOf } from '../../durable/src/store/port.js';
import { workflow, step, waitForResume } from '@gnldev/workflow';
import { createRestApi } from '../src/index.js';
import { served018 } from '../../durable/test/store/upgrade/fixture.js';
import { legacy018 } from '../../durable/test/legacy-018.js';

// ONE copy of durable: the store reads this file asks, the 0.18 world it upgrades and the code under test that writes them
// share one store link, so `@gnldev/durable` is the source copy for the whole module graph of this file.
vi.mock('@gnldev/durable', async () => await import('../../durable/src/index.js'));
vi.mock('@gnldev/durable/contract', async () => await import('../../durable/src/contract.js'));

/** Who a run is owned by, from the store's run row: `user:<id>`, `staff` or `unknown`; `missing` when it has no row. */
async function ownerOf(journal: object, runId: string): Promise<string> {
  const o = await runOwnerOf(journal as never, runId);
  if (o.state !== 'owned') return o.state;
  return o.owner.kind === 'user' ? `user:${o.owner.id}` : o.owner.kind;
}
/** A workflow run's stored status column (`undefined`: no row, or not a workflow). */
async function wfStatusOf(journal: object, runId: string): Promise<string | undefined> {
  const s = await scopeOf(journal, 'run-owner-doors');
  const e: any = engineOf(s.store);
  const rows: Array<{ wf_status: string | null }> = (await e.query(`SELECT wf_status FROM ${e.dialect.table('runs')} WHERE org_id = $1 AND run_id = $2`, [s.at.orgId ?? '', runId])).rows;
  return rows[0]?.wf_status ?? undefined;
}

const route = (agent: string, task: string) => JSON.stringify({ action: 'route', agent, task });
const final = (answer: string) => JSON.stringify({ action: 'final', answer });
const textModel = (fn: () => string) => ({
  specificationVersion: 'v4' as const, provider: 'm', modelId: 'm', supportedUrls: {},
  doGenerate: async () => ({
    content: [{ type: 'text' as const, text: fn() }],
    finishReason: { unified: 'stop' as const, raw: 'stop' },
    usage: { inputTokens: { total: 1 }, outputTokens: { total: 1 } },
    warnings: [],
  }),
});
const PRINCIPALS: Record<string, unknown> = {
  ayse: { kind: 'subject', id: 'u-ayse', roles: ['admin'] },
  mallory: { kind: 'subject', id: 'u-mallory', roles: ['admin'] },
  ops: { kind: 'operator', id: 'ops', roles: ['admin'] },
};
const auth = {
  authenticate: (req: Request) => PRINCIPALS[req.headers.get('authorization')?.replace('Bearer ', '') ?? ''] ?? null,
  authorize: () => ({ allow: true }),
};

function setup(agentText = 'ok', existing?: InMemoryStorage) {
  const storage = existing ?? new InMemoryStorage();
  let i = 0;
  const router = textModel(() => [route('expert', 'STAFF-TASK'), final('STAFF-ANSWER')][Math.min(i++, 1)]!);
  const config = {
    storage, memory: new BasicMemory(storage.runs),
    agents: { a: { model: textModel(() => agentText) }, expert: { description: 'x', model: textModel(() => 'STAFF-SECRET') } },
    networks: { support: { router, agents: ['expert'] } },
    workflows: {
      w: workflow<unknown>().then(step('s', async () => 'x')).then(waitForResume<{ ok: boolean }>('ok')),
      done: workflow<unknown>().then(step('s', async () => 'finished')),
    },
  } as any;
  const api = createRestApi(config, { auth: auth as never, protectionsBanner: false });
  const call = async (who: string, path: string, body?: unknown, method = body === undefined ? 'GET' : 'POST') => {
    const r = await api(new Request(`http://x${path}`, { method, headers: { authorization: `Bearer ${who}`, 'content-type': 'application/json' }, ...(method === 'POST' ? { body: JSON.stringify(body ?? {}) } : {}) }));
    return { status: r.status, body: await r.text() };
  };
  return { config, call, journal: storage.runs as any, storage };
}

describe('R7: an ownerless run of any kind is not adopted by an end user', () => {
  it('network run (staff): the agent door refuses, the owner record stays ownerless, the run reads as missing', async () => {
    const { config, call, journal } = setup();
    await createGnl(config).runNetwork('support', { runId: 'net-1', task: 'STAFF-TASK', caller: STAFF } as never);
    const res = await call('ayse', '/agents/a/run', { runId: 'net-1', prompt: 'hi' });
    expect(res.status).toBe(404);
    expect(await ownerOf(journal, 'net-1'), 'the run exists and stays staff\'s').toBe('staff');
    expect((await call('ayse', '/runs/net-1')).status).toBe(404);
  });

  it('network run started with no caller (unknown): the same', async () => {
    const { config, call, journal } = setup();
    await createGnl(config).runNetwork('support', { runId: 'net-2', task: 'STAFF-TASK' } as never);
    expect((await call('ayse', '/agents/a/run', { runId: 'net-2', prompt: 'hi' })).status).toBe(404);
    expect(await ownerOf(journal, 'net-2'), 'the run exists and stays nobody\'s').toBe('unknown');
  });

  it('batch item (no owner given): the agent door refuses it', async () => {
    const { call, journal } = setup();
    const tool = { description: 'pay', sideEffect: true, execute: async () => ({ paid: 'STAFF-PAID' }) };
    const batch = createBatch(journal, { tool, toolName: 'pay', itemKey: (i: any) => i.ref } as never);
    const items = [{ ref: 'k1' }];
    const p = await batch.preflight('b1', items as never);
    await batch.run('b1', items as never, { planToken: (p as any).token });
    expect((await call('ayse', '/agents/a/run', { runId: 'batch:b1:k1', prompt: 'hi' })).status).toBe(404);
    expect((await ownerOf(journal, 'batch:b1:k1')).startsWith('user:'), 'the run exists and no user adopted it').toBe(false);
    expect(await ownerOf(journal, 'batch:b1:k1')).not.toBe('missing');
  });
});

describe('R9: a stranger naming a shorter-prefix run cannot hide or change the owner\'s run', () => {
  for (const door of ['/agents/a/run', '/workflows/done/run'] as const) {
    it(`blocker through ${door}`, async () => {
      const { call, journal } = setup();
      expect((await call('ayse', '/workflows/done/run', { runId: 'team:1', input: {} })).status).toBe(200);
      const block = await call('mallory', door, door.startsWith('/agents') ? { runId: 'team', prompt: 'hi' } : { runId: 'team', input: {} });
      // 'team' and 'team:1' are two different runs: a stranger's 'team' is its own run, and the owner's 'team:1' is neither hidden nor changed.
      expect(block.status).toBe(200);
      expect((await call('ayse', '/workflows/runs')).body).toContain('team:1');
      await call('ayse', '/workflows/runs/team:1/cancel', {});
      expect(await wfStatusOf(journal, 'team:1')).toBe('completed');
    });
  }
});

describe('forkRun interrupted before its copy ends (the fork crash takeover)', () => {
  for (const starter of ['ayse', 'ops'] as const) {
    it(`source started by ${starter}: another user cannot take the half-written fork, nor read it`, async () => {
      const { call, storage } = setup('SECRET-OF-AYSE');
      expect((await call(starter, '/agents/a/run', { runId: 'src', prompt: 'hi' })).status).toBe(200);
      const j = toJournal(storage.runs) as any;
      await forkRun(j, 'src', 1, 'fk');
      // The state a kill during the copy leaves (lineage/crash.test.ts): the fork's BIRTH RECORD, held by the source's owner, and
      // none of the copied rows. The rows the copy wrote are taken away from the finished fork.
      const e: any = engineOf((await scopeOf(j, 'run-owner-doors')).store);
      const runsTable = String(e.dialect.table('runs')).replace(/"/g, '');
      const tables = ((await e.query(`SELECT DISTINCT m.name AS tab FROM sqlite_master m JOIN pragma_table_info(m.name) c WHERE m.type = 'table' AND c.name = 'run_id' AND c.name <> 'org_id'`, [])).rows as Array<{ tab: string }>)
        .filter((t) => t.tab !== runsTable);
      let removed = 0;
      for (const { tab } of tables) removed += Number((await e.query(`DELETE FROM "${tab}" WHERE org_id = $1 AND run_id = $2`, ['', 'fk'])).rowCount ?? 0);
      expect(removed, 'the finished fork had copied rows to take away').toBeGreaterThan(0);
      expect(await ownerOf(j, 'fk'), 'the half-written fork is held by the source\'s owner').toBe(starter === 'ayse' ? 'user:u-ayse' : 'staff');
      const takeover = await call('mallory', '/agents/a/run', { runId: 'fk', prompt: 'mine now' });
      expect(takeover.status).toBe(404);
      expect(await ownerOf(j, 'fk'), 'the takeover did not change the owner').toBe(starter === 'ayse' ? 'user:u-ayse' : 'staff');
      const read = await call('mallory', '/runs/fk');
      expect(read.status).toBe(404);
      expect(read.body).not.toContain('SECRET');
    });
  }
});

describe('D2: a legacy run (record missing, rows present) through REST', () => {
  it('an end user cannot start it, resume it, cancel it or read it; staff still can', async () => {
    // A 0.18 run whose `:input` record is gone but whose rows are there: today's store cannot write that, so the published
    // 0.18.0 writes it and the store is upgraded and served (the upgrade files it as staff's, `owner_recorded` false).
    const old = await legacy018();
    const m018 = { specificationVersion: 'v4', provider: 'm', modelId: 'm', supportedUrls: {}, doGenerate: async () => ({ content: [{ type: 'text', text: 'STAFF-SECRET' }], finishReason: { unified: 'stop', raw: 'stop' }, usage: { inputTokens: { total: 1 }, outputTokens: { total: 1 } }, warnings: [] }) };
    const w = await served018(async (j) => {
      await old.durable.runDurable({ runId: 'legacy', journal: j, model: m018, prompt: 'x', caller: old.durable.staff() });
      await j.deletePrefix('legacy:input');
    });
    try {
      const { call } = setup('STAFF-SECRET', w.storage as never);
      const before = await runOwnerOf(w.journal, 'legacy');
      expect(before.state === 'owned' && before.owner.kind === 'staff' && !before.recorded, 'the upgraded run is there, staff\'s, with no owner record').toBe(true);
      const start = await call('mallory', '/agents/a/run', { runId: 'legacy', prompt: 'x' });
      expect(start.status).toBe(404);
      expect(start.body).not.toContain('STAFF-SECRET');
      expect((await call('mallory', '/agents/a/resume', { runId: 'legacy' })).status).toBe(404);
      expect((await call('mallory', '/runs/legacy/cancel', {})).status).toBe(404);
      expect((await call('mallory', '/runs/legacy')).status).toBe(404);
      expect(await ownerOf(w.journal, 'legacy'), 'no user adopted it').toBe('staff');
      expect((await call('ops', '/runs/legacy')).status).toBe(200);
    } finally { await w.close(); }
  });
});
