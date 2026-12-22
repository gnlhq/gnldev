// S-2 gate scope, ruling T6: the other rules come first at a DETACHED LAUNCH. A launch whose error has code `run_erased`
// (or `run_canceled`) and ALSO carries an own-store upgrade refusal as its `cause`: the record is deleted as for a plain
// `run_erased`, not released. The own-store refusal is the REAL one (a `runDurable` on the executor's own un-upgraded
// store, caught in the launch and wrapped); the wrapping error is built by the launch, as the sibling file's launches
// throw: no real code path produces an erased error whose cause is the gate's refusal.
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
 * `withRun`: run `r1` is begun while the store still serves, so its executor has a run to carry.
 * (An OWN store of an earlier format is not served at all, CHANGELOG "A store of an earlier format is not served at all"; the
 * live case is a SECOND, un-upgraded store the launch touches.)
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

async function startedWithWrapped(own: DueStore, launchOn: DueStore, code: string): Promise<any> {
  const ownStorage = own.open();
  const other = launchOn.open();
  const runs = new DetachedRuns({ journal: toJournal(ownStorage.runs), liveness: inMemoryLiveness(), resume: () => { throw new Error('no takeover here'); }, sweepMs: 0 });
  const model = createMockModel(async () => finalTextResult('done'));
  const launch = async (signal: AbortSignal) => {
    try { return await runDurable({ journal: toJournal(other.runs), runId: 'r1', model, prompt: 'go', caller: user('ayse'), abortSignal: signal } as never); }
    catch (cause) { throw Object.assign(new Error(`the run is over (${code})`), { code, cause }); }
  };
  try { await runs.start({ runId: 'r1', launch: launch as never }); } catch { /* may leave start() */ }
  await new Promise((r) => setTimeout(r, 50));
  const row = await execRowOf(toJournal(ownStorage.runs), 'r1');
  await runs.close();
  return row === undefined ? undefined : { status: row.execStatus, owner: row.holderProcessId ?? undefined };
}

describe.each(kindsAvailable())('S-2 T6: the other rules of a detached launch come first — %s', (kind: Kind) => {
  it.each(['run_erased', 'run_canceled'])('a launch ending %s that carries a second store\'s refusal as its cause: the record is deleted, not released', T, async (code) => {
    const own = await store(kind, false, true);
    const second = await store(kind, true);
    const rec = await startedWithWrapped(own, second, code);
    expect(rec?.status, `an ${code} launch was released because its cause is an upgrade refusal`).not.toBe('released');
    expect(rec, 'the record of a finished run is deleted').toBeUndefined();
  });
});
