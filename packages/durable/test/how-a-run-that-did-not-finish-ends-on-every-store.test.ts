// A run whose model call did not finish says so, the same way, through every door: the answer rejects with why, the stream
// ends with that error (told once, nothing after it, no `finish`), every promise about the end rejects with it, the record
// says `failed` and keeps the error, a direct call's `onError` is called once and its `onFinish` never, and the thread holds
// the question alone. The same run again, the provider healthy, asks only for what is missing and brings the answer once.
// It used to be told as finished: a call that ended with `finishReason: 'error'` resolved, a cut answer was recorded
// `completed` by `runDurable` and left `running` by a direct stream, and a failed turn's half kept the answer out of the thread.
//
// The step bound: a-run-its-step-bound-stops-ends-as-a-limit-on-every-store.test.ts.
import { describe, it, expect } from 'vitest';
import { readRunOutcome, RunLimitExceededError, RunUnfinishedError } from '../src/index.js';
import { STORES } from './cancel-test-stores.js';
import { OWN_DOORS, caught, endingRig, readAll, streams, toldBy, type Turn } from './ending-rig.js';

const declined = () => Object.assign(new Error('declined'), { name: 'DeclinedError' });
const cutAt = (step: number) => ({ name: 'RunUnfinishedError', code: 'run_unfinished', message: expect.stringMatching(new RegExp(`was cut at step ${step}\\b`)) });
const saidError = (step: number) => ({ name: 'RunUnfinishedError', code: 'run_unfinished', message: expect.stringMatching(new RegExp(`finishReason 'error' and gave no error \\(step ${step}\\)`)) });
const provider = { name: 'DeclinedError', message: 'declined' };

/** What goes wrong; in which step; the failed call; what every door tells. */
const FAILURES: ReadonlyArray<readonly [string, number, () => Turn, Record<string, unknown>]> = [
  ['the call fails', 0, () => ({ fails: declined() }), provider],
  ['the second call fails', 1, () => ({ fails: declined() }), provider],
  ['an error part after half a text', 0, () => ({ say: 'half an ans', errorPart: declined(), end: 'error' }), provider],
  ['an error part in the second call', 1, () => ({ say: 'half an ans', errorPart: declined(), end: 'error' }), provider],
  ["finishReason 'error' and no error part", 0, () => ({ say: 'half an ans', end: 'error' }), saidError(0)],
  ["finishReason 'error' and no error part, in the second call", 1, () => ({ say: 'half an ans', end: 'error' }), saidError(1)],
  ['the answer is cut', 0, () => ({ say: 'half an ans', end: 'cut' }), cutAt(0)],
  ['the answer is cut in the second call', 1, () => ({ say: 'half an ans', end: 'cut' }), cutAt(1)],
];
/** A tool call first, then `last`. */
const step1 = (last: () => Turn) => (results: number): Turn => (results === 0 ? { say: 'looking', call: true } : last());
/** The promises of a stream result that describe its end; a followed run has the ones it can tell. */
const ENDS = ['text', 'steps', 'finishReason', 'usage', 'totalUsage', 'response', 'responseMessages', 'content', 'toolCalls', 'toolResults'];

describe.each(STORES)('a run that did not finish — %s', (_store, make) => {
  describe.each(OWN_DOORS)('%s', (door) => {
    const world = (at: number, failed: () => Turn) => {
      const st = { healthy: false };
      const script = (results: number): Turn => (at === 1 && results === 0 ? { say: 'looking', call: true } : st.healthy ? { say: 'THE ANSWER' } : failed());
      return endingRig(make, door, { script }).then((r) => ({ ...r, st }));
    };

    it.each(FAILURES)('%s: told as failed, once, by everything that tells the end', async (_what, at, failed, error) => {
      const r = await world(at, failed);
      const answered: any[] = [];
      if (streams(door)) {
        const result = await r.open();
        const got = await readAll(result.fullStream);
        const types = got.parts.map((p) => p.type);
        expect(types).not.toContain('finish');
        expect(toldBy(got)).toEqual([expect.objectContaining(error)]);
        if (got.threw === undefined) expect(types.at(-1)).toBe('error');
        const ends = await Promise.all(ENDS.filter((k) => k in result).map((k) => caught(result[k])));
        expect(ends.length).toBeGreaterThanOrEqual(5);
        answered.push(...ends);
      } else answered.push(await caught(r.text()));
      for (const e of answered) { expect(e).toBeInstanceOf(Error); expect(e).toMatchObject(error); }

      const { name: errorName, message } = error as { name: string; message: unknown };
      expect(await readRunOutcome(r.journal, 'x')).toMatchObject({ status: 'failed', errorName, error: message });
      expect(r.told).toEqual(door === 'streamDurable' ? [['onError', expect.objectContaining(error)]] : []);
      expect(await r.thread()).toEqual(['user:question']);
      expect(r.bodies).toHaveLength(at);

      if (!door.startsWith('gnl')) return;
      // Whoever follows the run after it ended is told the same.
      const later = await readAll((await r.gnl.follow('x')).fullStream);
      expect(later.parts.map((p) => p.type)).not.toContain('finish');
      expect(toldBy(later)).toEqual([expect.objectContaining(error)]);
      expect(later.parts.at(-1).type).toBe('error');
      expect(await caught((await r.gnl.follow('x')).text)).toMatchObject(error);
    });

    it.each(FAILURES)('%s, then run again with the provider healthy: only the missing call is made, the answer is in the thread once', async (_what, at, failed, error) => {
      const r = await world(at, failed);
      expect(await caught(r.text())).toMatchObject(error);
      expect(await caught(r.text())).toMatchObject(error); // still failing: failed again, and nothing more is kept
      expect(await r.thread()).toEqual(['user:question']);
      const asked = r.prompts.length;
      r.st.healthy = true;
      expect(await r.text()).toBe('THE ANSWER');
      expect(r.prompts).toHaveLength(asked + 1);
      expect(r.bodies).toHaveLength(at);
      const whole = ['user:question', ...(at === 1 ? ['assistant:looking+tool-call', 'tool:tool-result'] : []), 'assistant:THE ANSWER'];
      expect(await r.thread()).toEqual(whole);
      expect(await readRunOutcome(r.journal, 'x')).toMatchObject({ status: 'completed' });
      expect(await r.text()).toBe('THE ANSWER'); // a completed run is answered from its record
      expect(r.prompts).toHaveLength(asked + 1);
      expect(await r.thread()).toEqual(whole);
    });

    // A LIMIT stops the run for good, so its record says `failed` too. The steps it made are its caller's to read: a call the
    // limit held back is told in them and the stream finishes; a budget found spent when a model call ends is an error.
    it.each([
      ['maxToolCalls', { maxToolCalls: 1 }, 'told in the steps'],
      ['maxTokens', { maxTokens: 8 }, 'an error'],
    ] as const)('stopped by %s: recorded failed, the answer rejects, nothing goes to the thread', async (kind, limits, how) => {
      const r = await endingRig(make, door, { limits, script: (results) => (results < 2 ? { say: 'looking', call: true } : { say: 'THE ANSWER' }) });
      const told = { name: 'RunLimitExceededError', message: expect.stringContaining(`${kind} limit (${Object.values(limits)[0]})`) };
      if (streams(door)) {
        const result = await r.open();
        const got = await readAll(result.fullStream);
        if (how === 'an error') expect(toldBy(got)).toEqual([expect.objectContaining(told)]);
        else { expect(toldBy(got)).toEqual([]); expect(got.parts.at(-1).type).toBe('finish'); expect(await result.steps).toHaveLength(2); }
        expect(await caught(result.text)).toMatchObject(told);
      } else expect(await caught(r.text())).toBeInstanceOf(RunLimitExceededError);
      expect(await readRunOutcome(r.journal, 'x')).toMatchObject({ status: 'failed', errorName: 'RunLimitExceededError', error: told.message });
      if (kind === 'maxToolCalls') expect(r.bodies).toHaveLength(1);
      expect(await r.thread()).toEqual(['user:question']);
      if (door === 'runDurable') expect(r.told).toEqual([]);
      if (door === 'streamDurable') expect(r.told.map(([c]) => c)).toEqual([how === 'an error' ? 'onError' : 'onFinish']);
    });

    it("an ending the provider named, though not one of the SDK's words, is an ending", async () => {
      const r = await endingRig(make, door, { script: () => ({ say: 'THE ANSWER', end: 'odd' }) });
      expect(await r.text()).toBe('THE ANSWER');
      expect(await readRunOutcome(r.journal, 'x')).toMatchObject({ status: 'completed' });
      expect(r.told).toEqual(door.startsWith('gnl') ? [] : [['onFinish']]);
      expect(await r.thread()).toEqual(['user:question', 'assistant:THE ANSWER']);
    });
  });

  it.each(OWN_DOORS)("%s: an answer cut at the model's output limit is the run's answer, and says it was cut", async (door) => {
    const r = await endingRig(make, door, { script: step1((): Turn => ({ say: 'HALF an ans', end: 'length' })) });
    const result = await r.open();
    expect(await result.text).toBe('HALF an ans');
    expect(await result.finishReason).toBe('length');
    expect(await readRunOutcome(r.journal, 'x')).toMatchObject({ status: 'completed' });
    expect((await r.thread()).at(-1)).toBe('assistant:HALF an ans');
    if (door.startsWith('gnl')) expect(await (await r.gnl.follow('x')).finishReason).toBe('length');
    const asked = r.prompts.length;
    expect(await (await r.open()).finishReason).toBe('length'); // answered from its record, it still says so
    expect(r.prompts).toHaveLength(asked);
  });

  it('a cut answer is a RunUnfinishedError, the class, from every door', async () => {
    for (const door of OWN_DOORS) expect(await caught((await endingRig(make, door, { script: () => ({ say: 'ha', end: 'cut' }) })).text()), door).toBeInstanceOf(RunUnfinishedError);
  });
});
