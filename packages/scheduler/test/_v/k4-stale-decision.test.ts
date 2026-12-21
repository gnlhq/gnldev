// MOD3 k4 — S5b, the deterministic form of S5's double start: poller B reads the trigger's state, and
// before B takes the fire lock, poller A fires the same occurrence, commits and releases. Does B then
// start the occurrence A already ran? (Found by S5 on candidate C, where per-trigger loops widen the window.)
import { describe, it, expect, afterEach } from 'vitest';
import { InMemoryJournal } from '@gnldev/durable';
import { scopeOf } from '../../../durable/dist/store-scope.js';
import { scheduleWorkflow, pollScheduler, type WorkflowRunner } from '../../src/index.js';

const undo: Array<() => void> = [];
afterEach(() => { for (const u of undo.splice(0)) u(); });

/**
 * One call of the store's scheduler domain waits until `open()`: the first `holdFire` (the fire's hold, which also freezes
 * the occurrence) once `armed()`, or — with `answerHeld` — the first `dueTriggers` once `armed()`, whose ANSWER is read
 * at once and handed back only at `open()`. Both pollers share the opened store, so the spy sits on the object each calls.
 */
async function holding(j: InMemoryJournal, method: 'holdFire' | 'dueTriggers', armed: () => boolean = () => true) {
  const sch = (await scopeOf(j, 'k4-stale-decision')).store.scheduler;
  const real = sch[method].bind(sch);
  let open!: () => void;
  const gate = new Promise<void>((r) => (open = r));
  let reached!: () => void;
  const atLock = new Promise<void>((r) => (reached = r));
  let done = false;
  sch[method] = async (i: unknown) => {
    if (done || !armed()) return real(i);
    done = true;
    const answer = method === 'dueTriggers' ? await real(i) : undefined;
    reached();
    await gate;
    return method === 'dueTriggers' ? answer : real(i);
  };
  undo.push(() => { sch[method] = real; });
  return { open, atLock };
}

describe('k4 S5b stale decision', () => {
  it('a poller whose read went stale before it took the lock does not start an occurrence that already ran', async () => {
    const j = new InMemoryJournal();
    const { open, atLock } = await holding(j, 'holdFire'); // B's fire-hold claim waits until A is done
    const starts: string[] = [];
    const runner = (who: string): WorkflowRunner => ({ async runWorkflow(_n, _i, o) { starts.push(`${who} ${o!.runId}`); return { runId: o!.runId! }; } });
    await scheduleWorkflow(j, { id: 'r', name: 'wf', every: 1000 }, Date.now() - 1500); // its first occurrence is due on the store's clock
    const pB = pollScheduler(j, runner('B'), undefined, { owner: 'B' });
    await atLock; // B has read fireCount 0 and is about to lock
    await pollScheduler(j, runner('A'), undefined, { owner: 'A' }); // A fires sched:r:0, commits, releases
    open();
    await pB;
    console.log(`[k4 S5b] ${JSON.stringify(starts)}`);
    expect(starts.filter((s) => s.endsWith('sched:r:0'))).toHaveLength(1);
  });

  it('the same, when B read the state WHILE A was firing (after A froze the occurrence, before A committed)', async () => {
    const j = new InMemoryJournal();
    let aRuns = false;
    // B's read is taken while A fires, and reaches B only after A has committed (a fire held on its row shows as held).
    const { open: openB, atLock } = await holding(j, 'dueTriggers', () => aRuns);
    const starts: string[] = [];
    let openA!: () => void;
    const gateA = new Promise<void>((r) => (openA = r));
    let startedA!: () => void;
    const aIn = new Promise<void>((r) => (startedA = r));
    const runnerA: WorkflowRunner = { async runWorkflow(_n, _i, o) { starts.push(`A ${o!.runId}`); startedA(); await gateA; return { runId: o!.runId! }; } };
    const runnerB: WorkflowRunner = { async runWorkflow(_n, _i, o) { starts.push(`B ${o!.runId}`); return { runId: o!.runId! }; } };
    await scheduleWorkflow(j, { id: 'r', name: 'wf', every: 1000 }, Date.now() - 1500);
    const pA = pollScheduler(j, runnerA, undefined, { owner: 'A' });
    await aIn; // A holds the lock and runs sched:r:0
    aRuns = true;
    const pB = pollScheduler(j, runnerB, undefined, { owner: 'B' });
    await atLock; // B has read the state as it is during A's fire
    openA(); await pA; // A commits fireCount 1 and releases
    openB(); await pB;
    console.log(`[k4 S5c] ${JSON.stringify(starts)}`);
    expect(starts.filter((s) => s.endsWith('sched:r:0'))).toHaveLength(1);
  });
});
