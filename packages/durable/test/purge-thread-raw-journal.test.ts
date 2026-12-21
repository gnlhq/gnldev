// A thread delete handed the storage's own run journal (`purgeThread(storage.runs, …)`, the shape the
// docs show) deletes the thread's runs too. It used to find none: the run listing it asked for
// (`listRunsPaged`) is the reader adapter's (`asReaderJournal`), the raw journal has its `listRuns` —
// and "no listing" read as "no runs", so the messages went and every run of the thread stayed.
import { describe, it, expect } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createGnl, purgeThread, InMemoryJournal } from '../src/index.js';
import { SqliteStorage } from '../src/sqlite-storage.js';
import { createMockStreamAgent } from './mock.js';
import { memoryScopeOf } from '../src/store-scope.js';
import { readRunInput } from '../src/store-run-view.js';
import { forwardGuarantees } from './store-guarantees.js';

describe('purgeThread over a raw run journal', () => {
  it('deletes the thread\'s runs (Sqlite storage.runs)', async () => {
    const storage = new SqliteStorage(join(mkdtempSync(join(tmpdir(), 'gnl-purge-raw-')), 'runs.db'));
    try {
      const gnl = createGnl({ storage, agents: { a: { model: createMockStreamAgent() } } } as any);
      await gnl.run('a', { runId: 'raw-r1', threadId: 'raw-t', prompt: 'hi', resourceId: 'alice' } as any);
      expect(await readRunInput(storage.runs, 'raw-r1'), 'the run is a row of the store').toBeDefined();
      await purgeThread(storage.runs as any, 'raw-t', { memory: storage.memory as any });
      expect(await readRunInput(storage.runs, 'raw-r1'), 'the run of the deleted thread').toBeUndefined();
    } finally {
      await storage.close();
    }
  });

  it('refuses a journal the store did not make (one with no way to list runs), deleting nothing', async () => {
    const j = new InMemoryJournal();
    const st = await memoryScopeOf(j, 'test');
    await st.store.messages.append({ ...st.at, threadId: 'raw-t', messages: [{ role: 'user', content: 'x' }] });
    // Every guarantee of a store forwarded by hand: no port, so no way to list runs. CHANGELOG: 'a hand-made journal ... is refused'.
    const bare: any = { ...forwardGuarantees(j) };
    await expect(purgeThread(bare, 'raw-t')).rejects.toThrow(/the store did not make/i);
    expect(await st.store.messages.readMessages({ ...st.at, threadId: 'raw-t' }), 'a refused delete deleted the messages').toHaveLength(1);
  });
});
