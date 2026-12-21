// ADR-0002 point 3: `runOwnerOf` is the ONE answer to "does this run exist, and whose is it", and
// `decideRunAccess` the one rule on it. These pin the answer in every record state (normal, ownerless,
// record missing with rows present, unreadable), the `_v` rule, the bounded probe, and the decisions.
import { describe, it, expect, afterEach } from 'vitest';
import { seedNetworkRecord } from './fixtures/network-records.js';
import { InMemoryJournal, runKeys } from '../src/journal.js';
import { served018 } from './store/upgrade/fixture.js';

const served: Array<{ close(): Promise<void> }> = [];
afterEach(async () => { for (const s of served.splice(0)) await s.close().catch(() => undefined); });
import { stampFormat } from '../src/format.js';
import { appendLog } from '../src/durable-log.js';
import { acquireRunLock } from '../src/run-lock.js';
import { seedTombstoneOnStore } from './store-seed.js';
import { scopeOf } from '../src/store-scope.js';
import { engineOf } from '../src/store/port.js';
import { freezeInput as fixtureFreeze } from './store/admission/fixture.js';
import { withSubjectJournal } from '../src/subject-view.js';
import { birthBeforeStoreWrite, bornOnFirstWrite, runOwnerOf, decideRunAccess, decideRun, admitRun, claimRunOwner, user, STAFF, UNKNOWN, type Caller, type RunOwner } from '../src/run-identity.js';

const AYSE = user('ayse');
const MALLORY = user('mallory');
const CALLERS: Record<string, Caller> = { ayse: AYSE, mallory: MALLORY, staff: STAFF, unknown: UNKNOWN };

/**
 * `count` step rows of `kind` under `runId` and NO `runs` row (the rows a deleted run's id could be left holding: the
 * store keeps no foreign key from a run's rows to its `runs` row), written straight through the store's connection.
 */
async function orphanSteps(j: InMemoryJournal, runId: string, kind: string, count = 1): Promise<void> {
  const engine = engineOf((await scopeOf(j, 'test')).store) as unknown as { query: (sql: string, p?: readonly unknown[]) => Promise<unknown> };
  await engine.query(
    `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ${count - 1}) ` +
    `INSERT INTO "gnl_steps" ("org_id","owner_kind","owner_id","step_key","kind","state","claim_started_at","attempts","created_at") ` +
    `SELECT '', 'run', ?, '${kind}:' || i, '${kind}', 'succeeded', 1, 1, 1 FROM n`,
    [runId],
  );
}

/**
 * A journal whose owner reads fail, as a store that is down would (PL135). The owner is the store's `runs` row now (B3),
 * so the journal stays the store's own (it keeps its port) and its connection fails the read of that row; a hand-made
 * Proxy over it has no port and is refused with StorePortMissingError, not with the store's error.
 */
async function failing(j: InMemoryJournal): Promise<InMemoryJournal> {
  const engine = engineOf((await scopeOf(j, 'test')).store) as unknown as { query: (sql: string, p?: readonly unknown[]) => Promise<unknown> };
  const send = engine.query.bind(engine);
  engine.query = async (sql, p) => {
    if (/SELECT r\.owner_kind/.test(sql)) throw new Error('EIO (injected)');
    return send(sql, p);
  };
  return j;
}

/** A run's input frozen on the store (the agent run's freeze; `kind` reads `agent` only once it is frozen, PL107c). */
async function freeze(j: InMemoryJournal, runId: string, input: Record<string, unknown>): Promise<void> {
  await fixtureFreeze((await scopeOf(j, 'test')).store, '', runId, input);
}

describe('runOwnerOf: every record state', () => {
  it('normal: a stamped record names its owner', async () => {
    const j = new InMemoryJournal();
    await claimRunOwner(j, 'r', AYSE, { prompt: 'x' });
    await freeze(j, 'r', { prompt: 'x' }); // an agent run's kind reads `agent` once its input is frozen (PL107c)
    const o = await runOwnerOf(j, 'r');
    expect(o).toMatchObject({ state: 'owned', owner: { kind: 'user', id: 'ayse' }, kind: 'agent', recorded: true });
  });

  it('ownerless: a run born with no end user is staff\'s (or unknown\'s), and SAYS so', async () => {
    const j = new InMemoryJournal();
    await claimRunOwner(j, 'r-staff', STAFF, { workflow: 'w' });
    await claimRunOwner(j, 'r-anon', UNKNOWN, { prompt: 'x' });
    expect(await runOwnerOf(j, 'r-staff')).toMatchObject({ state: 'owned', owner: { kind: 'staff' }, kind: 'workflow' });
    expect(await runOwnerOf(j, 'r-anon')).toMatchObject({ state: 'owned', owner: { kind: 'unknown' } });
  });

  it('a network record present: the run EXISTS — never "not started" (the store holds a record only under a run it has born)', async () => {
    const j = new InMemoryJournal();
    const ctx = { journal: j, runId: 'r' }; bornOnFirstWrite(ctx);
    await birthBeforeStoreWrite(ctx.journal, 'r'); // what a primitive's first record births
    await seedNetworkRecord(j, 'r', { kind: 'route', iteration: 0 }, { action: 'route', agent: 'a', task: 't' }, { born: false });
    expect(await runOwnerOf(j, 'r')).toMatchObject({ state: 'owned' });
  });

  // PL135, RULED DIFFERENCE (kararlar-ek.md, B3 closing, behaviour difference (1) and §9g.1 (2) "presence = the runs
  // row"): an id with rows but no `runs` row is `missing`; 0.18 read it as staff's, not recorded. The engine writes
  // no run's rows without its `runs` row any more (the birth witness), and a 0.18 store's such ids are the upgrade's.
  it('record missing, rows present: no `runs` row is no run (ruled: presence = the runs row)', async () => {
    // The rows a run keeps in the store (a model step, a workflow step, a network step, a processor step) with no `runs` row.
    for (const kind of ['model', 'workflow', 'network', 'processor']) {
      const j = new InMemoryJournal();
      await orphanSteps(j, 'r', kind);
      expect(await runOwnerOf(j, 'r'), kind).toEqual({ state: 'missing' });
    }
    // (0.18's tool-call key, `<run>:wf:<step>`, `<run>:outcome` and the `wfrun:` registry row are rows of the `runs` row
    // and the step/call tables now: there is no separate registry row that could stand without the run.)
  });

  it('a `:`-prefix of another run\'s id is NOT occupied: the store reads the exact id (ruled: presence = the runs row)', async () => {
    // 0.18 listed keys under `team:` and read the prefix as taken; the `runs` row is keyed by the exact id.
    // RULED DIFFERENCE: kararlar-ek.md "PL135 review fixes", review finding 10 (design: the `runOwnerOf` reader row).
    const j = new InMemoryJournal();
    await claimRunOwner(j, 'team:1', AYSE, { workflow: 'w' });
    expect(await runOwnerOf(j, 'team:1')).toMatchObject({ state: 'owned', owner: { kind: 'user', id: 'ayse' } });
    expect(await runOwnerOf(j, 'team')).toEqual({ state: 'missing' });
    expect(await runOwnerOf(j, 'tea')).toEqual({ state: 'missing' });
  });

  it('bookkeeping written before a run starts (lock, lessons, inherited taint) or after it is swept is not a row', async () => {
    const j = new InMemoryJournal();
    // The store's forms of that bookkeeping: the lock a name holds (a `run_holds` row) and the `swept` tombstone.
    expect(await acquireRunLock(j, 'r', 'w', 5_000)).not.toBeNull();
    await seedTombstoneOnStore(j, 'r');
    expect(await runOwnerOf(j, 'r')).toEqual({ state: 'missing' });
  });

  it('unreadable: the store\'s failure is reported, not read as "missing"', async () => {
    const j = new InMemoryJournal();
    await claimRunOwner(j, 'r', AYSE, { prompt: 'x' });
    const o = await runOwnerOf(await failing(j), 'r');
    expect(o.state).toBe('unreadable');
    expect((o as { error: Error }).error.message).toMatch(/EIO/); // the store's own error, not a missing port
  });

  // PL135, RULED (kararlar-ek.md PL98c: `_v` is dropped; B3 closing difference (1): presence = the runs row): the owner
  // is the `runs` row, not `<x>:input`. A caller's payload put under `<x>:input` (what `appendLog(j, 'r', …, 'input')`
  // writes), stamped or not, is no row, so it names nobody AND is no run: the id reads `missing`. RULED DIFFERENCE:
  // kararlar-ek.md "PL135 review fixes", review finding 10 (design: the `_v` row, DROPPED; the `runOwnerOf` reader row).
  it('the `_v` rule: a caller\'s payload under `<x>:input` names nobody — the id is not a run', async () => {
    const j = new InMemoryJournal();
    await appendLog(j, 'r', { resourceId: 'mallory', prompt: 'planted' }, 'input');
    const o = await runOwnerOf(j, 'r');
    expect(o).toEqual({ state: 'missing' });
    expect(decideRunAccess(o, MALLORY)).toBe('missing');
    // The same bytes, stamped by the journal, name no owner either (they were an owner only while the record was the owner).
    await appendLog(j, 's', stampFormat({ resourceId: 'mallory', prompt: 'x' }), 'input');
    expect(await runOwnerOf(j, 's')).toEqual({ state: 'missing' });
  });

  it('refuses an end user\'s VIEW: a decision reads the raw journal', async () => {
    const j = new InMemoryJournal();
    await claimRunOwner(j, 'r', AYSE, { prompt: 'x' });
    await expect(runOwnerOf(withSubjectJournal(j, 'ayse') as never, 'r')).rejects.toThrow(/VIEW/);
  });
});

describe('runOwnerOf: the probe is bounded', () => {
  // PL135: the spy sits on the store-made journal itself (a hand-made Proxy has no store port and is refused). The
  // owner is the store's `runs` row now, read by key: a probe of the journal's key space no longer exists, so the
  // bound is stronger than "one limited listing" — NO listing at all, however many keys the neighbours hold.
  async function spying(j: InMemoryJournal) {
    const engine = engineOf((await scopeOf(j, 'test')).store) as unknown as { query: (sql: string, p?: readonly unknown[]) => Promise<unknown> };
    const send = engine.query.bind(engine);
    const calls: string[] = [];
    engine.query = async (sql, p) => { calls.push(sql); return send(sql, p); };
    return { proxy: j, calls };
  }

  it('a new run id costs ONE statement, however many rows its neighbours hold', async () => {
    const j = new InMemoryJournal();
    await claimRunOwner(j, 'big', AYSE, { workflow: 'w' });
    await orphanSteps(j, 'big', 'model', 5_000); // the neighbour's rows: they exist before the spy looks
    const { proxy, calls } = await spying(j);
    expect(await runOwnerOf(proxy, 'fresh')).toEqual({ state: 'missing' });
    expect(calls.length).toBe(1); // 0.18: one LIMITED listing each; now one keyed read of the `runs` row
    expect(await runOwnerOf(proxy, 'big')).toMatchObject({ state: 'owned' });
    expect(calls.length).toBe(2);
  });

  it('a recorded run is answered by its record alone (one statement, however many rows it holds)', async () => {
    const j = new InMemoryJournal();
    await claimRunOwner(j, 'r', AYSE, { prompt: 'x' });
    await orphanSteps(j, 'r', 'model', 100);
    const { proxy, calls } = await spying(j);
    expect(await runOwnerOf(proxy, 'r')).toMatchObject({ state: 'owned', owner: { id: 'ayse' } });
    expect(calls.length).toBe(1);
  });

});

describe('decideRunAccess: the one rule', () => {
  const owned = (owner: Caller): RunOwner => ({ state: 'owned', owner, kind: 'agent', recorded: true });
  const cases: Array<[string, RunOwner, Record<keyof typeof CALLERS, 'allow' | 'deny' | 'missing'>]> = [
    ['missing', { state: 'missing' }, { ayse: 'missing', mallory: 'missing', staff: 'missing', unknown: 'missing' }],
    ['ayse\'s', owned(AYSE), { ayse: 'allow', mallory: 'deny', staff: 'allow', unknown: 'deny' }],
    ['staff\'s (ownerless)', owned(STAFF), { ayse: 'deny', mallory: 'deny', staff: 'allow', unknown: 'deny' }],
    ['unknown\'s', owned(UNKNOWN), { ayse: 'deny', mallory: 'deny', staff: 'allow', unknown: 'allow' }],
    ['unreadable', { state: 'unreadable', error: new Error('EIO') }, { ayse: 'deny', mallory: 'deny', staff: 'deny', unknown: 'deny' }],
  ];
  for (const [name, owner, expected] of cases) {
    it(`a run that is ${name}`, () => {
      for (const [who, c] of Object.entries(CALLERS)) expect(decideRunAccess(owner, c), who).toBe(expected[who as keyof typeof CALLERS]);
    });
  }

  it('decideRun reads and decides in one call', async () => {
    const j = new InMemoryJournal();
    await claimRunOwner(j, 'r', AYSE, { prompt: 'x' });
    expect(await decideRun(j, 'r', AYSE)).toBe('allow');
    expect(await decideRun(j, 'r', MALLORY)).toBe('deny');
    expect(await decideRun(j, 'nope', MALLORY)).toBe('missing');
  });
});

describe('admitRun: the entry every run kind shares', () => {
  it('a new run is born with its caller as owner — ownerless too', async () => {
    const j = new InMemoryJournal();
    expect((await admitRun(j, 'a', AYSE, { workflow: 'w' })).acting).toEqual(AYSE);
    expect((await admitRun(j, 'b', UNKNOWN, { workflow: 'w' })).acting).toEqual(UNKNOWN);
    expect(await runOwnerOf(j, 'a')).toMatchObject({ owner: { kind: 'user', id: 'ayse' } });
    expect(await runOwnerOf(j, 'b')).toMatchObject({ owner: { kind: 'unknown' } });
  });

  it('a re-entry acts for the RECORDED owner; a caller who may not act is refused and nothing is written', async () => {
    const j = new InMemoryJournal();
    await admitRun(j, 'a', AYSE, { workflow: 'w' });
    expect((await admitRun(j, 'a', STAFF, { workflow: 'w' })).acting).toEqual(AYSE);
    await expect(admitRun(j, 'a', MALLORY, { workflow: 'w' })).rejects.toMatchObject({ name: 'RunOwnerMismatchError' });
    await expect(admitRun(j, 'a', UNKNOWN, { workflow: 'w' })).rejects.toMatchObject({ name: 'RunOwnerMismatchError' });
  });

  // PL135 review finding 1: the security fact is kept. An id whose rows remain with no `runs` row (orphan data) must
  // never expose those rows to an end user: either the birth is refused (0.18: RunOwnerMismatchError, nothing claimed),
  // or, if it is born for the caller, the caller reads none of the earlier rows (the subject view's `get`/`readRun`).
  // OWNER DECISION (4 Dec 2026, kararlar-ek.md "orphan data with no store row is closed to staff") and the coordinator's
  // ruling on it: such rows exist only in an upgraded 0.18 store, so they are written to a 0.18 store and upgraded (the
  // upgrade gives the id its STAFF row). A row deleted on a live store is store corruption: presence = the `runs` row
  // (the cells above). Assertions unchanged; staff is admitted at the end.
  it('rows with no `runs` row are never exposed to an end user: refused, or born without the earlier rows', async () => {
    const w = await served018(async (o) => { await o.put(runKeys.model('legacy', 0), { content: 'STAFF-SECRET' }); });
    served.push(w);
    const j = w.journal as unknown as InMemoryJournal;
    await rowsNeverExposed(j);
    expect((await admitRun(j, 'legacy', STAFF, { prompt: 'x' })).acting).toMatchObject({ kind: 'staff' });
  });

  /** The cell's fact, as it was written (PL135 review finding 1). */
  async function rowsNeverExposed(j: InMemoryJournal): Promise<void> {
    const born = await admitRun(j, 'legacy', MALLORY, { prompt: 'x' }).then(() => true, (e: Error) => {
      expect(e).toMatchObject({ name: 'RunOwnerMismatchError' });
      return false;
    });
    if (!born) {
      expect(await runOwnerOf(j, 'legacy')).not.toMatchObject({ state: 'owned', owner: { kind: 'user', id: 'mallory' } });
      return;
    }
    const view = withSubjectJournal(j, 'mallory');
    expect(await view.get('legacy:model:0')).toBeUndefined();
    expect(JSON.stringify(await view.readRun('legacy'))).not.toContain('STAFF-SECRET');
  }

  it('an unreadable owner refuses with the store\'s own error', async () => {
    const j = new InMemoryJournal();
    await admitRun(j, 'a', AYSE, { workflow: 'w' });
    await expect(admitRun(await failing(j), 'a', AYSE, { workflow: 'w' })).rejects.toThrow(/EIO/);
  });

  it('the refusal names nobody in its sentence', async () => {
    const j = new InMemoryJournal();
    await admitRun(j, 'a', AYSE, { workflow: 'w' });
    const e = await admitRun(j, 'a', MALLORY).catch((x: Error) => x);
    expect(String((e as Error).message)).not.toContain('ayse');
    expect(String((e as Error).message)).not.toContain('mallory');
  });
});
