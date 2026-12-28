# @gnldev/workflow

> Part of [GNL](https://github.com/gnlhq/gnldev), a full agent framework for TypeScript — works with the rest of it, or on its own.

**Durable deterministic workflows** — every step's result is journaled, so a crash → resume picks up where it left off instead of re-running the finished steps ([at-most-once for side effects](../durable/README.md#what-never-charged-twice-actually-means)). Control flow: `then` / `parallel` / `branch` / `foreach` / `loop`. Suspendable: `runResumable` + `sleep` / `waitFor` (evented + scheduled).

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
- `workflow<I>()` → builder: `.then(step)` · `.parallel([a, b])` · `.branch(pred, ifStep, elseStep)` · `.foreach(...)` · `.loop(...)` · `.dowhile(...)` · `.dountil(...)`
- `loop` / `dowhile` / `dountil` run at most `maxIters` rounds (default 100). If the rounds run out and the condition never ended the loop, the step throws `LoopExhaustedError` and the next step does not run; ending it on the last allowed round is success. Raise `maxIters` and run the same `runId` again: finished rounds are not repeated. A `maxIters` of 0, below 0 or NaN runs no round and throws the same way A loop meant to run exactly N rounds ends itself in the condition (`(_, i) => i < N - 1`). Inside `retry` each attempt replays the finished rounds and throws again.
- `step(id, async (input, ctx) => out)` — every step journaled; a completed step is replayed, not re-run, whatever it returned (`undefined` included)
- a step id is unique within one workflow: `.then(inc).then(inc)` throws at build time. Reuse the body under a second id: `.then(step('inc-2', inc.run))`. The two arms of a `branch` and a nested workflow (`asStep`) may reuse an id
- `wf.run(input, { runId, journal })` — returns the output. A step that waits suspends the run as below, and `run()` throws the wait (`WorkflowSuspended`); the run has not failed
- `wf.runResumable(input, ctx)` — for suspending steps (`sleep` / `waitFor` / `waitForResume`): answers `{ status: 'suspended', waitId, reason, waits? }`, resumes on event/time/answer.
- Status: `getWorkflowRunStatus(journal, runId)` and `listWorkflowRuns(journal, { status })` read `suspended`, `paused`, `completed`, `failed`, `canceled` or `forked`. `paused` is a run that `runResumable({ maxSteps })` stopped, with the step that runs next; calling it again goes on. Its run row reads `suspended`, since nothing executes it, and no waker resumes it. `failed` is written with the run's ending when a step's error ends it, whether or not the run had suspended before; its `error` and `failedSteps` say what failed; a scheduler's waker does not run a failed run again (wrap a step that may fail for a moment in `retry`). Running the same `runId` again is a new attempt. A run that is executing has no status here; its run row reads `running`.
- Cancel: `cancelWorkflowRun(journal, runId, { reason })` (or any cancel of the run) is checked by both doors before every step that has not run, nested ones, parallel legs and a retry's next attempt included. The step that would run next does not run, and the status becomes `canceled`. It is never overwritten to `completed`, not even when the cancel lands during the last step. `runResumable` returns `{ status: 'canceled', stepId, reason }`. That is the answer of a call the cancel met while it ran: a run that is ALREADY canceled is not run, and calling it again throws `RunCanceledError` (`code: 'run_canceled'`, HTTP 409) from both doors, with nothing written; `retry` spends no attempt on it and runs no fallback. `run()` throws `RunCanceledError` (`code: 'run_canceled'`, `runId`, `reason`). A canceled run stays canceled: calling either door again with its `runId` runs no step. A run that ended and that nobody runs — completed, or failed with nothing left open under it — is never rewritten by a cancel: `cancelWorkflowRun` returns `false` and writes nothing (running a failed run again with its `runId` is a new attempt, `running` again, and a cancel then lands), and a completed run called again returns its recorded result even if a general cancel was written after it ended. A FAILED run that left something open (a run it delegated that waits or works, a step in doubt) can be given up: the cancel ends it `canceled` with its error kept and goes down to what it left, and it never runs again. A nested workflow (`asStep`) leaves the cancel to its enclosing run's boundaries.

## How it works
Each step's output is recorded on the store, in the run's step row keyed `wf:<keyPrefix><stepId>` → the step doesn't rerun on replay. An output of `undefined` is stored as `{ __gnlStepRecord: 'void' }`, and an output that itself has a `__gnlStepRecord` key is stored wrapped, so every output replays as exactly what the step returned. Reading a step's output yourself? `readWorkflowStepOutput(journal, runId, 'wf:<stepId>')` gives `{ output }` for a step that completed (`output` is `undefined` for a void step) and `undefined` for a step with no recorded output (`isVoidStepRecord(v)` still recognises the void record in a raw value). Two step uses that would share one journal key — the same id twice, a top-level `pay:check` next to `asStep('pay')` with an inner `check`, a step named like a retry's `<id>:attempts`, or one of the engine's own keys (`_suspend`, `_canceled`, `_input`, `_resume:*`) — are refused where the workflow is built, and the error names the rename that separates them. `parallel` sub-steps are journaled individually; `branch`/`loop` preserve deterministic replay.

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

## License

Apache-2.0 — see [LICENSE](./LICENSE).
