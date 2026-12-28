import { generateText } from 'ai';
import { optionsFingerprint, type Scorer, type ScoreSample } from './scorer.js';
import { refuseUnknownNames } from '@gnldev/options';
import { LLM_JUDGE_NAMES } from './option-names.js';

export interface LlmJudgeOptions {
  /** AI SDK model (the judge). */
  model: any;
  /** Evaluation criteria (the instruction given to the model). */
  rubric: string;
  name?: string;
  /**
   * Controls which extra fields (beyond `sample.output`) are added to the prompt.
   * DEFAULT (if not given): existing behavior is preserved for backward compatibility — if
   * `sample.input` and `sample.context` are non-empty (excluding empty string/empty array), both are
   * added.
   * Scorers that should evaluate the OUTPUT ONLY (e.g. toxicity/bias/toneConsistency in `scorers.ts`)
   * should pass `[]` — otherwise, in shared RAG samples (where input/context are populated), they can
   * get contaminated by irrelevant context and produce a wrong score (e.g. if the context is toxic,
   * the toxicity score could come out low even though the output itself is clean).
   */
  sampleFields?: ('input' | 'context')[];
}

function hasInput(sample: ScoreSample): boolean {
  return typeof sample.input === 'string' && sample.input.trim().length > 0;
}

function hasContext(sample: ScoreSample): boolean {
  const c = sample.context;
  if (c == null) return false;
  if (Array.isArray(c)) return c.some((x) => typeof x === 'string' && x.trim().length > 0);
  return typeof c === 'string' && c.trim().length > 0;
}

/**
 * The score in a judge's reply, or `undefined` when it carries none. The first `SCORE:` (or `SCORE =`) followed by a
 * number decides, in Markdown emphasis or not (`**SCORE:** 0.8`, `**SCORE**: **0.8**`); one rule reads that number and the rest of its line (up to the line break):
 *
 * - the number is a plain decimal within 0 and 1, inclusive (`1`, `0`, `.5`, `0.75`, `1.0`);
 * - the rest of the line is accepted when it is empty, punctuation, words with no digit (`0.8 (mostly
 *   faithful)`), or a denominator of exactly one, in parentheses or not (`0.8/1`, `0.8/1.0`, `1/1`,
 *   `0.9 out of 1.0`, `1 of 1`, `0.5 (out of 1)`);
 * - the rest of the line is refused when it holds any other digit (`2/10`, `1 of 10`, `3 out of 5`,
 *   `1 (on a 1-10 scale)`, and the comma decimal `0,8`) or `%`, `percent`, `pt(s)`, `point(s)`
 *   (`15%`, `1 percent`, `1 point out of 10`).
 *
 * A number is never clamped: `1.5`, `7` and every refused reply carry no score.
 */
function readJudgeScore(text: string): number | undefined {
  const m = /SCORE[*_`]*\s*[:=][*_`\s]*([0-9]*\.?[0-9]+)([^\n]*)/i.exec(text);
  if (!m) return undefined;
  const n = parseFloat(m[1]!);
  if (!Number.isFinite(n) || n < 0 || n > 1) return undefined;
  const rest = m[2]!;
  if (/%|percent|(?<![a-z])(?:pts?|points?)(?![a-z])/i.test(rest)) return undefined;
  // A denominator of exactly one is the scale the judge was asked for; take it out, then no digit may remain.
  const withoutOne = rest.replace(/(?:\/\s*|(?:out\s+)?of\s+)1(?:\.0+)?(?!\d|\.\d)/i, '');
  return /\d/.test(withoutOne) ? undefined : n;
}

/**
 * LLM-judge scorer: asks the model to score the output 0.0–1.0 against `rubric`.
 * When called via `scoreRun`, it's memoized in the journal → the SAME score on resume (no duplicate
 * judge call).
 *
 * Whether `sample.input` (question/input) and `sample.context` (RAG context, string | string[] — see
 * ScoreSample.context in `scorer.ts`) are added to the prompt is controlled by `opts.sampleFields`
 * (see `LlmJudgeOptions.sampleFields`); the built-in scorers in `scorers.ts`
 * (faithfulness/hallucination/answerRelevancy/etc.) declare this mechanism according to their needs.
 */
export function llmJudge(opts: LlmJudgeOptions): Scorer {
  refuseUnknownNames('llmJudge', opts, LLM_JUDGE_NAMES);
  return {
    name: opts.name ?? 'llm-judge',
    // The rubric and the judge model ARE the scorer: an edited rubric under the same name must not
    // replay the old rubric's memoized score.
    fingerprint: optionsFingerprint('llm-judge', { rubric: opts.rubric, model: opts.model, sampleFields: opts.sampleFields ?? null }),
    score: async (sample) => {
      const fields = opts.sampleFields ?? ['input', 'context'];
      const parts = [opts.rubric];
      if (fields.includes('input') && hasInput(sample)) parts.push(`Input/Question:\n${sample.input}`);
      if (fields.includes('context') && hasContext(sample)) {
        const ctx = Array.isArray(sample.context) ? sample.context.join('\n---\n') : sample.context;
        parts.push(`Context:\n${ctx}`);
      }
      parts.push(`Output:\n${sample.output}`);
      parts.push('Respond ONLY in this format:\nSCORE: <number between 0.0-1.0>\nREASON: <brief justification>');
      const prompt = parts.join('\n\n');
      const { text } = await generateText({ model: opts.model, prompt });
      const rm = /REASON[*_`]*\s*[:=][*_`]*\s*([\s\S]*)/i.exec(text);
      const judgeReason = rm?.[1]?.trim();
      const score = readJudgeScore(text);
      if (score === undefined) {
        const excerpt = text.trim().replace(/\s+/g, ' ').slice(0, 120);
        const own = `judge reply carried no score between 0.0 and 1.0: "${excerpt}"`;
        return { score: 0, reason: judgeReason ? `${own}; judge's reason: ${judgeReason}` : own };
      }
      return { score, reason: judgeReason };
    },
  };
}
