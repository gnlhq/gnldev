# step_retry_blocked

**HTTP 409 · `resumable: true`**

## What happened

A workflow step declared `sideEffect: true` is held by another live attempt (`detail.state` is `in-flight`): its write-ahead
claim is younger than its life. Another worker may be running it right now, or one whose process died a moment ago. Nothing
ran and nothing was written, and the run has not failed.

## Why

This is [`side_effect_retry_blocked`](./side_effect_retry_blocked.md) for workflows: running the step beside its other attempt
would do its work twice.

A step *without* `sideEffect: true` never reaches this. It has no claim, and may run more than once.

## What to do

Wait, and call the run again. The claim expires at `detail.claimTtlMs`; `detail.ageMs` says how far along it is. An attempt that is
still at work renews its claim, so a claim that expires belonged to one that is gone. The scheduler and a queue wait by
themselves and spend no attempt.

**When the claim has expired, or the step threw,** nobody can say whether its effect happened. That is not this error: the
step's `recover()` is asked, and with none the run is `suspended` with `reason.kind` `outcome` until you answer:

```ts
await resolveWorkflowStep(journal, { runId, stepKey: reason.stepKey }, { kind: 'landed', output: <the real output> })
await resolveWorkflowStep(journal, { runId, stepKey: reason.stepKey }, { kind: 'never-fired' })
```

Give the step a `recover()` and it answers itself the next time. See
[Side-effect steps](../../packages/workflow/README.md#side-effect-steps-the-crash-window-closed).
