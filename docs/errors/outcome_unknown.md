# outcome_unknown

**HTTP 409 · `resumable: true`**

## What happened

Whether a tool call's effect happened is not known. The run is waiting (`waiting-outcome`), not failed.
It happens in three ways.

**The process running a side-effecting call died inside the tool's body.** Maybe before the effect,
maybe after it: the journal reads the same in both cases, so gnl cannot tell them apart. The tool has no
`recover()` that answered and is not `idempotent: true`, so a person is asked. An approval given before
the call ran does not answer this: it said the call may run, not what it did. Sending the same approvals
again changes nothing.

**The tool's body threw,** any thrown value, including a tool-level time limit (`timeouts.toolMs`). gnl cannot
tell "threw before the effect" from "threw after it". The same ladder as for a died process decides. Only
`ToolDidNotRunError` skips the question (see below). A tool with no side effect is unchanged: its error goes to
the model and it may be retried.

**A call reached its `maxRetries` limit,** and its last attempts started the tool's body without ever
reporting a result. The tool can still report what happened: it has a `recover()` hook, or it is
`idempotent: true`.

## The process died or the body threw: what to do

`gnl pending` lists the call in its "in doubt" group. Check the external system, then answer there:

- **It happened** (`declareInDoubtDone`): recorded as the call's result, with your name. The run continues
  from it and the tool is not run again.
- **It did not happen — run it again** (`declareInDoubtNotDone`): answer this only if you know, after checking the
  outside system. The run runs the call again, as a new attempt; if it did happen, it is done a second time. If you
  do not know, do not answer: the call stays listed and the work is not lost. The answer is about that one attempt:
  if the new attempt dies or throws too, you are asked again. When it can be wrong, and how often it was measured:
  [Guarantees and limits](../../packages/durable/README.md#guarantees-and-limits).
- **Cancel the run** if it must not continue.

To have this answered without a person:

- give the tool a `recover()` hook. It asks the external system, with the call's idempotency key. A
  `recover()` that throws or returns an unreadable shape is no answer, and the next rung decides. After a
  throw, "did not happen" is a plain failure handed to the model. If a continuation of a run that has not ended
  (a resume, a job's retry) meets the same call again while its own model step is still the open one, it is a new
  attempt within `maxRetries`, and `recover()` is asked again first. Once a later model step is recorded (the model
  went on from the error), the failure is history and is answered with the same error;
- or mark the tool `idempotent: true` if running it twice is harmless. A throw is then attempted again inside
  its step, at once, with the same idempotency key, up to `maxRetries` attempts (`recover()`, if any, asked before
  each one), and only the last failure reaches the model — a body whose time limit ran out while it may still be
  running is not attempted again beside itself;
- or, when the body knows nothing external was done, write `throw new ToolDidNotRunError(...)` (from
  `@gnldev/durable`) in the body itself; one made elsewhere, as a module constant, does not count.
  The model gets the error and nobody is asked. Met again by a continuation while its own model step is still
  open, the call is a new attempt within `maxRetries` (`recover()`, if any, is asked first); once a later step is
  recorded, the same error answers it. Input that fails the tool's schema is also a plain failure.

An approval does not answer this question, and no gate question (guard, taint, repeat) is asked over the call
before it is answered.

The rest of this page is about the `maxRetries` case.

## Why

An attempt is handed over when its process is judged gone. A process cut off from the store, for
example by a network partition that ended its database sessions, is judged gone too. But it may not
have stopped. It can still be inside the tool's body, and it can land the effect seconds later.

Calling the call "failed" at that moment would be a claim that nothing happened, and the attempt can
still prove it wrong. Measured on Postgres with three partitions in a row: such runs ended `failed`
20 times in 20, and the effect then landed once.

So the framework does not start the tool again (the limit holds), and it does not declare a failure.
It waits for the call's result.

## What happens next — on its own

The run continues from the call's recorded result as soon as one exists. That result can come from:

- **the late attempt itself:** when its body finishes, it records its result. It does this even though
  the call was handed on, as long as no live attempt holds the call;
- **`recover()`:** the executor asks it again, backing off from `outcomeAskMs` (2 s by default),
  12 times at most;
- **an operator** (see below).

The model then sees what really happened, and the run ends truthfully.

## What to do

Usually nothing. `gnl pending` lists the call in its "in doubt" group while it waits:

```bash
gnl pending                     # the call, its key, how many attempts started
```

If the external system shows the effect happened, declare it done there. The run continues from your
declaration, and your name is recorded with it. If it did not happen and must not, cancel the run.

A late result that arrives after the call was settled is not dropped. It is kept beside the call as
evidence (`<runId>:proc:late-<toolCallId>`) and logged.
