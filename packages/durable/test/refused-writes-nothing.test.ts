// A caller the engine has not admitted writes NOTHING under the run it asked for.
//
// Found by the conformance registry (packages/server/test/ownership-matrix*.test.ts): with the target
// run's owner record unreadable, another user's `runDurable` on that id rejected with the store's error
// (correct) and then wrote the run's `:outcome` as `failed` (wrong) — ~250 cells, through the engine,
// a queue worker and an events consumer. The outer catch of `runDurable` recorded every failure, even
// one thrown before the engine knew whose run it was. An unreadable owner is not permission, and the
// outcome record belongs to the admitted run only.
import { describe, it, expect } from 'vitest';
import { InMemoryJournal, runKeys } from '../src/journal.js';
import { readRunOutcome } from '../src/outcome.js';
import { scopeOf } from '../src/store-scope.js';
import { runDurable } from '../src/run.js';
import { user, STAFF, runOwnerOf, type Caller } from '../src/run-identity.js';
import { readRunInput } from '../src/store-run-view.js';
import { createMockModel, finalTextResult } from './mock.js';

const AYSE = user('ayse');
const MALLORY = user('mallory');
const ok = () => createMockModel(async () => finalTextResult('ok'));

/**
 * A store whose read of run `runId`'s owner record fails, as a store that is down would: the store's own operations that
 * read it (admission, birth, owner read) answer the error for that run. Answers the journal (the store made it).
 */
let healAll = () => {};
async function failing(j: InMemoryJournal, runId: string): Promise<InMemoryJournal> {
  const { store } = await scopeOf(j, 'test');
  const ops = store.admission as unknown as Record<string, (i: { runId?: string }) => Promise<unknown>>;
  const originals: Array<[string, (i: { runId?: string }) => Promise<unknown>]> = [];
  for (const name of ['admit', 'birthIfMissing', 'runOwnerOf']) {
    const real = ops[name]!.bind(ops);
    originals.push([name, ops[name]!]);
    ops[name] = (i) => (i.runId === runId ? Promise.reject(new Error('EIO (injected)')) : real(i));
  }
  // The store is healthy again for the test's own reads (the snapshot reads the run's owner too).
  healAll = () => { for (const [name, fn] of originals) ops[name] = fn; };
  return j;
}

/** Everything the store holds of run `r`: its records, the input it froze, its outcome and its owner (read after the injected fault is healed). */
async function snapshot(j: InMemoryJournal, runId: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const e of await j.readRun(runId)) out[e.key] = JSON.stringify(e.value);
  out['<input>'] = JSON.stringify(await readRunInput(j, runId));
  out['<outcome>'] = JSON.stringify(await readRunOutcome(j, runId));
  out['<owner>'] = JSON.stringify(await runOwnerOf(j, runId));
  return out;
}

/** Ayşe's completed run `r`. */
async function aysesRun(): Promise<InMemoryJournal> {
  const j = new InMemoryJournal();
  await runDurable({ runId: 'r', journal: j, model: ok(), prompt: 'SECRET', caller: AYSE });
  expect((await readRunOutcome(j, 'r'))?.status).toBe('completed');
  expect((await j.readRun('r')).length, 'the run has its records on the store').toBeGreaterThan(0);
  return j;
}

describe('the owner record is unreadable: nobody writes under the run', () => {
  const callers: Array<[string, Caller]> = [['another user', MALLORY], ['the owner herself', AYSE], ['staff', STAFF]];
  for (const [name, caller] of callers) {
    it(`${name}: refused with the store's error, and the run is untouched`, async () => {
      const j = await aysesRun();
      const before = await snapshot(j, 'r');
      await expect(runDurable({ runId: 'r', journal: await failing(j, 'r') as never, model: ok(), prompt: 'x', caller })).rejects.toThrow(/EIO/);
      healAll();
      expect(await snapshot(j, 'r')).toEqual(before);
    });
  }
});

describe('siblings: every refusal before admission leaves the run as it was', () => {
  it('the thread owner is unreadable: another user on the owner\'s run writes nothing', async () => {
    const j = await aysesRun();
    const before = await snapshot(j, 'r');
    const broken = { getThreadResource: async () => { throw new Error('EIO (thread store)'); }, getMessages: async () => [], append: async () => {} };
    await expect(runDurable({ runId: 'r', journal: j, model: ok(), prompt: 'x', threadId: 'T', memory: broken as never, caller: MALLORY })).rejects.toThrow();
    expect(await snapshot(j, 'r')).toEqual(before);
  });

  it('a readable record that names someone else: refused, nothing written', async () => {
    const j = await aysesRun();
    const before = await snapshot(j, 'r');
    await expect(runDurable({ runId: 'r', journal: j, model: ok(), prompt: 'x', caller: MALLORY })).rejects.toThrow(/different subject/);
    expect(await snapshot(j, 'r')).toEqual(before);
  });

  it('an unreadable record for an id nobody has used: nothing is born under it', async () => {
    const j = new InMemoryJournal();
    await expect(runDurable({ runId: 'fresh', journal: await failing(j, 'fresh') as never, model: ok(), prompt: 'x', caller: MALLORY })).rejects.toThrow(/EIO/);
    healAll();
    expect(await j.readRun('fresh')).toEqual([]);
    expect(await readRunInput(j, 'fresh')).toBeUndefined();
    expect(await readRunOutcome(j, 'fresh')).toBeUndefined();
  });
});

describe('the fix does not silence a real failure', () => {
  it('an admitted run whose model throws still records `failed`', async () => {
    const j = new InMemoryJournal();
    const boom = createMockModel(async () => { throw new Error('provider 401'); });
    await expect(runDurable({ runId: 'f', journal: j, model: boom, prompt: 'x', caller: AYSE })).rejects.toThrow(/401/);
    expect(await readRunOutcome(j, 'f')).toMatchObject({ status: 'failed' });
  });
});
