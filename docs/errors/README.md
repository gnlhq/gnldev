# Error codes

Every error code this framework puts on the wire has a page here, named by its code. A check keeps
that true in both directions: a code with no page fails `pnpm check:errors`, and a page whose code no
longer exists fails it too.

**What "every" is checked against, precisely.** Sixteen exported maps, and nothing else. The HTTP status of each code is held
in a `*_STATUS` map (`WIRE_ERROR_STATUS` for all the `@gnldev/durable` ones):

| Map | Package | What it holds |
| --- | --- | --- |
| `CALLER_CONFLICT_CODES` | `@gnldev/durable` | 409s about the id, its content, or who is asking |
| `BLOCKED_ERROR_CODES` | `@gnldev/durable` | runs waiting on a decision |
| `FINISHED_ERROR_CODES` | `@gnldev/durable` | a run that was canceled or compensated |
| `RUN_ERROR_CODES` | `@gnldev/durable` | the run's own work failed, or a processor refused |
| `UPSTREAM_ERROR_CODES` | `@gnldev/durable` | the model provider failed (plus `run_unfinished`) |
| `LIMIT_ERROR_CODES` | `@gnldev/durable` | a run stopped at a `limits` ceiling or a tool loop |
| `RESERVED_ID_ERROR_CODES` | `@gnldev/durable` | an id the caller's scope may not name |
| `REQUEST_ERROR_CODES` | `@gnldev/durable` | a request or a stored record the engine refused before any work |
| `ADOPTION_ERROR_CODES` | `@gnldev/durable` | an operator's `adoptIntoOrg` refused |
| `DRAIN_ERROR_CODES` | `@gnldev/durable` | a process that cannot take the request now; ask again (503, `Retry-After`) |
| `UPGRADE_ERROR_CODES` | `@gnldev/durable` | a store whose upgrade step has not run |
| `APPROVAL_ERROR_CODES` | `@gnldev/durable` | a yes from someone who may not give it |
| `VISIBILITY_ERROR_CODES` | `@gnldev/durable` | a run the caller may not reach — absent or someone else's, one answer |
| `EDGE_ERROR_CODES` | `@gnldev/server` | refusals the HTTP layer writes itself |
| `AUTH_ERROR_CODES` | `@gnldev/auth` | the decision record and the two no-identity refusals |
| `STUDIO_ERROR_CODES` | `@gnldev/studio` | the operator console's own refusals |

Every one is an enumerable value, so the check reads them and keeps no list of its own. It used to keep
one — three edge codes typed into the script by hand, under a comment admitting that a fourth added
tomorrow would be caught by nothing. That was measured before it was replaced, and it had already
happened: the edge was printing **nine** codes, and the upstream family existed only as a TypeScript
union, which disappears at compile time and so was invisible to a check that reads built modules. Ten
codes were on the wire with no page. Since then the check also binds the **status**: each codes map
has a `*_STATUS` sibling (`WIRE_ERROR_STATUS`, `EDGE_ERROR_STATUS`, `AUTH_ERROR_STATUS`, `STUDIO_ERROR_STATUS`), and every
page's `**HTTP nnn` line and every status column below must equal it — measured need, not caution: one
code taught 409 on two doc surfaces here while its route answered 429, and CI stayed green. The maps
are what make that impossible rather than unlikely, and
`wire-codes-are-enumerable.test.ts` (in `@gnldev/server`) is what stops a route from opting out of
them: it reads the source of every package on the agent wire and fails on a `code:` literal that no
map holds.

The code is the stable part — the same string in the HTTP body, the SSE `error` frame and the client
library. The sentence beside it is written for the moment of failure; these pages are for the ten
minutes afterwards.

## A run you cannot reach — 404

Absent and someone else's answer the same, so the answer cannot tell a stranger which ids are real.

| Code | Status | In one line |
| --- | --- | --- |
| [`run_not_found`](./run_not_found.md) | 404 | No such run for this caller — it does not exist, or it is not yours. |

## Caller conflicts — 409, no `resumable`

Something about the request needs fixing: the id, its content, or who is asking. No retry clears
them.

| Code | In one line |
| --- | --- |
| [`run_thread_mismatch`](./run_thread_mismatch.md) | This runId already belongs to a different conversation. |
| [`thread_owner_mismatch`](./thread_owner_mismatch.md) | The subject and the thread belong to different people. |
| [`run_input_mismatch`](./run_input_mismatch.md) | Same runId, different content (`critical` profile). |
| [`run_actor_mismatch`](./run_actor_mismatch.md) | Same runId, different actor (checked wherever both sides carry one). A door answers it as `run_not_found`. |
| [`run_owner_mismatch`](./run_owner_mismatch.md) | A run addressed by a different subject. A door answers it as `run_not_found`. |
| [`run_swept`](./run_swept.md) | Retention deleted this run; a late retry would repeat its effects. |
| [`run_target_mismatch`](./run_target_mismatch.md) | This runId was started for another agent, workflow, network or batch. |
| [`batch_plan_mismatch`](./batch_plan_mismatch.md) | The `planToken` given does not match the batch's items and policy. |
| [`approval_key_ambiguous`](./approval_key_ambiguous.md) | An approval named a provider's tool-call id that more than one open question carries. |

## Blocked — the run is waiting on you

The same runId succeeds once the block clears.

| Code | Status | In one line |
| --- | --- | --- |
| [`run_busy`](./run_busy.md) | 409 | Already running under this id — the duplicate was declined. |
| [`side_effect_retry_blocked`](./side_effect_retry_blocked.md) | 409 | A crashed or throwing side-effecting call is `outcome_unknown` now; this code is left for older records, and for `runDurable` continuing an already failed run. |
| [`step_retry_blocked`](./step_retry_blocked.md) | 409 | The workflow form of the above. |
| [`retry_limit_exceeded`](./retry_limit_exceeded.md) | 422 | A tool hit `maxRetries` and is permanently failed. |
| [`outcome_unknown`](./outcome_unknown.md) | 409 | A side-effecting call's process died mid-body, its body threw, or it hit `maxRetries` without reporting; the run waits for what happened. |
| [`run_not_continued`](./run_not_continued.md) | 409 | Its process died and the one that took it over could not continue it; it waits for an operator. |

## Finished — the run is over

Nothing re-sent clears it.

| Code | Status | In one line |
| --- | --- | --- |
| [`run_canceled`](./run_canceled.md) | 409 | The run was canceled; a canceled run never resumes. |
| [`run_compensated`](./run_compensated.md) | 409 | The run's side effects were undone; it never resumes. |

## The model provider failed

Not your request and not the framework's refusal — the upstream said no, or said nothing. The status
is chosen for what the caller should DO, never copied from the provider: only a rate limit stays as
itself.

| Code | Status | In one line |
| --- | --- | --- |
| [`upstream_rate_limited`](./upstream_rate_limited.md) | 429 | The provider is rate limiting; `Retry-After` when it said so. |
| [`upstream_unauthorized`](./upstream_unauthorized.md) | 502 | The provider refused the operator's key — never the caller's. |
| [`upstream_unavailable`](./upstream_unavailable.md) | 502 | The provider broke, or rejected the request we built. |
| [`upstream_timeout`](./upstream_timeout.md) | 504 | The provider took too long. |
| [`run_unfinished`](./run_unfinished.md) | 502 | The run's stream ended with no `finish` and nothing stopped it. |

## The run's own work failed

Something the run executes threw — `RUN_ERROR_CODES` in `@gnldev/durable`. REST, Studio and AG-UI print it; chat
and A2A give the code's meaning without the error's text, which is your code's and may hold a secret. All but
`run_inside_itself` are `resumable`: the same runId goes on from what the run recorded.

| Code | Status | In one line |
| --- | --- | --- |
| [`run_failed`](./run_failed.md) | 500 | A tool, a workflow step or a processor failed the run, with an error no other code names. |
| [`run_inside_itself`](./run_inside_itself.md) | 500 | A step of a workflow called the run it belongs to. |
| [`blocked_by_processor`](./blocked_by_processor.md) | 422 | A processor refused what the run read or wrote. |

## A run stopped at a limit

The engine stopped the run — `LIMIT_ERROR_CODES` in `@gnldev/durable`. Every door prints them the
same way (REST, chat, AG-UI, Studio). Both are `resumable`: raise the ceiling or fix the cause and
re-drive the **same** runId, and the journal replays what already completed.

| Code | Status | In one line |
| --- | --- | --- |
| [`run_limit_exceeded`](./run_limit_exceeded.md) | 422 | The run met a ceiling (`limits`, or its step bound `maxSteps`) and stopped before its answer. |
| [`tool_loop_detected`](./tool_loop_detected.md) | 422 | One tool, the same arguments, over and over — no progress. |

## Refused before any work — the request, the deployment, the process

A name the caller's scope may not use, a request with the wrong shape, a deployment or a stored record the engine
cannot work with, and a process that cannot take a request right now (the 503 rows: ask again). These are
`RESERVED_ID_ERROR_CODES`, `REQUEST_ERROR_CODES`, `DRAIN_ERROR_CODES` and `UPGRADE_ERROR_CODES` in `@gnldev/durable`,
where the errors are thrown. Every door (REST, Studio, chat, AG-UI) answers them through `requestRefusal`, except
`invalid_json` (the door's body reader writes it) and `run_limits_unreadable` / `run_ending_not_recorded` (`endAnswerOf`).

| Code | Status | In one line |
| --- | --- | --- |
| [`thread_id_reserved`](./thread_id_reserved.md) | 400 | A root-scope request named a thread under `org:`, the organizations' reserved id space. |
| [`invalid_json`](./invalid_json.md) | 400 | The request body is not a JSON object. |
| [`caller_system_message`](./caller_system_message.md) | 400 | A request's `messages` included a `system` one. |
| [`invalid_cursor`](./invalid_cursor.md) | 400 | A reader's cursor (`Last-Event-ID`, `after`) is not one a run's stream gave. |
| [`memory_not_splittable`](./memory_not_splittable.md) | 500 | The deployment serves organizations, and its `memory` object cannot be split per organization. |
| [`run_limits_unreadable`](./run_limits_unreadable.md) | 500 | The limits recorded with the run cannot be read; the run is not continued without them. |
| [`run_ending_not_recorded`](./run_ending_not_recorded.md) | 500 | The store refused to record the run's ending; the run ends failed instead of publishing an ending the store does not hold. |
| [`invalid_limits`](./invalid_limits.md) | 400 | A limit was given a value that is not a limit (a string, NaN, zero, a negative number, a fraction of a count); refused before anything was written. |
| [`duplicate_marker_contended`](./duplicate_marker_contended.md) | 503 | An approved call's duplicate marker kept moving under it while it took the twin's marker over; it stopped before its body, nothing ran, ask again. |
| [`limits_record_contended`](./limits_record_contended.md) | 503 | A network run's record kept changing while a call's tighter limits were being recorded; nothing ran, ask again. |
| [`draining`](./draining.md) | 503 | This process is shutting down and took no new run; `Retry-After: 1`, another process answers. |
| [`liveness_unavailable`](./liveness_unavailable.md) | 503 | This process lost its liveness session and holds no new one yet; `Retry-After: 1`. |
| [`upgrade_required`](./upgrade_required.md) | 503 | The store's database was written by an earlier release and has not been upgraded; no run is born on it. An operator runs `gnl upgrade`; no `Retry-After`. |

## Who may answer a question

| Code | Status | When |
| --- | --- | --- |
| [`approval_not_permitted`](./approval_not_permitted.md) | 403 | A yes to an approve question from somebody who may not give it: the requester's own yes, or one the `approvers` rule refused. |

## Adopting the root's data into an organization

`adoptIntoOrg` (`gnl adopt-org`) refused — `ADOPTION_ERROR_CODES` in `@gnldev/durable`. An operator's
migration, not a request: the status is what a door would answer if one ever carried it.

| Code | Status | In one line |
| --- | --- | --- |
| [`adoption_conflict`](./adoption_conflict.md) | 409 | The organization already holds ids the root would move onto; nothing was moved. |
| [`adoption_blocked`](./adoption_blocked.md) | 409 | The root holds work in progress the adoption would split; nothing was moved. |

## Written at the HTTP edge

Refusals the route layer makes on its own, before or around the run — `EDGE_ERROR_CODES` in
`@gnldev/server`.

| Code | Status | In one line |
| --- | --- | --- |
| [`agent_not_approved`](./agent_not_approved.md) | 403 | The agent is pending, changed since approval, or blocked. |
| [`resource_denied`](./resource_denied.md) | 403 | A fine-grained policy refused this principal for this agent. |
| [`budget_exceeded`](./budget_exceeded.md) | 402 | The organization's budget is spent; a new run is refused. |
| [`a2a_signature_missing`](./a2a_signature_missing.md) | 401 | A signed agent-to-agent call arrived unsigned. |
| [`a2a_timestamp_invalid`](./a2a_timestamp_invalid.md) | 401 | Outside the ±300s replay window — usually clock skew. |
| [`a2a_signature_invalid`](./a2a_signature_invalid.md) | 401 | The HMAC did not verify over the bytes received. |
| [`body_consumed_upstream`](./body_consumed_upstream.md) | 500 | A body parser mounted ahead of the handler drained the request. |

## The decision record — `@gnldev/auth`

Written by a host (the REST API, Studio, the chat and AG-UI routes) from `@gnldev/auth`'s gate —
`AUTH_ERROR_CODES` in `@gnldev/auth`.

| Code | Status | In one line |
| --- | --- | --- |
| [`decision_not_recorded`](./decision_not_recorded.md) | 500 | The decision could not be recorded, so the response was withheld. |
| [`cross_site_refused`](./cross_site_refused.md) | 403 | No identity, and a page on another site sent a state-changing request. |
| [`host_not_allowed`](./host_not_allowed.md) | 403 | No auth, and the request named a host that is not loopback, an IP, or listed in `allowedHosts`. |

## The operator console — Studio's own refusals

These never reach a caller of the agent API; they answer an operator using Studio.

| Code | Status | In one line |
| --- | --- | --- |
| [`org_scope_refused`](./org_scope_refused.md) | 403 | The request's org scope does not cover this object. |
| [`version_conflict`](./version_conflict.md) | 409 | Another operator saved first; re-read and reapply. |
| [`dead_scan_busy`](./dead_scan_busy.md) | 429 | Scan quota or queue saturated; honour `Retry-After`. An identical request joins the running scan instead. |
| [`dead_scan_store_wedged`](./dead_scan_store_wedged.md) | 503 | Repeated scans found the store not answering. |
| [`dead_scan_timeout`](./dead_scan_timeout.md) | 504 | One scan ran past its time budget. |
| [`organization_not_found`](./organization_not_found.md) | 404 | The organization to delete has no record in the store; nothing was deleted. |
| [`store_port_missing`](./store_port_missing.md) | 500 | The reader the host gave Studio has no store behind it; a read only the store answers is refused. |
| [`user_runs_in_flight`](./user_runs_in_flight.md) | 409 | A deleted user's runs were still writing; they were cancelled, nothing was erased yet. |
| [`thread_runs_in_flight`](./thread_runs_in_flight.md) | 409 | A run on the thread to delete is still writing; nothing was deleted. |
| [`run_not_ended`](./run_not_ended.md) | 409 | The run to delete has not ended (or has a call whose effect nobody has told); nothing was deleted. |
| [`run_not_a_run`](./run_not_a_run.md) | 409 | The id to purge is a row no run wrote; the purge was refused. |
