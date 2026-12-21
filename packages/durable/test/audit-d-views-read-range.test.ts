// Audit D (red): a run's event log is read through `readRunEvents`, and the two views that narrow what a reader sees
// must narrow it:
//   - withRootScope "answers as if no `org:` key existed" for every read, so an organization's event log is not read from the root;
//   - withSubjectJournal hides another person's run from readRun, so it hides that run's events (and `readRun`) from the view's subject.
// Each cell first reads the rows through the scope that owns them (so "nothing" is the view's doing), on InMemory and Sqlite.
import { it, expect } from 'vitest';
import { InMemoryStorage, withRootScope, withSubjectJournal, withOrg, toJournal, DetachedRuns, streamDurable, inMemoryLiveness, readRunEvents } from '../src/index.js';
import { SqliteStorage } from '../src/sqlite-storage.js';
import { streamingModel } from './detached/models.js';

async function runOnce(root: any, journal: any, scope: string | undefined, runId: string, who: string, words: string[]) {
  const runs = new DetachedRuns({ journal: root, journalFor: () => journal, liveness: inMemoryLiveness(), resume: () => { throw new Error('no'); }, sweepMs: 0, coalesceMs: 5 });
  await runs.start({ runId, ...(scope ? { scope } : {}), launch: (s) => streamDurable({ journal, runId, model: streamingModel({ words, gapMs: 1 }), prompt: 'p', resourceId: who, abortSignal: s } as any) });
  for await (const _ of runs.follow({ runId, ...(scope ? { scope } : {}) })) { /* to its end */ }
  await runs.close();
}

for (const [name, make] of [['InMemory', () => new InMemoryStorage()], ['Sqlite', () => new SqliteStorage(':memory:')]] as const) {
  it(`withRootScope hides organizations' records from readRunEvents (${name})`, async () => {
    const s: any = (make as any)(); await s.init?.();
    const j = toJournal(s) as any;
    await runOnce(j, withOrg(j, 'acme'), 'acme', 'r1', 'u1', ['acme secret ']);
    const own = (await readRunEvents(withOrg(j, 'acme'), 'r1', 0, 10)).filter((e: any) => e.kind === 'text');
    expect(JSON.stringify(own), 'the organization reads its own log').toContain('acme secret');
    const root = withRootScope(j) as any;
    expect(await readRunEvents(root, 'org:acme:r1', 0, 10)).toEqual([]);
    expect(await root.readRun('org:acme:r1')).toEqual([]);
  });

  it(`withSubjectJournal hides another person's run events from readRunEvents and readRun (${name})`, async () => {
    const s: any = (make as any)(); await s.init?.();
    const j = toJournal(s) as any;
    await runOnce(j, j, undefined, 'r-ayse', 'u-ayse', ['ayse secret ']);
    const ayse = withSubjectJournal(j, 'u-ayse') as any;
    expect(JSON.stringify(await readRunEvents(ayse, 'r-ayse', 0, 10)), 'the owner reads the log').toContain('ayse secret');
    expect((await ayse.readRun('r-ayse')).length, 'the owner reads the run').toBeGreaterThan(0);
    const mallory = withSubjectJournal(j, 'u-mallory') as any;
    expect(await readRunEvents(mallory, 'r-ayse', 0, 10)).toEqual([]);
    expect(await mallory.readRun('r-ayse')).toEqual([]);
  });
}
