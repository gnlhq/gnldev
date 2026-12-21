// Decision K-2, the two remaining edges of "the run's record is the truth":
//   K2-4 the agent's step bound (`maxSteps`) is recorded with the run: a resume that is handed no stop condition
//        (the embedded `resumeRun`) holds to it instead of the engine's default of 12 steps — measured before the
//        fix: 12 side effects on an agent of 8.
//   K2-1 a run whose record says it was born with limits that cannot be read is refused with a typed error, and
//        nothing of it runs; it is never continued unbounded. On the store a run's limits are typed columns, so such a
//        run can only come from a 0.18 store: the upgrade marks it (`limits_source = 'legacy_unreadable'`) and every
//        entry refuses it (ruling of 4 Dec 2026, PL135 batch a). One cell per engine (the MongoDB leg runs `-t mongodb`).
import { describe, it, expect } from 'vitest';
import { z } from 'zod';
import { tool } from 'ai';
import { createGnl, gnlTool, resumeRun, RunLimitsUnreadableError, InMemoryStorage, STAFF } from '../src/index.js';
import { withOrg } from '../src/organization.js';
import { SqliteStorage } from '../src/sqlite-storage.js';
import { legacy018 } from './legacy-018.js';
import { toJournal } from '../src/storage.js';
import { openStore, type OpenStoreOptions } from '../src/store/open.js';
import { journalBridge, orgView } from '../src/store/views.js';
import { protectionsOfRecord } from '../src/recorded-protections.js';
import { resolveProtections } from '../src/run.js';
import { DatabaseSync } from './store/upgrade/fixture.js';
import { upgradeFrom018 } from '../src/store/upgrade/upgrade.js';
import { LEGS, legIt, TEST_KEY, type Leg } from './store/harness.js';
import { scopeOf } from '../src/store-scope.js';

const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 1, text: 1, reasoning: undefined } };
/** A model that asks for a distinct side effect at every step, for ever. */
const model: any = {
  specificationVersion: 'v4', provider: 'mock', modelId: 'm', supportedUrls: {},
  doGenerate: async ({ prompt }: any) => {
    const done = (prompt ?? []).filter((m: any) => m?.role === 'tool').length;
    return { content: [{ type: 'tool-call', toolCallId: `k${done}`, toolName: 'charge', input: JSON.stringify({ item: `i${done}` }) }], finishReason: { unified: 'tool-calls', raw: 'tool-calls' }, usage, warnings: [] };
  },
};
const setup = (maxSteps: number) => {
  let charged = 0;
  const charge = gnlTool(tool({ description: 'charge', inputSchema: z.object({ item: z.string() }), execute: async ({ item }: { item: string }) => { charged++; return { item }; } }),
    { sideEffect: true, confirm: (a: { item: string }) => a.item === 'i0', recover: async () => ({ done: false as const }) } as any);
  const storage = new InMemoryStorage();
  const gnl = createGnl({ storage, agents: { a: { model, tools: { charge }, maxSteps } } } as never);
  return { storage, gnl, charge, charged: () => charged };
};

describe('K2-4 the step bound of the agent holds across an explicit resume', () => {
  it('an agent of 3 steps, born waiting for an approval, resumed with resumeRun and no stop condition: at most 3 side effects', async () => {
    const t = setup(3);
    const born: any = await t.gnl.run('a', { runId: 'sb1', prompt: 'go', resourceId: 'u1' } as any);
    expect(born.interrupts.length).toBe(1);
    expect(t.charged(), 'nothing ran before the approval').toBe(0);
    await resumeRun('sb1', { journal: t.storage.runs as any, model, tools: { charge: t.charge } as any, approvals: { [born.interrupts[0].toolCallId]: true }, resourceId: 'u1' } as any).catch(() => undefined);
    expect(t.charged(), 'side effects after the resume (the engine default would allow 12)').toBeLessThanOrEqual(3);
    // PL135: the run record's `maxSteps` is the run's `max_steps` limit column now (the store's reader holds the fact).
    const s = await scopeOf(t.storage.runs as any, 'a-recorded-step-bound');
    expect((await s.store.admission.readRunLimits({ ...s.at, runId: 'sb1' }))?.maxSteps, 'the bound is in the run record').toBe(3);
  });
});

/**
 * A 0.18 store on the leg's engine, written by the PUBLISHED 0.18.0 classes of that engine and its journal (`legacy-018.ts`: today's
 * classes make only the new store): a run whose recorded limits cannot be read (`limits` not an object; a numeric limit that is no
 * number, in an organization) and a run whose limits can (`{ maxToolCalls: 2 }`).
 */
async function write018(o: OpenStoreOptions): Promise<void> {
  const old = await legacy018();
  let s: any;
  switch (o.kind) {
    case 'sqlite': s = new old.SqliteStorage(o.path); break;
    case 'postgres': s = new (await old.load('durable', 'postgres-storage.js')).PostgresStorage({ connectionString: o.connectionString }); break;
    case 'mysql':
    case 'mariadb': s = new (await old.load('durable', 'mysql-storage.js')).MysqlStorage({ connectionString: o.connectionString }); break;
    case 'mongodb': s = new (await old.load('durable', 'mongo-storage.js')).MongoStorage({ connectionString: o.connectionString, ...(o.database ? { database: o.database } : {}) }); break;
  }
  try {
    await s.init?.();
    const j = old.toJournal(s.runs) as { put(k: string, v: unknown): Promise<void> };
    const stamp = old.durable.stampFormat as (v: unknown) => unknown;
    await j.put(`ul1:input`, stamp({ prompt: 'go', limits: 'not an object' }));
    await (old.withOrg(j, 'acme') as typeof j).put(`ul3:input`, stamp({ prompt: 'go', limits: { maxToolCalls: 'two' } }));
    await j.put(`ok1:input`, stamp({ prompt: 'go', limits: { maxToolCalls: 2 } }));
  } finally {
    await s.close?.();
  }
}

describe('K2-1 recorded limits that cannot be read: a 0.18 store, upgraded, refuses the run', () => {
  for (const leg of LEGS.filter((l) => !l.memory)) {
    legIt(leg, 'the upgrade marks the run (no limit carried); every reader of its limits refuses it with RunLimitsUnreadableError, an override too; a readable run keeps its limits', async () => {
      const leg0 = { ...(await leg.fresh()).options, hmacKey: TEST_KEY, warn: () => undefined } as OpenStoreOptions;
      // The 0.18 world is written by the published 0.18.0 into the leg's own database (a storage class keeps its store in
      // its database: no side file), then upgraded there; on SQLite the RUNTIME's own entry is driven over it below.
      const o = leg0;
      await write018(o);
      const report = await upgradeFrom018({ store: o });
      const runs = report.steps.find((x) => x.step === 'legacy-runs')!.detail as { limitsUnreadable: string[] };
      expect([...runs.limitsUnreadable].sort()).toEqual(['org:acme:ul3', 'ul1']);
      const s = await openStore(o);
      try {
        // No limit value carried; the run is marked so that no entry runs it on defaults.
        expect(await s.admission.readRunLimits({ orgId: '', runId: 'ul1' })).toEqual({ limitsSource: 'legacy_unreadable' });
        expect(await s.admission.readRunLimits({ orgId: 'acme', runId: 'ul3' })).toEqual({ limitsSource: 'legacy_unreadable' });
        const root = journalBridge(s);
        for (const [view, runId] of [[root, 'ul1'], [orgView(root, 'acme'), 'ul3']] as const) {
          // The owner record every door reads (`runOwnerOf`) says the limits are unreadable: the registry's reader refuses.
          const owner = await s.admission.runOwnerOf({ orgId: runId === 'ul3' ? 'acme' : '', runId });
          expect(owner.state).toBe('owned');
          expect(() => protectionsOfRecord(runId, (owner as { record: unknown }).record)).toThrow(RunLimitsUnreadableError);
          // The engine's entry (`resolveProtections`): the documented resume (no limits) and a host naming limits (an override).
          for (const extra of [{}, { limits: { maxToolCalls: 100 } }]) {
            const err: any = await resolveProtections(view as never, runId, extra).then(() => undefined, (e) => e);
            expect(err, `${runId} ${JSON.stringify(extra)}`).toBeInstanceOf(RunLimitsUnreadableError);
            expect(err.code).toBe('run_limits_unreadable');
          }
        }
        // A readable run is not refused: it keeps the limits it was born with.
        expect((await resolveProtections(root as never, 'ok1', {})).limits).toEqual({ maxToolCalls: 2 });
      } finally {
        await s.close();
      }
      if (leg0.kind !== 'sqlite') return;
      // THE RUNTIME's entry over the upgraded store (SQLite: a storage class whose store is that file).
      // The upgrade's key is the store's claim key: the storage class's process must hold it.
      const hadKey = process.env.GNL_HMAC_KEY;
      process.env.GNL_HMAC_KEY = TEST_KEY;
      const storage = new SqliteStorage(leg0.path);
      try {
        const j = toJournal(storage);
        const rowsOf = (runId: string) => {
          const db = new DatabaseSync(o.path);
          try { return JSON.stringify(db.prepare(`SELECT * FROM gnl_runs r JOIN gnl_run_details d USING (org_id, run_id) WHERE r.run_id = ?`).all(runId)); } finally { db.close(); }
        };
        const before = rowsOf('ul1');
        let charged = 0;
        const charge = gnlTool(tool({ description: 'charge', inputSchema: z.object({ item: z.string() }), execute: async ({ item }: { item: string }) => { charged++; return { item }; } }), { sideEffect: true } as any);
        for (const [view, runId] of [[j, 'ul1'], [withOrg(j as never, 'acme'), 'ul3']] as const) {
          for (const extra of [{}, { limits: { maxToolCalls: 100 } }]) {
            // The operator resumes (the 0.18 run was started by the host: staff's).
            const err: any = await resumeRun(runId, { journal: view as any, model, tools: { charge } as any, caller: STAFF, ...extra } as any).then(() => undefined, (e) => e);
            expect(err, `${runId} ${JSON.stringify(extra)}: ${String(err?.message)}`).toBeInstanceOf(RunLimitsUnreadableError);
          }
        }
        expect(charged, 'nothing of the run ran').toBe(0);
        expect(rowsOf('ul1'), 'refused before its admission wrote anything').toBe(before);
        // The readable run continues, held to its maxToolCalls of 2.
        await resumeRun('ok1', { journal: j as any, model, tools: { charge } as any, caller: STAFF } as any).catch(() => undefined);
        expect(charged, 'the readable run ran').toBeGreaterThan(0);
        expect(charged).toBeLessThanOrEqual(2);
      } finally {
        await storage.close();
        if (hadKey === undefined) delete process.env.GNL_HMAC_KEY; else process.env.GNL_HMAC_KEY = hadKey;
      }
    }, false, 180_000);
  }
});
