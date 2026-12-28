# run_limit_exceeded

**HTTP 422 · `resumable: true`**

## What happened

The run met one of its ceilings and stopped before it had an answer. The run is recorded `failed`;
every step that had finished is in its record.

`detail.kind` says which ceiling, `detail.limit` its value and `detail.value` what the run had used:

| `detail.kind` | The ceiling | Where it is set |
|---|---|---|
| `maxTokens`, `maxCostUsd`, `maxToolCalls` | tokens, money, tool calls | `limits` |
| `maxSteps` | model steps | an agent's `maxSteps` (default 12), `createAgentTool({ maxSteps })` (default 8), `runDurable({ maxSteps })` (default 12) |

`maxSteps` is met only when it cut the work: at the last allowed step the model still asked for tools.
A run whose last allowed step is its answer completes. A `stopWhen` you pass to `runDurable` or
`streamDurable` is your own stop, not a ceiling: that run completes with `finishReason: 'tool-calls'`.

## Why

A limit is the answer to a specific failure: an agent that loops, or reasons its way into a much
larger job than the caller had in mind, spends real money doing it and produces nothing anyone asked
for. The ceiling exists so that the spend is bounded by a number the deployment chose, not by
whenever the model happens to stop.

**422, not 429.** A 429 tells every SDK in the world to retry after a wait, and this is not a
transient condition — the same request under the same limits meets the same ceiling. The body carries
`code` and `detail` instead, so a client can act on the reason.

**`resumable: true`, and this is the part worth reading.** Unlike the caller-conflict family, the run
is intact and continuable. Raise the limit and re-drive the **same runId**: the journal replays every
completed step and execution picks up where it stopped. You are not paying for the first half twice.

**Who can raise it.** A ceiling is recorded with the run, and a request may only tighten it: `gnl.run`,
REST and the other doors meet the same ceiling again, with no new model call. So does raising an
agent's `maxSteps` in the code: that changes the runs begun from then on. The host raises it for a run
that exists, by naming the new value to the engine.

## What to do

**Look at what it spent before deciding it was wrong.**

```bash
gnl run <runId>          # the timeline, and where it stopped
```

**If the ceiling was too low for legitimate work**, raise it for this run and continue it:

```ts
await resumeRun(runId, { journal, model, tools, caller: STAFF, maxSteps: 40 });             // detail.kind 'maxSteps'
await resumeRun(runId, { journal, model, tools, caller: STAFF, limits: { maxTokens: 200_000 } }); // the others
```

`limits` replaces the run's whole set of limits: name the ones it should keep. From a terminal, raise the agent's
`maxSteps` (or `limits`) in `gnl.config.ts` and run `gnl resume <runId> --agent <name>`.

**If the ceiling was right and the agent is looping**, raising it buys a longer loop at a higher
price. Read the timeline for the same tool being called with the same arguments — that pattern has
its own error (`tool_loop_detected`) when the framework can see it, and this one is what you get when
it cannot. Fix the prompt or the tool description instead.

**If this is happening across many runs**, the deployment's defaults are the thing to change, not
each request: set the agent's `maxSteps`, and `limits` once when constructing the API rather than per call.
