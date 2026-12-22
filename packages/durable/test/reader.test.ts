import { describe, it, expect } from 'vitest';
import { InMemoryStorage } from '../src/in-memory-storage.js';
import { SqliteStorage } from '../src/sqlite-storage.js';
import { seedModelStep, seedToolCall } from './store-seed.js';
import type { RunJournal } from '../src/storage.js';

async function seed(j: RunJournal): Promise<void> {
  // run "order-1": 2 model steps + 1 successful tool (written through the store, in this order)
  const epoch = await seedModelStep(j, 'order-1', { content: [], finishReason: 'tool-calls' }, { end: 'none' }); // the run stays open for its call: a run that ended takes no claim
  await seedToolCall(j, 'order-1', epoch, 'call-a', { ok: true });
  await seedModelStep(j, 'order-1', { content: [], finishReason: 'stop' }, { step: 1 });
  // run "chat:t0" (runId contains a COLON): 1 model + 1 suspended tool
  await seedModelStep(j, 'chat:t0', { content: [] }, { end: 'suspended' });
}

describe.each([
  ['InMemoryStorage', () => new InMemoryStorage().runs],
  ['SqliteStorage', () => new SqliteStorage(':memory:').runs],
])('RunJournal reader — %s', (_name, make) => {
  it('listRuns + readRun (parses correctly even when runId contains a colon)', async () => {
    const j = make();
    await seed(j);

    const runs = (await j.listRuns()).items;
    const byId = Object.fromEntries(runs.map((r) => [r.runId, r]));
    expect(Object.keys(byId).sort()).toEqual(['chat:t0', 'order-1']);
    expect(byId['order-1']).toMatchObject({ status: 'completed', modelSteps: 2, toolCalls: 1 });
    expect(byId['chat:t0']).toMatchObject({ status: 'suspended', modelSteps: 1, toolCalls: 1 });

    const entries = await j.readRun('chat:t0');
    expect(entries.map((e) => e.kind)).toEqual(['model', 'tool']);
    expect(entries.every((e) => e.runId === 'chat:t0')).toBe(true);
  });
});
