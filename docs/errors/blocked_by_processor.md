# blocked_by_processor

**HTTP 422 · `resumable: true`**

## What happened

A processor of the agent refused, on purpose, what the run read or wrote, and the run stopped without an
answer. The run is recorded `failed`. The model's text is returned to nobody and saved to no thread.

A processor says so with one of these, and the run's record keeps its name:

| Thrown | It means |
|---|---|
| `ProcessorTripwire` | The content is blocked. The built-in moderation, prompt-injection and token-limit processors throw it. |
| `ProcessorRetry`, on a door that gives no second try (`gnl.run`, `gnl.stream`, `streamDurable`, and every HTTP door) | The answer is not acceptable. |
| `RetryExhaustedByProcessorError`, from `runDurable` | The model tried again with the processor's feedback, and the last answer was refused too. |

Any other error a processor throws is a bug or an outage, not a refusal: it answers `run_failed` (500).

`error` is the processor's own sentence on REST, Studio, AG-UI and the client. It may quote what was refused, so do
not show it to the person as it is. The chat says a general sentence instead, unless your `onError` says otherwise,
and another agent over A2A gets the code and a sentence of gnl's.

## Why

Nothing broke, so a 5xx would be wrong: a client with retry logic would send the same request again and meet the same
refusal. The request is valid too, so it is not a 400. The client library reports `retryable: false`.

## What to do

**Show the person your own message** when you read this code. Sending the same content again does not help.

**If the processor was wrong**, repair it and send the same request with the **same `runId`** (or `workKey`). The
steps that finished are read from the record: the model is not asked again for an answer it has given, and the
processors run on it again. A decision a processor recorded with `ctx.step` stays as it was made; start a new run
to have it made again.

**To see what was refused**, open the run (`gnl run <runId>`, Studio, `GET /runs/:id`). The recorded steps keep the
model's own text.
