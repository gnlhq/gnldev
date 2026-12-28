// gnl rm: purgeRunCore (pure delete) + rmCommand.run's confirmation gate (refuses without --yes
// when not interactive — the test runner's stdin/stdout are not a TTY, so this exercises that path).
import { describe, it, expect } from 'vitest';
import * as Durable from '@gnldev/durable';
import { InMemoryJournal, runDurable } from '@gnldev/durable';
import { purgeRunCore, rmCommand } from '../src/commands/rm.js';
import { agentModel, mkModel } from './helpers.js';
import { afterEach } from 'vitest';
import * as DurableSrc from '../../durable/src/index.js';
import { STORE_LEGS, writeRealRun, shape } from './real-run.js';
import { inspectRunCore } from '../src/commands/inspect.js';
import { forkRunCore } from '../src/commands/fork.js';

describe('purgeRunCore', () => {
  it('deletes a run and returns the number of deleted entries', async () => {
    const journal = new InMemoryJournal();
    await runDurable({ runId: 'r1', journal, model: agentModel('t', 'c1', {}, 'done'), tools: { t: { execute: async () => ({}) } }, prompt: 'p' });
    const before = await journal.readRun('r1');
    expect(before.length).toBeGreaterThan(0);

    const deleted = await purgeRunCore({ journal } as any, Durable, 'r1');
    expect(deleted).toBeGreaterThan(0);
    expect((await journal.readRun('r1')).length).toBe(0);
  });

  it('a key shaped like a run record is no run — it is refused, and the neighbours it would have taken survive', async () => {
    // In the journal days a thread named `model` minted a "run" called `mem` (`parseJournalKey` claimed any key with a
    // `:model:` SEGMENT) and this command deleted it by PREFIX: every thread in the journal. A run is a row on the
    // store now, so the poison key mints none: the command finds no such run and refuses, and two unrelated users'
    // threads stay.
    // The store's version of the neighbours: three threads' messages (and the working memory of the one named `mem`, the id the command is asked to delete;
    // a thread named `model` is refused at the door now, so the old poison cannot even be stored).
    const journal = new InMemoryJournal();
    const memory = new Durable.BasicMemory(journal);
    await memory.append('alice', [{ role: 'user', content: 'ALICE' }]);
    await memory.append('bob', [{ role: 'user', content: 'BOB' }]);
    await memory.append('mem', [{ role: 'user', content: 'MEM' }]);
    await memory.setWorkingMemory('mem', 'the poison');

    await expect(purgeRunCore({ journal } as any, Durable, 'mem')).rejects.toThrow(/run not found|no run ever wrote/);

    expect((await memory.getMessages('alice')).map((m: any) => m.content)).toEqual(['ALICE']);
    expect((await memory.getMessages('bob')).map((m: any) => m.content)).toEqual(['BOB']);
    expect((await memory.getMessages('mem')).map((m: any) => m.content)).toEqual(['MEM']);
    expect(await memory.getWorkingMemory('mem')).toBe('the poison');
  });

  it('CONTROL: a run that died before its first model step is still deletable', async () => {
    // A run that never got a reply is a real run with real data and must stay removable. A gate that refuses those
    // would leave an operator unable to clean up exactly the runs most worth cleaning up.
    const journal = new InMemoryJournal();
    await runDurable({ runId: 'r-early', journal, prompt: 'never got a reply', model: mkModel(async () => { throw new Error('upstream 401'); }) } as any).catch(() => undefined);
    expect((await journal.listRuns()).map((r: any) => r.runId)).toEqual(['r-early']);

    expect(await purgeRunCore({ journal } as any, Durable, 'r-early')).toBeGreaterThan(0);
    expect(await journal.listRuns()).toEqual([]);
  });

  it('unknown runId -> not found (refuses to silently no-op)', async () => {
    await expect(purgeRunCore({ journal: new InMemoryJournal() } as any, Durable, 'ghost')).rejects.toThrow(/run not found/);
  });
});

describe('rmCommand.run', () => {
  it('refuses to delete without --yes when not running interactively (confirmation gate runs before loadConfig)', async () => {
    await expect(rmCommand.run({ argv: ['some-run-id'] })).rejects.toThrow(/refusing to delete.*without confirmation/);
  });
});


const closers: Array<() => Promise<void>> = [];
afterEach(async () => { for (const c of closers.splice(0)) await c(); });

// A REAL run (written by the engine on each store) erased by the command: no row is left, the run is refused after, and
// a neighbour run stays whole.
describe.each(STORE_LEGS)('purgeRunCore on a real run — $name', (leg) => {
  it('erases the run with its calls; every reader refuses its id after; the neighbour run is untouched', async () => {
    const { storage, close } = await leg.make(); closers.push(close);
    const { journal } = await writeRealRun(storage, 'rm-gone');
    await writeRealRun(storage, 'rm-keep');
    const keep = shape(await journal.readRun('rm-keep'), 'rm-keep');
    expect((await journal.listRuns()).map((r: any) => r.runId).sort()).toEqual(['rm-gone', 'rm-keep']);

    const deleted = await purgeRunCore({ storage } as any, DurableSrc, 'rm-gone', true);
    expect(deleted).toBeGreaterThan(0);

    expect(await journal.readRun('rm-gone')).toEqual([]);
    expect(await DurableSrc.isRealRun(journal, 'rm-gone')).toBe(false);
    expect((await journal.listRuns()).map((r: any) => r.runId)).toEqual(['rm-keep']);
    await expect(purgeRunCore({ storage } as any, DurableSrc, 'rm-gone')).rejects.toThrow(/run not found/);
    await expect(inspectRunCore({ storage } as any, DurableSrc, 'rm-gone', 0)).rejects.toThrow(/run not found/);
    await expect(forkRunCore({ storage } as any, DurableSrc, 'rm-gone')).rejects.toThrow(/run not found/);

    expect(shape(await journal.readRun('rm-keep'), 'rm-keep'), 'the neighbour is whole').toEqual(keep);
  });
});
