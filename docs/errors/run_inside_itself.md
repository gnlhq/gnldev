# run_inside_itself

**HTTP 500**

## What happened

A step of a workflow called the run it belongs to: `gnl.runWorkflow(name, input, { runId })`, `run` or `runResumable` with the
step's own `runId`. The inner call was refused before anything was read or written, and the step failed with
`RunInsideItselfError`.

## Why

A run's steps are recorded under its id. The inner call would go over the same steps: those that are finished are read from
the record, but the step that makes the call is not finished, and neither are the steps beside it in a `parallel`. They would run
a second time, and the outer step would wait for a call that waits for it.

## What to do

- **To run other steps inside a step**, nest a workflow: `asStep('payment', paymentWorkflow)`. It is part of the same run, its
  steps have keys of their own, and it is not refused.
- **To start other work**, give it its own id, for example `` `${ctx.runId}:report` ``.
- **To answer a wait of the same run**, do it from outside the run: a step cannot resume the run it is in.

A timer or a poller a step leaves behind is a caller like any other: while the run is at work it is told `run_busy`.

In a `sideEffect` step the refusal is an error like any other after the body started, so the run asks whether the step's effect
happened. Fix the workflow, answer, and start the run again.
