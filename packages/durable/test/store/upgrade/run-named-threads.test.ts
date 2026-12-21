// THE THREADS ONLY RUNS NAME (step `legacy-threads`, design P15; ruling of 4 Dec 2026 on the PL135 review's finding 6):
// a 0.18 thread known by its runs alone (no memory row, message or observation: 0.6's threads, and every thread whose
// memory kept nothing) gets its `threads` row at the upgrade, its owner derived as today's `thread-records` derives it
// from the runs (`writeThreadRecords`: the person the run list names, stamped or not; one person → hers; all born
// `unknown` under a versioned record → anonymous; else staff's, closed), so the first caller after the upgrade does not
// claim a thread its runs say is someone else's. On every store (each test's name carries the engine's; the MongoDB
// leg runs `-t mongodb`): a 0.18 store written through the published 0.18 storage class of that engine and its journal, upgraded,
// then asked through the store's own reads and the engine's thread gate (`admitThreadRun`).
import { describe, expect } from 'vitest';
import { stampFormat } from '../../../src/format.js';
import { legacy018 } from '../../legacy-018.js';
import { openStore, type OpenStoreOptions } from '../../../src/store/open.js';
import { journalBridge, orgView } from '../../../src/store/views.js';
import { upgradeFrom018 } from '../../../src/store/upgrade/upgrade.js';
import { admitThreadRun } from '../../../src/thread-owner.js';
import { user } from '../../../src/contract/identity.js';
import { LEGS, legIt, TEST_KEY, type Leg } from '../harness.js';

const detail = (report: Awaited<ReturnType<typeof upgradeFrom018>>, step: string) => report.steps.find((x) => x.step === step)!.detail as Record<string, any>;
type Put = { put(k: string, v: unknown): Promise<void> };

/** The PUBLISHED 0.18 storage class of the engine over the database `o` names (opened); today's classes make only the new store. */
async function storageOn(old: Awaited<ReturnType<typeof legacy018>>, o: OpenStoreOptions): Promise<any> {
  let s: any;
  switch (o.kind) {
    case 'sqlite': s = new old.SqliteStorage(o.path); break;
    case 'postgres': s = new ((await old.load('durable', 'postgres-storage.js')).PostgresStorage)({ connectionString: o.connectionString }); break;
    case 'mysql':
    case 'mariadb': s = new ((await old.load('durable', 'mysql-storage.js')).MysqlStorage)({ connectionString: o.connectionString }); break;
    case 'mongodb': s = new ((await old.load('durable', 'mongo-storage.js')).MongoStorage)({ connectionString: o.connectionString, ...(o.database ? { database: o.database } : {}) }); break;
  }
  await s.init?.();
  return s;
}

async function write018(leg: Leg): Promise<OpenStoreOptions> {
  const o = { ...(await leg.fresh()).options, hmacKey: TEST_KEY, warn: () => undefined } as OpenStoreOptions;
  const old = await legacy018();
  const s = await storageOn(old, o);
  try {
    const j = old.toJournal(s.runs) as unknown as Put;
    const acme = old.withOrg(j as never, 'acme') as unknown as Put;
    // 0.6: one unstamped run naming ayse (its run is staff's by U-3; the thread is hers, as 0.18's `thread-records`).
    await j.put('old-1:input', { threadId: 't-ayse', resourceId: 'ayse' });
    await j.put('old-1:model:0', { text: 'x' });
    // 0.6: one unstamped ownerless run: nobody derivable → staff's, closed.
    await j.put('old-2:input', { threadId: 't-anon' });
    await j.put('old-2:model:0', { text: 'x' });
    // Two people's runs on one thread (the old hole): underivable → staff's, closed.
    await j.put('r-a:input', stampFormat({ prompt: 'p', resourceId: 'ayse', threadId: 't-two' }));
    await j.put('r-b:input', stampFormat({ prompt: 'p', resourceId: 'bob', threadId: 't-two' }));
    // Every run born `unknown` under a versioned record: anonymous, the first named user claims it.
    await j.put('r-u1:input', stampFormat({ prompt: 'p', ownerKind: 'unknown', threadId: 't-unk' }));
    await j.put('r-u2:input', stampFormat({ prompt: 'p', ownerKind: 'unknown', threadId: 't-unk' }));
    // The owner record wins over the runs.
    await j.put('thread:t-rec:owner', { at: 1, resourceId: 'dan' });
    await j.put('r-d:input', stampFormat({ prompt: 'p', resourceId: 'eve', threadId: 't-rec' }));
    // An organization's thread known by its run alone: that organization's row, none in the root.
    await acme.put('r-o:input', stampFormat({ prompt: 'p', resourceId: 'cem', threadId: 't-org' }));
    // A thread memory names too: carried by memory's place, not counted here.
    await j.put('r-m:input', stampFormat({ prompt: 'p', resourceId: 'fay', threadId: 't-mem' }));
    await (s.memory as any).appendMessagesOnce('t-mem', [{ role: 'user', text: 'hi', ts: 1_000, message: { role: 'user', content: 'hi' } }], 'mem-user-appended:r-m');
  } finally {
    await s.close?.();
  }
  return o;
}

describe('the upgrade from 0.18: a thread its runs alone name gets its row and its derived owner', () => {
  for (const leg of LEGS.filter((l) => !l.memory)) {
    legIt(leg, 'a 0.6 person\'s thread is hers, an underivable one is closed, an anonymous one is open, the record wins, per organization; a second run writes nothing', async () => {
      const o = await write018(leg);
      const first = await upgradeFrom018({ store: o });
      const th = detail(first, 'legacy-threads');
      // t-ayse, t-anon, t-two, t-unk, t-rec (root) and t-org (acme); t-mem is memory's.
      expect(th.runThreads).toBe(6);
      const second = await upgradeFrom018({ store: o });
      expect(second.steps.find((x) => x.step === 'legacy-threads')!.state).toBe('done');

      const s = await openStore(o);
      try {
        const own = (orgId: string, threadId: string) => s.memory.threadOwnership({ orgId, threadId });
        expect(await own('', 't-ayse')).toMatchObject({ exists: true, owner: 'ayse' });
        expect(await own('', 't-anon')).toMatchObject({ exists: true, staffClaimed: true });
        expect(await own('', 't-two')).toMatchObject({ exists: true, staffClaimed: true });
        expect(await own('', 't-unk')).toMatchObject({ exists: true, staffClaimed: false });
        expect((await own('', 't-unk')).owner).toBeUndefined();
        expect(await own('', 't-rec')).toMatchObject({ exists: true, owner: 'dan' });
        expect(await own('acme', 't-org')).toMatchObject({ exists: true, owner: 'cem' });
        expect((await own('', 't-org')).exists).toBe(false);
        expect(await own('', 't-mem')).toMatchObject({ exists: true, owner: 'fay' });

        // The engine's gate over the store: a stranger is refused where the runs named someone, or nobody derivable.
        const root = journalBridge(s) as never;
        const gate = async (j: never, t: string, who: string) => {
          try { return await admitThreadRun(j, undefined, t, user(who)); } catch (e) { return `REFUSED:${(e as Error).name}`; }
        };
        expect(await gate(root, 't-ayse', 'mallory')).toBe('REFUSED:ThreadOwnerMismatchError');
        expect(await gate(root, 't-ayse', 'ayse')).toMatchObject({ owner: 'ayse' });
        expect(await gate(root, 't-anon', 'ayse')).toBe('REFUSED:ThreadOwnerMismatchError');
        expect(await gate(root, 't-two', 'ayse')).toBe('REFUSED:ThreadOwnerMismatchError');
        expect(await gate(root, 't-unk', 'gus')).toMatchObject({ owner: 'gus' });
        expect(await gate(orgView(root, 'acme') as never, 't-org', 'mallory')).toBe('REFUSED:ThreadOwnerMismatchError');
      } finally {
        await s.close();
      }
    }, false, 180_000);
  }
});
