// The rules every scoring runner shares — @gnldev/evals' `evalDataset` and `scoreRun`, and an agent's
// `scorers` in `createGnl`. They live HERE, below all three, because the third runner is in this
// package and @gnldev/evals depends on this one, not the other way round.
//
// Round 1 fixed the two evals runners with their own copies of these rules and left the registry's
// runner on the old ones (measured: two scorers named 'judge' on an agent → the second replayed the
// first's memo; a run started with `messages` gave `answerRelevancy` no question). One owner makes
// the fourth runner correct by construction instead of by a later audit.
import type { Journal, JournalEntry } from './journal.js';
import { runKeys } from './journal.js';
import { argsHash } from './hash.js';
import { scopeOf } from './store-scope.js';
import { StorePortMissingError } from './store/errors.js';

/** The fields a scorer reads. Every runner builds it with `scoreSample`. */
export interface ScoreSampleFields {
  /** The output being scored (usually the agent's final text). */
  output: string;
  /** The question, as text — see `inputText`. */
  input?: string;
  /** Reference value (exactMatch/contains-style scorers). */
  expected?: string;
  /** Retrieval context for faithfulness/hallucination/contextPrecision-style judges. */
  context?: string | string[];
  /** The durable run the sample came from, for journal-backed scorers (trajectory). */
  runId?: string;
  [k: string]: unknown;
}

/** Text of one message content: a string, or the `text` parts of a content array. */
function contentText(content: unknown): string | undefined {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const text = content
      .filter((p) => p && typeof p === 'object' && (p as { type?: unknown }).type === 'text')
      .map((p) => String((p as { text?: unknown }).text ?? ''))
      .join('');
    return text.length > 0 ? text : undefined;
  }
  return undefined;
}

/** The last user turn of a message list. */
function lastUserText(messages: unknown[]): string | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i] as { role?: unknown; content?: unknown } | undefined;
    if (m && m.role === 'user') return contentText(m.content);
  }
  return undefined;
}

/**
 * The QUESTION a run's or a case's input stands for, as text — what `answerRelevancy`/`completeness`
 * judge the output against.
 *
 *   string                         → itself
 *   { prompt } / { messages }      → the prompt, or the last user turn (a run's journaled input has
 *                                    this shape, and so does a typical runner input object)
 *   a message array                → its last user turn
 *   anything else                  → JSON (a structured case input still reaches the judge whole)
 */
export function inputText(input: unknown): string | undefined {
  if (input == null) return undefined;
  if (typeof input === 'string') return input;
  if (Array.isArray(input)) return lastUserText(input) ?? JSON.stringify(input);
  if (typeof input === 'object') {
    const { prompt, messages } = input as { prompt?: unknown; messages?: unknown };
    if (typeof prompt === 'string') return prompt;
    const fromPrompt = Array.isArray(prompt) ? lastUserText(prompt) : undefined;
    if (fromPrompt !== undefined) return fromPrompt;
    const fromMessages = Array.isArray(messages) ? lastUserText(messages) : undefined;
    if (fromMessages !== undefined) return fromMessages;
  }
  try {
    return JSON.stringify(input);
  } catch {
    return undefined;
  }
}

/**
 * THE sample a scorer is given, from whatever a runner has: `input` in any shape a run or case takes
 * (read as text by `inputText`), and the other fields as they are. A field with nothing in it is left
 * out rather than set to `undefined`, so a scorer's `'input' in sample` means what it says.
 * @internal — engine plumbing shared with the GNL door, memory and rag packages; gnl builds its argument, no host writes it.
 */
export function scoreSample(fields: {
  output: string;
  input?: unknown;
  expected?: string;
  context?: string | string[];
  runId?: string;
}): ScoreSampleFields {
  const input = inputText(fields.input);
  return {
    output: fields.output,
    ...(input !== undefined ? { input } : {}),
    ...(fields.expected !== undefined ? { expected: fields.expected } : {}),
    ...(fields.context !== undefined ? { context: fields.context } : {}),
    ...(fields.runId !== undefined ? { runId: fields.runId } : {}),
  };
}

/**
 * The text of a run's last model step — what a run with no output processor returned. A generated
 * step is journaled as `{ content }`, a streamed one as `{ parts }` (its text is the `text-delta`s);
 * reading only `content` scored every streamed run as '' (measured).
 */
function finalModelText(entries: readonly JournalEntry[]): string {
  const models = entries.filter((e) => e.kind === 'model');
  const last = models[models.length - 1]?.value as { content?: unknown; parts?: unknown } | undefined;
  if (Array.isArray(last?.content)) {
    return (last.content as Array<{ type?: unknown; text?: unknown }>).filter((p) => p?.type === 'text').map((p) => String(p.text ?? '')).join('');
  }
  if (Array.isArray(last?.parts)) {
    return (last.parts as Array<{ type?: unknown; delta?: unknown }>).filter((p) => p?.type === 'text-delta').map((p) => String(p.delta ?? '')).join('');
  }
  return '';
}

/**
 * The output a completed run RETURNED (`run_details.output`, written by its "complete" when an output processor changed
 * it, I:27), or undefined: one store read. A 0.18 store's `<runId>:output` is moved there by `gnl upgrade`.
 * WHOEVER ANSWERS WITH A FINISHED RUN'S TEXT ASKS THIS FIRST (`gnl.run`, a followed run's `text`, a scorer's sample, A2A's
 * `tasks/get`): the run's events and model records keep what the model wrote, with what a processor took out of it.
 * @internal — engine plumbing shared with the GNL doors.
 */
export async function readRunOutputOf(journal: unknown, runId: string): Promise<string | undefined> {
  const s = await scopeOf(journal, 'readRunOutput');
  return s.store.reads.readRunOutput({ ...s.at, runId });
}

/**
 * THE sample for a durable RUN — the one function every runner that scores a run calls (an agent's
 * `scorers` in `createGnl`, and @gnldev/evals' `scoreRun`, which Studio's `/runs/:id/score` uses).
 * The question is read from the run's frozen `:input` (what the run was started with, written before
 * its first model call), and `runId` is always set, so a journal-backed scorer (trajectory) works the
 * same from both. Two runners that build the same sample share one memo: the run scored at completion
 * is not judged again when it is scored from Studio.
 *
 * The OUTPUT is owned here too: it is what the run RETURNED. When output processors changed it, that
 * is the `:output` record the run wrote at completion (`recordRunOutput`), and it wins over anything a
 * runner passes. Otherwise it is `fields.output` (the registry passes the `result.text` it holds), else
 * the last model step's text from `fields.entries` (scoreRun passes the entries it read), else ''.
 * Measured before: under a `processOutput` processor the registry scored the processed `result.text`
 * and `scoreRun` the raw model text from the journal — two samples for one run, the judge asked twice,
 * the memo overwritten, and with a redactor the unredacted output reached the judge on rescore.
 *
 * Measured before that: the registry built `{ output, input: messages ?? prompt }` at its call site and
 * `scoreRun` built `{ output, input: inputText(:input), runId }` at its own — two samples for one run,
 * so the second runner missed the first's memo, asked the judge again and overwrote the record, and
 * a trajectory scorer on an agent got no `runId`.
 *
 * `input` overrides the frozen question (scoreRun's `opts.input`, for a wrapped prompt); otherwise it is the store's frozen
 * input. A given with no store port gives no question and no stored output.
 * @internal — engine plumbing shared with the GNL door, memory and rag packages; gnl builds its argument, no host writes it.
 */
export async function runScoreSample(
  journal: object,
  runId: string,
  fields: { output?: string; entries?: readonly JournalEntry[]; input?: unknown; expected?: string; context?: string | string[] },
): Promise<ScoreSampleFields> {
  const input = fields.input !== undefined ? fields.input : await frozenInputOf(journal, runId);
  let returned: string | undefined;
  // A CONTRACT, not a swallow (lead ruling, PL75d exception): a scorer handed a port-less journal scores the fields it was given; every other failure is thrown.
  try { returned = await readRunOutputOf(journal, runId); } catch (e) { if (!(e instanceof StorePortMissingError)) throw e; }
  const output = returned ?? fields.output ?? (fields.entries ? finalModelText(fields.entries) : '');
  return scoreSample({ output, input, expected: fields.expected, context: fields.context, runId });
}

/**
 * The run's frozen input, as the store holds it (`run_details.input`, the processed input: `{ prompt, messages, system }`),
 * or undefined when none is frozen. A given with no store port gives no question rather than a wrong one.
 */
async function frozenInputOf(journal: object, runId: string): Promise<unknown> {
  let s;
  // A CONTRACT, not a swallow (lead ruling, PL75d exception): a port-less given asks no question rather than a wrong one; every other failure is thrown.
  try { s = await scopeOf(journal, 'runScoreSample'); } catch (e) { if (e instanceof StorePortMissingError) return undefined; throw e; }
  const frozen = await s.store.admission.readFrozenRequest({ ...s.at, runId });
  return frozen?.hasInput ? frozen.input : undefined;
}

/** What a scorer must look like to be memoized: a name, a `score`, and optionally its own fingerprint. */
export interface FingerprintedScorer {
  name: string;
  /**
   * What the score depends on besides the sample — a judge's rubric and model, a threshold. A memo is
   * replayed only for the same fingerprint, so editing a rubric re-scores instead of replaying the old
   * score under the same name. Default: the source text of `score`, which covers a scorer written
   * inline but not one whose behaviour comes from values it closes over — set this for those (the
   * built-in `llmJudge` and the judges built on it do).
   */
  fingerprint?: string;
  score: (...args: never[]) => unknown;
}

/** The scorer half of a memo's basis — see `FingerprintedScorer.fingerprint`. */
export function scorerFingerprint(scorer: FingerprintedScorer): string {
  return typeof scorer.fingerprint === 'string' ? scorer.fingerprint : String(scorer.score);
}

/**
 * Score one run with one scorer, memoized as the run's score memo on the store (`records.scoreMemo`, the `steps` row
 * `proc:eval:<name>`) and replayed only for the same sample AND the same scorer (`scorerFingerprint`), hashed as the
 * memo's basis. Every run-scoring runner calls this, so the memo key and its basis have one owner.
 * FIRST WINS for one basis: two scorers of one (run, scorer, basis) may both compute; the value recorded first is
 * what both return, and a replay reuses it. A memo of another basis is recomputed and replaced. A journal with no
 * store port is refused (StorePortMissingError). A 0.18 store's `<runId>:proc:eval:<name>` keys are moved by
 * `gnl upgrade`; nothing here reads them.
 */
export function scoreRunMemoized<T>(
  journal: Journal,
  runId: string,
  scorer: FingerprintedScorer & { score: (sample: ScoreSampleFields) => Promise<T> | T },
  sample: ScoreSampleFields,
): Promise<T> {
  return memoizeScoring(journal, runId, `${SCORE_STEP}${scorer.name}`, { sample, scorer: scorerFingerprint(scorer) }, () => scorer.score(sample));
}

/**
 * A score is known by its scorer's NAME everywhere a runner keeps it: the result record
 * (`scores[name]`), a dataset's aggregate, and the journal memo (`eval:<name>`). Two scorers with one
 * name therefore became one — measured, the second of two default-named `llmJudge` rubrics was
 * answered with the first one's memoized score and its model was never asked.
 *
 * Refused rather than keyed by position: a position is not an identity across runs, and the memo is
 * read on the NEXT run — reordering the scorer list would hand each scorer another's stored score,
 * silently. A name is what a reader of the result looks up, so it has to be unique.
 */
export function assertDistinctScorerNames(scorers: readonly { name: string }[], runner: string): void {
  const seen = new Map<string, number>();
  scorers.forEach((s, i) => {
    const first = seen.get(s.name);
    if (first !== undefined) {
      throw new Error(
        `${runner}: scorers[${first}] and scorers[${i}] are both named '${s.name}', and a score is ` +
        `kept under its scorer's name (result, aggregate, journal memo), so one would overwrite the other. ` +
        `Give one a name: pass \`name\` to the factory (llmJudge({ name: 'polite', ... }), faithfulness({ model, name })), ` +
        `or rename any scorer with a spread: { ...contains('x'), name: 'has-x' }.`,
      );
    }
    seen.set(s.name, i);
  });
}

/** The `ext_records` namespace of a memo that is not a run's score memo (design §7b `evals:memo`). */
const EVALS_MEMO = 'evals:memo';

/** The step of a run's score memo (`eval:<scorer>`): the store's "score's memo" row `proc:eval:<scorer>`. */
const SCORE_STEP = 'eval:';

/**
 * `durableProcessorStep` for a score: replayed only for the SAME basis — the sample (or case) it was computed from,
 * hashed. A record with another basis, or none, is recomputed and replaced.
 *
 * A RUN'S SCORE MEMO (step `eval:<scorer>`) is the run's `steps` row on the store ("a score's memo", store/records
 * `scoreMemo`), FIRST WINS for one basis: two scorers of one (run, scorer, basis) may both compute; the value recorded
 * first is what both return, and a replay reuses it. A journal with no store port is refused (StorePortMissingError);
 * a 0.18 store's `<runId>:proc:eval:<scorer>` keys are moved by `gnl upgrade`, nothing here reads them.
 * ANY OTHER STEP (@gnldev/evals' dataset case memo: `evalds:<scope>` / `case:<id>`, an id that names no run, so the store
 * has no run row to keep it under) is the store's `evals:memo` record keyed `<runId>:proc:<step>`, same basis rule.
 *
 * Why: a memo is only as good as the input it was computed on. 0.9.0 gave the judges no `input`, and
 * memoized their `0` ("input required"); keyed by name alone, that 0 was replayed after the upgrade,
 * forever, for every run scored before it. The same holds whenever the sample changes under a memo —
 * a different `expected` or `context` passed to `scoreRun` for an already-scored run. Exactly-once on
 * resume is kept: a resumed run builds the same sample, so it hits.
 */
export async function memoizeScoring<T>(
  journal: Journal,
  runId: string,
  step: string,
  basisOf: unknown,
  compute: () => Promise<T> | T,
): Promise<T> {
  const basis = argsHash(basisOf);
  if (step.startsWith(SCORE_STEP)) {
    const s = await scopeOf(journal, 'memoizeScoring');
    return s.store.records.scoreMemo<T>({ ...s.at, runId, scorer: step.slice(SCORE_STEP.length), basis, compute: async () => compute() });
  }
  // Any other step's memo is an `ext_records` row of namespace `evals:memo` (design §7b), keyed by today's key.
  const s = await scopeOf(journal, 'memoizeScoring');
  const key = runKeys.proc(runId, step);
  const hit = await s.store.owners.getRecord<{ v: T; basis?: string }>({ ...s.at, namespace: EVALS_MEMO, key });
  if (hit !== undefined && hit.value?.basis === basis) return hit.value.v;
  const v = await compute();
  await s.store.owners.putRecord({ ...s.at, namespace: EVALS_MEMO, key, value: { v, basis } });
  return v;
}
