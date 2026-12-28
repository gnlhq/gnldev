// A scheduled workflow's attempts, on every store: `maxAttempts` bounds how often the trigger starts a failing run, a `retry`'s
// attempts count per start (a failed run started again has its attempts back), so a fire tries a step at most attempts x maxAttempts
// times. A run with a waiting leg and a failing leg is a FAILED run (it spends the trigger's attempt), not a wait that never ends.
// ORDER, NOT TIMING: each time the trigger is due is written on its row (`due()`), nothing waits on a clock.
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import { workflow, step, retry, waitForResume } from '@gnldev/workflow';
import { createGnl, toJournal } from '../src/index.js';
import { scopeOf } from '../src/store-scope.js';
import type { Store } from '../src/store/port.js';
import { scheduleWorkflow, pollScheduler, listTriggers, type WorkflowRunner } from '../../scheduler/src/index.js';
import { STORES } from './cancel-test-stores.js';
import { setAgo } from './store/queue/fixture.js';

// One process holds one copy of @gnldev/durable: here the scheduler's source gets the source these stores are made by.
vi.mock('@gnldev/durable', () => import('../src/index.js'));
vi.mock('@gnldev/durable/contract', () => import('../src/contract.js'));
vi.mock('@gnldev/durable/scheduler-store', () => import('../src/scheduler-store.js'));
beforeAll(() => { vi.spyOn(console, 'warn').mockImplementation(() => undefined); });
afterAll(() => { vi.restoreAllMocks(); });

describe.each(STORES)('a fire\'s attempts — %s', (_name, make) => {
  async function drive(w: unknown, maxAttempts: number, polls = maxAttempts * 4) {
    const storage = await make();
    const journal = toJournal(storage.runs as never) as any;
    const scope = await scopeOf(journal, 'fire-attempts');
    const store = scope.store as unknown as Store;
    const org = (scope.at as { orgId?: string }).orgId ?? '';
    const gnl = createGnl({ storage, workflows: { job: w } } as never) as any;
    const entries: string[] = [];
    const runner: WorkflowRunner = { runWorkflow: (name, input, o) => { entries.push(o?.runId ?? '?'); return gnl.runWorkflow(name, input, o); } };
    await scheduleWorkflow(journal, { id: 't', name: 'job', at: Date.now() - 1000, maxAttempts } as never);
    const totals: Record<string, number> = {};
    // polls until the trigger gives up; the bound only keeps a broken engine from looping for ever
    for (let i = 0; i < polls && !totals.failed; i++) {
      await setAgo(store, 'triggers', { org_id: org, trigger_id: 't' }, 'next_run_at', 1000);
      const r = await pollScheduler(journal, runner) as unknown as Record<string, number>;
      for (const k in r) totals[k] = (totals[k] ?? 0) + r[k]!;
    }
    return { entries, totals, trigger: (await listTriggers(journal))[0]! };
  }

  it('`maxAttempts: 3` stops a run with a waiting leg and a failing leg: three entries, then the trigger has failed', async () => {
    let fails = 0;
    const w = workflow<any>().parallel([waitForResume('ok'), step('bad', async () => { fails++; throw new Error('bad down'); })], 'p');
    const { entries, totals, trigger } = await drive(w, 3);
    expect(totals.failed).toBe(1);
    expect(entries).toHaveLength(3);
    expect(fails).toBe(3);
    expect(trigger).toMatchObject({ status: 'failed', attempts: 3 });
  });

  it('`retry(3)` under `maxAttempts: 3` is 9 tries in all, not 3 and not unbounded', async () => {
    let tries = 0;
    const w = workflow<any>().then(retry(step('bad', async () => { tries++; throw new Error('down'); }), { attempts: 3, backoffMs: 0 }));
    const { entries, totals } = await drive(w, 3);
    expect(totals.failed).toBe(1);
    expect(entries).toHaveLength(3);
    expect(tries).toBe(9);
  });

  it('a fire whose run waits on a step in doubt: the trigger waits, no attempt is spent, the doubtful step is not run again', async () => {
    let paid = 0;
    const w = workflow<any>().then(step('pay', async () => { paid++; throw new Error('answer lost'); }, { sideEffect: true }));
    const { entries, totals, trigger } = await drive(w, 3, 3);
    expect(totals.failed ?? 0).toBe(0);
    expect(totals.waiting).toBeGreaterThanOrEqual(1);
    expect(entries.length).toBeGreaterThanOrEqual(1);
    expect(paid).toBe(1);
    expect(trigger).toMatchObject({ status: 'pending', attempts: 0 });
  });

  it('a fire entered again while its first call still works is deferred: skipped, no attempt spent, the work done once', async () => {
    let ran = 0; let enter!: () => void; const inside = new Promise<void>((r) => { enter = r; });
    let open!: () => void; const gate = new Promise<void>((r) => { open = r; });
    const w = workflow<any>().then(step('work', async () => { ran++; enter(); await gate; return 'done'; }));
    const storage = await make();
    const journal = toJournal(storage.runs as never) as any;
    const scope = await scopeOf(journal, 'fire-attempts');
    const store = scope.store as unknown as Store;
    const org = (scope.at as { orgId?: string }).orgId ?? '';
    const gnl = createGnl({ storage, workflows: { job: w } } as never) as any;
    // The first call is told "the process died" as soon as its body is inside, and goes on working: what a dead process looks like to the fire.
    let calls = 0; let first: Promise<unknown> | undefined;
    const runner: WorkflowRunner = { runWorkflow: (name, input, o) => {
      if (++calls > 1) return gnl.runWorkflow(name, input, o);
      first = gnl.runWorkflow(name, input, o);
      first!.catch(() => undefined);
      return Promise.race([first, inside.then(() => { throw new Error('process died'); })]) as never;
    } };
    await scheduleWorkflow(journal, { id: 't', name: 'job', at: Date.now() - 1000, maxAttempts: 3 } as never);
    const due = () => setAgo(store, 'triggers', { org_id: org, trigger_id: 't' }, 'next_run_at', 1000);
    await due();
    expect(await pollScheduler(journal, runner)).toMatchObject({ fired: 0, failed: 0, retrying: 1 });
    const spent = (await listTriggers(journal))[0]!.attempts;
    await due();
    expect(await pollScheduler(journal, runner)).toMatchObject({ fired: 0, failed: 0, skipped: 1 });
    expect((await listTriggers(journal))[0]!.attempts, 'the refused entry spent no attempt').toBe(spent);
    open();
    await first;
    expect(ran).toBe(1);
  });
});
