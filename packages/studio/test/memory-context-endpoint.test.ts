// GET /runs/:id/memory-context — the ':memctx' provenance record durable freezes next to ':input'
// (see run.ts persistMemoryContext): recall hits with similarity, recent-window count, WM/OM, and
// the echo-trim counters. Contract: `null` (not an error) for runs without a record — old runs,
// memory-less runs, read-only journals. Beside it, durable's own reading of the record's layout: present,
// or absent with the reason — never a crash, whatever shape the record has.
import { describe, it, expect, vi } from 'vitest';
import { InMemoryJournal, runDurable, completeRunOnStore, STAFF } from '@gnldev/durable';
import { admitIn } from '../../durable/src/run-identity.js';
import { scopeOf } from '../../durable/src/store-scope.js';
import { createMockModel, finalTextResult } from '../../durable/test/mock.js';
import { createStudioApi } from '../src/server.js';
import { call } from './call.js';

// ONE copy of durable: the journal this file makes, the helpers that seed it and the code under test that reads it
// must share one store link, so `@gnldev/durable` is the source copy for the whole module graph of this file.
vi.mock('@gnldev/durable', async () => await import('../../durable/src/index.js'));

/** A run whose input is frozen WITH `memoryLayout` on the store, as the engine freezes them (the store's `run_details`). */
async function freezeMemory(journal: InMemoryJournal, runId: string, memoryLayout: unknown): Promise<void> {
  const { attemptEpoch } = await admitIn(journal, { runId, caller: STAFF, kind: 'agent', newRun: true } as never);
  const s = await scopeOf(journal, 'freezeMemory');
  const frozen = await s.store.messages.freezeInput({ ...s.at, runId, attemptEpoch, freeze: { input: { prompt: 'q' }, memoryLayout } } as never);
  expect(frozen).toBe('frozen');
  await completeRunOnStore(journal as never, runId, attemptEpoch);
}

describe('GET /runs/:id/memory-context', () => {
  it('serves the frozen provenance record', async () => {
    const journal = new InMemoryJournal();
    const rec = {
      v: 1, threadId: 'th-1',
      recalled: [{ threadId: 'th-1', seq: 4, role: 'user', preview: 'refund policy…', score: 0.87 }],
      recentCount: 6, workingMemoryChars: 42, incomingCount: 1, echoTrimmed: 2,
    };
    await freezeMemory(journal, 'r1', rec);

    const app = createStudioApi({ allowOpenAccess: true, reader: journal });
    const res = await call(app, '/runs/r1/memory-context');
    expect(res.status).toBe(200);
    expect((await res.json()).context).toEqual(rec);
  });

  it('no record → { context: null }, still 200', async () => {
    const app = createStudioApi({ allowOpenAccess: true, reader: new InMemoryJournal() });
    const res = await call(app, '/runs/unknown/memory-context');
    expect(res.status).toBe(200);
    expect((await res.json()).context).toBeNull();
  });

  it('a run with a layout reads present; a record without one reads absent with the reason', async () => {
    const journal = new InMemoryJournal();
    const memory: any = {
      async getMessages() { return []; }, async append() {},
      async loadContext() { return { messages: [{ role: 'user', content: 'old' }, { role: 'assistant', content: 'old answer' }], provenance: { recalled: [], recentCount: 2 } }; },
    };
    await runDurable({ runId: 'r2', journal, memory, threadId: 't', prompt: 'q', model: createMockModel(async () => finalTextResult('a')) } as any);
    const app = createStudioApi({ allowOpenAccess: true, reader: journal });
    const present = await (await call(app, '/runs/r2/memory-context')).json();
    expect(present.layout).toMatchObject({ status: 'present', layout: { v: 1, n: 3, status: 'exact', recent: [0, 2], incoming: [2, 3] } });
    expect((await (await call(app, '/runs/r1/memory-context')).json()).layout).toEqual({ status: 'absent', reason: 'no-record' });
    await freezeMemory(journal, 'r3', { v: 1, threadId: 't', recalled: [], recentCount: 2, incomingCount: 1, echoTrimmed: 0 });
    expect((await (await call(app, '/runs/r3/memory-context')).json()).layout).toEqual({ status: 'absent', reason: 'no-layout' });
    await freezeMemory(journal, 'r4', 'not a record');
    expect((await (await call(app, '/runs/r4/memory-context')).json()).layout).toEqual({ status: 'absent', reason: 'malformed' });
  });
});
