// ONE CALL AT A TIME across processes (SQLite file): the second process is refused as busy while the first works, and it is let
// in at once when the first is killed. Order is by the child's READY line and its exit.
import { describe, it, expect } from 'vitest';
import { toJournal } from '../src/index.js';
import { SqliteStorage } from '../src/sqlite-storage.js';
import { flows } from './karar-a/flows.js';
import { child, place } from './karar-a/spawn.js';

describe('one call at a time, across processes', () => {
  it('a second process is refused as busy, runs nothing; the first goes on to the end only when it is let go', async () => {
    const f = place();
    const first = child(f, 'long-body', 'x');
    expect(await first.ready).toBe('work');
    const second = child(f, 'long-body', 'x');
    expect(await second.ended).toBe('ERR RunBusyError');
    expect(f.count('work')).toBe(1);
    expect(f.count('end')).toBe(0);
    await first.kill();
  }, 60_000);

  it('after a kill the next process is let in at once and runs the step', async () => {
    const f = place();
    const first = child(f, 'long-body', 'x');
    expect(await first.ready).toBe('work');
    await first.kill();
    const storage = new SqliteStorage(f.file);
    try {
      const got = await flows['long-body']!(f.io).runResumable(1, { runId: 'x', journal: toJournal(storage.runs) as never });
      expect(got).toMatchObject({ status: 'completed', output: 'done' });
      expect(f.count('work')).toBe(2); // an unmarked step may run again after a crash inside it
      expect(f.count('end')).toBe(1);
    } finally { await storage.close(); }
  }, 60_000);
});
