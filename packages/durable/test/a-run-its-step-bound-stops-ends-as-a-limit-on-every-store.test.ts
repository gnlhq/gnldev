// A run stopped by its step bound while its model still asked for tools has no answer, and every door says so: the text rejects
// with `RunLimitExceededError` of kind `maxSteps`, the record says `failed`, the thread holds the question alone. (It was told as
// completed, often with an empty text.) The steps it made can be read from a stream's result.
//
// Only the bound is a limit: an answer in the last allowed step, a `stopWhen` of the caller's own and a call that waits for a
// person are what they were. The bound is the run's, so the same run again answers the same error and calls nothing; `maxSteps`
// named by a direct call replaces it and the run goes on; an agent whose config was raised does not reach a run that exists.
import { describe, it, expect } from 'vitest';
import { createGnl, interruptsFromSteps, InvalidLimitsError, readRunOutcome, resumeRun, RunLimitExceededError, STAFF, streamFinishError } from '../src/index.js';
import { scopeOf } from '../src/store-scope.js';
import { STORES } from './cancel-test-stores.js';
import { OWN_DOORS, caught, endingRig, readAll, streams, toldBy, type EndingRigOptions, type Turn } from './ending-rig.js';

/** Asks for a tool until `answersAt` tool results are in its prompt; by itself, for ever. */
const asks = (answersAt = Infinity) => (results: number): Turn => (results < answersAt ? { call: true } : { say: 'THE ANSWER' });
const bound = (limit: number) => ({
  name: 'RunLimitExceededError', detail: { kind: 'maxSteps', value: limit, limit },
  message: expect.stringContaining(`run 'x' reached its step bound (maxSteps: ${limit})`),
});
const failed = { status: 'failed', errorName: 'RunLimitExceededError', error: expect.stringContaining('step bound') };
const direct = OWN_DOORS.filter((d) => !d.startsWith('gnl'));
const registered = OWN_DOORS.filter((d) => d.startsWith('gnl'));

describe.each(STORES)('a run and its step bound — %s', (_store, make) => {
  const recordedBound = async (journal: object) => {
    const s = await scopeOf(journal, 'step-bound-test');
    return s.store.admission.readRunLimits({ ...s.at, runId: 'x' }) as Promise<{ maxSteps?: number } | undefined>;
  };

  describe.each(OWN_DOORS)('%s', (door) => {
    const world = (o: Partial<EndingRigOptions> = {}) => endingRig(make, door, { script: asks(), maxSteps: 3, ...o });
    type World = Awaited<ReturnType<typeof world>>;
    /** The door called again by whoever may continue the run: what it says, and how many model calls and tool bodies that took. */
    const again = async (r: World, call: () => Promise<unknown>) => {
      const [asked, ran] = [r.prompts.length, r.bodies.length];
      return { said: await caught(call()), model: r.prompts.length - asked, tool: r.bodies.length - ran };
    };

    it('its model still asks at the bound: the limit error, recorded failed, nothing in the thread, whoever reads it', async () => {
      const blocked: any[] = [];
      const r = await world(door === 'streamDurable' ? { direct: { onBlocked: (b: unknown) => { blocked.push(b); } } } : {});
      if (streams(door)) {
        const result = await r.open();
        const got = await readAll(result.fullStream);
        // A direct stream finishes, as one stopped by a tool limit does. A registered one is read from the run's record, where
        // no part tells of the bound: it ends with the error. Either way the steps were made and are the caller's to read.
        if (door === 'streamDurable') { expect(toldBy(got)).toEqual([]); expect(got.parts.at(-1).type).toBe('finish'); }
        else { expect(toldBy(got)).toEqual([expect.objectContaining(bound(3))]); expect(got.parts.map((p) => p.type)).not.toContain('finish'); }
        const steps = await result.steps;
        expect(steps).toHaveLength(3);
        expect(streamFinishError(steps)).toMatchObject(bound(3));
        expect(await result.finishReason).toBe('tool-calls');
        expect(await result.usage).toMatchObject({ inputTokens: expect.any(Number), outputTokens: expect.any(Number) });
        const e = await caught(result.text);
        expect(e).toBeInstanceOf(RunLimitExceededError);
        expect(e).toMatchObject(bound(3));
      } else {
        const e = await caught(r.text());
        expect(e).toBeInstanceOf(RunLimitExceededError);
        expect(e).toMatchObject(bound(3));
      }
      expect(r.prompts).toHaveLength(3);
      expect(r.bodies).toHaveLength(3);
      expect(await readRunOutcome(r.journal, 'x')).toMatchObject(failed);
      expect(await r.thread()).toEqual(['user:question']);
      if (door === 'runDurable') expect(r.told).toEqual([]);
      if (door === 'streamDurable') {
        expect(blocked).toEqual([expect.objectContaining({ kind: 'maxSteps', message: bound(3).message, detail: bound(3).detail })]);
        expect(r.told).toEqual([['onFinish']]);
      }
      if (!door.startsWith('gnl')) return;
      expect(await caught(r.text())).toMatchObject({ code: 'run_limit_exceeded' });
      const later = await r.gnl.follow('x');
      expect(await caught(later.text)).toMatchObject({ ...bound(3), code: 'run_limit_exceeded' });
      const steps = await later.steps;
      expect(steps).toHaveLength(3);
      expect(streamFinishError(steps)).toMatchObject(bound(3));
    });

    it('the last allowed step is its answer: completed', async () => {
      const r = await world({ script: asks(2) });
      expect(await r.text()).toBe('THE ANSWER');
      expect(r.prompts).toHaveLength(3);
      expect(await readRunOutcome(r.journal, 'x')).toMatchObject({ status: 'completed' });
      expect((await r.thread()).at(-1)).toBe('assistant:THE ANSWER');
    });

    it('its last allowed step waits for a person: it waits; approved, with no step left for an answer, it ends at the bound', async () => {
      const r = await world({ maxSteps: 1, guard: () => ({ action: 'require-approval', reason: 'a person decides' }) });
      const first = await r.open();
      const waits = (first.interrupts ?? interruptsFromSteps(await first.steps)) as Array<{ toolCallId: string }>;
      expect(waits).toHaveLength(1);
      expect(await first.text).toBe('');
      expect(await readRunOutcome(r.journal, 'x')).toMatchObject({ status: 'running' }); // not ended
      expect(r.bodies).toEqual([]);
      const then = await again(r, () => r.text({ approvals: { [waits[0]!.toolCallId]: true }, resourceId: undefined, caller: STAFF }));
      expect(then).toMatchObject({ said: bound(1), model: 0, tool: 1 });
      expect(await readRunOutcome(r.journal, 'x')).toMatchObject(failed);
    });

    it('another limit reached at the same step keeps its own kind', async () => {
      const r = await world({ limits: { maxToolCalls: 2 } });
      expect(await caught(r.text())).toMatchObject({ name: 'RunLimitExceededError', detail: { kind: 'maxToolCalls', limit: 2 } });
      expect(r.prompts).toHaveLength(3);
      expect(r.bodies).toHaveLength(2);
      expect(await readRunOutcome(r.journal, 'x')).toMatchObject({ status: 'failed', error: expect.stringContaining('maxToolCalls limit (2)') });
    });

    it('the same run again, its bound unchanged: the same error, no model call, no tool run', async () => {
      const r = await world();
      expect(await caught(r.text())).toMatchObject(bound(3));
      for (let i = 0; i < 2; i++) expect(await again(r, () => r.text())).toMatchObject({ said: bound(3), model: 0, tool: 0 });
      expect(await readRunOutcome(r.journal, 'x')).toMatchObject(failed);
      expect(await r.thread()).toEqual(['user:question']);
    });

    it('resumeRun with a higher maxSteps continues it: finished steps are not made again, and the new bound is the recorded one', async () => {
      const r = await world({ script: asks(6) });
      expect(await caught(r.text())).toMatchObject(bound(3));
      expect(await recordedBound(r.journal)).toMatchObject({ maxSteps: 3 });
      const resume = (more: object) => resumeRun('x', { journal: r.journal, model: r.model, tools: r.tools as never, memory: r.memory, caller: STAFF, ...more } as never).then((x) => x.text);
      expect(await again(r, () => resume({}))).toMatchObject({ said: bound(3), model: 0, tool: 0 });
      expect(await again(r, () => resume({ maxSteps: 5 }))).toMatchObject({ said: bound(5), model: 2, tool: 2 });
      expect(await recordedBound(r.journal)).toMatchObject({ maxSteps: 5 });
      expect(await again(r, () => resume({}))).toMatchObject({ said: bound(5), model: 0, tool: 0 });
      expect(await again(r, () => resume({ maxSteps: 9 }))).toEqual({ said: { answered: 'THE ANSWER' }, model: 2, tool: 1 });
      expect(await recordedBound(r.journal)).toMatchObject({ maxSteps: 9 });
      expect(r.bodies).toHaveLength(6);
      expect(await readRunOutcome(r.journal, 'x')).toMatchObject({ status: 'completed' });
      expect((await r.thread()).at(-1)).toBe('assistant:THE ANSWER');
    });
  });

  describe.each(direct)('%s, called directly', (door) => {
    it('given neither a bound nor a stop condition, it is held to 12 steps', async () => {
      const r = await endingRig(make, door, { script: asks(), direct: { stopWhen: undefined } });
      expect(await caught(r.text())).toMatchObject(bound(12));
      expect(r.prompts).toHaveLength(12);
      expect(await readRunOutcome(r.journal, 'x')).toMatchObject(failed);
      const answers = await endingRig(make, door, { script: asks(11), direct: { stopWhen: undefined } });
      expect(await answers.text()).toBe('THE ANSWER');
    });

    it.each([
      ['a stop condition of its own', { stopWhen: ({ steps }: any) => steps.length >= 3 }],
      ['one of its own that stops at the very step of the bound', { stopWhen: ({ steps }: any) => steps.length >= 3, maxSteps: 3 }],
      ['several, one of which stops it', { stopWhen: [() => false, async ({ steps }: any) => steps.length >= 3] }],
    ])('%s ends the run completed, as the caller asked', async (_what, more) => {
      const r = await endingRig(make, door, { script: asks(), direct: more });
      const result = await r.open();
      expect(await result.text).toBe('');
      expect(await result.finishReason).toBe('tool-calls');
      const steps = await result.steps;
      expect(steps).toHaveLength(3);
      expect(streamFinishError(steps)).toBeUndefined();
      expect(await readRunOutcome(r.journal, 'x')).toMatchObject({ status: 'completed' });
      expect(r.told).toEqual([['onFinish']]);
    });

    it('called again with a higher maxSteps it continues, and later calls are held to that one', async () => {
      const r = await endingRig(make, door, { script: asks(6), maxSteps: 3 });
      expect(await caught(r.text())).toMatchObject(bound(3));
      const calls = async (more: object) => { const [m, t] = [r.prompts.length, r.bodies.length]; const said = await caught(r.text(more)); return { said, model: r.prompts.length - m, tool: r.bodies.length - t }; };
      expect(await calls({ maxSteps: 5 })).toMatchObject({ said: bound(5), model: 2, tool: 2 });
      expect(await recordedBound(r.journal)).toMatchObject({ maxSteps: 5 });
      expect(await calls({ maxSteps: undefined })).toMatchObject({ said: bound(5), model: 0, tool: 0 });
      expect(await calls({ maxSteps: 9 })).toEqual({ said: { answered: 'THE ANSWER' }, model: 2, tool: 1 });
      expect(r.bodies).toHaveLength(6);
      expect(await readRunOutcome(r.journal, 'x')).toMatchObject({ status: 'completed' });
      expect((await r.thread()).at(-1)).toBe('assistant:THE ANSWER');
    });

    it.each([0, -1, 1.5, Number.NaN, '3', null])('maxSteps %s is refused before anything is recorded or asked', async (maxSteps) => {
      const r = await endingRig(make, door, { script: asks(), direct: { maxSteps } });
      const e = await caught(r.text());
      expect(e).toBeInstanceOf(InvalidLimitsError);
      expect(e.message).toContain('maxSteps');
      expect(r.prompts).toEqual([]);
      expect(await readRunOutcome(r.journal, 'x')).toBeUndefined();
      await expect(resumeRun('x', { journal: r.journal, model: r.model, maxSteps, caller: STAFF } as never)).rejects.toBeInstanceOf(InvalidLimitsError);
    });
  });

  describe.each(registered)('%s', (door) => {
    it('an agent with no maxSteps of its own is held to 12 steps', async () => {
      const r = await endingRig(make, door, { script: asks() });
      expect(await caught(r.text({}, createGnl({ storage: r.storage, memory: r.memory, agents: { a: { model: r.model, tools: r.tools } } } as never)))).toMatchObject(bound(12));
      expect(r.prompts).toHaveLength(12);
    });

    it("the agent's maxSteps raised: a run its old bound stopped is still held to it, a new run to the new one", async () => {
      const r = await endingRig(make, door, { script: asks(4), maxSteps: 3 });
      expect(await caught(r.text())).toMatchObject(bound(3));
      const raised = r.registry(9);
      const asked = r.prompts.length;
      expect(await caught(r.text({}, raised))).toMatchObject(bound(3));
      expect(r.prompts).toHaveLength(asked);
      expect(await recordedBound(r.journal)).toMatchObject({ maxSteps: 3 });
      expect(await r.text({ runId: 'y', threadId: 't2' }, raised)).toBe('THE ANSWER');
    });
  });
});
