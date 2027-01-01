# Errors, states and reading the journal

`@gnldev/durable`: the error classes and their codes, the states a run or a job can be in, the functions that read a
journal, and the smaller parts (hashes, the event format, store upgrade). Where a part of the package is
documented elsewhere, this page says so and links it.

- [Running an agent](./durable-run.md) · [Governing it](./durable-govern.md) · [Stores](./durable-store.md)
- One page per wire code, with the cause and the way out: [docs/errors](../errors/README.md).

Who reads which part:

| You are | Read |
| --- | --- |
| An app developer catching errors from `run`, `runDurable`, `resumeRun` | [Errors](#errors) |
| Showing "did it finish?" in a screen or a report | [States](#states) |
| Listing or reading runs, writing a tool or a test against a journal | [Reading the journal](#reading-the-journal) |
| Writing a door (an HTTP route, a chat surface) or a store adapter | [For door and store authors](#for-door-and-store-authors) |
| Writing a package that has its own upgrade step | [Store upgrade](#store-upgrade) |

## Errors

### How an error gets its code

Every error the engine throws is a class with a `name`. A **wire code** is a short stable string (`run_busy`,
`run_input_mismatch`) that a door puts in the HTTP body, in the SSE `error` event and in the client library. Two
things to know:

- The code is found **by the class `name`**, not by `instanceof`, so it survives two copies of the package. Some
  classes also carry a `code` property (`RunNotFoundError`, `RunSweptError`, ...); the rest get their code from the
  maps `CALLER_CONFLICT_CODES` and `BLOCKED_ERROR_CODES` by name.
- The HTTP status is pinned per code in `WIRE_ERROR_STATUS`. A door answers with it; in code you read it yourself
  (see [`endAnswerOf`](#turning-an-error-into-an-answer)).

Three families matter when you decide what to do:

- **Caller conflicts**, HTTP 409, no `resumable`. The id, its content or who is asking is wrong. No retry clears it.
- **Blocked**, 409 (422 for `retry_limit_exceeded`). The run waits for something. The same `runId` goes on once the
  block clears, except `retry_limit_exceeded`.
- **Refused before any work**, 4xx, 5xx or 503. Nothing ran; the request or the deployment is the problem.

`resumable: true` in a response body means: send the same `runId` again and the run goes on from what it recorded.

### Every error class

"Retry?" answers one question: may the caller send the request again, unchanged, and expect another result?

| Class | Thrown when | `code` | HTTP | Retry? | What to do |
| --- | --- | --- | --- | --- | --- |
| `RunBusyError` | The same `runId` is being run by another call (run lock held, or a tool call in flight). The second call was not started. Workflow runs, `runDurable`/`streamDurable` with `lock` and a tool another executor is running meet it; agent runs through `createGnl` follow the running execution instead. | `run_busy` | 409, `Retry-After: 5`, `resumable` | Do not loop. Follow the run that is live. | [run_busy](../errors/run_busy.md) |
| `RunThreadMismatchError` | A `runId` that froze its input under one `threadId` arrived with another. | `run_thread_mismatch` | 409 | No | Use a new `runId` for the new thread. |
| `RunTargetMismatchError` | A `runId` started for one agent, workflow, network or batch item was sent to another target. | `run_target_mismatch` | 409 | No | Send it to the target in `detail.startedFor`, or use a new id. |
| `RunInputMismatchError` | `critical` profile (`strictInput`): the same `runId` with different content than the input frozen at the start. Hashes only in `detail`. | `run_input_mismatch` | 409 | No, unless you send the identical request | New content, new `runId`. |
| `RunActorMismatchError` | The run was started by one actor and re-entered by another (checked wherever both sides carry an actor). | `run_actor_mismatch`; a door answers it as `run_not_found` | 409 in code, 404 at a door | No | Re-enter as the actor that started it. |
| `RunOwnerMismatchError` | An engine-derived run (`run1_...`) was addressed by a subject other than the one it was born under. | `run_owner_mismatch`; a door answers it as `run_not_found` | 409 in code, 404 at a door | No | Check the agent's `workScope`. |
| `ThreadOwnerMismatchError` | A request named a subject and a thread that belong to different people. Silent when either side is unknown. | `thread_owner_mismatch` | 409 | No | Send the subject the thread belongs to. |
| `RunSweptError` | The run was deleted by a retention sweep and a repeat arrived. The tombstone refuses it. | `run_swept` | 409 | No | A new `runId` or `workKey`; check the outside system first. |
| `BatchPlanMismatchError` | `createBatch(...).run` got a `planToken` that does not match the items and policy. | `batch_plan_mismatch` | 409 | No | Approve a fresh preflight of the current list. |
| `AmbiguousApprovalKeyError` | An approval named a provider's tool-call id (`call_0`) that more than one open question carries. Nothing recorded. | `approval_key_ambiguous` | 409 | Yes, with the interrupt's own `toolCallId` | Answer by the GNL `toolCallId`. |
| `ApprovalNotPermittedError` | A yes to an `approve` question from someone who may not give it (the requester, or an answerer the `approvers` rule refused). A no is always accepted. | `approval_not_permitted` | 403 | Yes, answered by an authorised person | Answer as staff, or change the `approvers` rule. |
| `SideEffectRetryBlockedError` | Only `runDurable` continuing a run that had already failed, at a call that would ask the outcome question. The attempt ends; the run stays failed. | `side_effect_retry_blocked` | 409, `resumable` | See the page | [side_effect_retry_blocked](../errors/side_effect_retry_blocked.md) |
| `RetryLimitExceededError` | A tool's failed record reached `maxRetries`; it is permanently failed. | `retry_limit_exceeded` | 422, no `resumable` | No | Read the failure; fork the run after the fix. |
| `OutcomeUnknownError` | A side-effecting call's process died mid-body, its body threw, or it hit `maxRetries` without reporting. The run waits (`waiting-outcome`); it is not failed. A subclass of `RetryLimitExceededError`, read as its own code. | `outcome_unknown` | 409, `resumable` | Usually nothing; a person answers | `declareInDoubtDone` / `declareInDoubtNotDone`, or `recover()`, or `idempotent: true`. |
| `ToolDidNotRunError` | Thrown **by a tool's body** to say "I did not run". The model gets a plain failure and nobody is asked. Never on the wire. | none | none | Not applicable | Throw it only where you know nothing external happened. |
| `RunNotFoundError` | An operation that continues a run (cancel, unwind, score, `follow`) named one that does not exist. | `run_not_found` | 404 | No | Check the id and the organization. |
| `RunUnfinishedError` | The model's answer ended without saying it finished, or with `finishReason: 'error'` and no error. | `run_unfinished` | 502 | Yes, the same `runId` | Look at what sits between the model and the run. |
| `RunInsideItselfError` | A step of a workflow called its own run. | `run_inside_itself` | 500 | No | Nest a workflow with `asStep`, or give the inner run its own id. |
| `RunLimitsUnreadableError` | The limits recorded with a run cannot be read. Nothing ran. | `run_limits_unreadable` | 500 | No | An operator repairs the record. |
| `InvalidLimitsError` | A limit value that is not a limit (string, `NaN`, zero, a fraction of a count). | `invalid_limits` | 400 | After fixing the value | A finite number above 0; a whole number for counts. |
| `LimitsRecordContendedError` | A network run's record kept changing while a tighter limit was written (65 refusals). Nothing ran. | `limits_record_contended` | 503, `Retry-After: 1` | Yes | Retry the same request. |
| `DuplicateMarkerContendedError` | An approved call could not take its twin's duplicate marker over (16 re-reads). The call stopped before its body. | `duplicate_marker_contended` | 503, `Retry-After: 1` | Yes | Retry the call. |
| `MemoryNotSplittableError` | A deployment that serves organizations was given a `memory` object that cannot be split per organization. | `memory_not_splittable` | 500 | No | Use `memoryFactory`. |
| `UpgradeRequiredError` | Exported and carries its code, but 0.20.1 does not throw it. The wire code comes from the store's own errors when its database is not upgraded. | `upgrade_required` | 503, no `Retry-After` | After `gnl upgrade` | [upgrade_required](../errors/upgrade_required.md) |
| `ThreadRunsInFlightError` | A thread delete found runs on it still writing. Nothing deleted. `runIds` names them. | none; Studio answers `thread_runs_in_flight` | 409 in Studio | After they stop | Cancel them, or pass `allowInFlight: true`. |
| `AdoptionConflictError` | `adoptIntoOrg` would put a root entry on an id the organization already holds. Nothing moved. | `adoption_conflict` | 409 if a door carried it | After a decision | Resolve each id in `detail.keys`. |
| `AdoptionBlockedError` | `adoptIntoOrg` found work in progress at the root. Nothing moved. | `adoption_blocked` | 409 if a door carried it | After the work ends | Finish or cancel what `detail.reason` names. |
| `IdempotencyOwnerMismatchError` | A `cross-run` dedup record keyed by a business key was reached by a user it does not belong to. Neither its output nor a second run is given. | `idempotency_owner_mismatch` | not pinned | No | Check who calls, and whether the business key should include the user. |
| `DivergenceError` | `replay: 'strict'`, `idempotency: 'call'`: the args of a succeeded tool record differ from what the model produced on replay. `detail` holds `key`, `expected`, `actual`. | none | none | No | Find the non-determinism; see [durable-run](./durable-run.md). |
| `SuiteVersionMismatchError` | `assertSuiteConsistent` with `onMismatch: 'throw'` found an installed `@gnldev/*` package whose version differs from `@gnldev/durable`. The default is a warning. | none | none | No | Install matching versions. |
| `VectorDimensionError` (a `TypeError`) | A vector of another length than the store's, on write or query. Nothing of a write batch is kept. | `vector_dimension_mismatch` | not pinned | No | Use the store's length (`detail.expected`). |
| `VectorFilterError` (a `TypeError`) | A vector query or delete named a metadata filter value the stores cannot compare alike (an array, an object, a function). | `vector_filter_invalid` | not pinned | No | Filter on scalar values; `detail.key` names the key. |
| `VectorOwnerConflictError` | An upsert would replace a document of another owner, label or partition. `detail` names the id, never the owner. | `vector_owner_conflict` | not pinned | No | Use an id of your own. |
| `JournalFormatError` | A journal record is unreadable or cannot be converted to this version's format (including one written by a newer GNL). Replay stops by name. | none | none | No | Upgrade GNL, or repair the record. |
| `UpgradeFailedError` | `storage.upgrade()` stopped: a step threw, or a package left a debt no registered step answers. `report`, `step` and `cause` say what happened. | none | none | Yes, after the cause is fixed | Each step resumes; run `upgrade()` again. |

Codes that come from errors documented with the code that raises them (the run's stop at a limit, cancel and
compensate, a draining or cut-off process, the provider failing) are in [docs/errors](../errors/README.md); each
page names its class and gives the way out.

### Catching them in your own code

Match on `name` or `instanceof`, whichever your build allows. The detail object is typed per class.

```ts
import { RunBusyError, RunSweptError, RetryLimitExceededError } from '@gnldev/durable';

export async function drive(work: () => Promise<string>): Promise<string> {
  try {
    return await work();
  } catch (err) {
    if (err instanceof RunBusyError) return 'already running';
    if (err instanceof RunSweptError) return `too old: ${err.detail.runId}`;
    if (err instanceof RetryLimitExceededError) return `gave up after ${err.detail.attempts} attempts`;
    throw err;
  }
}
```

### Turning an error into an answer

A door does the same three steps for every error, and exports them so a route of your own can do the same.

| Function | What it does |
| --- | --- |
| `endAnswerOf(err, workKey?)` | THE mapping from an ending to an answer, a `RunEndAnswer`: `{ status, code, body, headers?, hidden, ownership, upstream?, hostText? }`. `undefined` when the error is about the request, not a run ending. `body.error` is masked by `maskSecrets`; `hostText: true` means the sentence is the host's or its database's, not GNL's. |
| `publicEndingOf(err)` | The same ending for a reader outside the deployment (another agent over A2A): only text GNL wrote. Any other error is `'internal error'`. |
| `endUserError(err)` | What a person using the app may be told: `{ code?, message }`, or `undefined`. Use `message` for a chat message, never `err.message`. |
| `requestRefusal(err)` | The answer for a request the engine refused before any work (reserved thread id, system message, bad cursor, invalid limits, draining, liveness, contended records, store upgrade, approval not permitted, memory not splittable). |
| `callerConflictAnswer(err, workKey?)` | The 409 family. Answers `run_owner_mismatch` and `run_actor_mismatch` as the 404 `run_not_found`, with no detail, so the answer is not an existence oracle. |
| `runNotFound()` | `{ status: 404, body: { error: 'run not found', code: 'run_not_found' } }`. |
| `withRunHandle(answer, runId, effectsRan)` | `effectsRan` is a function, `() => Promise<boolean>`, read only for a provider failure. For that failure, adds `runId`, `effectsRan` (its answer) and `retry: 'same-runId'` to the body. Any other answer is returned as it is. |

```ts
import { endAnswerOf, withRunHandle } from '@gnldev/durable';

export async function answerFor(err: unknown, runId: string): Promise<Response> {
  const answer = endAnswerOf(err);
  if (!answer) return Response.json({ error: 'bad request' }, { status: 400 });
  const done = await withRunHandle(answer, runId, async () => false);
  return Response.json(done.body, { status: done.status, headers: done.headers });
}
```

`run_busy` carries `Retry-After: 5`; a provider's 429 carries its own `Retry-After`. The `resumable: true` field is in
the body of limit, blocked (except `retry_limit_exceeded`), processor and `run_failed` answers.

### The maps a check can read

Each family is an object from the error (by name, or by situation) to its code. `scripts/check-error-pages.mjs`
reads them, and every code must have a page in `docs/errors`.

| Export | Holds |
| --- | --- |
| `CALLER_CONFLICT_CODES`, `callerConflictCode(err)`, type `CallerConflictCode` | The 409 family above, by error name. |
| `OWNERSHIP_CONFLICT_CODES` | The conflicts that mean "not yours": `run_owner_mismatch`, `run_actor_mismatch`, `thread_owner_mismatch`. |
| `BLOCKED_ERROR_CODES`, `blockedErrorCode(err)`, type `BlockedErrorCode` | Runs waiting on a decision, by error name: `run_busy`, `outcome_unknown`, `retry_limit_exceeded`, `side_effect_retry_blocked`, `step_retry_blocked`, `run_not_continued`. |
| `FINISHED_ERROR_CODES` | `run_canceled`, `run_compensated`: 409, nothing re-sent clears it. |
| `RUN_ERROR_CODES` | The run's own work failed: `run_failed`, `run_inside_itself`, `blocked_by_processor`. |
| `UPSTREAM_ERROR_CODES` | `upstream_rate_limited` (429), `upstream_unauthorized` (502), `upstream_unavailable` (502), `upstream_timeout` (504), `run_unfinished` (502). |
| `LIMIT_ERROR_CODES` | `run_limit_exceeded`, `tool_loop_detected`: 422, `resumable`. |
| `RESERVED_ID_ERROR_CODES` | `thread_id_reserved`: 400. |
| `REQUEST_ERROR_CODES` | `invalid_json`, `caller_system_message`, `invalid_cursor`, `memory_not_splittable`, `run_limits_unreadable`, `invalid_limits`, `run_ending_not_recorded`. |
| `ADOPTION_ERROR_CODES` | `adoption_conflict`, `adoption_blocked`. |
| `APPROVAL_ERROR_CODES` | `approval_not_permitted`: 403. |
| `DRAIN_ERROR_CODES` | 503 with `Retry-After: 1`: `draining`, `liveness_unavailable`, `duplicate_marker_contended`, `limits_record_contended`. |
| `UPGRADE_ERROR_CODES` | `upgrade_required`: 503. |
| `VISIBILITY_ERROR_CODES` | `run_not_found`: 404. |
| `WIRE_ERROR_STATUS`, type `WireErrorCode` | The HTTP status of each code above. |

### Secrets and provider failures

An error's message can quote a credential: a provider repeats the key it refused, a driver its connection string.
Everything that leaves the process goes through one mask.

| Function | What it does |
| --- | --- |
| `maskSecrets(text)` | Replaces bearer and basic credentials, keys of common prefixes (`sk-`, `ghp_`, `AIza...`, `AKIA...`), JWTs, private key blocks, the password of a URL, a key in a query, and a value after a label (`api_key:`, `password=`) with `[redacted]`. Masking twice changes nothing. A secret with no known form and no label passes. |
| `errorTextOf(err)` | `maskSecrets(String(err.message ?? err))`. |
| `upstreamFailure(err)` | Classifies a provider or network failure as an `UpstreamFailure`, `{ status: 429 \| 502 \| 504, code, retryAfter?, upstreamStatus?, upstreamUrl?, upstreamBody?, upstreamModel?, upstreamProvider? }`, or `undefined`. 429 stays 429; 401/403 become 502 (the key that failed is the operator's); 408 and 504 become 504; other statuses and a missing status become 502. |
| `safeUpstreamUrl(raw)` | Origin and path only; a query, userinfo and fragment are dropped. Not an http(s) URL: `undefined`. |
| `safeUpstreamBody(raw)` | One line, at most 240 characters, masked. |
| `upstreamWire(up)` | The extra body fields a door adds: the URL always, the body excerpt everywhere but `NODE_ENV=production`. |
| `upstreamRunHandle(runId, effectsRan)` | `{ runId, effectsRan, retry: 'same-runId' }`. |

### Teaching errors

`teachingError({ error, note, help })` builds the three-part message the engine's own refusals use: what happened, why
it matters, and a line to copy. Use it for a refusal of your own in a tool or a door. `runBusyMessage(what)` is the
`run_busy` sentence, kept in one place.

```ts
import { teachingError } from '@gnldev/durable';

const message = teachingError({
  error: 'invoice 42 was not sent',
  note: 'the mail provider is down; nothing was written',
  help: 'send it again after the provider is back: `sendInvoice(42)`',
});
```

## States

Every state the store gives a run, a workflow run, a queued job or a trigger maps to one of eight kinds. Ask the
table when you must say "did it finish?", instead of comparing with one state and treating every other as its
opposite. That is how a canceled run used to be shown as completed.

Import from `@gnldev/durable/states`. The module has no runtime import, so a browser bundle can carry it.

| Kind | Meaning |
| --- | --- |
| `pending` | It has not started, and starts on its own. |
| `running` | Something executes it now. |
| `waiting` | It stopped before its end and goes on only when answered or resumed. |
| `completed` | It did its work. |
| `failed` | It ended without doing its work. |
| `canceled` | It was stopped on purpose. |
| `replaced` | Something else stands for it now (a job moved to an owner). |
| `uncertain` | It is not known whether it did its work. Never count it as done, never start it again unasked. |

| Table | Type of the state | State to kind |
| --- | --- | --- |
| `RUN_STATE_KINDS` | `RunStatus` (`RunSummary.status`) | `running` to running, `completed`, `suspended` to waiting, `failed`, `canceled`, `pending`. |
| `WORKFLOW_STATE_KINDS` | `WorkflowState` | `forked` to pending (a copy that is not running), `suspended` and `paused` to waiting, `completed`, `failed`, `canceled`. |
| `JOB_STATE_KINDS` | `JobState` | `waiting` and `pending` to pending, `running`, `done` to completed, `failed`, `in-doubt` to uncertain (its last attempt never reported), `cancelled` to canceled, `moved` to replaced. |
| `TRIGGER_STATE_KINDS` | `TriggerState` | `pending`, `paused` to waiting (fires nothing until resumed), `done` to completed, `failed`, `canceled`, `removed` to canceled. |

A tool call's state (`ToolCallState`, the `status` of a `ToolJournalRecord`) has no table: what it means depends on the
question asked. Its values are `running`, `suspended`, `succeeded`, `failed`, `denied`, `skipped`, `reflected` and
`refused`.

`stateKindOf(table, state)` returns the kind, or `undefined` for a state the table does not hold, such as one a newer
store wrote. Treat `undefined` as "not known", never as completed. `StateKind` is the union of the eight kinds.

`waitingChildrenText(n)` words how many delegated runs still wait (`RunSummary.waitingChildren`), for example
`'2 delegated runs still wait'`, or `undefined` for none. Show it beside a run's ending, never instead of it: a run
that ended reads its ending while a run it delegated waits.

```ts
import { RUN_STATE_KINDS, stateKindOf, waitingChildrenText } from '@gnldev/durable/states';

export function describe(status: string, waitingChildren?: number): string {
  const kind = stateKindOf(RUN_STATE_KINDS, status);
  if (kind === undefined) return 'unknown state';
  const note = waitingChildrenText(waitingChildren);
  return note ? `${kind} (${note})` : kind;
}
```

## Reading the journal

A journal is where a run's steps and tool calls are kept. `Journal` (read and write) and the stores are documented in
[durable-store](./durable-store.md). This section is the read side: list runs, read one, work out its status.

`toJournal(storage)` gives a journal that also reads (`JournalReader`). Pass `storage.runs` or the result to an
operator function; `OperatorJournal` is the type those functions accept.

### `JournalReader`

| Method | Returns |
| --- | --- |
| `listRuns()` | Every run as a `RunSummary[]` (`runId`, `status`, `modelSteps`, `toolCalls`, and when known `threadId`, `agent`, `resourceId`, `workKey`, `parentRunId`). |
| `readRun(runId)` | The run's entries in the order they were first written (an overwrite keeps its place). `seq` is the position. |
| `listRunsPaged?(q)` | A page and a filter: `limit`, `cursor`, `status`, `statuses`, `agent`, `resourceId`, `workKey` (exact), `topLevel`, `threadId`, `runIdPrefix`, `order`. Filters apply before the page is cut. Returns `{ items, nextCursor? }`. |
| `listRunsChangedSince?(cursor?, { limit, since, runIdPrefix })` | The change feed: runs ordered by last change, with `updatedAt`. A run that is deleted is not seen. Re-read a window behind your position; the writer's clock can commit late. |
| `countRunsByStatus?()` | `{ completed: 3, failed: 1, ... }`, counted by the store. |
| `countRuns?({ runIdPrefix })` | How many runs, counted by the store, never listed. |
| `readRunStats?(runId)` | `{ entries, bytes }` without reading the run. |

The methods marked `?` are optional: a custom reader leaves them out and callers fall back to `listRuns()`.

```ts
import { toJournal, listRunsArray } from '@gnldev/durable';

const reader = toJournal(storage);
const runs = await listRunsArray(reader);
const failed = runs.filter((r) => r.status === 'failed');
for (const r of failed) {
  const entries = await reader.readRun(r.runId);
  console.log(r.runId, r.agent, entries.length);
}
```

`listRunsArray(view)` reads **every** run as an array, walking `nextCursor`. A `storage.runs` handle returns a page
from `listRuns`, not an array; a single page is capped, so treating `page.items` as "all runs" undercounts (a budget
that never trips). `asReaderJournal(journal)` wraps a journal of either shape so it has an array `listRuns()` and a
real `listRunsPaged()`; a journal that already has `listRunsPaged` is returned as it is.

### Status and summary

| Function | What it does |
| --- | --- |
| `summarizeRun(runId, entries, outcome?)` | A `RunSummary` from a run's entries: counts of model steps and tool calls, and the status. `outcome` is the recorded outcome (not an entry), if you have it. |
| `deriveRunStatus(suspended, outcome?)` | THE status rule: `canceled`, then `failed`, then `completed` (by recorded outcome), then `suspended` (a tool record waits), then `running`; no outcome reads `completed`. |
| `isRunRecorded(journal, runId)` | Whether the run exists as a record, with steps or without: it has a frozen input or an outcome. `readRun` alone answers an empty list for a run that died before its first step. |
| `nestedAgentRunId(parentRunId, toolCallId, prefix?)` | The `runId` of a sub-agent (`'agent'`) or workflow tool (`'wf'`) run, derived from its parent. Pure. |

A run that ended reads its ending even when something it delegated still waits. A failed run started again records
`running` first, so it reads `suspended` when it waits again.

### `InMemoryJournal`

A journal and reader in memory, for tests and development. Keep the same instance across two calls to simulate a
crash and a restart. It keeps nothing after the process ends.

```ts
import { InMemoryJournal, listRunsArray } from '@gnldev/durable';

const journal = new InMemoryJournal();
console.log((await listRunsArray(journal)).length);
```

### Thread ids

`assertThreadId(threadId, what?)` throws when an id has a `:`-separated segment named `model` or `tool`. Such an id
reads as a run record in the key schema and would rename its own keyspace. Colons elsewhere in an id are fine.
Call it on an id that comes from a caller before you use it as a thread or key segment.

### The durable log

A small append-only log on the store that queue and events are built on. Use it for your own audit or outbox lines
when you already hold the journal.

| Function | What it does |
| --- | --- |
| `appendLog(journal, ns, payload, id?)` | Appends `payload` under `ns`. First write wins: the same `id` sent again is not written twice. Without an `id` it makes one. Returns the id. |
| `listLog(journal, ns, { limit? })` | Items oldest first (`LogItem`: `id`, `key`, `payload`, `at`). With `limit`, only the newest N, still oldest first. |
| `countLog(journal, ns)` | How many records, without reading them. |
| `consumeOnce(journal, marker)` | Places the marker `<ns>:<id>` atomically. Only the first call ever gets `true`. |

`ns` must be non-empty, must not be the audit trail (`__audit__`) and must not be a namespace whose records live in
a table of their own; those throw `TypeError`. `marker` is cut at its first `:` into namespace and id.

```ts
import { appendLog, consumeOnce, listLog } from '@gnldev/durable';

await appendLog(journal, 'invoice-mail', { invoiceId: 'inv-42' }, 'inv-42');
if (await consumeOnce(journal, 'invoice-mail:inv-42:sent')) {
  // first time only: send the mail
}
const lines = await listLog<{ invoiceId: string }>(journal, 'invoice-mail', { limit: 20 });
console.log(lines.map((l) => l.payload.invoiceId));
```

## For door and store authors

You need these only when you write a route, a chat surface, a store adapter or another package on top of the
engine. An app that calls `createGnl` does not.

### Run identity

A run's id comes from a `workKey` (the name you give the work) in a scope. These functions are the spelling and the
derivation. They are pure; nothing reads a journal.

| Export | What it is |
| --- | --- |
| `workDigest(agentName, scopeKind, scopeValue, workKey)` | 32 hex characters: `sha256(stableStringify([WORKKEY_DST, agentName, scopeKind, scopeValue, workKey]))`. A tuple, not a concatenation, so `("a","b:c")` and `("a:b","c")` differ. Throws for an empty name or a `workKey` over 2048 characters. |
| `derivedRunId(agentName, scopeKind, scopeValue, workKey)` | `run1_<digest>`: the id a derived run gets. Execution number 1 has no suffix. |
| `executionRunId(base, n)` | `run1_<digest>#<n>`, `n >= 2`: the deliberate second run of the same work. `base` must be a derived id with no suffix. |
| `forkRunId(base, n)` | `run1_<digest>#fork-<n>`, `n >= 1`: the "re-run from here" sibling. |
| `workKeyHash(workKey)` | 16 hex of sha256. What is kept in tombstones, logs and telemetry after the run is gone. A pseudonym, not an anonymisation: a low-entropy key can be found by dictionary. |
| `WorkScope`, `WorkScopeKind` | `{ kind: 'resource' \| 'org', value }`. `'resource'` scopes the job to the user; `'org'` to the organization, or to the deployment. |
| `DEPLOYMENT_SCOPE` | `'~deployment'`: the value for `workScope: 'org'` on an installation with no organizations. No real resource or organization id can equal it. |
| `WORKKEY_DST` | `'gnl.run.v1'`: the domain tag hashed into every digest. Changing it changes every derived id. |
| `stableStringify(value)` | Deterministic JSON, independent of key order; typed values (`Date`, `Map`, `Set`, `RegExp`, `URL`, `BigInt`) get a tagged form. Throws `TypeError` for a circular value. |

```ts
import { derivedRunId, executionRunId, forkRunId, DEPLOYMENT_SCOPE } from '@gnldev/durable';

const id = derivedRunId('billing', 'resource', 'user-7', 'invoice-4471');
const again = executionRunId(id, 2);
const fork = forkRunId(id, 1);
const nightly = derivedRunId('reconcile', 'org', DEPLOYMENT_SCOPE, '2027-01-01');
console.log(id, again, fork, nightly);
```

### The journal key schema

The bundled stores keep runs in tables. The key schema below is what a key-based journal and the conformance kit still
read. You meet it when you write a journal of your own.

| Export | What it does |
| --- | --- |
| `runKeys` | Builders for a run's keys: `input`, `model`, `tool`, `toolByArgs` (no `:` in the tool name), and the like. Use them instead of template strings. |
| `runIdOfKey(key, value?)` | The run a key belongs to. A `:model:` or `:tool:` key answers by shape; an `:input` key only when its value carries the `_v` stamp. |
| `runRecordOf(key, value)` | What a record is to a run: `{ runId, role: 'model' \| 'tool' \| 'input' }`, or an `outcome`. `null` for any other key. THE attribution rule the listings follow. |
| `outcomeStatusOf(key, value)` | The outcome status (`running`, `failed`, `canceled`, `completed`) if this write is the run's outcome record, else `null`. |
| `RunRecord` | The type `runRecordOf` returns. |
| `ToolJournalRecord` | A tool call's record, one shape per `status` (see [States](#states)). |
| `RunChange` | A `RunSummary` plus `updatedAt`, as the change feed hands it out. |
| `DurableCtx` | What `withDurableModel(model, ctx)` and `durableTools(tools, ctx)` take (`journal`, `runId`, and the run's options). Built by `runDurable`; a host that composes wrappers fills it by hand. |

### Store guarantees

The engine builds exactly-once on five guarantees of a store: an atomic claim, a compare-and-set, an atomic batch,
exact counters and the store's own clock.

| Export | What it does |
| --- | --- |
| `JOURNAL_GUARANTEES`, `JournalGuarantee` | The list of those guarantees. |
| `missingGuarantees(store)` | The guarantees `store` lacks. A bundled store or a view made from one: `[]`. Anything else has no store port, so every guarantee is missing. |
| `assertJournalGuarantees(store, where)` | Throws a `TypeError` that names each missing guarantee and where it was needed. Pass a bundled store, or run your own through `storageConformance` from `@gnldev/durable/testing`. |

### The event format

A detached run keeps its stream in an event log in GNL's own small vocabulary, versioned, not in the AI SDK's part
objects, so the log outlives the SDK release that produced it. `encodePart` writes it and `decodeEvent` rebuilds a
stream part for a door's encoder (REST SSE, AG-UI, `useChat`).

| Export | What it does |
| --- | --- |
| `RUN_EVENT_VERSION` | `1`: the schema version every event carries. |
| `encodePart(part)` | `{ kind, data }` for a stream part, or `undefined` for one the log does not keep (`abort`, `raw`, unknown). |
| `decodeEvent(kind, data)` | The stream part for an event, or `undefined` for an executor event (`status`, `step-retry`, `tool-attempt`). |
| `ErrorData`, `errorData(err)` | An error as an event keeps it: `message`, `name`, `code`, `detail`, and for a provider failure its status, `Retry-After`, credential-free URL, a short masked body and a bounded stack (12 lines, 2500 characters). Never headers or a full body. Message and stack are masked. |
| `errorOf(data)` | An `ErrorData` back as an `Error`: an instance of the engine's class of the same name when there is one, so `instanceof` keeps working. |
| `recordedFailure(outcome)` | A run's recorded failure as the error its caller got. Use it when a door only reads the run and must answer as `endAnswerOf` would. |

### Errors for doors

| Export | What it does |
| --- | --- |
| `FOREIGN_PARTY_DETAIL_FIELDS` | `['owner', 'ownerActor']`: the `detail` fields that name a party the caller is not. |
| `publicConflictDetail(detail)` | `detail` with those fields removed. Safe to return over HTTP. The caller's own input (the id, the subject, the hashes) stays, so a refusal stays actionable. |
| `runNotFound()` | See [above](#turning-an-error-into-an-answer). |

### Journal format

Every versioned record (`input`, `model:N`, `tool:callId`) is stamped `_v` on write and upgraded on read, so a run left
suspended across an AI SDK change still replays. An unstamped object is version 1. A record with `_v` above the
current version means a newer GNL wrote it: `JournalFormatError`. Lock, `proc:` and counter records are never
stamped.

| Export | What it does |
| --- | --- |
| `JOURNAL_FORMAT_VERSION` | `2` in 0.20.1. Version 1 is AI SDK v5 shapes; 2 is the v7 shapes (`usage` with nested input and output tokens, `finishReason: { unified, raw }`). |
| `stampFormat(value)` | A copy with `_v` added. Does not mutate the object it is given. |
| `upgradeFormat(value, key?)` | The record brought to the current shape with `_v` removed. Primitives and arrays are returned as they are. |
| `registerFormatUpgrade(from, up)` | Registers a pure function that turns version `from` into `from + 1`. Returns a function that undoes the registration. |
| `isVersionedKey(key)` | Whether a key is of a versioned kind. |
| `JournalFormatError` | See [the table](#every-error-class). |

## Store upgrade

`storage.upgrade()` and `gnl upgrade` bring a database an earlier version wrote up to this one, step by step. Each
step is resumable. The steps and the command are described in the package README
([Upgrading a store](https://github.com/gnlhq/gnldev/blob/main/packages/durable/README.md#upgrading-a-store-gnl-upgrade)).
These exports let a package add a step of its own, or read the list.

| Export | What it does |
| --- | --- |
| `UPGRADE_STEPS`, `FORMAT_STEPS`, type `UpgradeStepName` | The names of the store's own steps, in the order they run. Until they have run, a database holding an earlier version's tables is refused. Both constants are the same list. |
| `registerUpgradeSteps(storage, factories)` | Adds a package's steps so `storage.upgrade()`, `gnl upgrade` and `gnl doctor` see the same list. Returns `storage`. Call it once, where the store is built. A door package hands the step of the store's own list (`queueUpgrade`, `schedulerUpgrade`); any other step is named `<package>/<step>`. Everything wrong with a step (an unknown name, a name taken, a missing `plan()`, a `requires` that is not a step) is refused here, and nothing is registered. |
| `isPackageStep(name)` | Whether a name is `<package>/<step>` rather than one of the store's own. |
| `markUpgradeDue(target, step, due)` | A package's note that this store holds data its step has not moved. `due` is `UpgradeDue`: `by`, `register` (the line that registers the step, shown verbatim), and optional `dataVersion`, `packageVersion`. First write wins. |
| `clearUpgradeDue(target, step)` | The step's last act: the note moves from blocked to done. No note, nothing written. |
| `UpgradeDueTarget` | The store a `Storage` or a journal on it belongs to. |
| `UpgradeFailedError` | See [the table](#every-error-class). |

```ts
import { registerUpgradeSteps, markUpgradeDue, clearUpgradeDue, UpgradeFailedError } from '@gnldev/durable';
import { queueUpgrade } from '@gnldev/queue';

registerUpgradeSteps(storage, [queueUpgrade]);

// In a package that finds data in an earlier shape:
await markUpgradeDue(storage, 'myPackage/rows', {
  by: '@acme/my-package',
  register: 'registerUpgradeSteps(storage, [myPackageUpgrade])',
  dataVersion: 1,
  packageVersion: 2,
});
// ...and as the last act of the step: await clearUpgradeDue(storage, 'myPackage/rows');

try {
  await storage.upgrade?.();
} catch (err) {
  if (err instanceof UpgradeFailedError) console.error(err.step, err.report);
  else throw err;
}
```

## Internal exports: do not build on these

Exported because GNL's own packages use them. They can change in any release.

| Name | Why it is not for you |
| --- | --- |
| `executionGrant` | Marked `@internal`. Queue, events and scheduler build a grant for each unit of work they run; a host sets the package's own limit (for example the queue's `maxHoldMs`). |
| `argsHash`, `contentFingerprint` | Marked `@internal`. The hash of a tool's arguments and the fingerprint of a stored value, used for dedup and the "same id, different content" warning. `argsHash` takes an out-parameter `form` that is not an options bag. |
| `claim` | `putIfAbsent` under another name, from 0.18's conformance kit. |
