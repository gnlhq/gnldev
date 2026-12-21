# duplicate_marker_contended

**HTTP 503 · `Retry-After: 1`**

## What happened

A side-effecting call was approved, and its question had named a twin: another call doing the same work
(identical arguments, or the same declared business identity in another channel). The approval stands for
that twin, so before the body runs the call takes the twin's duplicate marker (and its cross-channel id) over,
by compare-and-set from the value it read. The compare-and-set kept losing: the marker moved between every
read and every write, 16 times in a row. The call stopped **before its body**. Nothing ran, and its claim was
given back.

The error is `DuplicateMarkerContendedError`:

```
@gnldev/durable: the duplicate marker of '<tool>' kept changing under this call (16 re-reads) and could not be taken over — the call did not run
```

`detail` carries `{ toolName, record, rounds }`; `record` is `'duplicate marker'` or `'cross-channel id'`.
The run hands it to the model as the tool's error, like any tool error. If it reaches a door, the door answers
503 with `Retry-After` and the code `duplicate_marker_contended`, as for `liveness_unavailable`: the request is
correct, ask again.

## Why

Each move of the marker needs another writer: another approved call taking it over, or its holder renewing
it. So the re-reads are bounded, and reaching the bound means something keeps writing that marker. Running the
body anyway would run it without holding the marker, so a later identical call could run beside it unseen.
Stopping before the body is the safe direction: the effect did not happen.

Under normal load this is not reachable: it needs 16 other writers to move the same marker in the gap of each
re-read.

## What to do

1. Retry the same call (re-drive the run, or approve the call again). It is judged again against whoever holds
   the marker then: the twin it named, or a new one it is asked about.
2. If it happens again, look for what keeps writing the marker: many approved calls of the same tool with the
   same arguments at once, or a holder whose renewals never settle. `gnl pending` lists the calls in doubt.
