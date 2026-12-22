# limits_record_contended

**HTTP 503 · `Retry-After: 1`**

## What happened

A call re-entered a network run (`runNetwork`) with limits that are stricter than the ones the run's record holds,
and the record could not be updated: its record changed under the write 65 times in a row. Your request was **not
run**. Nothing ran in the network, and the record keeps the limits it had before.

In code the same refusal is a thrown `LimitsRecordContendedError` (`code: 'limits_record_contended'`).

## Why

The tightening is written compare-and-set: it lands only if the record is still the one it was computed from, and it
is retried from a fresh read when another writer got in first. That is how two processes re-entering the same run at
once keep the stricter of both limits. A record that is rewritten by others this often is a transient storm; the
engine gives up instead of looping without end, and it does not continue the run on limits it could not record,
because what the run is held to must be what its record says.

## What to do

**Retry the same request.** A client that already retries on 503 needs no change. The limits you sent are not lost
by waiting: the next attempt reads the record again and tightens it.

**If you see it often**, look for something that rewrites the run's `<runId>:input` record continuously: many
processes re-entering one network run at the same moment, or a store whose compare-and-set is slow enough to lose
every race.
