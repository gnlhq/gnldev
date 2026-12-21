// THE UPGRADE OF A ROLLED-OVER RUN'S HANDOFF MARKER (step `legacy-runs`). 0.18 wrote `<run>:rollover` = `{ to, at }`
// on the source run. The upgrade carries `to` onto the run row's `rolled_over_to` (the marker `rolloverRun` writes on the
// store, first wins) and deletes the journal key; asked again of the upgraded run, `rolloverRun` hands over to the same
// run. A marker with no run id the store can hold is not carried: its run is listed (`marksUnreadable`) and the key is
// not counted under `deferred`. On every store; a second upgrade writes nothing.
import { describe, expect, afterAll } from 'vitest';
import { stampFormat } from '../../../src/format.js';
import { legacy018 } from '../../legacy-018.js';
import { engineOf } from '../../../src/store/port.js';
import { legacyTableExists, readLegacyPage } from '../../../src/store/upgrade/legacy.js';
import { openStore, type OpenStoreOptions } from '../../../src/store/open.js';
import { SqliteStorage } from '../../../src/sqlite-storage.js';
import { PostgresStorage } from '../../../src/postgres-storage.js';
import { MysqlStorage } from '../../../src/mysql-storage.js';
import { MongoStorage } from '../../../src/mongo-storage.js';
import { toJournal } from '../../../src/storage.js';
import { upgradeFrom018 } from '../../../src/store/upgrade/upgrade.js';
import { rolloverRun } from '../../../src/rollover.js';
import { LEGS, legIt, TEST_KEY, type Leg } from '../harness.js';
import { rowOf } from '../admission/fixture.js';

const detail = (report: Awaited<ReturnType<typeof upgradeFrom018>>, step: string) => report.steps.find((x) => x.step === step)!.detail as Record<string, any>;

type Put = { put(k: string, v: unknown): Promise<void>; get(k: string): Promise<unknown> };

/** The PUBLISHED 0.18 storage class of the engine over the database `o` names; today's classes make only the new store. */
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

/** TODAY'S storage class of the engine over the (upgraded) database `o` names; it opens the store through the environment's key. */
function todayStorage(o: OpenStoreOptions) {
  switch (o.kind) {
    case 'sqlite': return new SqliteStorage(o.path);
    case 'postgres': return new PostgresStorage({ connectionString: o.connectionString });
    case 'mysql':
    case 'mariadb': return new MysqlStorage({ connectionString: o.connectionString });
    case 'mongodb': return new MongoStorage({ connectionString: o.connectionString, ...(o.database ? { database: o.database } : {}) });
  }
}

const keep: Array<() => void> = [];
afterAll(() => { for (const k of keep.splice(0)) k(); });

describe('the upgrade from 0.18: a rolled-over run\'s handoff marker is carried', () => {
  for (const leg of LEGS.filter((l) => !l.memory)) {
    legIt(leg, 'its `to` becomes rolled_over_to and the journal key is gone; a rollover asked again hands over to the same run; a marker with no run id lists the run and is not deferred', async () => {
      const o = { ...(await (leg as Leg).fresh()).options, hmacKey: TEST_KEY, warn: () => undefined } as OpenStoreOptions;
      const old = await legacy018();
      const w = await storageOn(old, o);
      try {
        const j = old.toJournal(w.runs) as unknown as Put;
        await j.put('roll-1:input', stampFormat({ prompt: 'p', at: 1_000 }));
        await j.put('roll-1:rollover', { to: 'roll-1@2', at: 2_000 });
        await j.put('roll-bad:input', stampFormat({ prompt: 'p', at: 1_100 }));
        await j.put('roll-bad:rollover', { at: 2_100 });
        await j.put('roll-none:input', stampFormat({ prompt: 'p', at: 1_200 }));
        // The marker is in the 0.18 journal before the upgrade (its absence afterwards must mean it was moved).
        expect(await j.get('roll-1:rollover')).toEqual({ to: 'roll-1@2', at: 2_000 });
      } finally {
        await w.close?.();
      }
      // Today's storage class opens the store through the environment's key.
      const had = process.env.GNL_HMAC_KEY;
      process.env.GNL_HMAC_KEY = TEST_KEY;
      keep.push(() => { if (had === undefined) delete process.env.GNL_HMAC_KEY; else process.env.GNL_HMAC_KEY = had; });
      const first = await upgradeFrom018({ store: o });
      const runs = detail(first, 'legacy-runs');
      expect(runs.marksUnreadable).toEqual(['roll-bad']);
      expect(runs.deferred.rollover ?? 0, 'the marker is carried or listed, never deferred').toBe(0);
      const second = await upgradeFrom018({ store: o });
      expect(second.steps.find((x) => x.step === 'legacy-runs')!.state).toBe('done');

      const s = await openStore(o);
      try {
        const col = async (runId: string) => (await rowOf(s, 'runs', { org_id: '', run_id: runId }, { rolled_over_to: 'text' } as never))?.rolled_over_to ?? null;
        expect(await col('roll-1')).toBe('roll-1@2');
        expect(await col('roll-bad')).toBeNull();
        expect(await col('roll-none')).toBeNull();
        const today = todayStorage(o);
        // The 0.18 journal's own row is gone with the other moved rows (the raw journal table, when the upgrade left one).
        const e = engineOf(s);
        const left: string[] = [];
        if (await legacyTableExists(e, 'run_journal')) {
          let after: readonly unknown[] | undefined;
          do {
            const page = await readLegacyPage(e, 'run_journal', after, 500);
            left.push(...page.rows.map((r) => String(r.key)));
            after = page.next;
          } while (after);
        }
        expect(left).not.toContain('roll-1:rollover');
        // The next period the 0.18 run named is the one a rollover asked again hands over to.
        expect((await rolloverRun(toJournal(today.runs), 'roll-1')).newRunId).toBe('roll-1@2');
        await today.close?.();
      } finally {
        await s.close();
      }
    }, false, 180_000);
  }
});
