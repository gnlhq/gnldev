// THE UPGRADE OF THE SETTINGS DOCUMENTS (I:67 pricing, I:68 policy, I:69 agent registry; steps `legacy-pricing`,
// `legacy-policy`, `legacy-agents`). On every store (each test's name carries the engine's, the MongoDB leg runs
// `-t mongodb`): a 0.18 store written through the published 0.18 storage class of that engine and its journal (the root's
// documents and organizations' under `withOrg`), upgraded, then read back through the RUNTIME's own readers
// (`readPricing`, `readPolicy`, `listAgentRegistry`, `agentApprovalStatus`), which answer the carried values scope by
// scope. A second upgrade run writes nothing; a document the runtime could not read is listed and not carried.
import { describe, expect } from 'vitest';
import { agentApprovalStatus, type AgentRegistryRecord } from '../../../src/agent-registry.js';
import { readPolicy, type PolicyDoc } from '../../../src/policy.js';
import { readPricing, type PricingDoc } from '../../../src/pricing.js';
import { legacy018 } from '../../legacy-018.js';
import { openStore, type OpenStoreOptions } from '../../../src/store/open.js';
import { journalBridge, orgView } from '../../../src/store/views.js';
import { upgradeFrom018 } from '../../../src/store/upgrade/upgrade.js';
import { LEGS, legIt, TEST_KEY, type Leg } from '../harness.js';

const detail = (report: Awaited<ReturnType<typeof upgradeFrom018>>, step: string) => report.steps.find((x) => x.step === step)!.detail as Record<string, any>;

const price = (n: number): PricingDoc => ({ version: 3, models: { 'some/model': { inputPer1M: n, outputPer1M: n * 2 } }, replace: n === 9, updatedAt: 1_700_000_000_000 });
const policy = (action: 'deny' | 'approve'): PolicyDoc => ({ version: 2, rules: [{ tool: 'pay', action, reason: 'money' }, { tool: '*', action: 'allow' }], updatedAt: 1_700_000_000_001 });
const agent = (name: string, status: AgentRegistryRecord['status'], at: number): AgentRegistryRecord =>
  ({ name, status, fingerprint: `fp-${name}`, ...(status === 'approved' ? { approvedFingerprint: `fp-${name}`, approvedBy: 'ops', approvedAt: at } : {}), firstSeenAt: at, updatedAt: at });

/** The 0.18 world of these families, written through the published 0.18 storage class of the leg and its journal. */
async function write018(leg: Leg): Promise<OpenStoreOptions> {
  const o = { ...(await leg.fresh()).options, hmacKey: TEST_KEY, warn: () => undefined } as OpenStoreOptions;
  const old = await legacy018();
  let s: any;
  switch (o.kind) {
    case 'sqlite': s = new old.SqliteStorage(o.path); break;
    case 'postgres': s = new ((await old.load('durable', 'postgres-storage.js')).PostgresStorage)({ connectionString: o.connectionString }); break;
    case 'mysql':
    case 'mariadb': s = new ((await old.load('durable', 'mysql-storage.js')).MysqlStorage)({ connectionString: o.connectionString }); break;
    case 'mongodb': s = new ((await old.load('durable', 'mongo-storage.js')).MongoStorage)({ connectionString: o.connectionString, ...(o.database ? { database: o.database } : {}) }); break;
  }
  try {
    await s.init?.();
    const j = old.toJournal(s.runs) as unknown as { put(k: string, v: unknown): Promise<void> };
    const acme = old.withOrg(j as never, 'acme') as unknown as typeof j;
    // The root's documents, and organization acme's own.
    await j.put('__pricing__', price(1));
    await j.put('__policy__', policy('deny'));
    await j.put('__agent_registry__:root-a', agent('root-a', 'approved', 5_000));
    await j.put('__agent_registry__:root-b', agent('root-b', 'pending', 6_000));
    await acme.put('__pricing__', price(9));
    await acme.put('__policy__', policy('approve'));
    await acme.put('__agent_registry__:acme-a', agent('acme-a', 'blocked', 7_000));
    // Organization beta holds one document of each family the runtime could not read, and a good one beside them.
    const beta = old.withOrg(j as never, 'beta') as unknown as typeof j;
    await beta.put('__pricing__', 'not a table');
    await beta.put('__policy__', { version: 1, rules: [{ tool: 'pay', action: 'explode' }] });
    await beta.put('__agent_registry__:beta-a', agent('someone-else', 'approved', 8_000));
    await beta.put('__agent_registry__:beta-b', agent('beta-b', 'pending', 8_500));
    // A deleted document (a null value) carries nothing.
    await old.withOrg(j as never, 'gone').put('__pricing__', null as never);
  } finally {
    await s.close?.();
  }
  return o;
}

describe('the upgrade from 0.18: the settings documents (pricing, policy, agent registry) reach the runtime\'s readers', () => {
  for (const leg of LEGS.filter((l) => !l.memory)) {
    legIt(leg, 'root and organization documents are read back by readPricing, readPolicy and the registry reads; a second run is a no-op; unreadable ones are listed', async () => {
      const o = await write018(leg);
      const first = await upgradeFrom018({ store: o });
      expect(detail(first, 'legacy-pricing')).toMatchObject({ carried: 2, existed: 0, unreadable: ['org:beta:__pricing__'] });
      expect(detail(first, 'legacy-policy')).toMatchObject({ carried: 2, existed: 0, unreadable: ['org:beta:__policy__'] });
      expect(detail(first, 'legacy-agents')).toMatchObject({ carried: 4, existed: 0, unreadable: ['org:beta:__agent_registry__:beta-a'] });

      const second = await upgradeFrom018({ store: o });
      for (const step of ['legacy-pricing', 'legacy-policy', 'legacy-agents']) expect(second.steps.find((x) => x.step === step)!.state, step).toBe('done');

      const s = await openStore(o);
      try {
        const root = journalBridge(s) as never;
        const acme = orgView(root, 'acme') as never;
        const beta = orgView(root, 'beta') as never;
        // Pricing: each scope's own document, a scope with none reads the root's (beta's unreadable one was not carried).
        expect(await readPricing(root)).toEqual(price(1));
        expect(await readPricing(acme)).toEqual(price(9));
        expect(await readPricing(beta)).toEqual(price(1));
        expect(await readPricing(orgView(root, 'gone') as never)).toEqual(price(1));
        // Policy: the scope's own, never the other's; nothing was invented for beta.
        expect(await readPolicy(root)).toEqual(policy('deny'));
        expect(await readPolicy(acme)).toEqual(policy('approve'));
        expect(await readPolicy(beta)).toBeUndefined();
        // The registry: each scope's records, newest first; the record under another name was not carried.
        // (`listAgentRegistry` asks a journal for its guarantees, which a store's bridge has none of; it makes this call.)
        const listAgentRegistry = (j: never) => s.system.listAgentRegistry<AgentRegistryRecord>({ via: j, orgId: j === root ? '' : undefined });
        expect((await listAgentRegistry(root)).map((r) => r.name)).toEqual(['root-b', 'root-a']);
        expect(await agentApprovalStatus(root, 'root-a')).toEqual(agent('root-a', 'approved', 5_000));
        expect(await listAgentRegistry(acme)).toEqual([agent('acme-a', 'blocked', 7_000)]);
        expect((await listAgentRegistry(beta)).map((r) => r.name)).toEqual(['beta-b']);
        expect(await agentApprovalStatus(beta, 'beta-a')).toBeUndefined();
      } finally {
        await s.close();
      }
    }, undefined, 180_000);

    legIt(leg, 'a document the runtime wrote before the step ran is kept, not overwritten', async () => {
      const o = await write018(leg);
      await upgradeFrom018({ store: o, only: ['legacy-rename'] });
      const s = await openStore(o);
      try {
        await s.owners.putRecord({ orgId: '', namespace: 'registry:pricing', key: '__pricing__', value: price(5) });
      } finally {
        await s.close();
      }
      const report = await upgradeFrom018({ store: o });
      expect(detail(report, 'legacy-pricing')).toMatchObject({ carried: 1, existed: 1 });
      const again = await openStore(o);
      try {
        expect(await readPricing(journalBridge(again) as never)).toEqual(price(5));
      } finally {
        await again.close();
      }
    }, undefined, 180_000);
  }
});
