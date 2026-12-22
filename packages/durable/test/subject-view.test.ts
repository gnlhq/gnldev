// A reader handed to an end user cannot produce another user's run or thread — whether or not the
// code holding it remembered to ask. This is the "forgotten gate" property, tested on the view itself.
import { describe, it, expect, onTestFinished } from 'vitest';
import { InMemoryJournal, withSubjectJournal, withSubjectMemory, asReaderJournal, withOrg, admitThreadRun } from '../src/index.js';
import { user, STAFF } from '../src/run-identity.js';
import { runDurable } from '../src/run.js';
import { stampFormat } from '../src/format.js';
import { served018 } from './store/upgrade/fixture.js';
import { modelRecord, seedModelStep, seedRun } from './store-seed.js';
import { createMockModel, finalTextResult } from './mock.js';

/** A run born by the engine with its owner (its frozen input and owner on the store) that answered `text`. */
const born = (journal: any, runId: string, text: string, caller: any) =>
  runDurable({ runId, journal, model: createMockModel(async () => finalTextResult(text)), prompt: 'x', caller } as any);

async function seed() {
  const j = asReaderJournal(new InMemoryJournal() as object) as any;
  await born(j, 'r-ayse', 'AYSE-SECRET', user('ayse'));
  await born(j, 'r-ops', 'OPS-SECRET', STAFF);
  await born(j, 'r-mal', 'MINE', user('mallory'));
  // The organization's run: held under org `acme` as `r-x`, through the organization's view of the store.
  await born(withOrg(j, 'acme'), 'r-x', 'ACME-SECRET', user('mallory'));
  return j;
}

describe('withSubjectJournal', () => {
  it('a caller with no gate at all reads only its own runs', async () => {
    const v = withSubjectJournal(await seed(), 'mallory', { root: true });
    const all = JSON.stringify(await Promise.all(['r-ayse', 'r-ops', 'org:acme:r-x'].map((id) => v.readRun!(id))));
    expect(all).not.toMatch(/SECRET/);
    expect(JSON.stringify(await v.readRun!('r-mal'))).toContain('MINE');
    expect((await v.listRuns!()).map((r) => r.runId)).toEqual(['r-mal']);
    // setup: the organization's run exists and is the organization's to read; the root view of it is nobody's here
    expect(JSON.stringify(await withOrg(await seed(), 'acme').readRun!('r-x'))).toContain('ACME-SECRET');
    expect(await v.readRun!('org:acme:r-x')).toEqual([]);
  });

  it('outside the root, an org-prefixed-looking id is the caller\'s own business', async () => {
    const v = withSubjectJournal(await seed(), 'mallory');
    expect(JSON.stringify(await v.readRun!('org:acme:r-x'))).toContain('ACME-SECRET');
  });
});

describe('withSubjectMemory', () => {
  const base = (lookup: boolean): any => ({
    append: async () => {},
    getMessages: async (t: string) => [{ content: `MSG-${t}` }],
    listThreads: async (o: { resourceId: string }) => [{ id: `t-${o.resourceId}`, resourceId: o.resourceId }],
    listAllThreads: async () => [{ id: 't-ayse' }, { id: 't-mallory' }],
    ...(lookup ? { getThreadResource: async (t: string) => (t === 't-mallory' ? 'mallory' : t === 't-ayse' ? 'ayse' : undefined) } : {}),
  });
  it('refuses another user\'s thread and an ownerless one', async () => {
    const m = withSubjectMemory(base(true), 'mallory', { journal: new InMemoryJournal() });
    expect(await m.getMessages('t-ayse')).toEqual([]);
    expect(await m.getMessages('t-nobody')).toEqual([]);
    expect(await m.getMessages('t-mallory')).toEqual([{ content: 'MSG-t-mallory' }]);
    expect(await m.listAllThreads!()).toEqual([{ id: 't-mallory', resourceId: 'mallory' }]);
  });
  it('fails closed when the store cannot name an owner', async () => {
    const m = withSubjectMemory(base(false), 'mallory', { journal: new InMemoryJournal() });
    expect(await m.getMessages('t-mallory')).toEqual([]);
  });
});

// The old cell asked what an owner-blind memory serves when an ownerless run sits on a person's thread. Measured on the
// store (through the admission the engine uses): a person's run on a staff thread is REFUSED, while a staff run on a
// person's thread is ADMITTED and leaves the thread hers (it does not pin the thread to nobody). So an ownerless run
// never makes a person's thread anyone else's to join; the old "pins it to nobody" state no longer exists.
describe('a staff run never loosens a person\'s thread, and a person\'s run never enters a staff thread', () => {
  it('a person\'s run on a staff thread is refused', async () => {
    const j = new InMemoryJournal();
    await seedModelStep(j, 'r3', {}, { threadId: 't-a', end: 'none' });
    await expect(seedModelStep(j, 'r2', {}, { caller: user('ayse'), threadId: 't-a', end: 'none' })).rejects.toThrow(/belongs to staff/);
  });
  it('a staff run on a person\'s thread is admitted and the thread stays hers: another person is still refused', async () => {
    const j = new InMemoryJournal();
    await seedModelStep(j, 'r2', {}, { caller: user('ayse'), threadId: 't-a', end: 'none' });
    await seedModelStep(j, 'r3', {}, { threadId: 't-a', end: 'none' });
    await expect(admitThreadRun(j, undefined, 't-a', user('bob'))).rejects.toThrow();
  });
});

// The same two threads as a 0.18 store left them (runs that named them, no thread rows), derived by the upgrade.
describe('an owner-blind memory, read through the thread owner (threadOwnerOf)', () => {
  it('serves its owner, and nobody else', async () => {
    // PL135 review finding 6: a thread's owner is the store's `threads` row; the threads these runs name are what the
    // 0.18 UPGRADE must derive, so they are built that way: the runs written to a 0.18 file (`served018`: today's
    // storage class writes the old layout), upgraded (`upgradeFrom018`), and served as this version serves it.
    // t-m, known by mallory's run alone, gets its row from its runs at the upgrade (store/upgrade/threads.ts).
    const served = await served018(async (w) => {
      await w.put('r1:input', stampFormat({ _v: 2, resourceId: 'mallory', threadId: 't-m' }));
      await w.put('r2:input', stampFormat({ _v: 2, resourceId: 'ayse', threadId: 't-a' }));
      await w.put('r3:input', stampFormat({ _v: 2, threadId: 't-a' }));
      for (const r of ['r1', 'r2', 'r3']) await w.put(`${r}:model:0`, {});
    });
    onTestFinished(() => served.close());
    const j = asReaderJournal(served.journal as object) as any;
    const mem: any = { append: async () => {}, getMessages: async (t: string) => [t] };
    const m = withSubjectMemory(mem, 'mallory', { journal: j });
    expect(await m.getMessages('t-m')).toEqual(['t-m']);
    expect(await m.getMessages('t-a')).toEqual([]);
    const a = withSubjectMemory(mem, 'ayse', { journal: j });
    expect(await a.getMessages('t-a')).toEqual([]); // an ownerless run on it pins it to nobody
  });
});

// A run's records are the store's rows, read by run (the key-value `get` is gone with the port): the view answers a run's
// read only for a run the caller owns, and a listing names only what that read would answer. A run id may contain ':',
// so ids that sit under one another (`x`, `x:y`) must each answer to their own owner and to nobody else.
describe('withSubjectJournal reads by run', () => {
  const record = (text: string) => modelRecord(2, { content: [{ type: 'text', text }] });
  async function seeded() {
    // The runs' owners are the store's (admitted with their caller, as the engine does); each holds one model step.
    const raw = new InMemoryJournal();
    const j = asReaderJournal(raw as object) as any;
    await seedModelStep(raw, 'wf-ayse', record('AYSE-STEP'), { caller: user('ayse') });
    await seedModelStep(raw, 'wf-mal', record('MAL-STEP'), { caller: user('mallory') });
    await seedModelStep(raw, 'ops', record('OPS-STEP'), { caller: STAFF });
    await seedModelStep(raw, 'x', record('MAL-OUTER'), { caller: user('mallory') });
    await seedModelStep(raw, 'x:y', record('AYSE-NESTED'), { caller: user('ayse') });
    return j;
  }
  const text = async (v: any, runId: string) => JSON.stringify(await v.readRun!(runId));

  it('reads a run only when the caller owns it', async () => {
    const j = await seeded();
    expect(await text(withSubjectJournal(j, 'ayse'), 'wf-ayse'), 'setup: the run holds its step').toContain('AYSE-STEP');
    const m = withSubjectJournal(j, 'mallory');
    expect(await m.readRun!('wf-ayse')).toEqual([]);
    expect(await text(m, 'wf-mal')).toContain('MAL-STEP');
  });

  it('an ownerless run and an id that names no run are nobody\'s', async () => {
    const j = await seeded();
    expect(await text(withSubjectJournal(j, 'ayse'), 'ops') + await text(withSubjectJournal(j, 'mallory'), 'ops')).not.toContain('OPS-STEP');
    expect(await text(j, 'ops'), 'setup: the staff run holds its step').toContain('OPS-STEP');
    expect(await withSubjectJournal(j, 'mallory').readRun!('not-a-run-record')).toEqual([]);
  });

  it('runs whose ids sit under one another answer each to its own owner', async () => {
    const j = await seeded();
    const m = withSubjectJournal(j, 'mallory');
    const a = withSubjectJournal(j, 'ayse');
    expect(await text(a, 'x:y'), 'setup: the nested run holds its step').toContain('AYSE-NESTED');
    expect(await m.readRun!('x:y')).toEqual([]);
    expect(await a.readRun!('x')).toEqual([]);
    const own = await text(m, 'x');
    expect(own).toContain('MAL-OUTER');
    expect(own).not.toContain('AYSE-NESTED');
  });

  it('naming a run after someone else\'s run does not make its record yours', async () => {
    const j = await seeded();
    // The engine does not admit such a run (a run id may not contain a record segment such as ':wf'), so the
    // squatting run cannot exist on the store: its admission is refused, and the record stays Ayse's.
    await expect(seedRun(j, 'wf-ayse:wf', { caller: user('mallory') })).rejects.toThrow(/record separator ':wf'/);
    expect(await withSubjectJournal(j, 'mallory').readRun!('wf-ayse')).toEqual([]);
  });

  it('listRuns names only what readRun would answer', async () => {
    const j = await seeded();
    const m = withSubjectJournal(j, 'mallory');
    const listed = (await m.listRuns!()).map((r) => r.runId).sort();
    expect(listed).toEqual(['wf-mal', 'x']);
    for (const id of ['wf-ayse', 'wf-mal', 'ops', 'x', 'x:y']) expect((await m.readRun!(id)).length > 0, id).toBe(listed.includes(id));
  });
});
