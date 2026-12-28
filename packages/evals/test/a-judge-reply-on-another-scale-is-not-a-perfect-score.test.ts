// llmJudge reads the first `SCORE` (then `:` or `=`, with or without Markdown emphasis) that is followed by a number, with one rule on the number and the
// rest of its line: the number is a plain decimal within 0..1; a denominator of exactly one is the
// scale the judge was asked for and is ignored; any other digit on the line, or `%`, `percent`, `pt(s)`,
// `point(s)`, refuses the score. A refused or missing score is 0 and says so. Nothing is clamped
// (clamping turned "2 out of 10" into a perfect 1).
import { describe, it, expect } from 'vitest';
import { createMockModel, finalTextResult } from '../../durable/test/mock.js';
import { llmJudge } from '../src/index.js';

const score = (text: string) =>
  llmJudge({ model: createMockModel(async () => finalTextResult(text)), name: 'j', rubric: 'Is it good?' }).score({ output: 'an answer', input: 'a question' } as any);
const refusal = (excerpt: string) => `judge reply carried no score between 0.0 and 1.0: "${excerpt}"`;

describe('a judge reply on another scale is not a perfect score', () => {
  describe('accepted: the score is kept, no reason of ours', () => {
    it.each<[string, number]>([
      ['SCORE: 1', 1],
      ['SCORE: 0', 0],
      ['SCORE: 0.8.', 0.8],
      ['SCORE: .5', 0.5],
      ['SCORE: 0.75', 0.75],
      ['SCORE: 1.0', 1],
      ['SCORE: 0.5\n', 0.5],
      ['SCORE: 0.8/1.0', 0.8],
      ['SCORE: 0.9 out of 1.0', 0.9],
      ['SCORE: 1/1', 1],
      ['SCORE: 0.5/1', 0.5],
      ['SCORE: 1 of 1', 1],
      ['SCORE: 0.5 (out of 1)', 0.5],
      ['SCORE: 0.8 (mostly faithful)', 0.8],
      // what a real judge model may write
      ['Score: 0.8/1', 0.8],
      ['score: 0.8', 0.8],
      ['Intro line\nSCORE: 0.6\nREASON: x', 0.6],
      ['SCORE: 0.8   \nREASON: x', 0.8],
      ['SCORE: 0.8\r\nREASON: x', 0.8],
      ['SCORE: 0.8\r\n', 0.8],
      ['**SCORE: 0.8**', 0.8],
      ['**SCORE:** 0.8', 0.8],
      ['SCORE = 0.8', 0.8],
    ])('%j scores %d', async (reply, want) => {
      const r = await score(reply);
      expect(r.score).toBe(want);
      expect(r.reason).toBe(/REASON: (.*)/.exec(reply)?.[1]);
    });

    it('the judge\'s own reason is kept', async () => {
      expect(await score('SCORE: 0.5/1\nREASON: half of it')).toEqual({ score: 0.5, reason: 'half of it' });
    });
  });

  describe('refused: score 0 and the reply is quoted', () => {
    it.each<[string]>([
      ['SCORE: 1 of 10'],
      ['SCORE: 1 percent'],
      ['SCORE: 1 point out of 10'],
      ['SCORE: 1 pts'],
      ['SCORE: 1 (on a 1-10 scale)'],
      ['SCORE: 2/10'],
      ['SCORE: 15%'],
      ['SCORE: 3 out of 10'],
      ['SCORE: 3 out of 5'],
      ['SCORE: 1.5'],
      ['SCORE: 7'],
      ['SCORE: 0,8'],
      ['Score: 0,8'],
      ['SCORE: 0.8/10'],
      // deliberately conservative: any other digit on the line refuses the score
      ['SCORE: 0.8 (see criterion 2)'],
      ['SCORE: 1 (1 = perfect)'],
      ['SCORE: 0.5.3'],
      ['I think it is quite good.'],
    ])('%j', async (reply) => {
      expect(await score(reply)).toEqual({ score: 0, reason: refusal(reply) });
    });

    it('the judge\'s reason is kept after ours', async () => {
      expect(await score('SCORE: 2/10\nREASON: poor')).toEqual({ score: 0, reason: `${refusal('SCORE: 2/10 REASON: poor')}; judge's reason: poor` });
    });

    it('the excerpt is cut at 120 characters', async () => {
      expect(await score('x'.repeat(300))).toEqual({ score: 0, reason: refusal('x'.repeat(120)) });
    });
  });

  describe('two SCORE lines: the first one with a number decides', () => {
    it('a good one first, anything second', async () => {
      expect((await score('SCORE: 0.4\nSCORE: 0.9')).score).toBe(0.4);
      expect((await score('SCORE: 0.4\nSCORE: 7')).score).toBe(0.4);
    });
    it('a refused one first is not skipped for the second', async () => {
      expect(await score('SCORE: 7\nSCORE: 0.9')).toEqual({ score: 0, reason: refusal('SCORE: 7 SCORE: 0.9') });
      expect((await score('SCORE: 2/10\nSCORE: 0.9')).score).toBe(0);
    });
  });
});
