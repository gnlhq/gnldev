// The runs a retention sweep KEEPS do not use up its `limit`. A pick read the first `limit` due runs by id and the ones it
// kept counted, so enough kept trees in front (an owner holds them, they wait on a person, …) kept every later due tree
// from ever being swept, pass after pass. For each reason a tree is kept: every due tree goes in as many passes as its
// number needs, no kept tree loses a row, and the preview of a pass names exactly what the pass then takes.
import { describe, it, expect } from 'vitest';
import { toJournal, failRunOnStore, type Storage } from '../src/index.js';
import { scopeOf } from '../src/store-scope.js';
import type { Store } from '../src/store/port.js';
import { STORES } from './cancel-test-stores.js';
import { everything } from './flagged-run.js';
import { setFlag, setRunState } from './store/cancel/fixture.js';
import { setAgo } from './store/queue/fixture.js';

const DAY = 86_400_000;
const OLD = 40 * DAY;
const LONG = 900_000;

async function rig(make: () => Promise<Storage>) {
  const storage = await make();
  const journal = toJournal(storage.runs as never) as never;
  const scope = await scopeOf(journal as object, 'limit-test');
  const store = scope.store as unknown as Store;
  const org = (scope.at as { orgId?: string }).orgId ?? '';
  const age = async (id: string, ms: number, cols: string[]) => { for (const c of cols) await setAgo(store, 'runs', { org_id: org, run_id: id }, c, ms); };
  const born = async (id: string, parent?: string) => (await store.admission.admit({ orgId: org, runId: id, caller: { kind: 'unknown' }, kind: 'agent', startedBy: parent ? 'sub_agent' : 'direct', entityName: 'b', ...(parent ? { parentRunId: parent, requestRootId: parent, familyRootId: parent } : {}) } as never)).attemptEpoch;
  const ended = async (id: string, ms = OLD, parent?: string) => {
    expect(await failRunOnStore(journal, id, await born(id, parent), new Error('declined'))).toBe('failed');
    await age(id, ms, ['ended_at', 'last_activity_at', 'created_at']);
  };
  const ids = async () => (await everything(journal)).filter((l) => l.startsWith('runs|')).map((l) => l.slice(5).split(' ¦ ').find((x) => x.startsWith('run_id='))!.slice(7)).sort();
  /** Every row that names a kept run (`a<n>`), or a run under one (a tombstone's `key_id=a8…` is no run). */
  const keptRows = async () => (await everything(journal)).filter((l) => /=a\d\b/.test(l));
  /** One pass; what its preview said is what it took. */
  const pass = async (limit: number, mode: 'delete' | 'end-first' = 'delete') => {
    const input = { orgId: org, mode, olderThanMs: 30 * DAY, limit };
    const said = mode === 'delete' ? await store.cancel.previewSweep(input as never) : undefined;
    const did = await store.cancel.sweepRuns(input as never);
    if (said) expect({ purged: said.wouldPurge.map((x) => x.runId), scanned: said.scanned, held: said.skippedHeld, ghosts: said.skippedGhosts ?? [], suspended: said.keptSuspended })
      .toEqual({ purged: did.purged, scanned: did.scanned, held: did.skippedHeld, ghosts: did.skippedGhosts ?? [], suspended: did.keptSuspended });
    return did.purged;
  };
  return { store, org, born, ended, ids, keptRows, pass };
}
type Rig = Awaited<ReturnType<typeof rig>>;

/** Why an old, ended run is kept. */
const REASONS: Array<[string, (r: Rig, id: string) => Promise<unknown>]> = [
  ['an owner holds it', (r, id) => setFlag(r.store, r.org, id, 'held_by_owner', true)],
  ['an owner holds a run under it', async (r, id) => { await r.ended(`${id}.c`, OLD, id); await setFlag(r.store, r.org, `${id}.c`, 'held_by_owner', true); }],
  ['no owner of it is recorded', (r, id) => setFlag(r.store, r.org, id, 'owner_recorded', false)],
  ['it waits on a person', (r, id) => setRunState(r.store, r.org, id, { suspendedCount: 1 })],
  ['a run under it ended a day ago', (r, id) => r.ended(`${id}.c`, DAY, id)],
  ['a run under it is being executed', (r, id) => r.born(`${id}.c`, id)],
];

describe.each(STORES)('the sweep\'s limit and the runs it keeps — %s', (_name, make) => {
  describe.each(REASONS)('kept because %s', (_why, keep) => {
    it.each(['delete', 'end-first'] as const)('%s: seven kept trees in front of five due ones, limit 3: the due ones go in two passes, the kept keep every row', async (mode) => {
      const r = await rig(make);
      for (let k = 0; k < 7; k++) { await r.ended(`a${k}`); await keep(r, `a${k}`); }
      for (let k = 0; k < 5; k++) await r.ended(`z${k}`);
      const kept = await r.keptRows();
      expect(await r.pass(3, mode)).toEqual(['z0', 'z1', 'z2']);
      expect(await r.pass(3, mode)).toEqual(['z3', 'z4']);
      expect(await r.pass(3, mode)).toEqual([]);
      expect(await r.keptRows()).toEqual(kept);
    });
  });

  it('more kept trees in front than one page of a pick reads, kept ones between the due, limit 1: one due tree goes in each pass, with its children', async () => {
    const r = await rig(make);
    for (let k = 0; k < 230; k++) { const id = `a${String(k).padStart(3, '0')}`; await r.ended(id); await setFlag(r.store, r.org, id, 'held_by_owner', true); }
    for (const id of ['m', 'z']) { await r.ended(id); await r.ended(`${id}.c`, OLD, id); }
    await r.ended('n'); await setFlag(r.store, r.org, 'n', 'held_by_owner', true);
    expect(await r.pass(1)).toEqual(['m.c', 'm']);
    expect(await r.pass(1)).toEqual(['z.c', 'z']);
    expect(await r.pass(1)).toEqual([]);
    expect(await r.ids()).toHaveLength(231);
  }, LONG);
});
