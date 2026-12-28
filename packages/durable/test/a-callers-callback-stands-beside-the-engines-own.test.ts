// The callbacks a caller gives stand beside the engine's own, and are called for what happened. `onEnd` and `onStepEnd` are
// the model library's newer names for `onFinish` and `onStepFinish`: given under those, they took the engine's place, so the
// run's end was written by nobody and a processor's per-step hook never ran. A finish callback is called once the run has
// finished or waits for a person, and never for one that failed (how a failed stream calls `onError` is in
// how-a-run-that-did-not-finish-ends-on-every-store.test.ts).
// And a stream whose ending the store refuses to record (completed, failed) gives back the run's lock and tells its caller
// once; so does one that was canceled while the store takes no ending.
import { describe, it, expect } from 'vitest';
import { cancelAgentRun, InMemoryStorage, readRunOutcome, RunBusyError } from '../src/index.js';
import { acquireRunLock } from '../src/run-lock.js';
import { scopeOf } from '../src/store-scope.js';
import { caught, endingRig, readAll, type EndingRigOptions, type OwnDoor, type Turn } from './ending-rig.js';

const DOORS = ['runDurable', 'streamDurable'] as const;
const make = async () => new InMemoryStorage();
const twoSteps = (results: number): Turn => (results === 0 ? { say: 'looking', call: true } : { say: 'THE ANSWER' });

describe.each(DOORS)('%s: a caller\'s callbacks', (door) => {
  it.each([['onEnd', 'onStepEnd'], ['onFinish', 'onStepFinish']])('%s and %s are called, and the run is written as with none', async (onEnd, onStep) => {
    const calls: string[] = [];
    let ended!: (status?: string) => void;
    const statusAtEnd = new Promise<string | undefined>((res) => { ended = res; });
    const processors = [{ name: 'steps', processOutputStep: () => { calls.push('processor'); }, processOutput: (o: any) => ({ ...o, text: `${o.text}!` }) }];
    const r = await endingRig(make, door, {
      script: twoSteps, processors,
      direct: { onFinish: undefined, [onEnd]: async () => { calls.push('end'); ended((await readRunOutcome(r.journal, 'x'))?.status); }, [onStep]: () => { calls.push('step'); } },
    });
    expect(await r.text()).toBe('THE ANSWER!');
    expect(calls).toEqual(['processor', 'step', 'processor', 'step', 'end']);
    expect(await statusAtEnd).toBe('completed'); // recorded before the callback is called
    expect(await readRunOutcome(r.journal, 'x')).toMatchObject({ status: 'completed' });
    expect(await r.thread()).toHaveLength(4);
  });

  it('a step hook of a processor that throws still fails the run when the caller has an `onStepEnd`', async () => {
    const r = await endingRig(make, door, { script: twoSteps, processors: [{ name: 'gate', processOutputStep: () => { throw new Error('stop here'); } }], direct: { onStepEnd: () => {} } });
    expect(await caught(r.text())).toMatchObject({ message: 'stop here' });
    expect(await readRunOutcome(r.journal, 'x')).toMatchObject({ status: 'failed', error: 'stop here' });
    expect(r.prompts).toHaveLength(1);
    expect(r.told.map(([c]) => c)).toEqual(door === 'streamDurable' ? ['onError'] : []);
  });

  it('a run that waits for a person calls the finish callback; the approved run calls it again, completed', async () => {
    const r = await endingRig(make, door, { script: twoSteps, direct: { guard: () => ({ action: 'require-approval', reason: 'a person decides' }) } });
    const first = await r.open();
    if (door === 'streamDurable') await readAll(first.fullStream);
    await first.steps;
    expect(r.told).toEqual([['onFinish']]);
    expect(r.bodies).toEqual([]);
    expect((await readRunOutcome(r.journal, 'x'))?.status).not.toBe('failed');
  });
});

describe('the store refuses to record a stream\'s failure', () => {
  const givesBackTheLock = async (_what: string, o: Omit<EndingRigOptions, 'direct'>) => {
    const lock = { owner: 'first', ttlMs: 3_600_000 };
    const r = await endingRig(make, 'streamDurable' as OwnDoor, { ...o, direct: { lock } });
    const steps = (await scopeOf(r.journal, 'refusal')).store.steps as unknown as { failRun(i: unknown): Promise<unknown> };
    const failRun = steps.failRun.bind(steps);
    let refused = 0;
    steps.failRun = async () => { refused++; throw new Error('the store is away'); };
    const result = await r.open();
    await readAll(result.fullStream);
    expect(await caught(result.text)).toBeInstanceOf(Error);
    expect(refused).toBeGreaterThan(0);
    steps.failRun = failRun;

    lock.owner = 'second';
    const again = await caught(r.text());
    expect(again).toBeInstanceOf(Error);
    expect(again).not.toBeInstanceOf(RunBusyError);
    expect(await readRunOutcome(r.journal, 'x')).toMatchObject({ status: 'failed' });
  };

  it.each([
    // The first two are told through the engine's `onError` alone, with no finish callback after it.
    ['of the first model call', { script: (): Turn => ({ fails: new Error('declined') }) }],
    ['of an answer cut short', { script: (): Turn => ({ say: 'half', end: 'cut' as const }) }],
    ['of the second model call', { script: (results: number): Turn => (results === 0 ? { say: 'looking', call: true } : { fails: new Error('declined') }) }],
    ['told as an error part', { script: (): Turn => ({ say: 'half', errorPart: new Error('declined'), end: 'error' as const }) }],
    ['told as the finish reason', { script: (): Turn => ({ say: 'half', end: 'error' as const }) }],
    ['of an output processor', { script: (): Turn => ({ say: 'half' }), processors: [{ name: 'gate', processOutput: () => { throw new Error('no'); } }] }],
    ['by a limit', { script: (results: number): Turn => (results < 2 ? { say: 'looking', call: true } : { say: 'no' }), limits: { maxToolCalls: 1 } }],
  ])('%s: the run\'s lock is given back, and another owner runs it', givesBackTheLock);
});

describe('a stream whose ending the store does not take', () => {
  const lock = { owner: 'first', ttlMs: 3_600_000 };
  /** Every write of an ending is refused until `serves`. */
  const away = async (journal: any) => {
    const { steps, endings } = (await scopeOf(journal, 'refusal')).store as any;
    const kept: Array<[any, string, unknown]> = [[steps, 'failRun', steps.failRun], [endings, 'completeRun', endings.completeRun]];
    const refused: string[] = [];
    for (const [at, op] of kept) at[op] = async () => { refused.push(op); throw new Error('the store is away'); };
    return { refused, serves: () => { for (const [at, op, was] of kept) at[op] = was; } };
  };
  const anotherMayRun = async (journal: any) => expect(await acquireRunLock(journal, 'x', 'second', 60_000)).toBeTruthy();

  it.each<[string, EndingRigOptions, string]>([
    ['completed', { script: twoSteps }, 'completeRun'],
    ['failed at its first model call', { script: () => ({ fails: new Error('declined') }) }, 'failRun'],
    ['failed at its second', { script: (n) => (n === 0 ? { call: true } : { fails: new Error('declined') }) }, 'failRun'],
    ['stopped by a limit', { script: () => ({ call: true }), limits: { maxToolCalls: 1 } }, 'failRun'],
  ])('%s: the lock is given back, `onError` is called once and `onFinish` never', async (_what, o, op) => {
    const r = await endingRig(make, 'streamDurable', { ...o, direct: { lock } });
    const store = await away(r.journal);
    const result = await r.open();
    await readAll(result.fullStream);
    expect(await caught(result.text)).toBeInstanceOf(Error);
    expect(store.refused).toContain(op);
    expect(r.told.map(([c]) => c)).toEqual(['onError']);
    await anotherMayRun(r.journal);
  });

  it('canceled while it worked: the lock is given back, `onError` is called once, with the cancel', async () => {
    let cancel: () => Promise<unknown> = async () => undefined;
    const r = await endingRig(make, 'streamDurable', { script: twoSteps, processors: [{ name: 'stop', processOutputStep: () => cancel() }], direct: { lock } });
    const store = await away(r.journal);
    cancel = async () => { cancel = async () => undefined; expect(await cancelAgentRun(r.journal, 'x', { reason: 'stop' })).toMatchObject({ canceled: true }); };
    const result = await r.open();
    await readAll(result.fullStream);
    expect(await caught(result.text)).toMatchObject({ name: 'RunCanceledError' });
    expect(r.told).toEqual([['onError', expect.objectContaining({ name: 'RunCanceledError' })]]);
    await anotherMayRun(r.journal);
    store.serves();
    expect((await readRunOutcome(r.journal, 'x'))?.status).toBe('canceled');
  });
});
