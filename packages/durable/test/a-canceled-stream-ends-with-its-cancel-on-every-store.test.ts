// A stream of a run canceled while it streams ends with the cancel, and with nothing else: no `finish`, one error part and
// it is the last, the caller's `onError` once and its `onFinish` never, and every promise of the answer rejects with the
// same error. What was sent before stays sent: the text, and the `finish-step` of the step that did finish. It used to
// send `finish`, resolve `text` with the answer and call `onFinish`, over a run whose row said `canceled`.
// However it is read: every part, its text alone, its `text` promise alone, or only after the run has ended.
import { describe, it, expect } from 'vitest';
import { STORES } from './cancel-test-stores.js';
import { runRow } from './flagged-run.js';
import { caught, expectCanceled, readAll, rig, type Point } from './canceled-at-a-point.js';

const DOORS = ['streamDurable', 'gnl.stream'] as const;
/**
 * Where the cancel lands; the text already sent; the steps that finished (the interrupted one counted); and how many of those
 * the interrupted step may be missing. A cancel made INSIDE a model call is seen by the stream when the store answers its next
 * read, so the step it interrupted either gets its `finish-step` (the cancel was seen after the step's end) or does not (before):
 * both are honest, and which one happens is the store's speed. Every step that finished BEFORE the interrupted one stays exact,
 * and so do the points that are not inside a model call.
 */
const POINTS: ReadonlyArray<readonly [string, Point, string, number, number]> = [
  ['during the first model call', 'm0', '', 1, 1],
  ['during the tool', 'tool', '', 1, 0],
  ['between the steps', 'between', '', 1, 0],
  ['during the last model call', 'm1', 'ANSWER', 2, 1],
  ['just before the ending is written', 'ending', 'ANSWER', 2, 0],
];
/** The promises of a stream result that hand out the run's answer. */
const ANSWERS = ['text', 'reasoningText', 'reasoning', 'sources', 'files', 'content', 'toolCalls', 'staticToolCalls', 'dynamicToolCalls', 'toolResults', 'staticToolResults', 'dynamicToolResults', 'totalUsage', 'response', 'providerMetadata'];

describe.each(STORES)('a canceled stream ends with its cancel — %s', (_store, make) => {
  describe.each(DOORS)('%s', (door) => {
    const open = async (at: Point, o: { providerFails?: boolean } = {}) => {
      const said: string[] = [];
      const errors: unknown[] = [];
      const r = await rig(make, door, at, { ...o, callbacks: { onFinish: () => { said.push('onFinish'); }, onError: (e: { error: unknown }) => { said.push('onError'); errors.push(e.error); } } });
      return { ...r, said, errors, result: await r.stream() };
    };
    /** Every part of a stream canceled at a point, checked against what that point leaves. */
    const expectEnd = (got: { parts: any[]; threw?: any }, text: string, finished: number, mayMiss = 0) => {
      const types = got.parts.map((p) => p.type);
      expect(types).not.toContain('finish');
      expect(types.filter((t) => t === 'error')).toHaveLength(1);
      expect(types.at(-1)).toBe('error');
      expectCanceled(got.parts.at(-1).error, 'x');
      const sent = types.filter((t) => t === 'finish-step').length;
      expect(sent, `finish-steps sent: ${finished - mayMiss}..${finished}`).toBeGreaterThanOrEqual(finished - mayMiss);
      expect(sent, `finish-steps sent: ${finished - mayMiss}..${finished}`).toBeLessThanOrEqual(finished);
      expect(got.parts.filter((p) => p.type === 'text-delta').map((p) => p.text).join('')).toBe(text);
      // A direct stream also ends with the error, for a reader that skips parts it does not know; a followed run's closes.
      if (door === 'streamDurable') expectCanceled(got.threw, 'x'); else expect(got.threw).toBeUndefined();
    };
    const told = (r: Awaited<ReturnType<typeof open>>) => {
      if (door !== 'streamDurable') return;
      expect(r.said).toEqual(['onError']);
      expectCanceled(r.errors[0], 'x');
    };

    it.each(POINTS)('%s, read part by part: one error part, the last; no finish; the text and the finished steps stay', async (_what, at, text, finished, mayMiss) => {
      const r = await open(at);
      expectEnd(await readAll(r.result.fullStream), text, finished, mayMiss);
      expectCanceled(await caught(r.result.text), 'x');
      told(r);
      expect(r.log.at(-1)).toBe('CANCEL');
      expect(await runRow(r.journal, 'x')).toMatchObject({ outcome: 'canceled', cancel_reason: { json: 'live' } });
    });

    it.each(POINTS)('%s, read by its text alone: the text sent stays, then the cancel', async (_what, at, text) => {
      const r = await open(at);
      const got = await readAll(r.result.textStream);
      expect(got.parts.join('')).toBe(text);
      if (door === 'streamDurable') expectCanceled(got.threw, 'x');
      expectCanceled(await caught(r.result.text), 'x');
      told(r);
    });

    it.each(POINTS)('%s, only its `text` awaited, and its parts read once the run has ended: the same end', async (_what, at, text, finished, mayMiss) => {
      const r = await open(at);
      expectCanceled(await caught(r.result.text), 'x');
      told(r);
      expectEnd(await readAll(r.result.fullStream), text, finished, mayMiss);
      told(r);
    });

    it('canceled, and then the provider fails: the last part, `text` and the record are the cancel; no finish', async () => {
      const r = await open('m1', { providerFails: true });
      const { parts } = await readAll(r.result.fullStream);
      const errors = parts.filter((p) => p.type === 'error').map((p) => p.error);
      expect(parts.map((p) => p.type)).not.toContain('finish');
      expect(parts.at(-1).type).toBe('error');
      expectCanceled(errors.at(-1), 'x');
      expect(errors.filter((e) => e.name === 'RunCanceledError')).toHaveLength(1);
      expectCanceled(await caught(r.result.text), 'x');
      expect(r.said).not.toContain('onFinish');
      expect(await runRow(r.journal, 'x')).toMatchObject({ outcome: 'canceled' });
    });

    it('never canceled, or canceled once its ending is written: it finishes, once, with its answer', async () => {
      for (const at of ['never', 'written'] as const) {
        const r = await open(at);
        const { parts, threw } = await readAll(r.result.fullStream);
        expect(threw).toBeUndefined();
        expect(parts.filter((p) => p.type === 'finish' || p.type === 'error').map((p) => p.type)).toEqual(['finish']);
        expect(parts.filter((p) => p.type === 'finish-step')).toHaveLength(2);
        expect(await r.result.text).toBe('ANSWER');
        if (door === 'streamDurable') expect(r.said).toEqual(['onFinish']);
        expect(await runRow(r.journal, 'x')).toMatchObject({ outcome: 'completed', canceled_at: null });
      }
    });
  });

  it.each(POINTS)('streamDurable, %s: every promise of the answer rejects with the one error', async (_what, at) => {
    const r = await rig(make, 'streamDurable', at);
    const result = await r.stream();
    const got = await Promise.all(ANSWERS.map((k) => caught(result[k])));
    for (const e of got) expectCanceled(e, 'x');
    expect(new Set(got).size).toBe(1);
  });
});
