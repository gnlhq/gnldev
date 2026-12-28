// The FIRST thing a fresh process does is a network run (direct and through the instance): another process on the same SQLite file sees it held
// (a `host` row on the run), its pending work counts it as running and blocking, and a sweep told `keepUnfinished: false` spares it.
import { describe, it, expect, vi, beforeAll } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { createGnl, toJournal, pendingWork, sweepRuns } from '../src/index.js';
import { SqliteStorage } from '../src/sqlite-storage.js';
import { createMockModel, finalTextResult } from './mock.js';
import { latch, signal } from './karar-a/rig.js';

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as { DatabaseSync: new (path: string) => any };
beforeAll(() => { vi.spyOn(console, 'warn').mockImplementation(() => undefined); });
const live = (file: string, id: string) => new SqliteStorage(file, { liveness: { id, isAlive: async () => true, confirm: async () => true, close: async () => undefined } } as never);
const q = (file: string, sql: string) => { const d = new DatabaseSync(file); const r = d.prepare(sql).all(); d.close(); return JSON.stringify(r); };

describe('a fresh process\'s first network run is held in sight of the others', () => {
  it('the run has a host row; the other process sees it running and blocking; a sweep spares it; it completes', async () => {
    const file = join(mkdtempSync(join(tmpdir(), 'b6-')), 's.db');
    const other = live(file, 'A'); await other.runs.listRuns({});
    const mine = live(file, 'B'); const g = latch(); const inside = signal();
    const gnl = createGnl({
      journal: toJournal(mine.runs as never),
      agents: { a: { model: createMockModel(async () => finalTextResult('x')) } },
      networks: { n: { router: createMockModel(async () => { inside.fire(); await g.opened; return finalTextResult(JSON.stringify({ action: 'final', answer: 'NET' })); }), agents: ['a'] } },
    } as never) as any;
    const p = gnl.runNetwork('n', { runId: 'n1', task: 'go' });
    await inside.fired;
    expect(q(file, "SELECT run_id, kind FROM gnl_run_holds"), 'a host row names the run').toContain('"run_id":"n1"');
    const pw = await pendingWork(toJournal(other.runs as never) as never);
    expect([pw.running?.length, pw.blocking]).toEqual([1, true]);
    const d = new DatabaseSync(file); d.exec('UPDATE gnl_runs SET last_activity_at = last_activity_at - 3600000000'); d.close();
    const swept = await sweepRuns(toJournal(other.runs as never) as never, { olderThanMs: 1000, keepUnfinished: false, keepSuspended: false } as never);
    expect(swept.purged, 'the run another process executes is not swept').toEqual([]);
    g.open();
    expect((await p).text).toBe('NET');
  });
});
