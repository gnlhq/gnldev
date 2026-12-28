// THE HOLD, two processes on ONE SQLite file (each its own store object and liveness): call A works; B's store reads A as dead and takes
// the run over; then A ends in every way. A call whose run was taken over writes no wait, pause or failure over the new holder and is told
// busy (its whole answer still ends the run when it is the end of the run); the row stays B's until B ends it. With no liveness at all a
// second call is refused however old the row is, and `releaseWorkflowRun` lets one in, once.
import { describe, it, expect, vi, beforeAll } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { workflow, step, suspendWorkflow, cancelWorkflowRun, releaseWorkflowRun } from '@gnldev/workflow';
import { createGnl, toJournal } from '../src/index.js';
import { SqliteStorage } from '../src/sqlite-storage.js';
import { latch, signal } from './karar-a/rig.js';

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as { DatabaseSync: new (path: string) => any };
beforeAll(() => { vi.spyOn(console, 'warn').mockImplementation(() => undefined); });

const openAs = (file: string, id: string, alive: boolean | undefined) => toJournal(new SqliteStorage(file, { liveness: { id, isAlive: async () => alive as never, confirm: async () => true, close: async () => undefined } } as never).runs as never) as never;
const rowOf = (file: string) => { const d = new DatabaseSync(file); const r = d.prepare("SELECT outcome, wf_status, holder_process_id AS by_p, suspended_count AS sc FROM gnl_runs WHERE run_id = 'r'").get() as any; d.close(); return `${r.outcome}/${r.wf_status ?? '-'}/${r.by_p ?? 'nobody'}/${r.sc}`; };
const say = (p: Promise<any>) => p.then((r) => `returned ${JSON.stringify(r?.runId ? r.output ?? (r.suspended ? 'suspended' : r.paused ? 'paused' : r.canceled ? 'canceled' : r.status) : r)}`, (e: Error) => `threw ${e.name}`);

const HOWS = ['suspend', 'pause', 'fail', 'step', 'pay', 'fail-in-parallel', 'complete', 'cancel'] as const;
type How = (typeof HOWS)[number];

describe.each(['registry', 'engine'] as const)('a call whose run was taken over (%s door)', (door) => {
  it.each(HOWS)('A ends by %s after B took the run over: the row stays B\'s, B ends the run', async (how: How) => {
    const file = join(mkdtempSync(join(tmpdir(), 'n7-')), 's.db');
    const [ja, jb] = [openAs(file, 'A', undefined), openAs(file, 'B', false)];
    const ga = latch(); const gb = latch(); const bodies: string[] = []; const inA = signal(); const inB = signal();
    const flowOf = (who: 'A' | 'B', g: ReturnType<typeof latch>, entered: ReturnType<typeof signal>) => {
      const first = step('one', async () => { bodies.push(`${who}:one`); entered.fire(); await g.opened; if (who === 'A' && how === 'suspend') suspendWorkflow('ok'); if (who === 'A' && how.startsWith('fail')) throw new Error('A down'); return 1; });
      let w: any = workflow();
      w = how === 'fail-in-parallel' ? w.parallel([first, step('par', async () => { bodies.push(`${who}:par`); await g.opened; return 1; })], 'p') : w.then(first);
      if (how !== 'complete') w = w.then(step('two', async () => { bodies.push(`${who}:two`); return 2; }, how === 'pay' ? { sideEffect: true } : undefined));
      return w;
    };
    const start = (j: never, who: 'A' | 'B', g: ReturnType<typeof latch>, entered: ReturnType<typeof signal>) => {
      const opts = who === 'A' && how === 'pause' ? { maxSteps: 1 } : {}; const f = flowOf(who, g, entered);
      return say(door === 'registry' ? (createGnl({ journal: j, workflows: { flow: f } } as never) as any).runWorkflow('flow', {}, { runId: 'r', ...opts })
        : (opts as { maxSteps?: number }).maxSteps ? f.runResumable({}, { journal: j, runId: 'r' }, opts) : f.run({}, { journal: j, runId: 'r' }));
    };
    const a = start(ja, 'A', ga, inA); await inA.fired;
    const b = start(jb, 'B', gb, inB); await inB.fired; // B's store reads A as dead: it took the run over
    expect(rowOf(file), 'B holds the run').toBe('running/-/B/0');
    if (how === 'cancel') { await cancelWorkflowRun(jb, 'r', { reason: 'stop' }); expect(rowOf(file)).toBe('canceled/canceled/B/0'); }
    ga.open(); const sa = await a; const afterA = rowOf(file);
    gb.open(); const sb = await b;
    const stands: Record<string, [string, string, string, string]> = {
      cancel: [door === 'registry' ? 'returned "canceled"' : 'threw RunCanceledError', 'canceled/canceled/B/0', door === 'registry' ? 'returned "canceled"' : 'threw RunCanceledError', 'canceled/canceled/nobody/0'],
      complete: ['returned 1', 'completed/completed/B/0', 'returned 1', 'completed/completed/nobody/0'],
    };
    const [wantA, rowAfterA, wantB, rowEnd] = stands[how] ?? ['threw RunBusyError', 'running/-/B/0', 'returned 2', 'completed/completed/nobody/0'];
    expect(sa, 'what A is told').toBe(wantA);
    expect(sb, 'what B is told').toBe(wantB);
    expect(rowOf(file), 'the end').toBe(rowEnd);
    expect(afterA, 'the row after A ended: still the new holder\'s, nothing of A written over it').toBe(rowAfterA);
    if (!stands[how]) expect(bodies, 'A\'s bodies ran, then B\'s: the step after the taken-over one ran once, for B').toContain('B:two');
    if (!stands[how]) expect(bodies.filter((x) => x === 'A:two'), 'A never went on to the next step').toEqual([]);
  });
});

describe('with no liveness a second call is refused however old the row is, and releaseWorkflowRun lets one in', () => {
  it('refused, released once by a person elsewhere (never by the process that works), then run', async () => {
    const file = join(mkdtempSync(join(tmpdir(), 'n6-')), 's.db');
    const [ja, jb] = [openAs(file, 'A', undefined), openAs(file, 'B', undefined)];
    let n = 0; const g = latch(); const inA = signal();
    const f = (who: string) => workflow().then(step('one', async () => { n++; if (who === 'A') { inA.fire(); await g.opened; } return who; }));
    const a = say(f('A').run({}, { journal: ja, runId: 'r' } as never)); await inA.fired;
    const d = new DatabaseSync(file); d.exec('UPDATE gnl_runs SET last_activity_at = last_activity_at - 86400000'); d.close();
    expect(await say(f('B').run({}, { journal: jb, runId: 'r' } as never)), 'a day old and nobody can say it is dead').toBe('threw RunBusyError');
    expect(await releaseWorkflowRun(ja, 'r'), 'the process that works does not release its own run').toBe(false);
    expect(await releaseWorkflowRun(jb, 'r'), 'a person elsewhere lets it go').toBe(true);
    expect(await releaseWorkflowRun(jb, 'r'), 'twice').toBe(false);
    expect(await say(f('B').run({}, { journal: jb, runId: 'r' } as never))).toBe('returned "B"');
    g.open();
    expect(await a, 'A is told the run was taken over, not that it ended it').toBe('returned "B"');
    expect(n, 'both bodies ran once').toBe(2);
    expect(await releaseWorkflowRun(jb, 'none'), 'a run that does not exist').toBe(false);
  });
});
