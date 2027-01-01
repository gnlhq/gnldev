# @gnldev/workflow

> Part of [GNL](https://github.com/gnlhq/gnldev), a full agent framework for TypeScript — works with the rest of it, or on its own.

**Durable deterministic workflows** — every step's result is journaled, so a crash → resume picks up where it left off instead of re-running the finished steps ([at-most-once for side effects](../durable/README.md#what-never-charged-twice-actually-means)). Control flow: `then` / `parallel` / `branch` / `foreach` / `loop`. Suspendable: `runResumable` + `sleep` / `waitFor` (evented + scheduled).

## When to use it

Use a workflow when one piece of work is **several steps** and a crash, a deploy or a wait in the middle must not
make you start over or repeat what already happened: charge, then ship, then email; fetch, enrich, wait for a human
approval, publish. Each step's result is stored; run the same `runId` again and the finished steps come back from the
store and the run goes on from the first one that did not finish. A step may also **wait** (for a time, an event, or a
person's answer) and the run sleeps in the store until it is continued.

**Where it goes.** A workflow is plain code you call: `wf.run(input, { runId, journal })` from a request handler, a queue
job, a scheduler trigger or a script. With `createGnl({ workflows: { name: wf } })` it is registered by name: `gnl.runWorkflow(name, input, { runId })`
runs it (with the run's owner, input check and cancel), an agent can be given it as a `workflow_<name>` tool (`agents: { a: { workflows: ['name'] } }`),
and [@gnldev/scheduler](../scheduler/README.md) fires it on a calendar.

## When you do not need it

| You need | Use instead |
|---|---|
| One side effect, run once, possibly later or on another process | a [queue](../queue/README.md) job with `ctx.run`, or a `durableTool` |
| The same thing on a calendar | [@gnldev/scheduler](../scheduler/README.md) starts a workflow on a cron, interval or one-shot time |
| To tell other parts of the app that something happened | [@gnldev/events](../events/README.md) |
| An agent conversation that should outlive its request | `createGnl`'s own runs (`gnl.run`), see [A run outlives its caller](../durable/README.md#a-run-outlives-its-caller-creategnl) |
| Only a short in-memory sequence that is cheap to repeat | an ordinary `async` function: a workflow stores every step |

A workflow does not run anything by itself: it is continued by whoever calls it again with the same `runId` (you, a queue job, the scheduler's trigger, or
[`createWorkflowWaker`](../scheduler/README.md) for a run sleeping on `sleep`).

> Install: `pnpm add @gnldev/workflow` — or use it from a [repo clone](https://github.com/gnlhq/gnldev): `pnpm install && pnpm -r build`.

```bash
npm i @gnldev/workflow   # journal: @gnldev/durable
```

```ts
import { workflow, step } from '@gnldev/workflow';
import { SqliteStorage } from '@gnldev/durable/sqlite';

const fetchUser = step('fetchUser', async (id: number) => ({ id, name: 'Ada' }));
const greet = step('greet', async (u: { name: string }) => `Hello ${u.name}`);

const wf = workflow<number>().then(fetchUser).then(greet);

const out = await wf.run(1, { runId: 'w1', journal: new SqliteStorage('runs.db').runs });
// Crash → run again with the same runId → completed steps come back from the store, continuing where it left off.
// `journal` is any object that carries the store's link: the store, `storage.runs`, `toJournal(storage)`, or a view
// made from them. A hand-made `{ get, put }` or a copy of one is refused at run time (`StorePortMissingError`).
```

## API

### Building a workflow

- `workflow<I>()` → an empty builder; every method returns a new builder, so chain them. The output of one step is the input of the next.
  - `.then(step)` — add a step.
  - `.map(fn, id?)` — transform the previous output with a function (its result is stored like a step's).
  - `.parallel(steps, id?)` — run the steps at once, all with the same input; the output is `{ [stepId]: output }`.
  - `.branch(cond, ifStep, elseStep, id?)` — `cond(input)` picks one step.
  - `.foreach(items, run, id?)` — `items` is an array or `(input) => array`; `run(item, index, ctx)` runs once per item, each stored separately; the output is the array of results.
  - `.loop(run, cond, { id?, maxIters? })`, `.dowhile(run, cond, opts?)`, `.dountil(run, cond, opts?)` — `run(input, round, ctx)` runs at least once, then repeats **while `cond(output, round)` is true** (`loop` and `dowhile` are the same);
    `dountil` repeats **until** `cond` is true. Each round is stored separately.
  - `.build()` — the list of steps (for `forkWorkflowRun`).
- `loop` / `dowhile` / `dountil` run at most `maxIters` rounds (default 100). If the rounds run out and the condition never ended the loop, the step throws `LoopExhaustedError` and the next step does not run; ending it on the last allowed round is success. Raise `maxIters` and run the same `runId` again: finished rounds are not repeated. A `maxIters` of 0, below 0 or NaN runs no round and throws the same way. A loop meant to run exactly N rounds ends itself in the condition (`(_, i) => i < N - 1`). Inside `retry` each attempt replays the finished rounds and throws again.
- `step(id, async (input, ctx) => out, opts?)` — every step stored; a completed step is replayed, not re-run, whatever it returned (`undefined` included). `opts` is `{ sideEffect?, recover?, claimTtlMs? }`, see [Side-effect steps](#side-effect-steps-the-crash-window-closed). `ctx` (`StepCtx`) has `runId`, `identity` (who the run acts for: pass it on to a tool or a child agent), `journal`, `signal`, `idempotencyKey`, `scheduledFor`, and `resumeData(waitId)`.
- a step id is unique within one workflow: `.then(inc).then(inc)` throws at build time. Reuse the body under a second id: `.then(step('inc-2', inc.run))`. The two arms of a `branch` and a nested workflow (`asStep`) may reuse an id
- `asStep(id, wf)` — use a workflow as a **nested** step of another; its inner steps are stored under the prefix `<id>:`, so ids cannot collide. An inner wait suspends the outer run.
- `retry(step, { attempts, backoffMs?, fallback? })` — wraps a step: `attempts` (at least 1) tries each time the run is started, `backoffMs` a number or `(attempt) => ms` between tries, and a `fallback` step that runs once every try failed (its output is stored; without one `RetryExhaustedError` carries the last error in `cause`). A wait, a step held by another attempt, or one whose effect is unknown spends no attempt and never leads to the fallback.
- Waiting steps, each a `Step` you put in the chain:
  - `sleep(id, untilMs | Date)` — waits until an absolute time (`Date.now() + ms` for a delay). The time is checked here: `NaN` or a string throws.
  - `waitFor(id, check)` — `check(input, ctx)` returns the value to go on with, or `null`/`undefined` to keep waiting. Nothing calls it for you: the run is checked again when something runs it again.
  - `waitForResume(id, { validate?, reason? })` — waits for a payload delivered as `runResumable(input, ctx, { resume: { [id]: payload } })`; that payload is the step's output. `validate` (for example a schema's `.parse`) narrows it; a validation error fails the run without consuming the payload, so you can resume again with a corrected one.
  - `suspendWorkflow(waitId, reason?)` — throws `WorkflowSuspended` from inside your own step body to wait on something else; the step is run again on resume.

### Running it

- `wf.run(input, { runId, journal, identity?, signal? })` — returns the output. `journal` is any object that carries the store's link (the store, `storage.runs`, `toJournal(storage)`, or a view made from them). A step that waits suspends the run as below, and `run()` throws the wait (`WorkflowSuspended`); the run has not failed. A canceled run throws `RunCanceledError`.
- `wf.runResumable(input, ctx, { maxSteps?, resume?, signal?, workflowName? })` — for suspending steps (`sleep` / `waitFor` / `waitForResume`): answers `{ status: 'completed', output }`, `{ status: 'suspended', stepId, waitId, reason, waits? }`, `{ status: 'paused', stepId, partial }` (`maxSteps` reached: `stepId` is the step that runs next) or `{ status: 'canceled', stepId, reason }`. Call it again with the same `runId` to resume; `resume: { [waitId]: payload }` delivers answers first.
  `workflowName` is kept with the run's status so lists can show it.
  Anything that runs it again (a request, a job, a trigger) continues the run; for a run sleeping on `sleep`, [`createWorkflowWaker`](../scheduler/README.md) in `@gnldev/scheduler` does it when the time has come.

### Run status, cancel, fork

- Status: `getWorkflowRunStatus(journal, runId)` and `listWorkflowRuns(journal, { status })` read `suspended`, `paused`, `completed`, `failed`, `canceled` or `forked`. `paused` is a run that `runResumable({ maxSteps })` stopped, with the step that runs next; calling it again goes on. Its run row reads `suspended`, since nothing executes it, and no waker resumes it. `failed` is written with the run's ending when a step's error ends it, whether or not the run had suspended before; its `error` and `failedSteps` say what failed; a scheduler's waker does not run a failed run again (wrap a step that may fail for a moment in `retry`). Running the same `runId` again is a new attempt. A run that is executing has no status here; its run row reads `running`. A `WorkflowRunStatus` also has `stepId`, `waitId`, `reason`, `waits`, `workflowName`, `forkedFrom`, `updatedAt` and `suspendSeq`.
- Cancel: `cancelWorkflowRun(journal, runId, { reason })` (or any cancel of the run) is checked by both doors before every step that has not run, nested ones, parallel legs and a retry's next attempt included. The step that would run next does not run, and the status becomes `canceled`. It is never overwritten to `completed`, not even when the cancel lands during the last step. `runResumable` returns `{ status: 'canceled', stepId, reason }`. That is the answer of a call the cancel met while it ran: a run that is ALREADY canceled is not run, and calling it again throws `RunCanceledError` (`code: 'run_canceled'`, HTTP 409) from both doors, with nothing written; `retry` spends no attempt on it and runs no fallback. `run()` throws `RunCanceledError` (`code: 'run_canceled'`, `runId`, `reason`). A canceled run stays canceled: calling either door again with its `runId` runs no step. A run that ended and that nobody runs — completed, or failed with nothing left open under it — is never rewritten by a cancel: `cancelWorkflowRun` returns `false` and writes nothing (running a failed run again with its `runId` is a new attempt, `running` again, and a cancel then lands), and a completed run called again returns its recorded result even if a general cancel was written after it ended. A FAILED run that left something open (a run it delegated that waits or works, a step in doubt) can be given up: the cancel ends it `canceled` with its error kept and goes down to what it left, and it never runs again. A nested workflow (`asStep`) leaves the cancel to its enclosing run's boundaries. A run that does not exist is refused with `RunNotFoundError`.
- `forkWorkflowRun(journal, wf, srcRunId, fromStepId, dstRunId)` — copies the stored outputs of every step **before** `fromStepId` into a new run `dstRunId` (owned by the source's owner); run the workflow under the new id and that prefix replays while everything from `fromStepId` on runs for real. It is the way to continue work after a cancel, which is final. The original input is not stored, so pass it again. Retry counters and side-effect claims are not copied: a forked step gets a full retry budget and a fresh claim, so **forking at a step that is in doubt can fire its effect a second time**. Check the other system first. The destination must be new: a run that already has records is refused.
- `releaseWorkflowRun(journal, runId)` — see "One call executes a run at a time" below.
- `readWorkflowStepOutput(journal, runId, stepKey)`, `resolveWorkflowStep(...)`, `failedStepsOf(error)` — see below.

## How it works
Each step's output is recorded on the store, in the run's step row keyed `wf:<keyPrefix><stepId>` → the step doesn't rerun on replay. An output of `undefined` is stored as `{ __gnlStepRecord: 'void' }`, and an output that itself has a `__gnlStepRecord` key is stored wrapped, so every output replays as exactly what the step returned. Reading a step's output yourself? `readWorkflowStepOutput(journal, runId, 'wf:<stepId>')` gives `{ output }` for a step that completed (`output` is `undefined` for a void step) and `undefined` for a step with no recorded output (`isVoidStepRecord(v)` still recognises the void record in a raw value). Two step uses that would share one stored key — the same id twice, a top-level `pay:check` next to `asStep('pay')` with an inner `check`, a step named like a retry's `<id>:attempts`, or one of the engine's own records (ids that start with `_` or contain `:_`, such as `_resume:<waitId>`) — are refused where the workflow is built, and the error names the rename that separates them. `parallel` sub-steps are journaled individually; `branch`/`loop` preserve deterministic replay.

## Side-effect steps (the crash window, closed)

Plain steps journal their output AFTER running — a crash between an external effect (an HTTP POST, a
charge) and the journal write leaves no record, and the resume re-fires the effect. Declare the
effect and the engine writes a **write-ahead claim** before executing:

```ts
step('charge', async (input, ctx) => {
  // ctx.idempotencyKey === `${runId}:wf:charge` — carry it to the provider (an Idempotency-Key header)
  // and the store's dedup extends downstream, to the provider itself.
  return chargeCard(input, { idempotencyKey: ctx.idempotencyKey });
}, {
  sideEffect: true,
  recover: async (input, { idempotencyKey }) => {         // the crash-window answer: ask the provider
    const found = await lookupCharge(idempotencyKey);
    return found ? { done: true, output: found } : { done: false };
  },
  claimTtlMs: 60_000,   // after a process died: how long until `recover` is asked
});
```

An unmarked step may run more than once: after a crash inside it, and at every new start of a failed run it had not finished. Mark
every step that sends, charges or writes somewhere else.

What happens to a marked step:

| | |
|---|---|
| its output is recorded | replayed, never run again |
| it never started | it runs |
| another attempt runs it now | `StepRetryBlockedError` (`in-flight`): nothing is written, the run has not failed; it clears by itself |
| it threw `StepDidNotRunError` | an ordinary failure: it says its effect did not happen, so `retry` and a fallback may go on |
| it threw, or its process died, and there is a `recover` | `recover` is asked at once: `{ done: true, output }` is the step's output, `{ done: false }` an ordinary failure (after a crash: the step runs) |
| the same with no `recover`, or `recover` threw | nobody knows. **The run waits for your answer** (below) |

"It threw" is any error out of the body, also one it got from something it called: another run that was busy, waits or failed (its
`StepDidNotRunError` too), an agent whose tool call is in doubt. The step may have done its work before that call, so it is not run again
unasked. Only `suspendWorkflow` in the body, or a wait of a step nested in it, says "run me again".

The claim is renewed every third of `claimTtlMs` while the body runs, so a body may last longer than it. `claimTtlMs` is how long the
engine waits, after a process died, before it asks what happened; keep it longer than your process can be stopped.

**The answer.** The run reads `suspended`; its status names the question: `waitId` `outcome:<stepKey>`, `reason: { kind: 'outcome', stepId,
stepKey, idempotencyKey, message }`, where `message` is the step's own error (`recoverError` beside it when `recover` failed). No attempt of
a `retry` is spent and no fallback runs. Check the other system, then:

<!-- doccheck: skip -->
```ts
await resolveWorkflowStep(journal, { runId, stepKey }, { kind: 'landed', output });   // it happened: the next step reads `output` (null for none)
await resolveWorkflowStep(journal, { runId, stepKey }, { kind: 'never-fired' });      // it did not: the step runs again, its attempts too
await wf.runResumable(input, { runId, journal });                                      // go on
```

It answers `true` when it wrote, and `false`, writing nothing, when the step is not in doubt: it finished, or its body may still run. When
another step of the run failed, the run reads `failed` and the question stays open; the answer is kept for the next start.

Say it from the step when you know: write `throw new StepDidNotRunError('connection refused')` in the body itself, before anything was
sent. Only an error made in that very run of the body counts. One made once for the module, rebuilt from its name, or made by a callback
of a shared pool or queue does not: the step is then in doubt, and you are asked. To pass such a refusal on, catch it and throw a new one:
`throw new StepDidNotRunError('nothing sent', { cause })`. A tool's `ToolDidNotRunError` does not count for the step around it, nor does the
`StepDidNotRunError` of another run the step called.

`parallel` and `branch` carry the declaration through; `foreach`/`loop` bodies are bare functions with no durability surface: put the
effect in a `step(..., { sideEffect: true })` inside a nested workflow (`asStep`) if an iteration needs the claim.

## When a run has failed

- **`parallel` gives one verdict, when its last step has stopped.** No step is cut off because another failed or waits; its result is
  kept. Then, whatever order they ended in: canceled; else `failed` when one failed (the first in written order is thrown,
  `failedStepsOf(error)` and the status's `failedSteps` list all); else `suspended` on every wait (`waits`); else it goes on. Until then the
  run reads `running`, and a step that failed is logged at once.
- **Give outside calls inside parallel steps a time limit.** A step that never returns holds the whole run, also after a cancel: a body at
  work is not interrupted, and the run ends only when its last step has stopped. For example
  `fetch(url, { signal: AbortSignal.timeout(30_000) })`.
- **A run resumed from a wait still reads `suspended`** in its workflow status while it works, until it ends or waits again.
- **One call executes a run at a time.** A second one, in this process or another, is refused with `RunBusyError` (`run_busy`), nothing run
  and nothing written. An answer it brought (`resume`) is kept (`error.answersKept`), and the call at work goes on with it. A run whose
  process died is let in as soon as the store knows that process is gone. A store that cannot know it (a custom one with no liveness, or
  liveness turned off) never lets another call in by itself, however old the run: when you know that nobody works on it, call
  `releaseWorkflowRun(journal, runId)`, then the run. A call whose run was taken over meanwhile ends with `RunBusyError`, nothing written; it
  starts no further step, attempt or fallback.
- **A step cannot call its own run.** The call is refused with `RunInsideItselfError` (`run_inside_itself`): nest a workflow with `asStep`, or
  give the inner run its own `runId`.
- **Attempts count per start.** `retry(step, { attempts: 3 })` tries three times each time the run is started. Starting a FAILED run again
  gives its unfinished steps their attempts back, whoever starts it: a person, the scheduler, a queue. So a scheduled workflow tries at most
  `attempts` x the trigger's `maxAttempts` times (3 x 5 = 15). A crash, a wait or a pause gives nothing back. A fallback that has begun stays
  the way. Without `retry`, a step is tried once per start.
- **A failure stops nothing below it; a cancel does.** A cancel is read before every step that has not run, nested ones, parallel legs, loop
  rounds and a retry's next attempt included. A body at work is not interrupted.

### Who asks, and where

A step in doubt (it threw or was cut off, with no output and no verdict) is listed until somebody answers, whatever its run
reads: `gnl pending` ("workflow steps in doubt"), Studio's approvals inbox and the workflow's page, and `pendingWork(journal)`
or `stepsInDoubt(journal, { runId })` in code. Look the effect up by the idempotency key it shows, then say one of two things:

- **It happened**, with what the step returned: the next step reads it, so an answer without an output is refused (`null` when
  it returned nothing). `gnl pending --happened <key> --output '{"id":"ch_1"}'` without a terminal.
- **It did not happen**: the next start of the run runs the step again. `gnl pending --not-done <key> --yes` without a terminal.

Both are `resolveWorkflowStep`. In a failed run the answer is recorded and the run stays failed: start it again with the same
`runId`. Retention keeps such a run, and `purgeRun` refuses it, until the answer is there. `recover()` on the step is the way
never to be asked.

## Exports

### Errors and helpers you handle

| Export | What it is |
|---|---|
| `WorkflowSuspended` | thrown by `run()` (and by `suspendWorkflow`) when a step waits; `waitId`, `reason`, `waits` |
| `RunCanceledError` | `run()` on a canceled run; `code: 'run_canceled'`, `runId`, `reason` |
| `RunNotFoundError` | `cancelWorkflowRun` on a run that does not exist; `code: 'run_not_found'` |
| `RetryExhaustedError` | every `retry` attempt failed and there is no fallback; `stepId`, `attempts`, `cause` |
| `LoopExhaustedError` | a loop used up `maxIters`; `stepId`, `maxIters` |
| `StepRetryBlockedError` | a side-effect step is held by another live attempt; `detail: { key, runId, stepId, stepKey, state, ageMs?, claimTtlMs? }` |
| `StepDidNotRunError` | throw it from a `sideEffect` step that knows nothing happened |
| `failedStepsOf(error)` | every step that failed (`{ stepId, stepKey, name?, message }`), off the error a workflow call threw |
| types `Step`, `StepCtx`, `StepDurability`, `WorkflowResult`, `WorkflowWait`, `RetryPolicy`, `WorkflowRunStatus`, `StepVerdict`, `FailedStep`, `WorkflowRunIdentity`, `WorkflowEntryCtx`, `JournalLike` | the shapes above; `WorkflowEntryCtx` is `run`'s second argument (`StepCtx` with `identity` optional) |

### For a store adapter, UI or another package

| Export | What it does | Who needs it |
|---|---|---|
| `isVoidStepRecord(value)` | true for the stored record of a step that completed with `undefined` | an inspector or UI that reads step records |
| `isEngineRecordKey(rest)` | is this key (the part after `<runId>:wf:`) an engine record rather than a step's output | a tool that lists a run's keys (Studio, a fork) |
| `stepOwnerOf(rest, stepIds)` | the top-level step a stored key belongs to | the same |
| `forkedStepKeys(rests, stepIds, kept)` | the keys a fork copies | an author of another fork door |

### Internal exports — do not build on these

- `Workflow#endNested` and the `inputCompared` field of `WorkflowEntryCtx` (both tagged `@internal`): the handshake with `@gnldev/durable`'s `runWorkflow`.
- Types `WorkflowRunLease`, `WorkflowKnownBefore`: what a journal that keeps owners hands back at a run's entry, matched structurally by `@gnldev/durable`.

## License

Apache-2.0 — see [LICENSE](./LICENSE).
