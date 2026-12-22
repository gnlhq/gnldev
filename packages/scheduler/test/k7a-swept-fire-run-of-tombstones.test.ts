// K-7a at the scheduler door, beyond the acceptance test: a repeating trigger that fired several times, whose runs
// retention swept and whose state was lost, moves past ALL the swept fire ids to the first free one — in one
// step, without spending an attempt, without a record of its own for any swept id.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { sweepRuns, toJournal, readRunTombstone, type Storage } from '@gnldev/durable';
import { SqliteStorage } from '@gnldev/durable/sqlite';
import { tmpDir, removeNow } from '../../durable/test/k7a/tmp.js';
import { scheduleWorkflow, pollScheduler, listTriggers, type WorkflowRunner } from '../src/index.js';

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite');
let warn: ReturnType<typeof vi.spyOn>;
const cleanups: Array<() => void> = [];
beforeEach(() => { warn = vi.spyOn(console, 'warn').mockImplementation(() => {}); });
afterEach(() => { warn.mockRestore(); for (const c of cleanups.splice(0)) c(); });

const HOUR = 3_600_000;
const MIN = 60_000;
const rowsOf = (file: string, sql: string, ...a: any[]): any[] => { const db = new DatabaseSync(file); try { return db.prepare(sql).all(...a); } finally { db.close(); } };

// A trigger is one row of the store's `triggers` table (CHANGELOG: "A trigger is one row of `triggers` and each fire one row
// of `trigger_fires`"), so "the state was lost" is that row gone from a SQLite file (an in-memory store has no file to take
// it from). The fire's run is born by the scheduler's own birth, which is what the store's rows show.
describe('a repeating trigger whose past fires were all swept', () => {
  it('moves its counter past every swept fire id to the first free one, and fires that in the same poll', async () => {
    const dir = tmpDir('swept-tombstones'); const file = join(dir, 'store.db');
    const s = new SqliteStorage(file) as unknown as Storage;
    cleanups.push(() => { void (s as any).close?.(); removeNow(dir); });
    const j = toJournal(s.runs) as any;
    const ran: string[] = [];
    const runner: WorkflowRunner = { runWorkflow: async (_n, _i, o: any) => { ran.push(o.runId); return { output: 'ok' }; } } as WorkflowRunner;
    // Registered 3.5 minutes ago with `catchup`: occurrences 1, 2 and 3 are due on the store's clock; the fourth is 30 s ahead.
    const start = Date.now() - 3.5 * MIN;
    await scheduleWorkflow(j, { id: 'tick', name: 'wf', every: MIN, misfire: 'catchup' } as never, start);
    for (let p = 0; p < 10; p++) { const r = await pollScheduler(j, runner); if (!r.fired) break; }
    expect(ran).toEqual(['sched:tick:0', 'sched:tick:1', 'sched:tick:2']);
    for (const id of ran) expect(rowsOf(file, 'SELECT run_id FROM gnl_runs WHERE run_id = ?', id), `${id} has its run row before the sweep`).toHaveLength(1);

    await sweepRuns(j, { olderThanMs: HOUR, now: Date.now() + 24 * HOUR } as never);
    for (const id of ran) expect(await readRunTombstone(j, id), id).toBeDefined();
    expect(rowsOf(file, 'SELECT count(*) n FROM gnl_triggers WHERE trigger_id = ?', 'tick')[0].n, 'the trigger row existed before it was lost').toBe(1);
    const db = new DatabaseSync(file);
    try { db.prepare('DELETE FROM gnl_trigger_fires WHERE trigger_id = ?').run('tick'); db.prepare('DELETE FROM gnl_triggers WHERE trigger_id = ?').run('tick'); } finally { db.close(); }
    expect(rowsOf(file, 'SELECT count(*) n FROM gnl_triggers WHERE trigger_id = ?', 'tick')[0].n).toBe(0);
    await scheduleWorkflow(j, { id: 'tick', name: 'wf', every: MIN } as never, Date.now() - 1.5 * MIN);
    // CHANGELOG: "that free id is born and fired in the same poll (the skip is one statement of the fire's birth)": one poll moves
    // the counter past all three swept ids (nothing is spent) and fires the first free one.
    // (The count asserts are made at the end, so the rest of the promise is read whatever the first poll did.)
    const first = (await pollScheduler(j, runner)).fired;
    const ranAfterFirst = ran.length;
    await pollScheduler(j, runner);

    expect(ran.slice(3), 'the first id with no record and no tombstone fires once, in the same poll that skipped the swept ones').toEqual(['sched:tick:3']);
    expect((await listTriggers(j)).map((t: any) => t.status)).not.toContain('failed');
    // Nothing was born under a swept id: no run row and no fire row of the store carries one.
    for (const id of ran.slice(0, 3)) {
      expect(rowsOf(file, 'SELECT run_id FROM gnl_runs WHERE run_id = ?', id), id).toEqual([]);
      expect(rowsOf(file, 'SELECT * FROM gnl_trigger_fires WHERE run_id = ?', id), id).toEqual([]);
    }
    expect(first, 'the first poll skipped the swept ids and fired the next free one').toBe(1);
    expect(ranAfterFirst, 'the poll that met the swept ids ran exactly the next free id').toBe(4);
  });
});
