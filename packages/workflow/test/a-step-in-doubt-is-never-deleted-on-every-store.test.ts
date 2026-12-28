// DATA LOSS (KARAR D1): a workflow run with a `sideEffect` step in doubt (it threw; nobody knows whether the effect happened) is never
// deleted unasked, by the way the run ENDED: suspended (it waits on the question), failed (a plain failure beside it), canceled, and
// completed. Retention (`sweepRuns` and its preview), `purgeRun` and `sweepThreads` leave its rows as they were; after a person's verdict
// the run is an ordinary ended run. And a sweep through any handle of the store never takes a run this very process executes.
// Written against the code of the merge a3cdd1e4; the old code deleted these runs (24-1.before.out), reasoned for the rest.
import { describe, it, expect } from 'vitest';
import { cancelWorkflowRun, resolveWorkflowStep, workflow, step } from '../src/index.js';
import { sweepRuns, previewSweepRuns, purgeRun, sweepThreads, unfinishedRuns, describeUnfinished, PurgeUnfinishedRunError, toJournal, withRootScope, runDurable, user, createGnl } from '../../durable/src/index.js';
import { createMockModel, finalTextResult } from '../../durable/test/mock.js';
import { STORES } from '../../durable/test/cancel-test-stores.js';
import { everything, watchWrites } from '../../durable/test/flagged-run.js';
import { setAgo } from '../../durable/test/store/queue/fixture.js';
import { engineOf } from '../../durable/src/store/port.js';
import { doubtfulFlow, doubtfulAndFailingFlow, worldOf, settled, type World } from './fixtures/endings-rig.js';

const DAY = 86_400_000;
const later = () => ({ olderThanMs: 1, now: Date.now() + 40 * DAY });
const names = (xs: ReadonlyArray<{ runId: string }>) => xs.map((x) => x.runId).sort();

/** The rows that belong to the run `x`: its own run id or step owner (the counts and totals of the others change when they go). */
const mine = (lines: string[]) => lines.filter((l) => /(?:run_id|owner_id)=x(?: ¦|$)/.test(l));

type Ending = 'suspended' | 'failed' | 'canceled' | 'completed';
const ENDINGS: Ending[] = ['suspended', 'failed', 'canceled', 'completed'];
const STEP_KEY: Record<Ending, string> = { suspended: 'wf:pay', failed: 'wf:p/pay', canceled: 'wf:pay', completed: 'wf:pay' };

/** One run that reads `ending` with its step in doubt, in a thread of its own; `plain` beside it ended plainly and is the one that goes. */
async function seed(w: World, ending: Ending, id = 'x'): Promise<void> {
  // A thread is made by an agent turn: one in each thread, then the workflow runs in them.
  for (const t of [id, 'plain']) await runDurable({ runId: `turn-${t}`, journal: w.journal as never, caller: user('u'), resourceId: 'u', threadId: `th-${t}`, prompt: 'hi', maxRetries: 0, model: createMockModel(async () => finalTextResult('ok')) } as never);
  const run = (flow: ReturnType<typeof doubtfulFlow>, runId: string) => settled(flow.runResumable({}, { runId, journal: w.journal, threadId: `th-${runId}` } as never));
  await run(ending === 'failed' ? doubtfulAndFailingFlow() : doubtfulFlow(), id);
  if (ending === 'canceled') expect(await cancelWorkflowRun(w.journal, id, { reason: 'given up' } as never)).toBe(true);
  if (ending === 'completed') {
    // The one ending the engine never gives a doubtful step by itself: written as a store that was told so would hold it.
    const e = engineOf(w.scope.store) as any; const t = (x: string) => e.dialect.table(x);
    await e.query(`UPDATE ${t('runs')} SET outcome = 'completed', ended_at = last_activity_at, wf_status = 'completed' WHERE run_id = $1`, [id]);
  }
  await run(workflow<any>().then(step('plain', async () => 1)), 'plain');
}

describe.each(STORES)('a workflow step in doubt is never deleted unasked — %s', (name, make) => {
  const isMongo = name.startsWith('mongodb');
  describe.each(ENDINGS.filter((e) => !(e === 'completed' && isMongo)))('the run ended %s', (ending) => {
    const kept = ending !== 'completed';

    it('reads as the ending says, and `unfinishedRuns` names the step in doubt unless the run completed', async () => {
      const w = await worldOf(make); await seed(w, ending);
      expect(await w.statusOf('x')).toBe(ending);
      const open = await unfinishedRuns(w.journal as never, 'x');
      if (kept) expect(open.map((u) => describeUnfinished(u))).toEqual([expect.stringContaining('1 step whose effect is not known')]);
      else expect(open).toEqual([]);
    });

    if (kept) it('the retention sweep and its preview keep the run with every row unless the operator says `keepSuspended: false`; the plain run goes', async () => {
      for (const word of [{}, { keepUnfinished: false }, { keepSuspended: false }]) {
        const w = await worldOf(make); await seed(w, ending);
        const before = mine(await everything(w.journal as never));
        expect(before.length, 'the run has rows').toBeGreaterThan(0);
        const preview = await previewSweepRuns(w.journal as never, { ...later(), ...word } as never);
        const done = await sweepRuns(w.journal as never, { ...later(), ...word } as never);
        expect(names(preview.wouldPurge), `the preview ${JSON.stringify(word)} says what the sweep does`).toEqual([...done.purged].sort());
        expect(done.purged, `the sweep ${JSON.stringify(word)}`).toContain('plain');
        // A run whose step is in doubt waits for a person's word: it is kept unless the operator drops waiting runs on purpose.
        if ('keepSuspended' in word) expect(done.purged, 'the operator\'s word').toContain('x');
        else {
          expect(done.purged, `the sweep ${JSON.stringify(word)}`).not.toContain('x');
          expect(done.waitingRuns, 'the sweep names it as waiting for the effect').toEqual([{ runId: 'x', waitsFor: expect.arrayContaining(['effect']) }]);
          expect(mine(await everything(w.journal as never)), `every row of the run is as it was (${JSON.stringify(word)})`).toEqual(before);
        }
      }
    });

    it('purgeRun refuses with every row as it was; a completed run goes', async () => {
      const w = await worldOf(make); await seed(w, ending);
      const before = await everything(w.journal as never);
      const got = await settled(purgeRun(w.journal as never, 'x'));
      if (kept) {
        expect((got as { threw: Error }).threw).toBeInstanceOf(PurgeUnfinishedRunError);
        expect((got as { threw: Error }).threw.message).toContain('effect is not known');
        expect(await everything(w.journal as never), 'a refusal writes nothing').toEqual(before);
      } else expect(got).toEqual({ answered: 1 });
    });

    if (kept && !isMongo) it('the thread sweep keeps the thread of the agent run that delegated to it, and every row; the plain run\'s thread goes', async () => {
      const w = await worldOf(make); await seed(w, ending);
      // The workflow run is a delegated run of the thread's agent turn (the way a workflow tool makes one).
      const e = engineOf(w.scope.store) as any;
      await e.query(`UPDATE ${e.dialect.table('runs')} SET parent_run_id = 'turn-x', started_by = 'workflow_tool', request_root_id = 'turn-x', family_root_id = 'turn-x' WHERE run_id = 'x'`);
      const before = mine(await everything(w.journal as never));
      const done = await sweepThreads(w.storage, later() as never);
      expect(done.scanned, 'the sweep looked at both threads (not vacuous)').toBe(2);
      expect(done.purged, 'the thread of a run whose step is in doubt').not.toContain('th-x');
      expect(done.purged, 'the plain run\'s thread').toContain('th-plain');
      expect(mine(await everything(w.journal as never))).toEqual(before);
    });

    if (ending === 'failed' || ending === 'canceled') it('after a verdict, "it did not happen" and "it happened" alike, the run is an ended run: the next sweep takes it', async () => {
      for (const verdict of [{ kind: 'never-fired' as const }, { kind: 'landed' as const, output: 1 }]) {
        const w = await worldOf(make); await seed(w, ending);
        await resolveWorkflowStep(w.journal, { runId: 'x', stepKey: STEP_KEY[ending] } as never, verdict as never);
        expect(await unfinishedRuns(w.journal as never, 'x'), JSON.stringify(verdict)).toEqual([]);
        expect((await sweepRuns(w.journal as never, later() as never)).purged, JSON.stringify(verdict)).toContain('x');
      }
    });
  });

  describe('a sweep through any handle of the store beside a run this process executes', () => {
    const handles = (w: World) => ({
      'storage.runs': () => w.storage.runs, 'toJournal(storage)': () => toJournal(w.storage as never), 'toJournal(storage.runs)': () => toJournal(w.storage.runs as never),
      'withRootScope(toJournal(storage))': () => withRootScope(toJournal(w.storage as never)), 'withRootScope(storage.runs)': () => withRootScope(w.storage.runs as never),
    }) as Record<string, () => object>;
    const HANDLES = Object.keys(handles({} as World));

    type Start = (w: World, h: Record<string, () => object>, a: string, inside: () => void, gone: Promise<void>) => Promise<unknown>;
    // A run this process executes, however it was started: an agent run through the handle `a`, or a workflow run of the instance (`runWorkflow`).
    const STARTS: Record<string, Start> = {
      agent: (w, h, a, inside, gone) => runDurable({ runId: 'r', journal: h[a]!() as never, prompt: 'x', maxRetries: 0, model: createMockModel(async () => { inside(); await gone; return finalTextResult('done'); }) } as never).then((x) => x.text, (e) => (e as Error).name),
      workflow: (w, _h, _a, inside, gone) => (createGnl({ storage: w.storage, workflows: { w: workflow<any>().then(step('slow', async () => { inside(); await gone; return 'done'; })) } } as never) as any).runWorkflow('w', {}, { runId: 'r' }).then((x: unknown) => x, (e: Error) => e.name),
    };
    // A NETWORK run this process executes (`runNetwork`): the router's model call is held inside, as an agent's is.
    STARTS.network = (w, _h, _a, inside, gone) => (createGnl({
      storage: w.storage, agents: { a: { model: createMockModel(async () => finalTextResult('x')) } },
      networks: { n: { router: createMockModel(async () => { inside(); await gone; return finalTextResult(JSON.stringify({ action: 'final', answer: 'NET' })); }), agents: ['a'] } },
    } as never) as any).runNetwork('n', { runId: 'r', task: 'go' }).then((x: unknown) => x, (e: Error) => e.name);
    const beside = async (kind: string, a: string, sweepVia: readonly string[]) => {
      const w = await worldOf(make); const h = handles(w);
      const writes = await watchWrites(w.journal as never);
      let inside!: () => void; const isInside = new Promise<void>((r) => { inside = r; }); let go!: () => void; const gone = new Promise<void>((r) => { go = r; });
      const run = STARTS[kind]!(w, h, a, inside, gone);
      await Promise.race([isInside, run]);
      await writes.atRest(); // the events of the run's start are written: the store as the attempt left it
      // The run is older than the horizon by its own times (the store's clock and its lease stay real: a lease is read against `now`).
      for (const c of ['last_activity_at']) await setAgo(w.scope.store as never, 'runs', { org_id: (w.scope.at as { orgId?: string }).orgId ?? '', run_id: 'r' }, c, 40 * DAY);
      const bad: string[] = [];
      for (const b of sweepVia) {
        const j = h[b]!() as never;
        for (const word of [{ keepUnfinished: false }, { keepUnfinished: false, keepSuspended: false }]) {
          if (names((await previewSweepRuns(j, { olderThanMs: 30 * DAY, ...word } as never)).wouldPurge).includes('r')) bad.push(`the preview via ${b} lists the run for purging (${JSON.stringify(word)})`);
          if ((await sweepRuns(j, { olderThanMs: 30 * DAY, ...word } as never)).purged.includes('r')) bad.push(`the sweep via ${b} purged the run (${JSON.stringify(word)})`);
        }
      }
      const status = await w.statusOf('r');
      go(); const end = await run;
      return { bad: bad.join('; '), status, end, after: await w.statusOf('r') };
    };
    it.each(HANDLES)('an agent run started through %s, swept through each of the five handles: kept, listed, and it completes', async (a) => {
      const got = await beside('agent', a, HANDLES);
      expect(got, `an agent run started through ${a}`).toEqual({ bad: '', status: 'running', end: 'done', after: 'completed' });
    });
    // A workflow run this process executes through `createGnl().runWorkflow` is kept by a sweep told `keepUnfinished: false`, and not listed by
    // its preview, through every handle (its hold is read like an agent run's). `runWorkflow` answers an object: what the run returned is its `output`.
    it('a network run this process executes is kept by a sweep told `keepUnfinished: false`, and completes', async () => {
      const got = await beside('network', 'instance', HANDLES);
      expect({ ...got, end: undefined }).toEqual({ bad: '', status: 'running', end: undefined, after: 'completed' });
    });
    it('a workflow run this process executes is kept by a sweep told `keepUnfinished: false`, and completes with its output', async () => {
      const got = await beside('workflow', 'instance', HANDLES);
      expect(got.end, 'the run returned an object, not the word').toMatchObject({ output: 'done' });
      expect({ ...got, end: undefined }).toEqual({ bad: '', status: 'running', end: undefined, after: 'completed' });
    });
  });
});
