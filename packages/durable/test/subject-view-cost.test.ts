// The subject view's ownership rule costs O(1) owner reads per run per request, not one per record (R10:
// 1.3 s for 401 keys at 15e10409, one read per key per ':'). The key-value port is gone: a run's records are the
// store's rows, and the view answers a run's read after ONE read of the run's owner row, whatever the run holds.
// The owner read is the store's `gnl_runs` row read (`storeRunOwnerOf`); it is counted as the store's statements.
import { describe, it, expect } from 'vitest';
import { InMemoryJournal, withSubjectJournal, asReaderJournal } from '../src/index.js';
import { user } from '../src/run-identity.js';
import { seedModelStep, seedToolCall } from './store-seed.js';
import { countStoreStatements } from './store-statements.js';

const OWNER_READ = /FROM "gnl_runs" r\b/;
const ownerReads = (bySql: Record<string, number>) => Object.entries(bySql).filter(([sql]) => OWNER_READ.test(sql)).reduce((n, [, c]) => n + c, 0);

async function seeded(runId: string, calls: number) {
  const base = asReaderJournal(new InMemoryJournal() as object) as any;
  const epoch = await seedModelStep(base, runId, {}, { caller: user('u'), end: 'open' });
  for (let i = 0; i < calls; i++) await seedToolCall(base, runId, epoch, `c${i}`);
  return base;
}

describe('subject view cost', () => {
  it('reading a run of 400 calls costs one owner read, the same as a run of one call', async () => {
    const small = await seeded('run-1', 1);
    const big = await seeded('run-1', 400);
    const measure = async (base: any) => {
      const v = withSubjectJournal(base, 'u');
      const c = await countStoreStatements(base);
      let entries: unknown[];
      try { entries = await v.readRun!('run-1'); } finally { c.stop(); }
      return { entries: entries.length, owner: ownerReads(c.bySql), reads: c.reads };
    };
    const a = await measure(small);
    const b = await measure(big);
    expect(a.entries, 'setup: the small run is read').toBeGreaterThan(1);
    expect(b.entries, 'setup: the big run holds its 400 calls').toBeGreaterThan(400);
    expect(b.owner).toBe(1);
    expect(a.owner).toBe(1);
    expect(b.reads).toBe(a.reads); // independent of the run's size
  });

  it('a run whose id holds ":" reads its owner once, and a second read through the same view reads it no more', async () => {
    const id = 'r:' + Array.from({ length: 20 }, (_, i) => `s${i}`).join(':');
    const base = await seeded(id, 1);
    const v = withSubjectJournal(base, 'u');
    const c = await countStoreStatements(base);
    let first: unknown[]; let second: unknown[];
    let afterFirst: number;
    try {
      first = await v.readRun!(id);
      afterFirst = ownerReads(c.bySql);
      second = await v.readRun!(id);
    } finally { c.stop(); }
    expect(first.length, 'setup: the run is read').toBeGreaterThan(1);
    expect(second.length).toBe(first.length);
    expect(afterFirst).toBe(1);
    expect(ownerReads(c.bySql)).toBe(1); // the owner read is cached for the view's lifetime
  });
});
