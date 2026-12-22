// AUDIT A (red): a run's event log is read through `readRunEvents`, and the two reading views that hide rows
// — the root scope (`withRootScope`, hides every organization's rows) and an end user's view
// (`withSubjectJournal`, hides every run that is not theirs) — must hide it too. Each cell first reads the log
// through the scope that owns it (so the rows exist), then through the hiding view (nothing).
import { describe, it, expect } from 'vitest';
import { InMemoryStorage, DetachedRuns, streamDurable, inMemoryLiveness, withOrg, withRootScope, withSubjectJournal, readRunEvents } from '../src/index.js';
import { streamingModel } from './detached/models.js';

async function runOnce(root: any, journal: any, scope: string | undefined, runId: string, who: string, words: string[]) {
  const runs = new DetachedRuns({ journal: root, journalFor: () => journal, liveness: inMemoryLiveness(), resume: () => { throw new Error('no'); }, sweepMs: 0, coalesceMs: 5 });
  await runs.start({ runId, ...(scope ? { scope } : {}), launch: (s) => streamDurable({ journal, runId, model: streamingModel({ words, gapMs: 1 }), prompt: 'p', resourceId: who, abortSignal: s } as any) });
  for await (const _ of runs.follow({ runId, ...(scope ? { scope } : {}) })) { /* to its end */ }
  await runs.close();
}

describe('a view that hides rows hides them from readRunEvents too', () => {
  it('the root scope reads no organization\'s event log', async () => {
    const storage = new InMemoryStorage();
    const root = storage.runs as any;
    await runOnce(root, withOrg(root, 'acme'), 'acme', 'r1', 'u', ['ACME-SECRET ']);
    const view = withRootScope(root) as any;
    const own = (await readRunEvents(withOrg(root, 'acme'), 'r1')).filter((e: any) => e.kind === 'text');
    expect(own.length, 'the organization reads its own event log').toBeGreaterThan(0);
    expect(JSON.stringify(own)).toContain('ACME-SECRET');
    const leaked = (await readRunEvents(view, 'org:acme:r1')).filter((e: any) => e.kind === 'text');
    expect(leaked, 'the root scope read acme\'s event log through readRunEvents').toEqual([]);
  });

  it('an end user\'s view reads no other user\'s event log', async () => {
    const storage = new InMemoryStorage();
    const root = storage.runs as any;
    await runOnce(root, root, undefined, 'alice-run', 'alice', ['ALICE-SECRET ']);
    const mallory = withSubjectJournal(root, 'mallory') as any;
    const alice = (await readRunEvents(withSubjectJournal(root, 'alice') as any, 'alice-run')).filter((e: any) => e.kind === 'text');
    expect(JSON.stringify(alice), 'alice reads her own event log').toContain('ALICE-SECRET');
    const leaked = (await readRunEvents(mallory, 'alice-run')).filter((e: any) => e.kind === 'text');
    expect(leaked, 'mallory\'s view read alice\'s event log through readRunEvents').toEqual([]);
  });
});
