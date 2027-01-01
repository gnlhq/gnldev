# @gnldev/evals

> Part of [GNL](https://github.com/gnlhq/gnldev), a full agent framework for TypeScript — works with the rest of it, or on its own.

**Scorers + LLM judge** for `@gnldev/durable` runs. `scoreRun` reads from the journal trace → deterministic &
replayable scores (memoized if the journal is writable → same score on resume). `evalDataset` runs a
resumable suite (picks up where it left off if interrupted).

## When to use it

- You want a number (0 to 1) for an answer: rule-based (exact text, a substring, a regex, word overlap, tool order) or judged by a model (faithfulness, hallucination, relevancy, tone, your own rubric).
- You want a fixed set of cases run against your agent, with the result kept in the journal so a long run resumes after a crash, and a CI gate that fails the build when a score drops (`defineEval` + `gnl eval`).
- You want every finished run of an agent scored at completion: give the agent `scorers` in `createGnl`, and Studio shows them.

## When you do not need it

- You want to look at one run: Studio shows it, and nothing is scored.
- You want to try another model or prompt on a recorded run: that is `@gnldev/experiment` (and `@gnldev/optimizer` for cost). Use `evals` after it, to score what it produced.
- You need a regression test with an exact, fixed expectation: a plain unit test is simpler. `evals` fits fuzzy answers.

## Which package answers which question?

| Question | Package |
|---|---|
| Is this answer (or this run) good enough? Can a build fail when it is not? | `@gnldev/evals` (this package): scorers 0–1, datasets, thresholds, `gnl eval` |
| What if the same recorded run were played with another model, prompt or context? How sure are we, with counts and intervals? | [`@gnldev/experiment`](../experiment): replay and trial building blocks, no opinion on what is good |
| Why did the agent do that? Which message, word or prompt section brought it about? | [`@gnldev/lab`](../lab) (experimental) |
| Can the agent cost less for the same work? | [`@gnldev/optimizer`](../optimizer) |

`evals` scores outputs. It does not replay a run with a change; for that, use `experiment` and then score what it returns.

> Install: `pnpm add @gnldev/evals` — or use it from a [repo clone](https://github.com/gnlhq/gnldev): `pnpm install && pnpm -r build`.

```bash
npm i @gnldev/evals   # peer: @gnldev/durable, ai
```

```ts
import { scoreRun, contains, llmJudge, evalDataset } from '@gnldev/evals';

// Score a single run.
const s = await scoreRun(journal, 'order-1', [contains('Charged'), llmJudge({ model, rubric: 'is it polite?' })]);

// Dataset suite (resumable).
const r = await evalDataset({
  journal,
  dataset: { id: 'd1', cases: [{ id: 'c1', input: 'x', expected: 'echo:x' }] },
  run: async (input) => `echo:${input}`,
  scorers: [contains('echo')],
});
```

## API

### Scorers

A `Scorer` is `{ name, fingerprint?, score(sample) → { score, reason? } }`. A score is 0 to 1, higher is better. `ScoreSample` is what it reads: `output`, and optionally `expected`, `input` (the question), `context` (a string or retrieved chunks) and `runId`. A scorer is yours to write; the ones below are ready-made. Names must be unique within one call (see the end of this section).

| Scorer | Reads | Calls a model? | Default `name` |
|---|---|---|---|
| `exactMatch()` | `output` equals `expected`, both trimmed | no | `exact-match` |
| `contains(substr?)` | `output` holds `substr`, or `expected` when none is given. An empty needle scores 0 | no | `contains` |
| `regexScore(re)` | `output` matches the regex | no | `regex` |
| `embeddingSimilarity(embed, { threshold? })` | Cosine similarity of `output` and `expected`, vectors from your `embed(text)`. With `threshold`: 1 or 0 | your `embed` | `embedding-similarity` |
| `contentSimilarity({ name? })` | Dice coefficient over character pairs, `output` against `expected` | no | `content-similarity` |
| `textualDifference({ name? })` | 1 minus the normalized edit distance to `expected` | no | `textual-difference` |
| `answerSimilarity({ name? })` | Word-overlap F1 against `expected` | no | `answer-similarity` |
| `keywordCoverage({ keywords?, name? })` | Share of keywords found in `output` (case-insensitive). Keywords default to the words of `expected`; none at all scores 0 | no | `keyword-coverage` |
| `createTrajectoryScorer(opts)` | The tool names in `sample.toolCalls` (or `sample.decisionPoints`) | no | `trajectory` |
| `trajectoryScorerFor(reader, opts)` | The tool calls of `sample.runId`, read from the journal. `scoreRun` and `evalDataset` fill `runId` | no | `trajectory` |
| `scoreTrajectory(reader, runId, opts)` / `scoreToolSequence(names, opts)` | The same score as a plain function, not a `Scorer` | no | none (returns `{ score, reason }`) |
| `llmJudge({ model, rubric, name?, sampleFields? })` | Asks the judge model for `SCORE: 0.0–1.0` and `REASON:`. `sampleFields` (`['input','context']` by default) says which extra fields go into the prompt | yes | `llm-judge` |
| `faithfulness`, `hallucination`, `answerRelevancy`, `toxicity`, `bias`, `completeness`, `contextPrecision`, `toneConsistency` (each `({ model, name? })`; the last also `expectedTone?`) | Ready-made judges | yes | kebab-case of the function name (`answer-relevancy`, `tone-consistency`, …) |

Trajectory options (`TrajectoryScorerOptions`): `expectedTools` (these tools occur, in this order; others may sit between), `requiredTools` (each occurs, any order), `forbiddenTools` (none occurs), `maxToolCalls` (over budget scores `max / actual`), `weights` (`order`, `required`, `forbidden`, `budget`, default 1 each), `name`. A dimension you do not configure is left out of the average. With none configured the score is 1. The rule-based scorers are deterministic and cost nothing; a judge costs one model call per sample.

`optionsFingerprint(kind, options)` builds the `fingerprint` of a scorer of your own from its options (a model is kept as provider and id, a RegExp as source and flags; functions are left out).

### Running them

- `scoreRun(journal, runId, scorers, { expected?, input?, context?, memo? }) → { runId, output, input?, scores }` — scores one finished run. `output` is what the run returned (after its output processors). `memo` (default true when the journal is one the store made) keeps each score in the journal. `context` may also be a function that picks it from the run's journal entries.
- `evalDataset({ dataset, run, scorers, journal?, scope?, concurrency?, itemTimeoutMs?, maxRetries?, signal? }) → { datasetId, cases, aggregate }` — `run(input, { runId, caseId })` answers one case (a string, or `{ output, context }`). Without `journal` nothing is kept and nothing resumes. `scope` (default the dataset id) keeps two runs of one dataset apart. `concurrency` (default 1) runs cases in parallel; `cases` stay in dataset order. `itemTimeoutMs` bounds one case (run plus scorers); `maxRetries` (default 0) repeats a case that threw; a case that still fails has `error` set, `output: ''` and no scores, and counts 0 in `aggregate`. After `signal` aborts no new case starts; the unstarted ones are missing from `cases`, and `checkEvalThresholds` reports each as a failure.
- `createDatasetsManager(journal)` — versioned datasets and recorded experiments in the store. `saveDataset(dataset)` opens a new version only when the content changed. `getDataset(id, version?)`, `listVersions(id)`. `runExperiment({ dataset | datasetId, run, scorers, experimentId?, label? })` runs `evalDataset` under its own scope and keeps the result; the same `experimentId` is not run again (it returns the saved one). `getExperiment`, `listExperiments(datasetId)`, and `compare(datasetId, baselineId, candidateId)` (per-scorer deltas, the cases whose score changed, `regressions`, `improvements`). Ids may not contain `:` or whitespace. Needs a journal the store made. Types: `DatasetVersion`, `ExperimentRecord`, `ExperimentDiff`, `RunExperimentOptions`.
- `Dataset` is `{ id, cases }`; a `DatasetCase` is `{ id, input, expected?, context?, metadata? }`.

`llmJudge` is the general judge. `faithfulness`, `hallucination`, `answerRelevancy`, `toxicity`, `bias`, `completeness`, `contextPrecision` and `toneConsistency` are thin factories over it. For all of them, a higher SCORE = better. The ones that need context
(`faithfulness`/`hallucination`/`contextPrecision`) read `sample.context` (string | string[]); the ones
that need a question (`answerRelevancy`/`completeness`) read `sample.input` — if it's missing they don't
silently return 1, they return 0 + a clear reason. `llmJudge` reads only a plain number from 0 to 1 as a
score, optionally followed by words or a denominator of exactly one (`0.8/1.0`, `0.9 out of 1`); `**SCORE:** 0.8` and `SCORE = 0.8` are read too. A reply on another scale
(`2/10`, `1 of 10`, `15%`, `1 percent`, `3 out of 10`, `0,8`, `7`) or with no score gets 0 and a `reason` that says
the judge's reply carried no score between 0.0 and 1.0 and quotes it; a number is never clamped into the range.

`scoreRun`: `sample.input`
is the run's own journaled input (its prompt, or the last user turn of its messages) unless you pass
`input`. `context` is not derived for you — a run's tool results are not all retrieval context — so pass
it, or pass a function that picks it from the run's journal entries (e.g. your retrieval tool's results).
In `evalDataset`, each case's `input` is
also the scorers' `sample.input` (a string as is; `{ prompt }`/`{ messages }` as the prompt or last user
turn; anything else as JSON). A case may carry `context`; a runner that retrieved its own returns
`{ output, context }`, which wins.

Scorer names must be unique within one call: a score is kept under its scorer's name (result, aggregate,
journal memo), so both runners — and an agent's `scorers` in `createGnl`, at construction — throw on a
duplicate, naming both. Give one a `name`
(`llmJudge({ name: 'polite', ... })`, `faithfulness({ model, name })`) or rename any scorer with a spread:
`{ ...contains('x'), name: 'has-x' }`.

Types: `ScoreResult` (`{ score, reason? }`), `ScoreRunOptions`, `ScoreRunResult`, `LlmJudgeOptions`, `JudgeScorerOptions` (`{ model, name? }`), `ToneConsistencyOptions` (adds `expectedTone?`), `KeywordCoverageOptions`, `TrajectoryWeights`, `TrajectorySample` (a `ScoreSample` that may carry `toolCalls`, `decisionPoints`, `runId`), `EvalRunner` (`(input, { runId, caseId }) => string | { output, context? }`), `EvalCaseResult` (`{ caseId, output, scores, error? }`), `EvalDatasetOptions`, `EvalDatasetResult` (`{ datasetId, cases, aggregate }`).

### Thresholds

`defineEval(spec)`, `checkEvalThresholds(result, thresholds?)`, `assertEvalThresholds(result, thresholds?)`, `EvalThresholdError` (with `.failures`) and the types `EvalSpec`, `EvalThreshold`, `EvalThresholdFailure` are described in the next section. An `EvalThresholdFailure` is `{ scorer, rule, want?, got?, caseId?, reason? }` with `rule` one of `mean`, `every`, `missing` (the suite has no scorer by that name) or `case-error` (a case did not finish). `EvalSpec` is `{ dataset, run, scorers, thresholds?, concurrency? }`; `defineEval` checks the names and shape at once and throws on a misspelled key or a missing `run` or `scorers`.

## In CI: thresholds and `gnl eval`

A suite can say what it must reach. `defineEval` names the suite; `gnl eval` (from `@gnldev/cli`) runs
every `*.eval.ts` under `./evals` and exits 1 when one falls short:

```ts
// evals/support-agent.eval.ts
import { defineEval, faithfulness, contains } from '@gnldev/evals';
import { openai } from '@ai-sdk/openai';
declare function answer(input: string): Promise<{ output: string; context: string[] }>; // your agent

export default defineEval({
  dataset: { id: 'support', cases: [{ id: 'refund', input: 'How do I get a refund?' }] },
  run: (input) => answer(input),
  scorers: [faithfulness({ model: openai('gpt-4o-mini') }), contains('refund')],
  thresholds: { faithfulness: 0.8, contains: { every: 1 } }, // a mean, or every case
  concurrency: 4,
});
```

```bash
npx gnl eval            # ✓ / ✗ per suite, each scorer's mean and its threshold; exit 1 on a shortfall
```

A number is the least mean; `{ every }` is the least score of each case; `{ mean, every }` both. A suite
also fails when a case does not finish (its 0 is not averaged into a pass) — with or without `thresholds`; a suite
that has none is held to just that — and when a threshold names a
scorer the suite does not have — a misspelled name would otherwise never close the gate. In a test
instead of the CLI, `assertEvalThresholds(result, thresholds)` throws an `EvalThresholdError` that lists
each shortfall; `checkEvalThresholds` returns `{ pass, failures }`; both take the thresholds as optional.

## How it works
Since scores are written to the journal, the eval suite is idempotent; long suites continue after a crash,
and the same input produces the same score. A memo is replayed only for what it was computed on: a score
for the same sample (output, question, expected, context) and the same scorer, a dataset case for the same
case and the same scorers. A scorer is known by its name and its `fingerprint`: the built-in factories set
it from their options (an `llmJudge` rubric and model, `contains`' substring), and a scorer without one is
known by the source of its `score`. Set `fingerprint` yourself when a custom scorer's behaviour comes from
values it closes over (`{ name: 'tone', fingerprint: optionsFingerprint('tone', { rubric }), score }`).
Anything else — another `expected`, an edited rubric, a scorer added to the suite, a score memoized by
0.9.0 before the runners passed the question — is computed again and replaces the record. The sample for
a run has one builder in `@gnldev/durable` (`runScoreSample`, with `scoreRunMemoized` for the memo), and
`scoreRun` and an agent's `scorers` both call it: a run the agent scored at completion is replayed when
it is scored again from Studio, not judged twice.

## License

Apache-2.0 — see [LICENSE](./LICENSE).
