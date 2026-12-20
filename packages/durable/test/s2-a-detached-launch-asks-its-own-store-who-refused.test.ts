// S-2 gate scope, ruling R-E: a DETACHED LAUNCH that did not run is marked `released` (waits for `gnl upgrade`) only when
// the launch's OWN store (the executor's `journal`) refuses. When the own store serves and the refusal came from
// elsewhere (the launch touched a second, un-upgraded store), the other branches decide: a run with no past leaves no
// record (deleted); a run with a past is parked. The error's code alone (`upgrade_required`) decides nothing.
//
// Real stores only (SQLite file always, Postgres when GNL_PG_URL is set, via the K-7a due-store helper): the launch is
// a real `runDurable` against the store that refuses. The record is read from the executor's own journal.
//
// PROPOSED SURFACE: none new.
import { describe, it, expect, afterEach, afterAll, vi, beforeAll } from 'vitest';
import { claimRunOwner, runDurable, toJournal, user, DetachedRuns, inMemoryLiveness } from '../src/index.js';
import { execRowOf } from './fixtures/exec-store.js';
import { newDueStore, seedRuns, kindsAvailable, closeAdmin, type DueStore, type Kind } from './k7a/due-store.js';
import { createMockModel, finalTextResult } from './mock.js';

beforeAll(() => { vi.spyOn(console, 'warn').mockImplementation(() => {}); });
const stores: DueStore[] = [];
afterEach(async () => { for (const s of stores.splice(0)) await s.drop(); });
afterAll(async () => { await closeAdmin(); });
const T = { timeout: 60_000 };

/**
 * A store this version created (its mark written by one birth), released; `due` is a 0.18 store nobody upgraded (written by the real
 * 0.18 package, `seedRuns` with `upgrade: false`: opening it is refused until `upgrade()`).
 * `withRun`: run `r1` is begun while the store still serves (a due store refuses a birth), so its executor has a run to carry.
 */
async function store(kind: Kind, due: boolean, withRun = false): Promise<DueStore> {
  const s = await newDueStore(kind); stores.push(s);
  if (due) {
    await seedRuns(s, { live: withRun ? ['store-created', 'r1'] : ['store-created'], swept: [] }, { upgrade: false });
    return s;
  }
  const first = s.open();
  await claimRunOwner(toJournal(first.runs) as never, 'store-created', user('ayse'));
  if (withRun) await claimRunOwner(toJournal(first.runs) as never, 'r1', user('ayse'));
  await s.release();
  return s;
}
/** One start of run `r1` on an executor over `own`, whose launch begins a durable run on `launchOn`. Returns the execution record left behind. */
async function startedOn(own: DueStore, launchOn: DueStore): Promise<any> {
  const ownStorage = own.open();
  const other = launchOn === own ? ownStorage : launchOn.open();
  const runs = new DetachedRuns({ journal: toJournal(ownStorage.runs), liveness: inMemoryLiveness(), resume: () => { throw new Error('no takeover here'); }, sweepMs: 0 });
  const model = createMockModel(async () => finalTextResult('done'));
  const launch = (signal: AbortSignal) => runDurable({ journal: toJournal(other.runs), runId: 'r1', model, prompt: 'go', caller: user('ayse'), abortSignal: signal } as never);
  try { await runs.start({ runId: 'r1', launch: launch as never }); } catch { /* the refusal may leave start() */ }
  await new Promise((r) => setTimeout(r, 50));
  const row = await execRowOf(toJournal(ownStorage.runs), 'r1');
  await runs.close();
  return row === undefined ? undefined : { status: row.execStatus, owner: row.holderProcessId ?? undefined };
}

describe.each(kindsAvailable())('S-2 R-E: a detached launch asks its own store who refused — %s', (kind: Kind) => {
  it('own store SERVES, the launch is refused by a second un-upgraded store: the record is NOT released (a run with no past leaves no record)', T, async () => {
    const own = await store(kind, false, true);
    const second = await store(kind, true);
    const rec = await startedOn(own, second);
    expect(rec?.status, 'the refusal of ANOTHER store released the record: no sweep would ever settle it').not.toBe('released');
  });

  // (The case 'the launch\'s OWN store refuses, un-upgraded: the record is released' is gone: a store of an earlier format is
  // not served at all (CHANGELOG, "A store of an earlier format is not served at all"), so nothing is launched on it; the holder
  // is an-earlier-store-is-changed-only-by-its-upgrade.test.ts, W1/W5.)
});
