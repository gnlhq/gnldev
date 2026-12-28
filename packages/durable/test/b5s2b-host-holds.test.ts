// B5-S2b: what a process holds in hand is the store's `host` row (`run_holds`, kind `host`: the organization, the run the
// unit names, the process; its `owner` is what the unit is doing). The promises, asserted through the store:
//   1. a unit held by process A is listed by `gnl pending`'s read (`pendingWork`) from process B;
//   2. when A dies (its liveness is gone) the first process that holds work on that store releases A's rows, once, and
//      B's own live rows are untouched;
//   3. an organization's port lists only its own host rows; the unbound (raw / root journal) port every organization's; a person's port is refused;
//   4. a run's purge leaves no host row of that run (and none of another run is touched).
// SQLite (memory and file) always; Postgres, MySQL, MariaDB and MongoDB when GNL_PG_URL, GNL_MYSQL_URL, GNL_MARIADB_URL,
// GNL_MONGO_URL name a server (skipped visibly otherwise). The two processes of 1 and 2 are two opens of one database, each
// with its own process liveness (so not on the in-memory leg, whose database is its one connection).
import { afterEach, describe, expect } from 'vitest';
import { LEGS, legIt, withFreshStore } from './store/harness.js';
import { SqliteStorage } from '../src/sqlite-storage.js';
import { PostgresStorage } from '../src/postgres-storage.js';
import { MysqlStorage } from '../src/mysql-storage.js';
import { MongoStorage } from '../src/mongo-storage.js';
import { toJournal } from '../src/storage.js';
import type { Storage } from '../src/contract/storage.js';
import { holdWhile, pendingWork, storeLiveness, unbindLiveness } from '../src/index.js';
import { StoreViewRefusedError } from '../src/store/errors.js';
import { journalBridge, orgView, personView } from '../src/store/views.js';
import type { Store } from '../src/store/port.js';
import { scopeOf } from '../src/store-scope.js';
import { admitRun } from './store/tool-calls/fixture.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean | Promise<boolean>, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await cond()) return true; await sleep(25); }
  return cond();
}

const toClose: Storage[] = [];
const journals: unknown[] = [];
afterEach(async () => {
  for (const j of journals.splice(0)) unbindLiveness(j);
  for (const s of toClose.splice(0)) await s.close?.().catch(() => undefined);
});

type Opts = { kind: 'sqlite'; path: string } | { kind: 'postgres' | 'mysql' | 'mariadb'; connectionString: string } | { kind: 'mongodb'; connectionString: string; database?: string };

/** One process's storage over the database `o` names (its own liveness, made on first use). */
async function processOn(o: Opts): Promise<{ storage: Storage; journal: any }> {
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
  const journal = toJournal(s.runs) as any;
  journals.push(journal);
  // As `gnl pending` and the executor do: the store's own liveness is the process's, and stamps what it holds.
  const live = await storeLiveness(journal, { own: () => (s as { processLiveness?: () => never }).processLiveness?.() });
  return { storage: s, journal: Object.assign(journal, { __live: live }) };
}

const hostRows = async (s: Store) => (await s.admission.listHostHolds({})).map((r) => ({ org: r.orgId, run: r.runId, proc: r.processId }));
const never = () => new Promise<never>(() => undefined);

for (const leg of LEGS) describe(`b5s2b host holds on ${leg.name}`, () => {
  const twoProcesses = leg.memory ? 'an in-memory database is one connection: there is no second process to read it' : false;

  legIt(leg, 'a unit held by process A is listed by pending from process B, and gone once A\'s unit settles', async () => {
    const o = (await leg.fresh()).options as unknown as Opts;
    const a = await processOn(o);
    const b = await processOn(o);
    let listed: Awaited<ReturnType<typeof pendingWork>> | undefined;
    let rowsWhileHeld: Array<{ org: string; run: string; proc: string }> = [];
    const { store } = await scopeOf(b.journal, 'test');
    await holdWhile(async () => {
      listed = await pendingWork(b.journal);
      rowsWhileHeld = await hostRows(store);
    }, { journal: a.journal, name: 'run-A1', what: 'the run is executing' });
    expect(rowsWhileHeld, 'the unit is a host row of the store, named by A\'s process').toEqual([{ org: '', run: 'run-A1', proc: a.journal.__live?.id }]);
    expect(listed?.running.map((r) => r.runId), 'B does not list the unit A holds').toEqual(['run-A1']);
    expect(listed?.running[0]?.what).toBe('the run is executing');
    expect(listed?.running[0]?.holder, 'the listing names A, not B').toBe(a.journal.__live?.id);
    expect(listed?.blocking).toBe(true);
    const after = await pendingWork(b.journal);
    expect(after.running, 'A\'s unit settled: nothing is held').toEqual([]);
    expect(after.blocking).toBe(false);
    expect(await hostRows(store), 'and its row is released when it settles').toEqual([]);
  }, twoProcesses, 60_000);

  legIt(leg, 'when A dies, the first holder on the store releases A\'s rows once; B\'s live rows are untouched', async () => {
    const o = (await leg.fresh()).options as unknown as Opts;
    const a = await processOn(o);
    const b = await processOn(o);
    const aLive = a.journal.__live as { id: string; close(): Promise<void> };
    const bLive = b.journal.__live as { id: string };
    expect(aLive.id).not.toBe(bLive.id);
    // A holds two units and never settles them: it dies holding both.
    const heldA = [
      holdWhile(never, { journal: a.journal, name: 'run-A1', what: 'the run is executing' }),
      holdWhile(never, { journal: a.journal, name: 'run-A2', what: 'the run is executing' }),
    ];
    for (const h of heldA) h.catch(() => undefined);
    expect(await until(async () => (await pendingWork(b.journal)).running.length === 2, 10_000), 'B sees both of A\'s units while A lives').toBe(true);
    await aLive.close(); // A is gone: its lock / session ends however the process ends
    expect(await until(async () => !(await pendingWork(b.journal)).blocking, 20_000), 'a dead holder holds nothing').toBe(true);
    const { store } = await scopeOf(b.journal, 'test');
    expect((await hostRows(store)).map((r) => r.proc), 'the dead process\'s rows stay until a process holds work on the store').toEqual([aLive.id, aLive.id]);
    // B holds work: the first holder on its store reclaims the dead process's rows, in the same step as its own take.
    let seenInside: string[] = [];
    let insideRows: Array<{ run: string; proc: string }> = [];
    const rowsOf = async () => (await hostRows(store)).map((r) => ({ run: r.run, proc: r.proc }));
    await holdWhile(async () => {
      seenInside = (await pendingWork(b.journal)).running.map((r) => r.runId);
      insideRows = await rowsOf();
    }, { journal: b.journal, name: 'run-B1', what: 'the run is executing' });
    expect(insideRows, 'A\'s rows are released, B\'s live row is there').toEqual([{ run: 'run-B1', proc: bLive.id }]);
    expect(seenInside, 'only B\'s own unit is listed: the dead A\'s are not').toEqual(['run-B1']);
    expect(await rowsOf(), 'B\'s row went with its unit; nothing of A\'s came back').toEqual([]);
    // B's own LIVE rows are untouched by a later reclaim: B holds a unit, then another process-start pass runs.
    let live: Array<{ run: string; proc: string }> = [];
    const keep = holdWhile(never, { journal: b.journal, name: 'run-B2', what: 'the run is executing' });
    keep.catch(() => undefined);
    expect(await until(async () => (await rowsOf()).length === 1, 10_000), 'B\'s own live unit is written').toBe(true);
    await holdWhile(async () => { live = await rowsOf(); }, { journal: b.journal, name: 'run-B3', what: 'the run is executing' });
    expect(live.map((r) => r.run).sort(), 'B\'s live rows are untouched by the reclaim').toEqual(['run-B2', 'run-B3']);
  }, twoProcesses, 90_000);

  legIt(leg, 'an organization\'s port lists only its own host rows, the unbound port every organization\'s, a person\'s port is refused', () => withFreshStore(leg, async (s) => {
    // The raw store port names the organization itself (`''`: the root scope).
    const take = (orgId: string, runId: string, processId: string) => s.admission.takeHold({ orgId, runId, kind: 'host', processId, owner: 'the run is executing', token: `t-${orgId}-${runId}`, ttlMs: 60_000 });
    for (const [org, run, proc] of [['', 'root-run', 'p1'], ['acme', 'acme-run', 'p1'], ['acme', 'acme-run-2', 'p2'], ['globex', 'globex-run', 'p2']] as const) {
      expect(await take(org, run, proc), `${org}/${run} was not taken`).toBe('taken');
    }
    const list = async (via: unknown) => (await s.admission.listHostHolds(via === undefined ? {} : { via })).map((r) => `${r.orgId}/${r.runId}/${r.processId}`);
    const everyOrganization = ['/root-run/p1', 'acme/acme-run/p1', 'acme/acme-run-2/p2', 'globex/globex-run/p2'];
    expect(await list(undefined), 'the raw store port lists every organization\'s, ordered by organization, run, process').toEqual(everyOrganization);
    expect(await list(journalBridge(s)), 'so does the unbound journal\'s port').toEqual(everyOrganization);
    expect(await list(orgView(s, 'acme')), 'an organization lists its own and no other').toEqual(['acme/acme-run/p1', 'acme/acme-run-2/p2']);
    expect(await list(orgView(s, 'globex'))).toEqual(['globex/globex-run/p2']);
    expect(await list(orgView(s, 'nobody')), 'an organization with no row lists none').toEqual([]);
    await expect(s.admission.listHostHolds({ via: personView(orgView(s, 'acme'), 'ann') }), 'a person\'s port was served').rejects.toBeInstanceOf(StoreViewRefusedError);
    await expect(s.admission.listHostHolds({ via: personView(journalBridge(s), 'ann') }), 'a person\'s port over the unbound journal was served').rejects.toBeInstanceOf(StoreViewRefusedError);
  }));

  legIt(leg, 'a run\'s purge leaves no host row of that run, in the root or an organization, and touches no other run\'s', () => withFreshStore(leg, async (s) => {
    for (const [org, run] of [['', 'r-root'], ['', 'r-keep'], ['acme', 'r-acme']] as const) await admitRun(s, org, run);
    const take = (orgId: string, runId: string, processId: string) => s.admission.takeHold({ orgId, runId, kind: 'host', processId, owner: 'the run is executing', token: `t-${runId}-${processId}`, ttlMs: 60_000 });
    await take('', 'r-root', 'p1');
    await take('', 'r-root', 'p2'); // two processes hold the same run
    await take('', 'r-keep', 'p1');
    await take('acme', 'r-acme', 'p1');
    expect((await hostRows(s)).length).toBe(4);
    await s.cancel.purgeRun({ orgId: '', runId: 'r-root', allowUnfinished: true });
    expect((await hostRows(s)).filter((r) => r.run === 'r-root'), 'the purged run left a host row').toEqual([]);
    expect((await hostRows(s)).map((r) => `${r.org}/${r.run}`).sort(), 'another run\'s rows were touched').toEqual(['/r-keep', 'acme/r-acme']);
    await s.cancel.purgeRun({ orgId: 'acme', runId: 'r-acme', allowUnfinished: true });
    expect((await hostRows(s)).map((r) => `${r.org}/${r.run}`), 'the organization\'s purged run left a host row').toEqual(['/r-keep']);
  }));
});
