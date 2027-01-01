# @gnldev/optimizer

> Part of [GNL](https://github.com/gnlhq/gnldev), a full agent framework for TypeScript — works with the rest of it, or on its own.

Lower what your agents cost without lowering what they do — measured on the conversations they
actually had, not on a benchmark someone else ran.

An agent's money goes to places like these: the same opening (system prompt, tool definitions) re-sent on
every step; old tool output carried along after it was used; the expensive model doing simple work;
non-urgent work at interactive prices; answers longer than they need to be. This package covers the
first three: it finds how much of your agent's input goes to a repeated opening and to old tool output,
gives you a lever for each (prompt-cache marks, leaving old output out), and replays the agent's recorded runs on a
cheaper model to show whether the work stays the same, before you change anything. It has no lever for
batch pricing or answer length.

## When to use it

- You run agents in production, their bill is a concern, and you have their runs recorded in the journal.
- You want to know, from your own runs, whether a cheaper model would have made the same tool calls.
- You want prompt caching turned on correctly for Anthropic or OpenAI models.

## When you do not need it

- You want to score answer quality or gate a build: use [`@gnldev/evals`](../evals).
- You want to know why an agent did something: use [`@gnldev/lab`](../lab) (experimental).
- You want the replay and statistics building blocks for your own question: use [`@gnldev/experiment`](../experiment), which this package is built on.
- The agent has no recorded runs yet: `diagnoseAgent` and `replayAgent` read completed runs, so there is nothing to measure. `compareOnSuite` needs no recorded runs.

| Question | Package |
|---|---|
| Is this output good enough, can a build fail? | `@gnldev/evals` |
| What would the recorded run have done with this change? (blocks) | `@gnldev/experiment` |
| Why did it do that? | `@gnldev/lab` |
| Can it cost less for the same work? | `@gnldev/optimizer` (this package) |

It recommends and changes nothing: adopting a lever or a cheaper model is a change you make in your code.

```ts
import { diagnoseAgent, maskOldToolOutputs, withCacheBreakpoints } from '@gnldev/optimizer';
import { replayCounterfactual } from '@gnldev/experiment';
import { SqliteStorage } from '@gnldev/durable/sqlite';
import type { AgentConfig } from '@gnldev/durable';
import { openai } from '@ai-sdk/openai';

const storage = new SqliteStorage('runs.db');

// 1. Where the money went — read from what the provider billed. No model is called.
const d = await diagnoseAgent({ journal: storage.runs, agent: 'support' });
for (const f of d.findings) console.log(f.lever, f.tokens, f.estimatedSavingUsd?.toFixed(2) ?? 'unpriced', f.why);

// 2. Would a cheaper model have done the same work? Replay a recorded run — no tool is ever executed.
declare const tools: Parameters<typeof replayCounterfactual>[0]['tools']; // the agent's own tool definitions
const r = await replayCounterfactual({ journal: storage.runs, runId: 'order-42', model: openai('gpt-4.1-mini'), tools });
console.log(r.divergence ?? 'same calls', r.recorded.costUsd, r.candidate.costUsd);

// 3. The levers, as an agent uses them.
const agent: AgentConfig = {
  model: withCacheBreakpoints(openai('gpt-4.1'), { cacheKey: 'support' }),
  processors: [maskOldToolOutputs({ keepLast: 2 })],
};
```

## Install

```bash
npm i @gnldev/optimizer   # peer: @gnldev/durable, ai  ·  dep: @gnldev/experiment (installed with it)
```

## What each part does

| | What | Calls a model? | Changes quality? |
|---|---|---|---|
| `diagnoseAgent` | Cost, tokens, cache reads and writes per agent; the opening re-sent on later steps and what a cache would save after one write per run; the same instructions re-sent by runs that start within 5 minutes of one another (estimated); tool output older than `keepLast` steps (estimated) | no | — |
| `replayCounterfactual` (from `@gnldev/experiment`, installed with this package) | A recorded run played again with another model, system prompt or context policy. Every tool call is answered from the recording; a call the recording never made stops the replay as a **divergence**. Reports both sides' cost, calls, missed calls, reordering | the candidate | it measures it |
| `withCacheBreakpoints` / `cacheBreakpoints` | Anthropic: cache marks on the system message and the last message (within its limit of 4). OpenAI: your `promptCacheKey`. Other providers: untouched | — | no — the provider is sent the same tokens |
| `maskOldToolOutputs` | Tool output older than `keepLast` steps is replaced, for that step only, by a one-line note. The journal keeps the full output | — | possibly — replay it first |
| `replayAgent` | An agent's latest runs replayed under one candidate, summed up: divergence rate, skipped calls, reordering, cost ratio (none made up when a model is unpriced) | the candidate | it measures it |
| `saveExperiment`, `listExperiments`, `renderReport` | Each replay kept (run ids, calls and numbers — no conversation text) and a Markdown report: where the money goes, findings, replays tried, and a recommendation. A candidate is recommended only when its newest replay did the same work on every run: a run it gave no answer to (a time-out, a model error) counts against it and is named | — | — |
| `compareOnSuite` | Two models on the same scenarios — `@gnldev/experiment`'s `DEFAULT_SUITE` by default: 26 a tool-using agent does (refunds, lookups, multi-step work, plain conversation, tricky arguments), each with fake tools and an expectation a program checks, no judge model. What the candidate costs as a share of the baseline, and the scenarios it does worse on | the models compared | it measures it |

## In Studio

Give Studio the optimizer and it shows an **Optimizer** tab: the diagnosis per agent, a replay of an
agent's latest runs with a candidate model you offer, the replays tried so far, and a downloadable
report. **It recommends; it changes nothing** — adopting a cheaper model is a change you make in your
code, reviewed and tested like any other. Studio hands every call the reader of the request
it serves — scoped to the caller's organization — and never holds a model itself; a replay calls a
model, so it needs write access and is written to the audit log.

```ts
import { studioOptimizer } from '@gnldev/optimizer';
import { createStudioApp } from '@gnldev/studio';
import { toJournal, type CreateGnlConfig } from '@gnldev/durable';
import { SqliteStorage } from '@gnldev/durable/sqlite';
import { openai } from '@ai-sdk/openai';

declare const config: CreateGnlConfig; // the config createGnl is given
const storage = new SqliteStorage('runs.db');

const studio = createStudioApp({
  reader: toJournal(storage),
  apiBase: '/studio',
  optimizer: studioOptimizer({ config, models: { 'gpt-4.1-mini': openai('gpt-4.1-mini') } }),
});
```

## Options worth knowing

- `diagnoseAgent({ minCacheTokens })` — the smallest opening a provider caches (default 1024; OpenAI's
  floor and Anthropic's for most models, Gemini's is higher). A shorter opening is never counted as
  cacheable; the diagnosis says so in a note instead.
- `maskOldToolOutputs({ keepLast, minChars })` — leave out tool output older than `keepLast` steps
  (default 2), but keep any result shorter than `minChars` characters (default 200) whatever its age.
  As a `prepareStep` it masks the conversation rebuilt from the step's `initialMessages` and
  `responseMessages`, so a note always names the real distance.

## API

| Export | What it is |
|---|---|
| `diagnoseAgent({ journal, agent, limit?, keepLast?, minCacheTokens?, pricing? })` | Reads the agent's latest completed runs (`limit`, default 200) and returns an `AgentDiagnosis`: `runs`, `modelSteps`, `costUsd`, token counts, `byModel`, `repeatedPrefix`, `sharedInstructions` (estimated), `oldToolOutput` (estimated), `findings` (largest saving first) and `notes`. A `Finding` is `{ lever: 'cache' \| 'mask-old-tool-output', tokens, estimatedSavingUsd?, needsReplay, why }`; `estimatedSavingUsd` is absent for a model not in the price table. Needs a journal that lists runs by agent (the store's `runs`, the store, or `toJournal(storage)`) |
| `replayAgent({ journal, agent, model, tools?, system?, prepareStep?, maxSteps?, timeoutMs?, pricing?, limit?, concurrency? })` | `replayCounterfactual` over the agent's latest completed runs (`limit` default 20, `concurrency` default 2). Returns `{ agent, runs, errors, summary }`. `summary`: `replayed`, `diverged`, `divergenceRate`, `missedCallRuns`, `reorderedRuns`, cost and token sums, `costRatio` (NaN when a side is unpriced), `priced`. A run that could not be replayed is in `errors`, in no sum |
| `compareOnSuite({ baseline, candidate, scenarios?, pricing?, maxSteps?, concurrency?, timeoutMs? })` | `runSuite` on two models: `{ baseline, candidate, compared, costRatio, regressions, improvements }`. Scenarios either side could not run (`error`) are left out of both |
| `withCacheBreakpoints(model, { ttl?, cacheKey? })` | The model with provider cache requests added. `ttl`: `'5m'` (default) or `'1h'` (Anthropic; a write costs more). `cacheKey`: OpenAI `promptCacheKey`; without it none is sent. Any other provider: unchanged |
| `cacheBreakpoints({ ttl?, cacheKey? })` | The same as a model middleware, for `wrapLanguageModel` |
| `maskOldToolOutputs({ keepLast?, minChars? })` | A processor for an agent's `processors`, and its `.prepareStep` for `replayAgent` / `replayCounterfactual` |
| `saveExperiment(journal, { agent, model, limit, keepLast?, result, at? })` | Keeps a replay's numbers as an `ExperimentRecord` (`optimizer:exp`). The journal must be one the store made |
| `listExperiments({ journal, agent, limit? })` | An agent's kept replays, newest first (default 20) |
| `renderReport({ agent, diagnosis, experiments, generatedAt? })` | A Markdown string |
| `studioOptimizer({ config, models, pricing? })` | The object for `createStudioApp({ optimizer })`. `config` is the config `createGnl` is given (its agents' tools answer a replay: an agent whose `tools` are built per request cannot be replayed), `models` the candidates by name. Its `StudioOptimizerApi` has `catalog`, `diagnose`, `replay`, `history` and `report` |

Types: `DiagnoseOptions`, `AgentDiagnosis`, `Finding`, `ReplayAgentOptions`, `ReplayAgentResult`, `ReplayAgentSummary`, `CompareOptions`, `Comparison`, `CacheBreakpointsOptions`, `MaskOldToolOutputsOptions`, `ExperimentRecord`, `ListExperimentsOptions`, `StudioOptimizerOptions`, `StudioOptimizerApi`. For your own context code: `maskMessages(messages, opts?)` is the function inside `maskOldToolOutputs` (it returns `undefined` when nothing was old enough), and `placeAnthropicMarks(prompt, ttl?)` is the function inside the Anthropic cache middleware (marks at most 4 blocks: the last system message and the last message).

Internal exports — do not build on these: `EXPERIMENT_PREFIX` (the key prefix a 0.18 store used; `gnl upgrade` moves those records and nothing reads it now).

## Guarantees it keeps

- **A replay never runs a tool.** Each tool's `execute` is replaced by a lookup in the recorded run; a
  test holds a tool whose `execute` throws and proves it is never called.
- **A run's model never changes mid-run.** Nothing here routes per request: a cheaper model is a change
  you make to an agent, for its new runs.
- **The journal keeps the truth.** Masking and cache marks change what the provider is sent for a step,
  never what is recorded, and both are pure functions of the request, so a resumed run asks the same.
- **A model that could not be asked is not a quality result.** A 404 or a rate limit marks the scenario
  `error`; it is left out of the pass rate and of a comparison.

## What it does not do, on purpose

Per-request routing between models, escalating to a bigger model mid-run, answering from a "similar
question" cache, and compressing tool arguments or results. Each one can change what a run does
without anyone seeing it: a routed run loses its provider cache and can hand tool results to a model
that did not ask for them, and a cached answer skips the tool calls that should have happened.

## Prices

Costs come from `@gnldev/durable`'s price table: the store's pricing document (`gnl pricing`, Studio's
Pricing page) over the defaults, or the `pricing` you pass. Without `pricing`, the journal you pass must be
one the store made (the store, `storage.runs`, `toJournal(storage)`, or a view of them). A model missing from the table is reported as unpriced, not as
free. Cache writes are billed at the row's `cacheWritePer1M` (Anthropic 1.25x input for 5 minutes).

## License

Apache-2.0 — see [LICENSE](./LICENSE).
