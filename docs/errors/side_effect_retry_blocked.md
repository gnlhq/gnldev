# side_effect_retry_blocked

**HTTP 409 · `resumable: true`**

## What happened

gnl no longer parks a run on this error for a tool call. The code is kept so that readers of older records,
logs and clients still know it. One case still throws it: `runDurable` (and `resumeRun`, `gnl resume`, a job's
`ctx.run`) continuing a run that had already **failed**, when a call of it would ask the outcome question. The
attempt ends with this error, the run stays failed and nothing runs; the REST executor parks the run on
`outcome_unknown` instead.

Two cases used to land here. Both are now `outcome_unknown`:

- a side-effecting call whose process **died mid-execution**, leaving a stale `running` claim (the crash
  window, where the effect may or may not have fired);
- a side-effecting call whose body **threw**, which the framework used to retry on its own.

See [`outcome_unknown`](./outcome_unknown.md). The run waits for the outcome question. It is not failed.

## Why it went away

An approval answers "may this call run?", not "did it already run?". Approving a call whose outcome is
unknown could run an effect twice, so the old advice ("approve the call and re-send the run") was the wrong
answer. Sending `approvals: { "<toolCallId>": true }` does not answer the outcome question.

## What to do

If you see this code in an old record, treat it as the same situation as
[`outcome_unknown`](./outcome_unknown.md) and follow that page.
