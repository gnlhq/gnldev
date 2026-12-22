// C3 (I:75): an organization's purge mark is the store's `organizations.purged_at` (design §3 `organizations`;
// 0.18's journal key `__org_purged__:<org>`). Direct tests of every moved function on every store: the SQLite legs
// always; Postgres, MySQL, MariaDB and MongoDB when GNL_PG_URL, GNL_MYSQL_URL, GNL_MARIADB_URL, GNL_MONGO_URL name a
// server (skipped visibly otherwise). Each test name carries the engine's name (the MongoDB leg runs `-t mongodb`).
//   - the writer: `purgeOrganization`'s first step (`executePlan` `org-marker`, `writeOrgPurgeMark`), over the store's
//     `owners.writePurgeMark` (the row created when absent, each mark strictly later than the last, nothing else of
//     the row touched);
//   - the readers: a worker's entry (`erasureBaseline`) and every fence check (`runErasedSince` / `assertNotErased`):
//     a purge WHILE the run executes stops it; an organization purged BEFORE the run started is a new tenancy and
//     does not; and the audit view's boundary (`orgPurgedAt`);
//   - the mark lives outside the organization's partition: its delete leaves it.
import { afterEach, describe, expect } from 'vitest';
import { LEGS, legIt, type Leg } from './store/harness.js';
import { SqliteStorage } from '../src/sqlite-storage.js';
import { PostgresStorage } from '../src/postgres-storage.js';
import { MysqlStorage } from '../src/mysql-storage.js';
import { MongoStorage } from '../src/mongo-storage.js';
import { toJournal } from '../src/storage.js';
import type { Storage } from '../src/contract/storage.js';
import type { Journal } from '../src/journal.js';
import { withOrg } from '../src/organization.js';
import { personView } from '../src/store/views.js';
import { scopeOf } from '../src/store-scope.js';
import { displayMillis } from '../src/store/time.js';
import { StoreValueError } from '../src/store/errors.js';
import { assertNotErased, erasureBaseline, orgPurgedAt, runErasedSince, RunErasedError, writeOrgPurgeMark } from '../src/erasure-fence.js';
import { registerOrganizationOnStore } from '../src/erasure-fence.js';
import { runOwnerOf } from '../src/run-identity.js';
import { seedRun } from './store-seed.js';
import { purgeOrganization } from '../src/retention.js';
import { runDurable } from '../src/run.js';
import { createMockModel, countToolResults, finalTextResult, toolCallResult } from './mock.js';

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

/** An organization is the store's record before it can be purged (`POST /organizations` registers it). */
const registered = async (storage: Storage, ...orgs: string[]) => { for (const o of orgs) await registerOrganizationOnStore(toJournal(storage), o); };
const storeOf = async (j: Journal) => (await scopeOf(j, 'test')).store;
const T = 120_000;

describe('C3: the purge mark is the store\'s', () => {
  for (const leg of LEGS) {
    legIt(leg, 'writePurgeMark: the row created when absent, each mark strictly later, status / label / registration untouched; root and a person\'s view refused', async () => {
      const storage = await bundled(leg);
      const s = await storeOf(toJournal(storage));
      expect(await s.owners.readPurgeMark({ orgId: 'acme' })).toBeUndefined();
      // A never-used id: one row, `active`, with the mark.
      const first = await s.owners.writePurgeMark({ orgId: 'acme' });
      const row = (await s.owners.readOrganization({ orgId: 'acme' }))!;
      expect(row).toMatchObject({ orgId: 'acme', status: 'active', adoptedRoot: false });
      expect(row.purgedAt).toEqual(first);
      expect(row.registeredAt).toBeUndefined();
      // Back to back (inside one millisecond on a millisecond store): every mark is strictly later than the last.
      let last = displayMillis(first);
      let lastRaw = first;
      for (let i = 0; i < 5; i++) {
        const next = await s.owners.writePurgeMark({ orgId: 'acme' });
        expect(next).not.toEqual(lastRaw);
        expect(displayMillis(next)).toBeGreaterThanOrEqual(last);
        last = displayMillis(next);
        lastRaw = next;
      }
      expect(await s.owners.readPurgeMark({ orgId: 'acme' })).toEqual(lastRaw);
      // A registered id keeps its registration and its label; only `purged_at` changes.
      expect((await s.owners.registerOrganization({ orgId: 'beta', label: 'Beta' })).kind).toBe('registered');
      const before = (await s.owners.readOrganization({ orgId: 'beta' }))!;
      const mark = await s.owners.writePurgeMark({ orgId: 'beta' });
      expect(await s.owners.readOrganization({ orgId: 'beta' })).toEqual({ ...before, purgedAt: mark });
      // Another organization's mark is its own.
      expect(await s.owners.readPurgeMark({ orgId: 'gamma' })).toBeUndefined();
      await expect(s.owners.writePurgeMark({ orgId: '' })).rejects.toBeInstanceOf(StoreValueError);
      // A person's view of the organization (its call's `via`, over the opened store, as the engine hands it).
      const ayse = (await scopeOf(personView(withOrg(toJournal(storage), 'acme'), 'ayse'), 'test')).at.via;
      await expect(s.owners.writePurgeMark({ via: ayse })).rejects.toThrow(/end user's VIEW/);
      // The mark names nobody: that view reads it.
      expect(await s.owners.readPurgeMark({ via: ayse })).toEqual(lastRaw);
    }, false, T);

    legIt(leg, 'a purge WHILE the run executes stops it at the next fence check (RunErasedError), its baseline read at entry', async () => {
      const storage = await bundled(leg);
      const root = toJournal(storage);
      await registered(storage, 'acme', 'beta');
      const acme = withOrg(root, 'acme');
      const baseline = await erasureBaseline(acme);
      expect(baseline.orgMark).toBe('');
      expect(await runErasedSince(acme, 'r-1', baseline)).toBe(false);
      await purgeOrganization(storage, 'acme');
      expect(await runErasedSince(acme, 'r-1', baseline)).toBe(true);
      await expect(assertNotErased(acme, 'r-1', baseline)).rejects.toBeInstanceOf(RunErasedError);
      // Another organization's worker is not stopped by acme's purge.
      const beta = withOrg(root, 'beta');
      const b0 = await erasureBaseline(beta);
      await purgeOrganization(storage, 'acme');
      expect(await runErasedSince(beta, 'r-1', b0)).toBe(false);
      // Outside organizations there is no mark to read.
      expect((await erasureBaseline(root)).orgMark).toBeUndefined();
    }, false, T);

    legIt(leg, 'a run: purged while it executes, it stops before its next model step; started after a purge, it runs (a new tenancy)', async () => {
      const storage = await bundled(leg);
      await registered(storage, 'acme');
      const acme = withOrg(toJournal(storage), 'acme');
      let modelCalls = 0;
      let purges = 0;
      const model = createMockModel(async ({ prompt }: any) => {
        modelCalls++;
        return countToolResults(prompt) < 1 ? toolCallResult('leave', 'c-0', {}) : finalTextResult('done');
      });
      const tools = { leave: { description: 'the tenant leaves', execute: async () => { purges++; await purgeOrganization(storage, 'acme'); return { ok: true }; } } };
      const during = await runDurable({ runId: 'r-during', journal: acme, model, tools, prompt: 'go' } as never).then((v) => ({ ok: v }), (e: unknown) => ({ err: e }));
      expect(purges).toBe(1);
      expect('err' in during && during.err).toBeInstanceOf(RunErasedError);
      expect(modelCalls).toBe(1); // the step after the purge never reached the model
      // The id was purged before this run began: it runs to its end, the old purge does not stop it.
      const after = createMockModel(async () => finalTextResult('new tenant'));
      const out = await runDurable({ runId: 'r-after', journal: acme, model: after, prompt: 'hello' } as never) as { text?: string };
      expect(out.text).toBe('new tenant');
    }, false, T);

    legIt(leg, 'two purges in a row change the mark: a worker that entered between them is stopped by the second', async () => {
      const storage = await bundled(leg);
      await registered(storage, 'acme');
      const acme = withOrg(toJournal(storage), 'acme');
      await purgeOrganization(storage, 'acme');
      const between = await erasureBaseline(acme);
      expect(between.orgMark).not.toBe('');
      expect(await runErasedSince(acme, 'r-2', between)).toBe(false); // purged before it began: not stopped
      await purgeOrganization(storage, 'acme'); // at once, inside the same millisecond on a millisecond store
      expect(await runErasedSince(acme, 'r-2', between)).toBe(true);
      expect((await erasureBaseline(acme)).orgMark).not.toBe(between.orgMark);
    }, false, T);

    legIt(leg, 'the audit view\'s boundary: orgPurgedAt is undefined until a purge, then the mark in epoch ms, and moves with each purge', async () => {
      const storage = await bundled(leg);
      const root = toJournal(storage);
      const s = await storeOf(root);
      await registered(storage, 'acme');
      expect(await orgPurgedAt(root, 'acme')).toBeUndefined();
      const t0 = Date.now();
      await purgeOrganization(storage, 'acme');
      const at1 = (await orgPurgedAt(root, 'acme'))!;
      expect(at1).toBe(displayMillis((await s.owners.readPurgeMark({ orgId: 'acme' }))!));
      // The store's clock, on the same host as this test: within the call, give or take a millisecond of rounding.
      expect(at1).toBeGreaterThanOrEqual(t0 - 1_000);
      expect(at1).toBeLessThanOrEqual(Date.now() + 1_000);
      await purgeOrganization(storage, 'acme');
      expect((await orgPurgedAt(root, 'acme'))!).toBeGreaterThanOrEqual(at1);
      // Another organization was never purged.
      expect(await orgPurgedAt(root, 'beta')).toBeUndefined();
      // A hand-made reader has no port: refused by name, never read as "never purged".
      await expect(orgPurgedAt({ get: async () => undefined }, 'acme')).rejects.toThrow(/StorePortMissing|port/i);
    }, false, T);

    legIt(leg, 'the mark survives the organization\'s partition delete: written first, outside every row the delete reaches', async () => {
      const storage = await bundled(leg);
      const root = toJournal(storage);
      await registered(storage, 'acme');
      const acme = withOrg(root, 'acme');
      await seedRun(acme, 'k-1');
      expect((await runOwnerOf(acme, 'k-1')).state, 'the organization holds a run before its partition goes').toBe('owned');
      await writeOrgPurgeMark(root, 'acme');
      const s = await storeOf(root);
      const mark = await s.owners.readPurgeMark({ orgId: 'acme' });
      expect(mark).toBeDefined();
      // The partition is the store's to delete (there is no separate partition step any more): the purge writes the mark
      // first, then deletes everything the organization holds, and the mark stays.
      await purgeOrganization(storage, 'acme');
      expect((await runOwnerOf(acme, 'k-1')).state, 'the purge took the run').toBe('missing');
      const kept = await s.owners.readPurgeMark({ orgId: 'acme' });
      expect(kept, 'the mark is outside every row the delete reaches').toBeDefined();
      expect(displayMillis(kept!)).toBeGreaterThanOrEqual(displayMillis(mark!));
    }, false, T);
  }
});
