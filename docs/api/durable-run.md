# `@gnldev/durable`: running agents

Reference for the run side of the package: start a run, follow it, name it, stop it, limit it, price it.
The stores, governance and REST parts have their own pages (`durable-store.md`, `durable-govern.md`, `durable-rest.md`).
The README of the package is the guide; this page lists every export and says when to call it.

Every name below is imported from `@gnldev/durable` unless the text says otherwise.

## Which one do I call?

| I want to... | Call | Where it goes |
|---|---|---|
| Run an agent I already wrote with the AI SDK, and survive a crash | `runDurable` | Your own code, one call instead of `generateText` |
| The same, streaming | `streamDurable` | Your own code, instead of `streamText` |
| Run a named agent from a registry, with memory, a run that outlives the request, and doors (REST, chat, AG-UI) | `createGnl(...).run` / `.stream` | The app's entry point; every door calls these |
| Continue a run that a person or a limit stopped | `resumeRun` (raw) or `gnl.run` with the same id (registry) | Approval handler, retry job |
| Reconnect a browser to a run that is still going | `gnl.follow(runId, { after })` | A `GET /runs/:id/events` route |
| Make sure a tool runs once, inside my own `generateText` loop | `withIdempotency` | Around your `tools`, nothing else changes |
| Make each tool call and each model step durable, inside another framework's loop | `durableTools` + `withDurableModel` | Around your `tools` and your model |
| Declare what a tool does (side effect, key, retries, approval) | `gnlTool` | On the tool, where you define it |
| Give one agent another agent as a tool | `createAgentTool` (no registry) or `agents: [...]` (registry) | Tool list / agent config |
| Let a router model pick among agents | `runNetwork` (or `gnl.runNetwork`) | A task entry point |
| Run one tool over a list of items, with a plan first | `createBatch` | A back-office job |
| Stop a run for good | `cancelAgentRun` (direct) or `gnl.cancel` | An operator endpoint |
| Undo what an abandoned run already did | `compensateRun` | An operator action |
| Cap steps, tokens, cost, tool calls, repeats | `limits` on the call, the agent or `createGnl` | Config |
| Cap an organization's spend | `assertBudget` / `checkBudget` | Before a run starts, in a queue worker or cron |
| Read what a run cost | `getRunCost` | Reports, billing |
| Finish the work in hand on SIGTERM | `drainOnSignal` | The process entry point |

`runDurable` takes the id you give it as the identity of the work. `createGnl` takes a `workKey` and derives the id. If you are not sure, use `createGnl`.

## Run an agent

### `runDurable(args)` → `DurableResult`

Use it when you have the model, the tools and a journal and nothing else. It is `generateText` plus `journal` and `runId`.
Do not use it for a conversation id: one `runId` is one job (see [Name the work](#name-the-work)).

```ts
import { runDurable, user } from '@gnldev/durable';
import { SqliteStorage } from '@gnldev/durable/sqlite';
import { stepCountIs } from 'ai';

const { runs: journal } = new SqliteStorage('runs.db');

const result = await runDurable({
  runId: 'order-123',
  journal,
  model,
  tools,
  prompt: 'Process the order',
  caller: user('ayse'),
  stopWhen: stepCountIs(10),
});
console.log(result.text, result.interrupts.length);
```

- It takes every `generateText` option. It adds `journal` and `runId` (required), and these:
  `guard`, `approvals`, `answerer`, `approvers`, `caller` (or `resourceId`), `threadId`, `memory`, `channel`, `limits`, `maxSteps`,
  `timeouts: { modelStepMs, toolMs, claimTtlMs }`, `replay: 'strict' | 'lenient'`, `lock: { owner, ttlMs }`, `exclusiveModelStep: { ttlMs }`,
  `toolPolicy`, `strictInput`, `conflictLedger`, `auditOnReject`, `tombstonePolicy`, `actor`, `replayDisclosure`, `processors`, `schemaCompat`, `trustRecordedInput`.
  The README explains each one where it applies. Unknown option names are refused.
- `maxSteps` is 12 when you pass no `stopWhen`. A run that reaches it while the model still asks for tools fails with `RunLimitExceededError` (`detail.kind: 'maxSteps'`).
  A `stopWhen` of your own is a stop, not a limit: the run completes.
- `timeouts.claimTtlMs` is how old a `running` claim must be before another worker may treat it as dead (30 s). Raise it for a tool that legitimately runs longer.
- `replay` defaults to `'lenient'`: a changed tool argument on replay is logged. `'strict'` throws `DivergenceError` for it. A model request that differs is only ever warned about.
- `workKey` and `workScope` are accepted and recorded, but a raw `runDurable` does not derive an id from them. Use `createGnl` for that.
- It throws when a protection fires (loop, `maxToolCalls`, duplicate or tainted side effect, `maxSteps`), and throws `OutcomeUnknownError` when a call may already have happened and nothing can tell (HTTP 409, `outcome_unknown`).
- It does not throw when a person must answer: `result.interrupts` is then not empty.

`DurableResult` is the `generateText` result plus:

| Field | Meaning |
|---|---|
| `interrupts` | Calls waiting for a yes or a no. Answer with `approvals: { [toolCallId]: true }` on the next call. |
| `replayedToolCalls` | Calls answered from the journal instead of executed (`origin: 'self'` or `'window'`). Show it to a user if you want. The model never sees it unless `replayDisclosure: 'explain'`. |
| `outcomeUnknown` (`OutcomeUnknownInfo`: `message`, `key`, `toolCallId`, `toolName`) | Set only by a carrier that turns the outcome question into a result (the queue's `ctx.run`). `runDurable` itself throws instead. |

### `streamDurable(args)` → `StreamTextResult`

The streaming twin. A protection cannot throw in the middle of a stream, so a stopped run shows up as a sentinel in `fullStream`.
A direct caller has two ways to see it: `onBlocked: (breach: StreamBreach) => void` (called once at the end, with `{ kind, message, detail }`),
and the terminal promises (`await result.text`, `content`, `response`, `toolCalls`), which reject with the typed error.
`steps`, `finishReason`, `usage` and `fullStream` do not reject.

```ts
import { streamDurable } from '@gnldev/durable';

const result = await streamDurable({
  runId: 'order-124', journal, model, tools, prompt,
  limits: { maxToolCalls: 5 },
  onBlocked: (breach) => console.warn('protection fired', breach.kind, breach.message),
});
try {
  console.log(await result.text);
} catch (err) {
  // RunLimitExceededError, ToolLoopDetectedError, DuplicateSideEffectError, TaintedSideEffectError ...
}
```

`streamFinishError(steps)` returns the typed error for the first blocked or limit sentinel in a finished step list, or `undefined`.
A door that post-scans `steps` (the REST and AG-UI doors do) uses it. You need it only if you write such a door.
`StreamDurableArgs` is `streamText` arguments plus the same durable fields as `RunDurableArgs`; `lock` also takes `maxHoldMs`.

A run that ends without an answer (`finishReason: 'error'` with no error, or a cut stream) rejects with `RunUnfinishedError` (`run_unfinished`) and is recorded `failed`. An answer cut by the output length completes with `finishReason: 'length'`.

### `resumeRun(runId, opts)` → `DurableResult`

Continues a run from its journal. The prompt, the thread, the owner and the recorded limits come from the store.
You pass what the store cannot keep: `journal`, `model`, `tools`, and optionally `guard`, `approvals`, `caller`, `answerer`, `approvers`.
Pass `caller: STAFF` or the owner as `user(id)`: with no caller a user's run is refused (`RunOwnerMismatchError`).
`limits` and `maxSteps` you pass replace the recorded ones. This is how you continue a run that a limit stopped: raise it, resume.
`ResumeAgentConfig` is the part of `opts` that describes the agent (`model`, `tools`, `guard`, `stopWhen`, `replay`, `limits`, `maxSteps`, `replayDisclosure`, and the protection set the original call used).
A `stopWhen` is not recorded: pass it again or the 12-step default applies.

### `createGnl(config)` and the registry

The registry is the full surface. Use it when you want agents by name, conversation memory, runs that outlive the request, and the doors.

```ts
import { createGnl } from '@gnldev/durable';
import { SqliteStorage } from '@gnldev/durable/sqlite';

const gnl = createGnl({
  storage: new SqliteStorage('runs.db'),
  agents: {
    support: { model: 'anthropic/claude-sonnet-4-5', system: 'You help customers.', maxSteps: 8 },
  },
  preset: 'assistant',
});

const answer = await gnl.run('support', { prompt: 'Where is my order?', resourceId: 'ayse', threadId: 't-1' });
console.log(answer.text);
```

What `createGnl` returns:

| Method | What it does |
|---|---|
| `run(name, opts)` | Runs an agent to its end (or to the point a person must answer). A failed run rejects with the engine's error, same name and code. |
| `stream(name, opts)` | Starts the run and returns a followable stream (`fullStream`, `textStream`, `cursor()`, `runId`, `ended`, ...). It answers once the run exists. |
| `follow(runId, { after })` | Reads a run that another call or process started, from a cursor. Starts and joins nothing. `RunNotFoundError` for an id that does not exist. |
| `cancel(runId, { reason })` | Durable cancel, wherever the run executes. Answers `'delivered'`, `'recorded'` or `{ ended }` (`RunCancelAnswer`). |
| `runNetwork(name, opts)` | Runs a registered network (below). |
| `runWorkflow(name, input, opts)`, `listWorkflows()`, `listNetworks()` | Workflows and networks registered in the same config. |
| `agent(name)` | The registered `AgentConfig`. Throws for an unknown name. |
| `memory`, `suggestions` | The resolved conversation store (or `undefined`), and the suggestions API (or `undefined` without a `suggestions` block). |

`stream`, `run` and `follow` execute apart from the caller: a closed tab does not stop a run, `abortSignal` does.
A call for a run already in flight follows the same execution.

`CreateGnlConfig` fields: `storage` or `journal` (one of them), `agents`, `tools` (shared tool set), `memory` (`false` turns it off) or `memoryFactory`,
`processors`, `workflows`, `networks`, `preset` (`'critical' | 'assistant' | 'headless'`), `limits`, `timeouts`, `approvers`, `replayDisclosure`, `questionText`,
`stream: { reasoning }`, `schemaCompat`, `checkSuiteConsistency`, `suggestions`, `liveness`, `detached`.
`detached` takes `sweepMs` (1 s), `pollMs` (200 ms), `coalesceMs` (1 s), `outcomeAskMs` (2 s), `signal`, `onComplete`, `handles`.

`AgentConfig` fields: `model` (a model, a `'provider/model'` string, or an array as a fallback chain; any of them may be a function of the request context), `tools`, `system`, `guard`,
`maxSteps` (12), `processors`, `agents` (other agents as tools, named `agent_<name>`), `workflows` (named `workflow_<name>`), `scorers`, `scorerSampling: { rate }`,
`workScope` (`'resource'` default, or `'org'`), `orgs`, `description`.
`ScorerLike` is the shape a scorer must have (`name`, optional `fingerprint`, `score(sample)`): `@gnldev/evals` scorers fit it.

`RunOptions` fields: `runId` or `workKey` (never both), `prompt` or `messages`, `threadId`, `resourceId`, `caller`, `approvals`, `answerer`, `context`,
`model`, `temperature`, `topP`, `system`, `tools` (names), `limits`, `toolPolicy`, `strictInput`, `trustRecordedInput`, `conflictLedger`, `auditOnReject`,
`replayDisclosure`, `stream`, `channel`, `tombstonePolicy`, `actor`, `replay`, `timeouts`, `exclusiveModelStep`, `onBlocked`, `abortSignal`, `after`.
`DynamicArg<T>` is a value or a function of `RequestContext` that returns it. The resolved system prompt and model freeze into the run, so a resume uses the same ones even if the definition changed.

`NetworkConfig`, `WorkflowLike`, `WorkflowMeta`, `WorkflowRunResult` describe the other registered things; `WorkflowLike` is a structural type so this package does not depend on `@gnldev/workflow`.

### `createAgentTool(config, opts?)`

A sub-agent as a tool, built from parts, for use without `createGnl`. Its step bound is 8 unless you set `maxSteps`. It runs for the caller of the run that calls it (never a fixed owner).
With `createGnl`, write `agents: ['name']` instead: the registry path carries every protection of a direct run.

```ts
import { createAgentTool } from '@gnldev/durable';

const research = createAgentTool({ journal, model, tools: {}, system: 'You research.', maxSteps: 4 }, { description: 'Research a topic' });
```

`AgentToolConfig`: `journal`, `model` (or a function of the nested run id), `tools`, `system`, `guard`, `maxSteps`, `limits`, `actor`, `channel`, `toolPolicy`, `approvals`, `parentRunId`.
The tool returns `{ status: 'completed' | 'failed' | 'suspended', text, interrupts, failed?, finishReason? }`.

### `runNetwork(opts)` and networks

A router model picks a target per turn, the target runs, its answer goes back to the router, until the router says it is final or `maxIterations` (6) turns are used.
Every decision is journaled, so the same `runId` again returns the same result with no model call.

`RunNetworkOptions`: `runId`, `journal`, `routerModel`, `agents` (name to `NetworkTarget`), `task`, `system`, `maxIterations`, `observer`, `caller`.
Results: `NetworkResult`, `NetworkStep`; the router's turn is a `RouteDecision`. `NetworkChildRun` is what a target receives for one step.
`getNetworkTrace(journal, runId)` reads the tree of a finished network for a UI.
A network run does not write events: follow each member's own run.

### `createBatch(journal, config)`

Runs one tool over a list. `preflight(batchId, items)` writes nothing and returns a `BatchPlan`; `run(batchId, items, { planToken, approvals? })` runs the list that plan described and returns a `BatchReport`.
The README section "Batches" has the table of what the plan says about each item. `BatchConfig`: `tool`, `toolName`, `itemKey`, `resourceId`, `caller`, `onDuplicate`.

### Mock models (`@gnldev/durable/mock`)

`echoModel()` answers `echo: <last user message>`. `toolCallingModel({ toolName, input, calls, doneText })` calls a tool on the first turn (`calls` times under different ids), then answers `doneText`.
Use them for a first run with no API key and for tests. Not for production.

## Name the work

| Export | Use |
|---|---|
| `workKey` on `gnl.run` / `gnl.stream` | Your business name for the job. The same `workKey` in the same `workScope` reaches the same run. |
| `derivedRunId(entity, scopeKind, scopeValue, workKey)` | The id the engine derives. Use it to look a run up: `derivedRunId('agent:billing', 'resource', 'u-142', 'invoice-1')`. The entity name carries its type prefix (`agent:`, `wf:`, `net:`). |
| `resolveWorkIdentity(entityName, req)` | What a door calls to turn `runId` or `workKey` plus the subject into one id. It throws when both are given, and when a `'resource'`-scoped call names nobody. |
| `newRunId()` | A fresh random id for a caller that names none. |
| `admitRunId` / `assertRunIdSafe` | Refuse an id whose spelling would claim engine-owned key space. |

`ResolvedWorkIdentity` and `WorkIdentityRequest` are the argument and result types of `resolveWorkIdentity`.
Pick the scope with care: a wrong `'resource'` runs work twice, a wrong `'org'` hands one tenant another tenant's answer.

## Follow, stop and drain

### Followers

`gnl.follow` returns a `FollowedRun`. The cursor is a string `"41"` or `"41.230"`: event number, and a byte offset inside a streamed answer.
`formatCursor`, `parseCursor`, `readCursor`, `isRunCursor` convert and check cursors (`RunCursor`); a bad cursor is `InvalidCursorError`.
`readRunEvents(journal, runId, after)` and `lastRunEvent` read the event log, `RunEvent` is one event, `RunState` the run states, `endsFollow` says whether a status event ends a reader's follow.
A door that serves `Last-Event-ID` needs these. An application calls `gnl.follow`.

### `cancelAgentRun(journal, runId, { reason })` and `gnl.cancel`

Writes a durable cancel. Any worker stops at its next model step, and every later start or resume throws `RunCanceledError`. The finished part stays readable and replayable.
It is idempotent: the first reason is kept. It answers `AgentRunCancel`: `{ canceled: true }`, or `{ canceled: false, ended: 'completed' | 'failed' }` when the run had already ended (nothing is written).
A failed run that left something open (a waiting child, a question, a call in doubt) ends `canceled` with its error kept, and the cancel goes down to what it left.
Through the registry use `gnl.cancel`: it also tells the process that executes the run.

`RunCanceledError` is also what `abortSignal` produces. `assertNotCanceled`, `agentRunCanceled`, `runLeftOpen` are the checks behind it (B).

### `compensateRun(runId, { journal, tools, dryRun })`

Unwinds an abandoned run: every executed side effect whose tool declares `compensate` is undone in reverse order, once each.
It is an operator decision, never automatic (a failure plus a resume is the normal case). It condemns the run first: a condemned run refuses to resume (`CompensatedRunError`).
`dryRun: true` lists what would be undone and condemns nothing. Re-run it after a crash: it continues where it stopped, and a refund cannot run twice.
It stops at the first failed compensation.

```ts
import { compensateRun } from '@gnldev/durable';

const report = await compensateRun('order-123', { journal, tools, dryRun: true });
for (const e of report.entries) console.log(e.toolName, e.status); // 'would-compensate', 'skipped-no-hook', 'uncertain', ...
```

It does not unwind `'thread'` or `'cross-run'` window effects (reported as `skipped-shared`) and does not recurse into sub-agent runs.
`CompensationReport` has `condemned` and `entries`; an entry (`CompensationEntry`) has `status`: `compensated`, `already-compensated`, `would-compensate`, `skipped-no-hook`, `skipped-not-executed`, `uncertain`, `busy`, `failed`, `not-attempted`, `skipped-shared` (`SharedEffect` says which key).
`runCompensated` and `assertNotCompensated` read the condemnation (B).

### Drain

`drainOnSignal({ deadlineMs, signals, onDrained })` (`DrainOnSignalOptions`) installs a SIGTERM and SIGINT handler: new runs are refused (503 `draining`), the tool in hand finishes and is recorded, then the process exits: code 0 when it drained, 1 when the deadline (`DRAIN_DEADLINE_MS`, 25 s) passed first. A second signal exits at once.
Call it once from the entry point. A second call with other options is refused. Set your process manager's kill timeout above the deadline.
`drainProcess({ deadlineMs })` (`DrainOptions`) does the drain without the signal or the exit and answers `{ drained }`.
`DrainingError` is the refused start.

### The executor (`DetachedRuns`)

`createGnl` builds one executor per process per store. You construct `DetachedRuns` yourself only when you write a door or a worker that hosts runs outside `createGnl`.
Its options (`DetachedRunsOptions`) are `journal`, `resume`, `journalFor`, `liveness`, `signal`, `pollMs`, `sweepMs`, `coalesceMs`, `outcomeAskMs`, `onComplete`, `handles`; methods are `start`, `cancel`, `drain`, `sweep`, `pending`, `executing`, `close`.
`pgRunSignal` is a Postgres LISTEN/NOTIFY wake-up for followers on other processes (`RunSignal`). Types for door authors: `StartRequest`, `Started`, `StartState`, `Launch`, `LaunchEnd`, `ExecRecord`, `RunEnding`, `RunCancelAnswer`.
`drainExecutors` and `executorFor` are plumbing (C).

## Tools and models

### `gnlTool(tool, durability)`

Attaches durability options to an AI SDK tool and type-checks them. It returns the same tool object with the fields set (it does not wrap it), and refuses a misspelt option.

```ts
import { tool } from 'ai';
import { z } from 'zod';
import { gnlTool, refused } from '@gnldev/durable';

declare function reserveStock(sku: string): Promise<{ ok: boolean }>;

export const reserve = gnlTool(
  tool({
    description: 'Reserve stock',
    inputSchema: z.object({ sku: z.string() }),
    execute: async ({ sku }) => {
      const r = await reserveStock(sku);
      return r.ok ? r : refused({ ok: false, reason: 'out of stock' });
    },
  }),
  { sideEffect: true, idempotencyKey: (a) => a.sku, idempotencyWindow: 'thread', maxRetries: 3 },
);
```

`ToolDurability` fields:

| Field | Meaning | Default |
|---|---|---|
| `sideEffect` | The call changes the world. Its errors and crashes raise the outcome question. | A tool that declares neither `sideEffect` nor `idempotent` counts as side-effecting |
| `idempotent` | Running it again is harmless. It is attempted again at once inside its step, up to `maxRetries` attempts. | off |
| `idempotency: 'call' \| 'args'` | Key of the once-only record: the provider's call id, or the arguments. | `'call'` |
| `idempotencyKey(input, { toolCallId, gnl })` | A logical key (an order id). Implies `'args'`. Needs `idempotencyWindow`. | none |
| `idempotencyWindow: 'run' \| 'cross-run' \| 'thread'` | How far the key holds. A key without a window is refused. | `'run'` |
| `maxRetries` | Total attempts a call may make. A finite integer of at least 1. Once reached, a failed record stays failed. | 3 |
| `timeoutMs`, `claimTtlMs` | Tool time limit; age at which a `running` claim is stale (30 s). | none, 30 s |
| `recover(input, opts)` | Asks the provider whether the effect happened. Returns `{ done: true, output }` or `{ done: false }`. | none |
| `lookup(input, opts)` | Asks the outside system before the first attempt. `{ exists: true, output }` skips the body. A throw is logged and the body runs. | none |
| `compensate(input, output, opts)` | The undo `compensateRun` calls. Must be idempotent. | none |
| `confirm`, `approve` | A question asked before the call. `confirm` is consent, `approve` is permission. `true`, `{ reason }` or a function of the arguments. | none |
| `untrusted` | The output may carry injected text: taints the run. | off |
| `effectClass` | `'transactional' \| 'notification' \| 'idempotent-write' \| 'delete' \| 'external-api'`. Read only through a `preset` or `sideEffectDuplicates.byClass`. | none |
| `semanticIdentity` | Identity fields for the semantic duplicate gate. | none |
| `background: true` | The model is answered at once with `{ status: 'started', taskId }`; the body runs as its own run. Read by the registry only. | off |

`AnyTool` is the tool shape these live on; `ToolSet` is a name-to-tool map; `ModelInput` is a model or a `'provider/model'` string.

### `refused(value)`

`return refused({ ok: false, reason: '...' })` says "nothing was done in this call". The value is returned unchanged (the model and the journal see no marker), and the engine frees the work key instead of treating the call as done.
Use it only when nothing happened: a refusal that hid half an effect would let the effect happen twice. It needs an object or an array.

### `ToolDidNotRunError`

Throw it from a side-effecting body when you know nothing external happened. The failure is then plain and nobody is asked. Details: README, "ToolDidNotRunError".

### `durableTools(tools, ctx)` and `withDurableModel(model, ctx)`

The composable pair, for a loop that is not `runDurable`. `ctx` is `{ journal, runId, identity, ... }`. `durableTools` makes each call once-only and replayable.
`withDurableModel` journals every model response and replays it on resume. `durableTool(tool, ctx, name)` wraps one tool.
A tool with no `execute` is returned as it is. Without `runDurable`, a blocked call throws instead of returning a sentinel, and there is no approvals channel unless you build one.
`DurableModelOptions` (second argument of `withDurableModel`) holds the opt-in switches, including `exclusiveStep` (`ExclusiveStepOptions`: a concurrent worker's fresh model claim raises `RunBusyError` so the model is not paid for twice).
`ctx.identity` is required. Build it with `runIdentity(user('ayse'), runId)`.

```ts
import { withDurableModel, durableTools, runIdentity, user } from '@gnldev/durable';
import { generateText } from 'ai';

const identity = runIdentity(user('ayse'), 'job-7');
const out = await generateText({
  model: withDurableModel(model, { journal, runId: 'job-7', identity }),
  tools: durableTools(myTools, { journal, runId: 'job-7', identity }),
  prompt: 'Do the job',
});
```

### `withIdempotency(tools, opts)`

The smallest step: the same arguments never run twice, in a plain `generateText` loop with no `runDurable`.
`opts` (`WithIdempotencyOptions`): `journal` (required), `window: 'run' | 'cross-run'` (default `'cross-run'`), `runId` (only for `'run'`, default `'ambient'`), `key(toolName, args)`, `caller`.
What you get: once-only for identical arguments (or the same `key`), including two identical calls in the same step (the second waits for the first).
What you do not get: crash recovery and approvals. There is no loop to suspend, so a blocked or failed claim throws. Use `runDurable` for those.
A semantic duplicate gate in the run limits is refused here (no approvals channel).

```ts
import { withIdempotency } from '@gnldev/durable';
import { InMemoryJournal } from '@gnldev/durable';

const safeTools = withIdempotency(myTools, { journal: new InMemoryJournal(), key: (_name, args) => (args as { orderId: string }).orderId });
```

`releaseFailedClaim(journal, { toolName, args, key?, threadId? })` frees a cross-run (or thread) claim that FAILED, so it can be tried again. It returns `true` when it released one.
It refuses a claim that succeeded (that record is the guarantee) and one that moved while it looked. Pass the same `args` and `key` function the call used.
Purge all cross-run records with `purgeCrossRunClaims` (store page).

### Idempotency conflicts

`readIdemLedger(journal, { runId? })` reads the conflict ledger (what `conflictLedger` writes); it throws without `listKeys` instead of returning an empty answer.
`IdemConflictRecord` is an entry's shape (written by the engine's own refusals). Entries hold codes, key hashes and the actor id, never content.

### Models

- `resolveModel('provider/model')` turns a string into a model, importing the provider package on first use. Sixteen prefixes are built in: `openai`, `anthropic`, `google`, `mistral`, `groq`, `xai`, `deepseek`, `cohere`, `cerebras`, `perplexity`, `fireworks`, `togetherai`, `azure`, `bedrock`, `vertex`, `replicate`. `knownModelProviders()` lists the ones it knows now, built-in first.
- `registerModelProvider(prefix, factory)` adds a prefix (`ModelProviderFactory` is `(modelId) => model`). It returns a function that unregisters it. It refuses a built-in prefix, a prefix that is not `[a-z0-9][a-z0-9._-]*`, and a model id that looks like a path or a URL. A second registration for the same prefix replaces the first with one warning.
- `withModelFallback(candidates, journal, runId)` tries `FallbackCandidate[]` (`{ spec, model }`) in order. The first that succeeds is recorded, and the same run sticks to it on resume. The registry builds it for an array `model`; call it yourself only outside `createGnl`.
- `StepTimeoutError` (`detail: { label, timeoutMs }`) is what `timeouts.modelStepMs` and `timeouts.toolMs` raise. It goes through the normal failed, retry and `recover` paths.

## Who a run acts for

Every run acts for a `Caller`: `user(id)`, `STAFF`, or `UNKNOWN`. The re-entry of a run acts for its recorded owner.

| Export | Use |
|---|---|
| `identityOf(options)` | Inside a tool: who the call runs for. `unknown` when the engine's options were not forwarded (closed, never "everyone"). |
| `runOwnerOf(journal, runId)` | Does this run exist, and whose is it. `missing`, `owned`, or `unreadable`. |
| `decideRunAccess(owner, caller)` | The one access rule over that answer: `allow`, `deny` or `missing`. |
| `userIdOf(caller)` | The end user's id, or `undefined` for staff and unknown. |
| `threadOwnerOf(journal, memory, threadId)` | Whose thread this is (`memory` may be `undefined`). Returns a `ThreadOwnership`. |
| `runTargetOf(owner)` | What a run was started for (agent, workflow, network). |
| `assertRunTarget` | A run id belongs to the target that started it; a mismatch is `RunTargetMismatchError`. |
| `personRecordKey(...)`, `personRecordPrefix` | Where a package keeps a record about a person, and the prefix all such records start with, so erasure finds them. For memory-like packages. |

## Limits

`limits` goes on a call, on an agent, or on `createGnl`. Fields you do not give are not enforced. Every limit is recorded with the run, and a later call can only tighten it (through the registry).

| Field | Meaning |
|---|---|
| `maxCostUsd` | Stops the run when the cost so far is more than this. Checked after a step is journaled: one step can overshoot. |
| `maxTokens` | The same, for total tokens. |
| `maxToolCalls` | When this many tool attempts have been made, the next call is blocked. Failed side-effect calls count, failed reads do not. |
| `maxConcurrency` | How many tool calls run at once in the request, sub-agents included. A call over the cap waits. |
| `loopDetection: { maxRepeats, onRepeat }` | Same tool and arguments succeeded `maxRepeats` times in a row: `'block'` (default) ends the run, `'reflect'` nudges the model once. |
| `sideEffectDuplicates` | What to do when a side-effect tool is about to run again with arguments identical to an earlier success: `'off' \| 'warn' \| 'reflect' \| 'block' \| 'suspend'` (default `'suspend'`), or `{ action, scope: 'run' \| 'thread', ttlMs, semantic }`, or `{ byClass, default }`. `'skip'` is in the object form. |
| `taintedSideEffects` | What to do when a side effect is about to run after untrusted content entered: `'off' \| 'warn' \| 'reflect' \| 'block' \| 'suspend' \| 'approve' \| 'confirm'` (default `'suspend'`). Only `'block'` and `'suspend'` stop it. |
| `taintScope`, `taintLifetime` | How far a taint reaches (`'run'` or `'thread'`) and how long a thread taint lasts (`'persistent'` or `'content-window'`). |
| `strict` | `true`: a journal that cannot enforce limits (no `readRun`) throws instead of warning once. |

The step bound is not a field: it is `maxSteps`.
`RunLimitKind` is `'maxCostUsd' | 'maxTokens' | 'maxToolCalls' | 'maxSteps'`.

Errors (all thrown from `runDurable`, rejected from `gnl.run`, and recorded as the run's failure):

| Error | When | `detail` |
|---|---|---|
| `RunLimitExceededError` | A cost, token, tool-call or step limit | `{ kind, value, limit }` |
| `ToolLoopDetectedError` | `loopDetection` | tool and arguments hash |
| `DuplicateSideEffectError` | `sideEffectDuplicates: 'block'` (and headless profile money repeats) | `{ toolName, argsHash, firstToolCallId, toolCallId }` |
| `TaintedSideEffectError` | `taintedSideEffects: 'block'` | the taint source |
| `InvalidLimitsError` | A value that is not a limit (a string, zero, NaN, a fraction where a count belongs) | refused at the door, `400 invalid_limits` |

Raise the limit and run the same id again: the journal is consistent at the moment of the stop, so the run continues from there.
`limitValueProblem(limits)` returns the reason a value is refused, or `undefined`; `refuseRunLimitNames`, `refuseBudgetLimitNames`, `refuseConfigNames` and `PROJECT_CONFIG_NAMES` refuse unknown option names. They are for doors and the CLI (B).

### Budget (an organization's spend)

`assertBudget(reader, { orgId, fallback, costCache, strictSuspendedCost })` throws `BudgetExceededError` (`.check` has usage and limit) or returns a `BudgetCheck`.
The REST door calls it and answers 402. A queue worker, a cron, an A2A door or your own `runDurable` call does not: call it yourself before the run.

```ts
import { assertBudget, BudgetExceededError } from '@gnldev/durable';

try {
  await assertBudget(journal, { orgId: 'org-1', fallback: { usdLimit: 50 } });
} catch (e) {
  if (e instanceof BudgetExceededError) console.warn('over budget', e.check.usage);
  else throw e;
}
```

- The limit is the store's (`readBudget`, editable in Studio), else your `fallback`. With no limit nothing is computed.
- `strictSuspendedCost` defaults to `true`: the live cost of runs not yet ended is added, so concurrent runs cannot pass the cap together. `false` reads only what endings counted (O(1), looser).
- A journal without `listRuns` cannot be priced: the budget is not enforced and one warning says so.
- `checkBudget` returns the verdict without throwing; `getOrgUsage` returns `{ runs, tokens, costUsd }`; `isBudgetExceeded(usage, limit)` is the plain comparison; `budgetsEnforceable(reader)` says whether the reader can list runs.
- `createBoundedUsageCache(maxEntries = 5000)` (`BoundedUsageCostCache`, `UsageCostCache`) is an optional cache of ended runs' costs for the full-scan path.
- `BudgetLimit` is `{ usdLimit?, tokenLimit? }`; `OrganizationUsage` is `{ runs, tokens, costUsd }`.

## Cost, pricing, traces and metrics

- `getRunCost(reader, runId, { pricing? })` returns `RunCost`: input, output, cached and cache-write tokens, model and tool call counts, `costUsd`, and `byModel`. It prices from the store's pricing document, else pass your own `pricing`. A model with no price counts as 0 USD (`usageAndCostFromModelValue(...).priced` says so).
- `toTraceSpans(reader, runId)` turns a run into OpenTelemetry `gen_ai`-shaped `TraceSpan[]`.
- Pricing: `DEFAULT_PRICING` is the built-in list prices per 1M tokens. `effectivePricingTable(journal)` is the stored document over the defaults. `priceFor(modelId, table)` finds an exact match, else the longest real prefix. `costOf(usage, pricing)` prices one usage record. `readPricing` reads the stored document (`PricingDoc`).
- Metrics are counters the store keeps as runs end: `readMetricsSummary(journal, { days })` (all time plus the last 14 UTC days by default, 1 to 90), `readCounter`, `listRunMetrics`, `metricsDayKey`, `metricsAgentDayKey`, `METRICS_ALL_KEY`, `METRICS_COUNTERS_PRE`; repair with `backfillMetrics` and `rebuildMetrics`; `recordRunScores` counts one run's scores. Types: `MetricsDayEntry`, `MetricsRunRow`. Studio is the main reader.

## Agent approval registry

Opt-in governance for code-defined agents (the server turns it on with `requireAgentApproval`). `recordAgent(journal, name, fingerprint)` records an agent on boot (first sight is `pending`; a config change after approval flips it to `changed`).
`approveAgent(journal, name, by, note?)` and `blockAgent(...)` decide; `isAgentServable` is true only for `approved`; `agentApprovalStatus`, `listAgentRegistry` read (`AgentRegistryRecord`, `AgentApprovalStatus`). `MemoryContextRecord` is the `:memctx` record type Studio reads for a run's memory provenance.
`fingerprintAgent` computes the fingerprint (C). `AGENT_REGISTRY_PRE` and `agentRegistryKey` name a 0.18 key and are kept only so the root entry keeps every name (C).

## What protections are on

`describeProtections(config, context?)` returns the rows a reader needs ("what is being watched, and where did the value come from"); `formatProtections` prints them. The CLI and the REST host use the same formatter, so the output is the same everywhere.
Types: `ProtectionRow`, `ProtectionMark` (`✓` on, `○` off, `─` dev-only), `ProtectionSource`, `ProtectionContext`.

## For door and package authors (B)

| Name | What it does | Who needs it |
|---|---|---|
| `serverIdentityOf`, `sealFieldsOf`, `SealFields`, `GNL_ORG_ID_KEY`, `GNL_RESOURCE_ID_KEY`, `GNL_STAFF_KEY`, `GNL_THREAD_ID_KEY` | Read the server-derived identity stamped into a request context, so a client cannot spoof it. The stamp itself (`sealRequestContext`) is internal: a door package calls it | Door authors |
| `readJsonObject`, `JsonObjectBody`, `callerMessagesProblem`, `CallerSystemMessageError` | Read a request body as a JSON object; refuse a caller `system` message | Door authors |
| `admitThreadRun`, `assignThreadOwner`, `copyThreadOwnership`, `recordThreadCreated` | The thread gate, and moving or recording a thread's owner | Door and memory authors |
| `decideRun`, `claimRunOwner`, `existingRun`, `inheritRunOwner`, `refuseRunIdThatCannotBeBorn`, `withBirth`, `RunBirth`, `RunLease`, `RawJournal`, `RunDecision`, `SUBJECT_VIEW` | Birth, ownership and access of a run | Queue, scheduler, A2A, MCP, workflow |
| `hearRunFailures`, `surfacedInterrupts`, `interruptsFromSteps`, `outcomeQuestionOf`, `hasRunProbe`, `limitBreachFromSteps`, `blockedFromSteps`, `decisionOf`, `ApprovalRecord` | Read how a finished step list ended and which questions it left | Doors, Studio |
| `agentStreamEvents`, `AgentStreamEvent`, `AgentStreamCodes`, `attachStreamFacts`, `clientFeedOf`, `reachesClient`, `StreamSurface`, `StreamSurfaceInput` | Turn a run's stream into a wire format | Door authors |
| `FollowedRun`, `RunEnding` (`followedRun` itself is internal, below) | Follow a detached run as a stream result | Door authors |
| `appendRunEvent`, `runEventKey` | Event log writes | Executor |
| `warnSameIdDifferentContent`, `warnSameIdDifferentContentIn`, `IdNamedBy`, `SameIdKind`, `SameIdWording`, `mcpCallKind`, `queueJobKind`, `MAX_WARNED_IDENTITIES` | The one-time "same id, different content" warning | Queue, MCP, A2A |
| `createPollLoop(fn, { pollMs, backoff, maxPollMs })`, `pollLoopsIdle`, `PollLoopOptions` | A poll loop that never dies (200 ms, doubling up to 32 times the interval) and that a drain waits for | Queue, scheduler, events |
| `takeReadyHeld`, `letGoReady`, `reclaimReady` | Hold and release work items on a liveness | Queue, scheduler |
| `run-id-grammar` (`composeRunId`, `isComposedRunId`, `isDerivedRunId`, `parseDerivedRunId`, `derivedRunIdBase`, `rerunRunId`, `runIdFamilyOf`, `runRecordKey`, `runRecordPrefix`, `RUN_ID_FAMILIES`, `RUN_RECORD_FAMILIES`, `RUN_KEYED_FAMILIES`, `DERIVED_RUN_ID_PREFIX`, `REPLAYED_SEGMENT_RE` and their types `DerivedRunIdParts`, `RunIdFamily`, `RunKeyedFamily`, `RunRecordFamily`, `ListedRunRecordFamily`) | The grammar of run ids and the key families under them | Store adapters, retention, Studio |
| `modelRecordFacts`, `usageAndCostFromModelValue`, `flattenUsage`, `finishReasonText`, `FlatUsage` | Read usage off model records (both record shapes, both AI SDK usage shapes) | CLI, OTel, optimizer |
| `encodeStepRecord`, `decodeStepRecord`, `serialize`, `deserialize` | Stored value forms | Workflow, memory |
| `readRunOutcome`, `isRunFailure`, `currentAttemptEpoch` | A run's recorded ending | Workflow, MCP, CLI |
| `isGnlCallId`, `mintCallId`, `providerIdOf`, `restoreProviderIds` | The GNL form of a provider's call id | Lab, experiment |
| `InvalidCursorError` | A cursor nobody wrote | Door authors |
| `withTimeout(p, ms, label)` | Reject with `StepTimeoutError` if a promise takes longer than `ms` | Door and workflow authors |
| `setChainToolShaper` | Shape tool schemas per fallback candidate | `@gnldev/tool-schema` |

`decideRunAccess`, `runOwnerOf`, `identityOf` and `runIdentity` are also used by every door.

## Internal exports: do not build on these

Exported because GNL's own packages use them, or tagged `@internal`. They may change in any release.

`admitRun`, `admitAgentRun`, `childIdentity`, `resolveCaller`, `runIdentity` (the composable example above is the one documented use), `sameCall`, `agentVisibleToOrg`, `fingerprintAgent`, `sealRequestContext`,
`readOwnBudget`, `writeBudget`, `readPricingRecord`, `writePricing`, `writePricingIfUnchanged`, `getRunCosts`, `importOptionalPeer`, `requireOptionalPeer`, `completeRunOnStore`, `failRunOnStore`,
`pageRunsFromArray`, `followedRun`, `refuseBadMaxRetries`, `toolDescriptionText`, `toolContextFor`, `decideDoorRunAccess`, `resolveApprovals`, `RUN_ID_NAMED_BY`,
`netKeys`, `AGENT_REGISTRY_PRE`, `agentRegistryKey`, `THREAD_RECORDS_KEY`, `threadOwnerKey`, `threadSeenKey` (0.18 keys nothing writes now), `PRICING_KEY`, `assertNoRunsInFlight`, `clearOrganizationBudget`, `recordIdemConflict` (door plumbing).

`@gnldev/durable/mock` exports only `echoModel`, `toolCallingModel` and `ToolCallingModelOptions`.
