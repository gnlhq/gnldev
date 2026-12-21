// Decision K-2, the frozen limits of a run (`<runId>:cfg:limits`). Two sides of one promise:
//   R1 a run whose recorded limits are present keeps them across an explicit resume and across a takeover;
//   R2 a neighbour's purge (`<runId>:cfg`) cannot take a run's limits away. Since S2.3 the limits are columns of the
//      run's own row in the store, so the deletion hole measured on main 7cfef901 (komsu-E-olcum.md) is closed by
//      construction. A run whose limit columns are emptied by hand in the database is NOT covered: that state is
//      reachable only by a manual edit, and the promise "a run born with limits never continues without them"
//      was withdrawn for it (owner ruling 2026-12-07; CHANGELOG, Breaking).
// Stores: SQLite, Postgres and MySQL (the last two run when GNL_PG_URL / GNL_MYSQL_URL are set).
import { describe, it, expect, afterEach } from 'vitest';
import { Rig, PG_BASE, RUN, untilEnded, post, getJson, effectCount, type Store } from './detached/k2-limits.js';
import { SqliteStorage } from '../src/sqlite-storage.js';
import { PostgresStorage } from '../src/postgres-storage.js';
import { MysqlStorage } from '../src/mysql-storage.js';
import { scopeOf } from '../src/store-scope.js';
import { protectionsRecordOf } from '../src/store/admission/rules.js';

// PL135 (B3, kararlar-ek.md IN10 (a)): the run's frozen limits are the limit columns of `run_details`, not a
// `<runId>:cfg:limits` journal row. They are read from the store itself, in this process, as the limits the record held.
// A neighbour's purge (`<runId>:cfg`) or a `deletePrefix` of the old key reaches no limit any more. Limit columns
// emptied by hand are not covered here (owner ruling 2026-12-07, R2); the state an upgraded 0.18 run whose limits
// record could not be read is left in (a frozen input beside a NULL `limits_source`) is refused at every entry with
// RunLimitsUnreadableError (ruling O-1; store/admission/rules.ts `rebuildRecord`, run.ts `resolveProtections`).
async function recordedLimits(s: Store): Promise<unknown> {
  const st: any = s.kind === 'sqlite' ? new SqliteStorage(s.where) : s.kind === 'mysql' ? new MysqlStorage({ connectionString: s.where }) : new PostgresStorage({ connectionString: s.where });
  try {
    const sc = await scopeOf(st.runs, 'k2-r');
    const cols = await sc.store.admission.readRunLimits({ ...sc.at, runId: RUN });
    return cols === undefined ? null : (protectionsRecordOf(cols) as { limits?: unknown }).limits ?? null;
  } finally { await st.close?.(); }
}

const rig = new Rig();
afterEach(() => rig.done());
const AFTER_CALL = (k: number) => `toolCalls.endCall:${k + 1}:after`;
const KINDS = [['sqlite', true], ['postgres', !!PG_BASE], ['mysql', !!process.env.GNL_MYSQL_URL]] as const;

/** Born with maxToolCalls 2; the first process dies right after its first side effect. Returns the store. */
async function bornThenDied(kind: 'sqlite' | 'postgres' | 'mysql'): Promise<Store> {
  const s = rig.store(kind);
  const a = await rig.node(s, { K2_SWEEP_MS: '0', K2_CRASH_STORE: AFTER_CALL(0) });
  await post(a, '/run', { runId: RUN, limits: { maxToolCalls: 2 } }).catch(() => undefined);
  await a.exited;
  return s;
}
const resumeNoLimits = async (s: Store) => {
  const b = await rig.node(s, { K2_SWEEP_MS: '0' });
  const r = await (await post(b, '/resume', { runId: RUN })).json();
  return { b, r };
};

for (const [kind, on] of KINDS) {
  const gate = it.skipIf(!on);
  describe(`[${kind}] R1 the recorded limits are present`, () => {
    gate('the record exists after the first side effect, and an explicit resume that passes no limits keeps it: at most 2 side effects', { timeout: 60_000 }, async () => {
      const s = await bornThenDied(kind);
      const c = await rig.node(s, { K2_SWEEP_MS: '0' });
      expect((await getJson(c, `/limits-record?runId=${RUN}`)), 'the frozen limits are in the store').not.toBeNull();
      expect(await recordedLimits(s), 'the frozen limits are in the store').toEqual({ maxToolCalls: 2 });
      const { r } = await resumeNoLimits(s);
      if (r.threw !== undefined) expect(r.threw, `the resume failed for another reason: ${r.msg}`).toBe('RunLimitExceededError');
      expect(effectCount(s), 'side effects after the resume').toBeLessThanOrEqual(2);
    });

    gate('a takeover that is given nothing keeps them: at most 2 side effects', { timeout: 60_000 }, async () => {
      const s = await bornThenDied(kind);
      const b = await rig.node(s, { K2_SWEEP_MS: '200' });
      await untilEnded(b, 'the takeover to end the run');
      expect(effectCount(s), 'side effects after the takeover').toBeLessThanOrEqual(2);
    });
  });

  describe(`[${kind}] R2 a neighbour's purge leaves the limits`, () => {
    // The limits are the run's own row's columns, so purging a neighbour id must leave them and the resume stays bounded.
    gate('through the neighbour: purging the run `<runId>:cfg` leaves the limits; resume then stays bounded', { timeout: 60_000 }, async () => {
      const s = await bornThenDied(kind);
      const c = await rig.node(s, { K2_SWEEP_MS: '0' });
      // The neighbour need not be a real run today: the operator/erasure path purges any id (komsu-E-olcum.md).
      await post(c, '/purge', { runId: `${RUN}:cfg` });
      expect(await getJson(c, `/limits-record?runId=${RUN}`), 'the limits after the purge of the neighbour').not.toBeNull();
      expect(await recordedLimits(s), 'the limits as the record held them, after the purge of the neighbour').toEqual({ maxToolCalls: 2 });
      const r = await (await post(c, '/resume', { runId: RUN })).json();
      expect(effectCount(s), `side effects after the purge of the neighbour (the resume answered ${JSON.stringify(r).slice(0, 120)})`).toBeLessThanOrEqual(2);
    });
  });
}
