# run_compensated

**HTTP 409**

## What happened

The run this request names was compensated (`compensateRun`, or Studio's compensate): its side effects were undone, in
reverse order. Such a run never continues. A run that was still working when that happened is stopped at its next side
effect with this code, and a request that names it afterwards is answered with it too.

Before this code existed, a run stopped that way was told `run_busy`, which asks for the same request again, and a later
request got a `400` with no code.

## Why

The run's record says its side effects happened. Continuing it would build on effects that were taken back: a shipment
for a payment that was refunded.

## What to do

Nothing re-sent will clear it. If the work should happen after all, start it under a new `runId` or `workKey`.
