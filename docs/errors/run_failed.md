# run_failed

**HTTP 500**

## What happened

The run was accepted and started, and its own work failed: a workflow step threw, a processor broke, or
something behind them (a database, a queue) did. The run is recorded `failed`, and `error` carries the message of what
was thrown, with anything shaped like a credential (a key, a bearer token, the password of a connection string, a value
after `password=` or `api_key:`) replaced by `[redacted]`. A secret with no known form and no label is not recognised:
do not put one in an error. An error that has a code of its own is answered with that code instead: a provider's failure
(`upstream_*`), a processor that refused the content on purpose (`blocked_by_processor`), a limit, a cancel, a call whose outcome is unknown.

A request that is refused before a run starts is not this: it answers 4xx.

## Why

The request was fine, so a 4xx would be wrong twice. A client with retry logic reads 400 as "never send this again",
and an operator reading the logs looks for a bad request that does not exist.

## What to do

Read the error: it is your code's, and the run's record (`GET /runs/:id`, Studio) shows the step it stopped at.

Sending the same request again **with the same `runId`** (or `workKey`) is safe, so a client may retry on 5xx. The
run continues: finished model steps and tool calls are read from the record, not done twice, and a side effect
whose outcome is unknown is never run again without an answer. A retry that names no run starts new work.
