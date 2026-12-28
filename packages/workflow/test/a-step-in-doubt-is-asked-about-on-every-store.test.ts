// KARAR K5, the asking side: a workflow step in doubt is listed by `pendingWork().stepsInDoubt` whatever its run reads (failed,
// canceled, suspended), and not when the run completed or while the step's claim lives (its body is still at work). A verdict
// "it happened" needs the step's output; either verdict is taken once, and the run is then started again with the same id: it goes on
// with the recorded output ("happened") or runs the step again ("did not happen"). The listing says `blocking` while one is open.
// Written against a3cdd1e4; the old code did not list the step of an ended run (24-8.before.out), reasoned for the rest.
import { describe, it, expect } from 'vitest';
import { cancelWorkflowRun, workflow, step } from '../src/index.js';
import { pendingWork, resolveStepInDoubt } from '../../durable/src/index.js';
import { STORES } from '../../durable/test/cancel-test-stores.js';
import { everything } from '../../durable/test/flagged-run.js';
import { engineOf } from '../../durable/src/store/port.js';
import { doubtfulFlow, doubtfulAndFailingFlow, settled, worldOf, type World } from './fixtures/endings-rig.js';

const listed = async (w: World) => ((await pendingWork(w.journal as never)).stepsInDoubt ?? []).map((x: any) => [x.runId, x.runStatus, x.step]);
type Ending = 'suspended' | 'failed' | 'canceled' | 'completed';

describe.each(STORES)('a workflow step in doubt is asked about — %s', (name, make) => {
  const endings: Ending[] = name.startsWith('mongodb') ? ['suspended', 'failed', 'canceled'] : ['suspended', 'failed', 'canceled', 'completed'];
  it.each(endings)('a run that reads %s: listed or not', async (ending) => {
    const w = await worldOf(make);
    await settled((ending === 'failed' ? doubtfulAndFailingFlow() : doubtfulFlow()).runResumable({}, { runId: 'x', journal: w.journal } as never));
    if (ending === 'canceled') expect(await cancelWorkflowRun(w.journal, 'x', { reason: 'r' } as never)).toBe(true);
    if (ending === 'completed') {
      const e = engineOf(w.scope.store) as any;
      await e.query(`UPDATE ${e.dialect.table('runs')} SET outcome = 'completed', ended_at = last_activity_at, wf_status = 'completed' WHERE run_id = $1`, ['x']);
    }
    expect(await w.statusOf('x')).toBe(ending);
    const open = ending !== 'completed';
    expect(await listed(w)).toEqual(open ? [['x', ending, expect.any(String)]] : []);
    expect((await pendingWork(w.journal as never)).blocking, 'only a run that waits on the question blocks a shutdown; a run that ended does not').toBe(ending === 'suspended');
  });

  it('not listed while the step\'s claim lives: its body is at work; listed once it threw', async () => {
    const w = await worldOf(make);
    let inside!: () => void; const isInside = new Promise<void>((r) => { inside = r; }); let go!: () => void; const gone = new Promise<void>((r) => { go = r; });
    const flow = workflow<any>().then(step('pay', async () => { inside(); await gone; throw new Error('gateway 504'); }, { sideEffect: true }));
    const run = settled(flow.runResumable({}, { runId: 'x', journal: w.journal } as never));
    await Promise.race([isInside, run]);
    expect(await listed(w), 'the claim lives').toEqual([]);
    expect((await pendingWork(w.journal as never)).running.map((r: { runId: string }) => r.runId)).toContain('x');
    go(); await run;
    expect(await listed(w)).toEqual([['x', 'suspended', 'pay']]);
  });

  it('"it happened" needs the output, either verdict is taken once, and the run started again goes on from it', async () => {
    const w = await worldOf(make); let down = true; let ran = 0;
    const flow = workflow<any>().then(step('pay', async () => { ran++; if (down) throw new Error('gateway 504'); return { id: 'fresh' }; }, { sideEffect: true })).then(step('mail', async (paid: unknown) => `mailed ${JSON.stringify(paid)}`));
    for (const id of ['a', 'b']) await settled(flow.runResumable({}, { runId: id, journal: w.journal } as never));
    await settled(cancelWorkflowRun(w.journal, 'b', { reason: 'r' } as never));
    const key = (runId: string) => ({ runId, stepKey: 'wf:pay' }) as never;
    const before = await everything(w.journal as never);
    const refused = await settled(resolveStepInDoubt(w.journal as never, key('a'), { kind: 'landed' } as never));
    expect((refused as { threw: Error }).threw.message).toContain("needs the step's output");
    expect(await everything(w.journal as never), 'a refused verdict writes nothing').toEqual(before);
    expect(await resolveStepInDoubt(w.journal as never, key('a'), { kind: 'landed', output: { id: 'found' } } as never)).toBe(true);
    expect(await resolveStepInDoubt(w.journal as never, key('a'), { kind: 'never-fired' } as never), 'taken once').toBe(false);
    expect(await resolveStepInDoubt(w.journal as never, key('b'), { kind: 'never-fired' } as never)).toBe(true);
    expect(await listed(w)).toEqual([]);
    down = false; ran = 0;
    expect(await settled(flow.runResumable({}, { runId: 'a', journal: w.journal } as never)), 'happened: the recorded output is read, the step does not run').toEqual({ answered: { status: 'completed', output: 'mailed {"id":"found"}' } });
    expect(ran).toBe(0);
    expect((await settled(flow.runResumable({}, { runId: 'b', journal: w.journal } as never)) as { threw?: Error }).threw?.name, 'a canceled run is never started again').toBe('RunCanceledError');
    expect(ran).toBe(0);
  });
});
