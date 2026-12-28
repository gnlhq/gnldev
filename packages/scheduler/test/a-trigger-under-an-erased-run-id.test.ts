// A trigger whose fire's run was erased is answered as erased — when it is scheduled, and at the fire.
//
// The scheduler sibling of e2e F1 (raporlar/2026-10-16-e2e): a trigger's fire runs as
// `sched:<id>:<fireCount>`, born at the fire. After `eraseSubject('ayse')` took her trigger and fenced
// its fires' runs, scheduling the same id again started its counter at 0 — a fenced run id — so
// `scheduleWorkflow` returned the id, and every fire was refused at the run's birth: five attempts, then
// `failed` with "run … was deleted while it was running", about a run that never ran again.
import { describe, it, expect, afterAll } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { InMemoryStorage, eraseSubject, purgeResource, claimRunOwner, toJournal, type Storage } from '@gnldev/durable';
import { SqliteStorage } from '@gnldev/durable/sqlite';
import { scheduleWorkflow, pollScheduler, triggerEraser, listTriggers, type WorkflowRunner } from '../src/index.js';

const ends: Array<() => unknown> = [];
afterAll(async () => { for (const end of ends.reverse()) await end(); });

const BACKENDS: Array<[string, () => Storage]> = [
  ['in-memory', () => new InMemoryStorage()],
  ['Sqlite', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gnl-erased-trigger-'));
    const storage = new SqliteStorage(join(dir, 's.db')) as unknown as Storage;
    ends.push(() => { (storage as any).close?.(); rmSync(dir, { recursive: true, force: true }); });
    return storage;
  }],
];

/** A runner that births each fire's run the way the engine does, then runs `body`. */
function runner(journal: any, body: (runId: string) => Promise<void> = async () => undefined) {
  const fired: string[] = [];
  const r: WorkflowRunner = {
    runWorkflow: async (_name, _input, o: any) => {
      await claimRunOwner(journal, o.runId, o.caller);
      fired.push(o.runId);
      await body(o.runId);
      return { output: 'ok' };
    },
  } as WorkflowRunner;
  return { r, fired };
}

describe.each(BACKENDS)('a trigger under an erased run id — %s', (_name, make) => {
  it('scheduling again the id of a trigger the erasure took is refused as erased, and writes nothing', async () => {
    const s = make();
    const j = toJournal(s.runs) as any;
    const { r, fired } = runner(j);
    const t0 = Date.now() - 50; // due by the store's clock, a moment before the poll
    await scheduleWorkflow(j, { id: 'digest', name: 'wf', at: t0, resourceId: 'ayse' }, t0);
    await pollScheduler(j, r, t0 + 1);
    expect(fired).toHaveLength(1);
    await eraseSubject(s, 'ayse', { erasers: [triggerEraser(j)] } as any);
    await expect(scheduleWorkflow(j, { id: 'digest', name: 'wf', at: t0 + 10, resourceId: 'ayse' }, t0 + 5)).rejects.toMatchObject({ name: 'RunErasedError' });
    expect(await listTriggers(j)).toEqual([]);
  });

  it('control: after the erasure a new trigger id for the same person fires', async () => {
    const s = make();
    const j = toJournal(s.runs) as any;
    const { r, fired } = runner(j);
    const t0 = Date.now() - 50; // due by the store's clock, a moment before the poll
    await scheduleWorkflow(j, { id: 'digest', name: 'wf', at: t0, resourceId: 'ayse' }, t0);
    await pollScheduler(j, r, t0 + 1);
    await eraseSubject(s, 'ayse', { erasers: [triggerEraser(j)] } as any);
    await scheduleWorkflow(j, { id: 'digest-2', name: 'wf', at: t0 + 10, resourceId: 'ayse' }, t0 + 5);
    expect((await pollScheduler(j, r, t0 + 11)).fired).toBe(1);
    expect(fired).toHaveLength(2);
  });

  it('a fire whose run is deleted before its retry ends as deleted (run_deleted), with no further attempt', async () => {
    const s = make();
    const j = toJournal(s.runs) as any;
    let calls = 0;
    const { r } = runner(j, async () => { calls++; throw new Error('transient'); });
    const t0 = Date.now() - 50; // due by the store's clock, a moment before the poll
    await scheduleWorkflow(j, { id: 'export', name: 'wf', at: t0, resourceId: 'ayse' }, t0);
    // The retry is due by the store's clock, which a test cannot move (CHANGELOG: "A trigger's error, deferral and retry
    // times are the store's clock"): the test waits, in real time, until the stored retry time has passed (the retry
    // backoff itself is unchanged), in place of a `now` argument 10 000 s ahead that the poll no longer reads.
    expect((await pollScheduler(j, r, t0 + 1)).rescheduled).toBe(1);
    await purgeResource(j, 'ayse');
    const [pending] = await listTriggers(j);
    expect(pending.status).toBe('pending');
    expect(pending.attempts).toBe(1);
    await new Promise((res) => setTimeout(res, Math.max(0, pending.nextRunAt - Date.now()) + 100));
    const out = await pollScheduler(j, r, Date.now());
    expect(calls).toBe(1);
    // CHANGELOG: "A fire whose run was deleted, erased or swept ends `run_deleted` (D5)", and "A canceled fire ends and the
    // calendar goes on": the fire ends and is not retried; a one-shot has no next slot, and it did not complete, so it ends
    // `failed`, says why, and the poll counts it as failed (a calendar trigger is counted `rescheduled`).
    expect(out).toMatchObject({ fired: 0, failed: 1, rescheduled: 0, canceled: 0 });
    const [t] = await listTriggers(j);
    expect(t.status).toBe('failed');
    expect(t.fireCount).toBe(1);
    expect(t.lastError).toMatch(/run was deleted \(run_deleted\)/);
    // No further attempt: a later poll runs nothing again.
    await new Promise((res) => setTimeout(res, 50));
    expect((await pollScheduler(j, r, Date.now())).fired).toBe(0);
    expect(calls).toBe(1);
  });
});
