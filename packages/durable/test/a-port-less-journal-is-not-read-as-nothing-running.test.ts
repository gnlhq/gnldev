// A journal the store did not make has no store port: "is anything running?" cannot be answered from it, and a
// guess ("nothing") would let an erasure or an adoption go ahead over a run that is executing. It is refused.
import { describe, it, expect } from 'vitest';
import { InMemoryJournal, type Journal } from '../src/journal.js';
import type { JournalReader } from '../src/journal.js';
import { hasRunningClaim, runsInFlight } from '../src/model.js';
import { StorePortMissingError } from '../src/store/errors.js';

function handMade(): Journal & JournalReader {
  const real = new InMemoryJournal();
  return { get: (k: string) => real.get(k), put: (k: string, v: unknown) => real.put(k, v), readRun: (r: string) => real.readRun(r), listRuns: () => real.listRuns() } as unknown as Journal & JournalReader;
}

describe('a journal with no store port', () => {
  it('hasRunningClaim refuses instead of answering "nothing is running"', async () => {
    await expect(hasRunningClaim(handMade(), 'r1')).rejects.toBeInstanceOf(StorePortMissingError);
  });

  it('runsInFlight refuses for a run that is neither running nor completed (its claims would be read)', async () => {
    const summary = { runId: 'r1', status: 'suspended' } as never;
    await expect(runsInFlight(handMade(), [summary])).rejects.toBeInstanceOf(StorePortMissingError);
  });
});
