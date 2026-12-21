// C2 (I:67): the price table (`PricingDoc`, today's `__pricing__`) is a row of the store's `ext_records`
// (`registry:pricing`, record key `__pricing__`; design §9g.4 (5)). Direct tests of every moved function on every
// store: the SQLite legs always; Postgres, MySQL, MariaDB and MongoDB when GNL_PG_URL, GNL_MYSQL_URL,
// GNL_MARIADB_URL, GNL_MONGO_URL name a server (skipped visibly otherwise). Each test name carries the engine's name
// (the MongoDB leg runs `-t mongodb`).
//   - `readPricing` / `effectivePricingTable`: the scope's own document first, then the root's (PR:104-122); under a
//     PERSON restriction the same (ruling, 3 Dec 2026: the organization's table, else the root's);
//   - `writePricing` (Studio's `PUT /pricing`), `readPricingRecord` + `writePricingIfUnchanged` (`gnl pricing`'s
//     compare-and-set by `rev`);
//   - the readers of the table: `getRunCost`, the ceiling (`runDurable`'s `maxCostUsd`, through the primitive's
//     store-made view), the tool gate's seeding, `getOrgUsage`;
//   - a `withRootScope` view carries the root's port; a hand-made journal or a wrapper is refused by name (PL75d).
import { afterEach, describe, expect } from 'vitest';
import { LEGS, legIt, type Leg } from './store/harness.js';
import { SqliteStorage } from '../src/sqlite-storage.js';
import { PostgresStorage } from '../src/postgres-storage.js';
import { MysqlStorage } from '../src/mysql-storage.js';
import { MongoStorage } from '../src/mongo-storage.js';
import { toJournal } from '../src/storage.js';
import type { Storage } from '../src/contract/storage.js';
import type { Journal, JournalReader } from '../src/journal.js';
import { withOrg, withRootScope } from '../src/organization.js';
import { personView } from '../src/store/views.js';
import { StorePortMissingError } from '../src/store/errors.js';
import {
  DEFAULT_PRICING, readPricing, readPricingRecord, writePricing, writePricingIfUnchanged, effectivePricingTable, type PricingDoc,
} from '../src/pricing.js';
import { getRunCost } from '../src/cost.js';
import { getOrgUsage } from '../src/budget.js';
import { runDurable } from '../src/run.js';
import { checkToolGate, enforceStepLimits, RunLimitExceededError } from '../src/limits.js';
import { registerOrganizationOnStore } from '../src/erasure-fence.js';
import { seedModelStep } from './store-seed.js';
import { createMockModel, finalTextResult } from './mock.js';

const toClose: Storage[] = [];
afterEach(async () => {
  for (const s of toClose.splice(0)) await s.close?.().catch(() => undefined);
});

/** The bundled store class over a fresh database of the leg (its store in the configured database). */
async function bundled(leg: Leg): Promise<Storage> {
  const o = (await leg.fresh()).options;
  let s: Storage;
  switch (o.kind) {
    case 'sqlite': s = new SqliteStorage(o.path); break;
    case 'postgres': s = new PostgresStorage({ connectionString: o.connectionString }); break;
    case 'mysql':
    case 'mariadb': s = new MysqlStorage({ connectionString: o.connectionString }); break;
    case 'mongodb': s = new MongoStorage({ connectionString: o.connectionString, ...(o.database ? { database: o.database } : {}) }); break;
  }
  toClose.push(s);
  await s.init?.();
  return s;
}

/** A model id no shipped row prices (the case the document exists for). */
const NEW = 'some-provider/model-released-yesterday';
const doc = (inputPer1M: number, outputPer1M: number, extra: Partial<PricingDoc> = {}): PricingDoc =>
  ({ version: 1, models: { [NEW]: { inputPer1M, outputPer1M } }, ...extra });
const step = (modelId: string, tokens = 1_000_000) => ({
  content: [{ type: 'text', text: 'ok' }], finishReason: 'stop',
  usage: { inputTokens: tokens, outputTokens: tokens, totalTokens: tokens * 2 }, response: { modelId },
});
/** A run admitted by the store (its `runs` row), then one model record of `modelId` answered through the store. */
async function pricedRun(j: Journal, runId: string, modelId: string, tokens?: number): Promise<void> {
  await seedModelStep(j, runId, step(modelId, tokens));
}
/** A wrapper the store did not make: every member forwarded, no port. */
const wrapperOf = (j: Journal) => ({
  get: (k: string) => j.get(k), put: (k: string, v: unknown) => j.put(k, v),
  readRun: (r: string) => (j as unknown as JournalReader).readRun(r), listRuns: () => (j as unknown as JournalReader).listRuns(),
});
const T = 120_000;

describe('C2: the price table is the store\'s', () => {
  for (const leg of LEGS) {
    legIt(leg, 'writePricing then readPricing / effectivePricingTable: none -> the shipped table; layered by default; replace gives the whole table', async () => {
      const j = toJournal(await bundled(leg));
      expect(await readPricing(j)).toBeUndefined();
      expect(await effectivePricingTable(j)).toBe(DEFAULT_PRICING);
      await writePricing(j, doc(10, 30, { updatedAt: 5 }));
      expect(await readPricing(j)).toEqual(doc(10, 30, { updatedAt: 5 }));
      const layered = await effectivePricingTable(j);
      expect(layered[NEW]).toEqual({ inputPer1M: 10, outputPer1M: 30 });
      expect(layered['gpt-4o'], 'one added model un-priced the shipped rows').toEqual(DEFAULT_PRICING['gpt-4o']);
      await writePricing(j, doc(1, 2, { version: 2, replace: true }));
      expect(await effectivePricingTable(j)).toEqual({ [NEW]: { inputPer1M: 1, outputPer1M: 2 } });
    }, undefined, T);

    legIt(leg, 'an organization reads its own document first, else the root\'s; the root never reads an organization\'s', async () => {
      const j = toJournal(await bundled(leg));
      await writePricing(withOrg(j, 'acme'), doc(999, 1));
      expect(await readPricing(j), 'an organization\'s document leaked to the root').toBeUndefined();
      expect(await readPricing(withOrg(j, 'beta'))).toBeUndefined();
      await writePricing(j, doc(10, 30));
      expect((await readPricing(withOrg(j, 'acme')))?.models[NEW]?.inputPer1M).toBe(999);
      expect((await readPricing(withOrg(j, 'beta')))?.models[NEW]?.inputPer1M).toBe(10);
      expect((await readPricing(j))?.models[NEW]?.inputPer1M).toBe(10);
    }, undefined, T);

    legIt(leg, 'a person\'s view reads the organization\'s table, else the root\'s (the person rule)', async () => {
      const j = toJournal(await bundled(leg));
      await writePricing(j, doc(10, 30));
      await writePricing(withOrg(j, 'acme'), doc(999, 1));
      // Over the raw journal (a person of the root scope) and over the root's view: the root's table.
      expect((await readPricing(personView(j, 'ayse') as never))?.models[NEW]?.inputPer1M).toBe(10);
      expect((await readPricing(personView(withRootScope(j), 'ayse', { root: true }) as never))?.models[NEW]?.inputPer1M).toBe(10);
      // Over an organization's view: that organization's own table, else the root's.
      expect((await readPricing(personView(withOrg(j, 'acme'), 'ayse') as never))?.models[NEW]?.inputPer1M).toBe(999);
      expect((await readPricing(personView(withOrg(j, 'beta'), 'ayse') as never))?.models[NEW]?.inputPer1M).toBe(10);
      expect((await effectivePricingTable(personView(withOrg(j, 'acme'), 'ayse') as never))[NEW]?.inputPer1M).toBe(999);
    }, undefined, T);

    legIt(leg, 'readPricingRecord + writePricingIfUnchanged: create only while absent, replace only at the revision read', async () => {
      const j = toJournal(await bundled(leg));
      expect(await readPricingRecord(j)).toBeUndefined();
      expect(await writePricingIfUnchanged(j, doc(1, 1), undefined)).toBe(true);
      expect(await writePricingIfUnchanged(j, doc(2, 2), undefined), 'a second creator overwrote the first').toBe(false);
      const r1 = (await readPricingRecord(j))!;
      expect(r1.doc).toEqual(doc(1, 1));
      expect(await writePricingIfUnchanged(j, doc(3, 3, { version: 2 }), r1.rev)).toBe(true);
      expect(await writePricingIfUnchanged(j, doc(4, 4, { version: 3 }), r1.rev), 'a stale revision won').toBe(false);
      const r2 = (await readPricingRecord(j))!;
      expect(r2.doc).toEqual(doc(3, 3, { version: 2 }));
      expect(r2.rev).not.toBe(r1.rev);
      // The scope's OWN record, no fallback to the root's (the operand of `gnl pricing` in that scope).
      expect(await readPricingRecord(withOrg(j, 'acme'))).toBeUndefined();
    }, undefined, T);

    legIt(leg, 'four writers at one revision: exactly one replaces the document, its value is the one kept', async () => {
      const j = toJournal(await bundled(leg));
      await writePricing(j, doc(1, 1));
      const seen = (await readPricingRecord(j))!.rev;
      const outcomes = await Promise.all([1, 2, 3, 4].map((n) => writePricingIfUnchanged(j, doc(100 + n, 1, { version: 2 }), seen)));
      expect(outcomes.filter(Boolean)).toHaveLength(1);
      const winner = outcomes.indexOf(true) + 1;
      expect((await readPricing(j))?.models[NEW]?.inputPer1M).toBe(100 + winner);
    }, undefined, T);

    legIt(leg, 'getRunCost prices by the stored table through a made reader and its views; a wrapper without `pricing` is refused', async () => {
      const j = toJournal(await bundled(leg));
      await writePricing(j, doc(10, 30));
      await writePricing(withOrg(j, 'acme'), doc(1000, 1000));
      await pricedRun(j, 'r1', NEW);
      expect((await getRunCost(j, 'r1')).costUsd).toBe(40);
      // The root's view carries the root's port: the root's table, never the organization's.
      expect((await getRunCost(withRootScope(j), 'r1')).costUsd).toBe(40);
      // An explicit table still wins over the stored one.
      expect((await getRunCost(j, 'r1', { pricing: { [NEW]: { inputPer1M: 1, outputPer1M: 1 } } })).costUsd).toBe(2);
      const w = wrapperOf(j);
      await expect(getRunCost(w as never, 'r1')).rejects.toBeInstanceOf(StorePortMissingError);
      await expect(getRunCost(w as never, 'r1')).rejects.toThrow(/pass `pricing`/);
      expect((await getRunCost(w as never, 'r1', { pricing: { [NEW]: { inputPer1M: 1, outputPer1M: 1 } } })).costUsd).toBe(2);
    }, undefined, T);

    legIt(leg, 'a hand-made journal or a wrapper of a made one is refused by every pricing function (StorePortMissingError)', async () => {
      const j = toJournal(await bundled(leg));
      for (const given of [wrapperOf(j), { ...withOrg(j, 'acme') }, withRootScope(wrapperOf(j) as never)]) {
        await expect(readPricing(given as never)).rejects.toBeInstanceOf(StorePortMissingError);
        await expect(effectivePricingTable(given as never)).rejects.toBeInstanceOf(StorePortMissingError);
        await expect(readPricingRecord(given)).rejects.toBeInstanceOf(StorePortMissingError);
        await expect(writePricing(given, doc(1, 1))).rejects.toBeInstanceOf(StorePortMissingError);
        await expect(writePricingIfUnchanged(given, doc(1, 1), undefined)).rejects.toBeInstanceOf(StorePortMissingError);
      }
      // Nothing was written by any of them.
      expect(await readPricing(j)).toBeUndefined();
    }, undefined, T);

    legIt(leg, 'the ceiling reads the stored table: maxCostUsd fires for a model only the document prices, at the root and in an organization', async () => {
      const j = toJournal(await bundled(leg));
      await writePricing(j, doc(100_000, 200_000));
      const model = () => createMockModel(async () => ({
        ...finalTextResult('ok'), usage: { inputTokens: 1000, outputTokens: 1000, totalTokens: 2000 }, response: { modelId: NEW },
      }) as never);
      await expect(runDurable({ runId: `ceil-root-${leg.name}`, journal: j, model: model(), prompt: 'x', limits: { maxCostUsd: 0.01 } } as never))
        .rejects.toBeInstanceOf(RunLimitExceededError);
      await expect(runDurable({ runId: `ceil-org-${leg.name}`, journal: withOrg(j, 'acme'), model: model(), prompt: 'x', limits: { maxCostUsd: 0.01 } } as never))
        .rejects.toBeInstanceOf(RunLimitExceededError);
      // An organization's own table wins for its runs: free there, so the same run passes.
      await writePricing(withOrg(j, 'beta'), doc(0, 0));
      await expect(runDurable({ runId: `ceil-beta-${leg.name}`, journal: withOrg(j, 'beta'), model: model(), prompt: 'x', limits: { maxCostUsd: 0.01 } } as never))
        .resolves.toBeDefined();
    }, undefined, T);

    legIt(leg, 'the tool gate seeds the counters with the stored table, so the next step\'s ceiling fires', async () => {
      const j = toJournal(await bundled(leg));
      await writePricing(j, doc(100_000, 200_000));
      // The engine writes the step (no ceiling on this run: it ends), its spend priced by the stored table.
      await runDurable({ runId: 'seed-1', journal: j, model: createMockModel(async () => ({
        ...finalTextResult('ok'), usage: { inputTokens: 1000, outputTokens: 1000, totalTokens: 2000 }, response: { modelId: NEW },
      }) as never), prompt: 'x' } as never);
      await checkToolGate(j as never, 'seed-1', 'someTool', 'hash1', { maxToolCalls: 10 } as never);
      await expect(enforceStepLimits(j as never, 'seed-1', { maxCostUsd: 0.01 } as never, {})).rejects.toBeInstanceOf(RunLimitExceededError);
    }, undefined, T);

    legIt(leg, 'getOrgUsage prices an organization\'s runs by its table, else the root\'s', async () => {
      const j = toJournal(await bundled(leg));
      await writePricing(j, doc(10, 30));
      await writePricing(withOrg(j, 'acme'), doc(1, 1));
      // An organization is the store's record (registered), as `POST /organizations` makes it.
      await registerOrganizationOnStore(j, 'acme');
      await registerOrganizationOnStore(j, 'beta');
      // The engine ends each run, counting its spend priced by the table of the run's scope (the organization's, else the root's).
      const priced = () => createMockModel(async () => ({
        ...finalTextResult('ok'), usage: { inputTokens: 1_000_000, outputTokens: 1_000_000, totalTokens: 2_000_000 }, response: { modelId: NEW },
      }) as never);
      await runDurable({ runId: 'u1', journal: withOrg(j, 'acme'), model: priced(), prompt: 'x' } as never);
      await runDurable({ runId: 'u1', journal: withOrg(j, 'beta'), model: priced(), prompt: 'x' } as never);
      // (A completed run's cost is counted once, when it ends: each organization's usage is its own count.)
      expect((await getOrgUsage(j as never, 'acme')).costUsd).toBe(2);
      expect((await getOrgUsage(j as never, 'beta')).costUsd).toBe(40);
    }, undefined, T);
  }
});
