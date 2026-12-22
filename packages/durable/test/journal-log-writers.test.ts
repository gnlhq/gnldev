// Invariant: every append to a thread is kept, however many writers there are and whatever the messages already
// hold — through two connections to one file as through one process.
//
// Measured before this file (0.18, the journal log): two SQLite connections first-appending to a log holding an Error
// lost one of the two appends in 20 of 20 rounds (the stored array could not be compared), and 100 concurrent writers
// kept 64, the other 36 threw a contention error (the retry bound was a ceiling on the number of writers).
//
// B5-S3: a thread's messages are the store's rows, appended in ONE transaction under the thread's lock (the store gives
// the position), so there is no compare to lose and no retry bound to hit. The same facts, through `BasicMemory`: an
// Error in a stored message does not cost another writer its append; the number of writers is not bounded. (A helper
// whose compare "can never succeed", `JournalLogContentionError`, no longer exists: nothing compares.)
import { describe, it, expect } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BasicMemory, InMemoryJournal, type Journal } from '../src/index.js';
import { SqliteStorage } from '../src/sqlite-storage.js';

const contents = async (m: BasicMemory, t: string) => (await m.getMessages(t)).map((x: any) => x.content);

describe('the first appends to a thread holding an Error are all kept', () => {
  it('two SQLite connections, a message holding an Error — both kept, 20 rounds', async () => {
    const file = join(mkdtempSync(join(tmpdir(), 'jl-')), 'db.sqlite');
    const s1 = new SqliteStorage(file); await s1.init();
    const s2 = new SqliteStorage(file); await s2.init();
    const m1 = new BasicMemory(s1.runs as unknown as Journal);
    const m2 = new BasicMemory(s2.runs as unknown as Journal);
    const lost: string[] = [];
    for (let round = 0; round < 20; round++) {
      const t = `r${round}`;
      await m1.append(t, [{ role: 'tool', content: 'x', metadata: { e: new Error('boom') } }]);
      await Promise.all([m1.append(t, [{ role: 'user', content: 'A' }]), m2.append(t, [{ role: 'user', content: 'B' }])]);
      const got = (await contents(m1, t)).sort().join(',');
      if (got !== 'A,B,x') lost.push(`${t}:${got}`);
    }
    expect(lost).toEqual([]);
  });

  it('SIBLING: the same on one in-memory store through two memories', async () => {
    const inner = new InMemoryJournal();
    for (let round = 0; round < 20; round++) {
      const t = `m${round}`;
      await new BasicMemory(inner).append(t, [{ role: 'tool', content: 'x', metadata: { e: new Error('boom') } }]);
      await Promise.all([new BasicMemory(inner).append(t, [{ role: 'user', content: 'A' }]), new BasicMemory(inner).append(t, [{ role: 'user', content: 'B' }])]);
      expect((await contents(new BasicMemory(inner), t)).sort()).toEqual(['A', 'B', 'x']);
    }
  });

  it('SIBLING: an Error with a cause, nested in a Map — both kept', async () => {
    const file = join(mkdtempSync(join(tmpdir(), 'jl-')), 'db.sqlite');
    const s1 = new SqliteStorage(file); await s1.init();
    const s2 = new SqliteStorage(file); await s2.init();
    const m1 = new BasicMemory(s1.runs as unknown as Journal);
    const m2 = new BasicMemory(s2.runs as unknown as Journal);
    await m1.append('nested', [{ role: 'tool', content: 'x', metadata: { m: new Map([['k', new Error('outer', { cause: new Error('inner') })]]) } }]);
    await Promise.all([m1.append('nested', [{ role: 'user', content: 'A' }]), m2.append('nested', [{ role: 'user', content: 'B' }])]);
    expect((await contents(m1, 'nested')).sort()).toEqual(['A', 'B', 'x']);
  });
});

describe('the number of concurrent writers is not bounded', () => {
  for (const n of [100, 500]) {
    it(`${n} concurrent writers on one in-memory store: all kept, none thrown`, async () => {
      const inner = new InMemoryJournal();
      const results = await Promise.allSettled(Array.from({ length: n }, (_, i) => new BasicMemory(inner).append('log', [{ role: 'user', content: String(i) }])));
      expect(results.filter((r) => r.status === 'rejected')).toEqual([]);
      expect((await contents(new BasicMemory(inner), 'log')).map(Number).sort((a, b) => a - b)).toEqual(Array.from({ length: n }, (_, i) => i));
    }, 120_000);

    it(`${n} concurrent writers on one SQLite file (two connections): all kept, none thrown`, async () => {
      const file = join(mkdtempSync(join(tmpdir(), 'jl-')), 'db.sqlite');
      const s1 = new SqliteStorage(file); await s1.init();
      const s2 = new SqliteStorage(file); await s2.init();
      const sides = [new BasicMemory(s1.runs as unknown as Journal), new BasicMemory(s2.runs as unknown as Journal)];
      const results = await Promise.allSettled(Array.from({ length: n }, (_, i) => sides[i % 2]!.append('log', [{ role: 'user', content: String(i) }])));
      expect(results.filter((r) => r.status === 'rejected')).toEqual([]);
      expect((await sides[0]!.getMessages('log')).length).toBe(n);
    }, 300_000);
  }
});
