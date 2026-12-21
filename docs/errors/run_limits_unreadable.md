# run_limits_unreadable

**HTTP 500**

## What happened

A run is continued (a takeover, a resume, an approval that arrived in another process) and its record says it was
born with limits, but the recorded limits cannot be read: the `limits` field of the run's record is not an object, or
a number limit in it is not a number. Nothing of the run was executed and nothing was written.

## Why

A limit that cannot be stated cannot be held. The alternative, continuing the run without limits, would let a run
that was bounded at its birth run unbounded exactly when its record is damaged. The status is 500 because the caller
did nothing wrong; the run's record needs repair.

## What to do

Read the run's record (`<runId>:input`, field `limits`) and repair it, or end the run. The limits are written with the
run's birth and are the truth for every later entry; the copy under `<runId>:cfg:limits` is not read when the record
has its own.
