// A loop that uses up `maxIters` without its condition ending it has no result: the run rejects with
// `LoopExhaustedError` and the next step does not run. Raising `maxIters` and running the same runId again goes on
// from the finished rounds. A loop an earlier version recorded as finished at the limit keeps its recorded output.
// The real servers: a-loop-that-runs-out-of-rounds-on-every-store.test.ts.
import { describe, it, expect } from 'vitest';
import * as wf from '../src/index.js';
import { scopeOf } from '../../durable/src/store-scope.js';
import { landOutput, outputOf, sqliteJournal, stepRowOf, storeJournal } from './fixtures/store-journal.js';

type State = { n: number; note: string };
type Opts = { id?: string; maxIters?: number };
type Round = (s: State, iter: number) => Promise<State>;
const SECRET = 'LOOP-OUTPUT-SECRET-4471';
const START: State = { n: 0, note: SECRET };
const at = (n: number): State => ({ n, note: SECRET });

const COMMANDS: Array<[string, (round: Round, stop: (s: State) => boolean, opts: Opts) => wf.Workflow<State, State>]> = [
  ['loop', (round, stop, opts) => wf.workflow<State>().loop(round, (s) => !stop(s), opts)],
  ['dowhile', (round, stop, opts) => wf.workflow<State>().dowhile(round, (s) => !stop(s), opts)],
  ['dountil', (round, stop, opts) => wf.workflow<State>().dountil(round, stop, opts)],
];
const DOORS = ['run', 'runResumable'] as const;
const JOURNALS: Array<[string, () => object]> = [['in-memory', storeJournal], ['sqlite', sqliteJournal]];
const CASES = JOURNALS.flatMap(([store, journal]) => COMMANDS.flatMap(([command, make]) => DOORS.map((door) => ({ title: `${command}, ${door} — ${store}`, journal, make, door }))));

/** Counting round by round, the loop `poll` then the step `after`, over one journal and one run id. */
function rig(c: (typeof CASES)[number]) {
  const journal = c.journal() as wf.JournalLike;
  const rounds: Record<number, number> = {};
  const after: State[] = [];
  const build = (stopAt: number, opts: Opts) => c
    .make(async (s, iter) => { rounds[iter] = (rounds[iter] ?? 0) + 1; return { ...s, n: s.n + 1 }; }, (s) => s.n >= stopAt, { id: 'poll', ...opts })
    .then(wf.step('after', async (s: State) => { after.push(s); return s.n; }));
  type Built = ReturnType<typeof build>;
  /** How the run ended: its result, or the error it rejected with. */
  const go = (w: Built, runId = 'r'): Promise<any> => (c.door === 'run'
    ? w.run(START, { runId, journal }).then((output) => ({ status: 'completed', output }))
    : w.runResumable(START, { runId, journal })).catch((e: unknown) => e);
  return { journal, rounds, after, build, go };
}

/** The run's step records as the store holds them, by step key, times left out. */
async function records(journal: object, runId: string) {
  const s = await scopeOf(journal, 'records');
  const rows = await s.store.workflow.readRunSteps({ ...s.at, runId } as never);
  return Promise.all(rows.map(async ({ stepKey, state, output }) => {
    const { ageMs: _age, claimStartedAt: _start, ...row } = (await stepRowOf(journal, runId, stepKey.slice('wf:'.length))) as Record<string, unknown>;
    return { stepKey, state, output, row };
  })).then((all) => all.sort((a, b) => (a.stepKey < b.stepKey ? -1 : 1)));
}

it('LoopExhaustedError is exported, and is what the run rejects with', async () => {
  const { build, go } = rig(CASES[0]!);
  const Exhausted = (wf as Record<string, unknown>).LoopExhaustedError as new () => Error;
  expect(Exhausted).toBeTypeOf('function');
  expect(await go(build(5, { maxIters: 3 }))).toBeInstanceOf(Exhausted);
});

describe.each(CASES.map((c) => [c.title, c] as const))('%s', (_title, c) => {
  it('out of rounds: LoopExhaustedError, the next step does not run, the run is not completed', async () => {
    const { journal, rounds, after, build, go } = rig(c);
    const e = await go(build(5, { maxIters: 3 }));
    expect(e).toMatchObject({ name: 'LoopExhaustedError', stepId: 'poll', maxIters: 3 });
    expect(e.message).toBe("@gnldev/workflow: loop 'poll' ran 3 rounds and its condition never ended it. Raise `maxIters` and run the same runId again: finished rounds are not repeated.");
    expect(e.message).not.toContain(SECRET);
    expect(rounds).toEqual({ 0: 1, 1: 1, 2: 1 });
    expect(after).toEqual([]);
    expect((await wf.getWorkflowRunStatus(journal, 'r'))?.status).not.toBe('completed');
    expect(await outputOf(journal, 'r', 'poll'), 'an exhausted loop records no output').toBeUndefined();
  });

  it('the default limit is 100 rounds', async () => {
    const { rounds, build, go } = rig(c);
    expect(await go(build(Infinity, {}))).toMatchObject({ name: 'LoopExhaustedError', stepId: 'poll', maxIters: 100 });
    expect(Object.keys(rounds)).toHaveLength(100);
  });

  it('GUARD: the condition ending the loop on the last allowed round is success', async () => {
    const { after, build, go } = rig(c);
    expect(await go(build(5, { maxIters: 5 }))).toEqual({ status: 'completed', output: 5 });
    expect(after).toEqual([at(5)]);
  });

  it('the same runId with a higher maxIters goes on: no finished round runs again, the next step runs once', async () => {
    const { journal, rounds, after, build, go } = rig(c);
    const first = await go(build(5, { maxIters: 3 }));
    expect(first).toMatchObject({ name: 'LoopExhaustedError' });
    expect(await go(build(5, { maxIters: 10 }))).toEqual({ status: 'completed', output: 5 });
    expect(rounds).toEqual({ 0: 1, 1: 1, 2: 1, 3: 1, 4: 1 });
    expect(after).toEqual([at(5)]);
    expect((await wf.getWorkflowRunStatus(journal, 'r'))?.status).toBe('completed');
  });

  it.each([0, -1, NaN])('maxIters %s: building does not throw; the run rejects and no round runs', async (maxIters) => {
    const { rounds, after, build, go } = rig(c);
    const w = build(5, { maxIters });
    expect(await go(w)).toMatchObject({ name: 'LoopExhaustedError', stepId: 'poll', maxIters });
    expect(rounds).toEqual({});
    expect(after).toEqual([]);
  });

  it('GUARD: a loop an earlier version recorded as finished at the limit returns its recorded output', async () => {
    const { journal, rounds, after, build, go } = rig(c);
    // An earlier version's worker ended the loop at 3 of 3 rounds with its condition unmet, and died before `after`.
    const w = build(5, { maxIters: 3 });
    await w.runResumable(START, { runId: 'old', journal }, { maxSteps: 0 }); // begins the run, runs no step
    for (const n of [1, 2, 3]) await landOutput(journal, 'old', `poll#${n - 1}`, at(n));
    await landOutput(journal, 'old', 'poll', at(3));
    // That version wrote the same records whether the condition or the limit ended the loop, so a loop the condition
    // ends on its third round is what the engine itself leaves.
    await build(3, { maxIters: 3 }).runResumable(START, { runId: 'reference', journal }, { maxSteps: 1 });
    const old = await records(journal, 'old');
    expect(old.map((r) => [r.stepKey, r.state, r.output])).toEqual([
      ['wf:poll', 'succeeded', at(3)], ['wf:poll#0', 'succeeded', at(1)], ['wf:poll#1', 'succeeded', at(2)], ['wf:poll#2', 'succeeded', at(3)],
    ]);
    expect(old).toEqual(await records(journal, 'reference'));

    for (const k of Object.keys(rounds)) delete rounds[Number(k)];
    expect(await go(w, 'old')).toEqual({ status: 'completed', output: 3 });
    expect(await go(w, 'old'), 'and again, now that the run is finished').toEqual({ status: 'completed', output: 3 });
    expect(rounds).toEqual({});
    expect(after).toEqual([at(3)]);
  });
});
