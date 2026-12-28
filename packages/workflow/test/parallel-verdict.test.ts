// THE VERDICT of a `parallel` step (KARAR K1/K2): one answer, given when the last leg has stopped, whatever order the legs
// ended in. Three legs of five kinds (completes, fails, waits, doubt, in flight), every order they finish in, plain and nested
// in another parallel: canceled > held elsewhere (busy, nothing written) > failed (the first in written order) > suspended >
// done (a leg another attempt holds is `held elsewhere`: StepRetryBlockedError, or RunBusyError for the call). While a leg works the run reads `running` and no verdict is given.
// ORDER, NOT TIMING: each body waits on a gate the test opens in the order under test.
import { describe, it, expect } from 'vitest';
import { workflow, step, asStep, waitForResume, failedStepsOf, getWorkflowRunStatus, suspendWorkflow, StepRetryBlockedError, type Step } from '../src/index.js';
import { RunBusyError } from '../../durable/src/index.js';
import { storeJournal, sqliteJournal, claimAsOtherWorker } from './fixtures/store-journal.js';

const KINDS = ['done', 'fails', 'waits', 'doubt', 'flight'] as const;
type Kind = (typeof KINDS)[number];
const ORDERS = [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]];
const WORLDS: Array<[string, () => object]> = [['in-memory', storeJournal], ['sqlite', sqliteJournal]];

const expected = (ks: readonly Kind[]): string =>
  ks.includes('flight') ? 'busy'
    : ks.includes('fails') ? `failed: L${ks.indexOf('fails')} down`
      : ks.every((k) => k === 'done') ? 'completed' : 'suspended';

const quiet = <T>(f: () => Promise<T>) => f();

/** The three legs and the shape that holds them. `turn(i)` is the leg's gate. */
function build(ks: readonly Kind[], nested: boolean, turn: (i: number) => Promise<void>) {
  const leg = (kind: Kind, i: number): Step<any, any> => step(`L${i}`, async () => {
    if (kind !== 'flight') await turn(i);
    if (kind === 'fails') throw new Error(`L${i} down`);
    if (kind === 'doubt') throw new Error('answer lost');
    if (kind === 'waits') suspendWorkflow(`L${i}`, { kind: 'resume' });
    return i;
  }, kind === 'doubt' || kind === 'flight' ? { sideEffect: true, claimTtlMs: 60_000 } : undefined);
  const legs = ks.map(leg);
  return nested
    ? workflow<any>().parallel([legs[0]!, asStep('in', workflow<any>().parallel([legs[1]!, legs[2]!], 'q'))], 'p')
    : workflow<any>().parallel(legs, 'p');
}

/** The journal keys of the three legs (`p/L0`, ...): read once from a probe run of the same shape. */
async function keysOf(nested: boolean): Promise<string[]> {
  const seen: string[] = [];
  const probe = (i: number) => step(`L${i}`, async (_x: unknown, ctx: any) => { seen[i] = String(ctx.idempotencyKey).replace(/^probe:wf:/, ''); return i; }, { sideEffect: true });
  const legs = [0, 1, 2].map(probe);
  const wf = nested
    ? workflow<any>().parallel([legs[0]!, asStep('in', workflow<any>().parallel([legs[1]!, legs[2]!], 'q'))], 'p')
    : workflow<any>().parallel(legs, 'p');
  await wf.run({}, { runId: 'probe', journal: storeJournal() });
  return seen;
}

describe.each(WORLDS)('a parallel step gives one verdict, in whatever order its legs end — %s', (_world, mk) => {
  describe.each([[false], [true]] as const)('nested in a parallel: %s', (nested) => {
    it.each(KINDS)('the first leg %s, over every kind of the other two and every order', async (first) => {
      const keys = await keysOf(nested);
      let sets = 0;
      for (const b of KINDS) for (const c of KINDS) {
        const ks: Kind[] = [first, b, c];
        sets++;
        const seen = new Set<string>();
        for (const [oi, order] of ORDERS.entries()) {
          const journal = mk();
          const runId = `r${sets}-${oi}`;
          for (const [i, k] of ks.entries()) if (k === 'flight') await claimAsOtherWorker(journal, runId, keys[i]!);
          const open: Array<() => void> = []; const done: Array<() => void> = [];
          const gates = [0, 1, 2].map((i) => new Promise<void>((r) => { open[i] = r; }));
          const finished = [0, 1, 2].map((i) => new Promise<void>((r) => { done[i] = r; }));
          let bodiesDone = 0;
          const wf = build(ks, nested, async (i) => { await gates[i]; bodiesDone++; done[i]!(); });
          let settledAt = -1;
          const run = quiet(() => wf.runResumable({}, { runId, journal } as never)).then(
            (r: any) => (r.status === 'suspended' ? 'suspended' : r.status),
            (e: unknown) => (e instanceof RunBusyError || e instanceof StepRetryBlockedError ? 'busy' : `failed: ${(e as Error).message}`),
          ).then((v) => { settledAt = bodiesDone; return v; });
          const gated = order.filter((i) => ks[i] !== 'flight');
          for (const [n, i] of gated.entries()) {
            if (n === gated.length - 1) {
              // every other leg has stopped, one still works: the run is not over and gives no verdict
              for (let t = 0; t < 12; t++) await new Promise((r) => setImmediate(r));
              expect(settledAt, `${ks} ${order}: no verdict while a leg works`).toBe(-1);
              expect((await getWorkflowRunStatus(journal, runId))?.status, `${ks} ${order}: reads running`).toBeUndefined();
            }
            open[i]!();
            await finished[i];
          }
          const verdict = await run;
          seen.add(verdict);
          expect(settledAt, `${ks} ${order}: the verdict came after the last body`).toBe(gated.length);
          expect(verdict, `${ks} ${order}`).toBe(expected(ks));
        }
        expect(seen.size, `${ks}: the same answer in every order`).toBe(1);
      }
      expect(sets).toBe(25);
    }, 120_000);
  });

  it('`failedStepsOf(error)` and `status.failedSteps` name every failed leg in WRITTEN order, whatever order they failed in; the first written is thrown', async () => {
    const journal = mk();
    const open: Array<() => void> = []; const done: Array<() => void> = [];
    const gates = [0, 1, 2].map((i) => new Promise<void>((r) => { open[i] = r; }));
    const finished = [0, 1, 2].map((i) => new Promise<void>((r) => { done[i] = r; }));
    const legs = [0, 1, 2].map((i) => step(`L${i}`, async () => { await gates[i]; done[i]!(); throw new Error(`L${i} down`); }));
    const run = workflow<any>().parallel(legs, 'p').runResumable({}, { runId: 'x', journal } as never).catch((e: unknown) => e);
    for (const i of [2, 0, 1]) { open[i]!(); await finished[i]; }
    const err = await run as Error;
    expect(err.message).toContain('L0 down');
    expect(failedStepsOf(err).map((f) => f.stepId)).toEqual(['L0', 'L1', 'L2']);
    const status = await getWorkflowRunStatus(journal, 'x');
    expect(status).toMatchObject({ status: 'failed' });
    expect(status!.failedSteps!.map((f) => f.stepId)).toEqual(['L0', 'L1', 'L2']);
  });

  it('every wait is written, not the first to come: two person waits and a timer all show on the suspended run', async () => {
    const journal = mk();
    const FAR = Date.now() + 1e9;
    const wf = workflow<any>().parallel([waitForResume('a'), waitForResume('b'), step('t', async () => suspendWorkflow('t', { kind: 'time', untilMs: FAR }))], 'p');
    const got = await wf.runResumable({}, { runId: 'x', journal } as never) as any;
    expect(got.status).toBe('suspended');
    expect(got.waits.map((w: any) => w.waitId).sort()).toEqual(['a', 'b', 't']);
    const status = await getWorkflowRunStatus(journal, 'x') as any;
    expect(status.waits.map((w: any) => w.waitId).sort()).toEqual(['a', 'b', 't']);
  });
});
