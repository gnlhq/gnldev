# @gnldev/agui

> Part of [GNL](https://github.com/gnlhq/gnldev), a full agent framework for TypeScript — works with the rest of it, or on its own.

**AG-UI protocol adapter**: converts the GNL agent stream (the `{event, data}` schema of `@gnldev/durable`'s `agentStreamEvents`) into [AG-UI](https://github.com/ag-ui-protocol/ag-ui) (CopilotKit's open agent↔UI event protocol) event sequences. **Zero `@ag-ui/*` dependency** — event types are hand-defined (AG-UI is an open SSE/JSON protocol, no SDK required).

## When to use it

- Your front end speaks the AG-UI protocol (CopilotKit and other AG-UI clients, for example `HttpAgent` from `@ag-ui/client`) and the agent behind it is a durable GNL agent.
- You want those clients to see text, tool calls, tool results, errors and approval questions as AG-UI events.

## When you do not need it

- Your front end uses the Vercel AI SDK `useChat`: use [`@gnldev/chat-adapter`](../chat-adapter).
- You write the front end yourself, or use React hooks made for GNL: use [`@gnldev/client`](../client) with `@gnldev/server`'s own SSE.
- Your UI does not read AG-UI events. GNL's own stream has more event kinds than AG-UI has, and not all of them map (see the mapping table).

| Front end | Package |
|---|---|
| AG-UI client | `@gnldev/agui` (this package) |
| AI SDK `useChat` | `@gnldev/chat-adapter` |
| Your own UI, or a service | `@gnldev/client` |

**Two ways to run it:**

- **Standalone.** `createAguiRoute(config, { identify })` is a complete AG-UI endpoint. It needs
  only `@gnldev/durable` and `@gnldev/auth`. It does **not** need `@gnldev/server`, and installing
  this package does not install it. The isolation is the same as through the server: the route maps
  your `identify` to an engine caller, and the engine checks run and thread owners.
- **As a server surface.** `aguiSurface()` puts the same format on `@gnldev/server`'s REST API
  (`createRestApi(config, { auth, surfaces: [aguiSurface()] })`). Then the API's auth decides who
  the caller is. See [On the REST API](#on-the-rest-api-recommended).

> Install: `pnpm add @gnldev/agui` — or use it from a [repo clone](https://github.com/gnlhq/gnldev): `pnpm install && pnpm -r build`.

```bash
npm i @gnldev/agui @hono/node-server@1   # dep: @gnldev/auth, hono  ·  peer: @gnldev/durable  (no @gnldev/server)
```

`@hono/node-server` is for the `serve(...)` example below; pin it to `1` (an unpinned install resolves 2.x, which npm refuses next to `@gnldev/cli`).

```ts
import { createAguiRoute } from '@gnldev/agui';
import { serve } from '@hono/node-server';
import { SqliteStorage } from '@gnldev/durable/sqlite';
import type { Principal } from '@gnldev/auth';

// Your session lookup: who this request is, as YOUR server established it.
declare function userOf(req: Request): Promise<string | undefined>;

const app = createAguiRoute({
  journal: new SqliteStorage('runs.db').runs,
  agents: { support: { model: 'anthropic/claude-opus-4-8', tools, guard, maxSteps: 8 } },
}, {
  // Who is calling. Without this the route refuses to start, in every environment (see "identify" below).
  // A visitor with no session is answered 401 unless you also pass `allowOpenAccess: true`; then it is anonymous: answered on localhost / an IP and the names you list in
  // `allowedHosts`, and only from this machine's pages unless you pass `allowCrossSite: true`.
  // With end users, prefer `aguiSurface()` on createRestApi: the API's auth decides it for you.
  identify: async (req): Promise<Principal | undefined> => {
    const id = await userOf(req);
    return id ? { kind: 'subject', id, roles: [] } : undefined;
  },
});
serve({ fetch: app.fetch, port: 3001 }); // POST /agents/:name/run → AG-UI SSE
```

`createAguiRoute` returns a fetch handler, so any host that speaks web `Request`/`Response` can
call it (`@hono/node-server` above, Workers, Bun, Deno). For Express, the Node bridge lives in
@gnldev/server. This package does not depend on it, so install it only if you want the bridge
(`npm i @gnldev/server`):

```ts
import { toNodeHandler } from '@gnldev/server/node';

express().use('/agui', toNodeHandler(route));   // mount BEFORE express.json()
```

### Connecting to the CopilotKit side
AG-UI's `HttpAgent` (`@ag-ui/client`) can POST directly to this endpoint:

```ts
import { HttpAgent } from '@ag-ui/client';

const agent = new HttpAgent({ url: 'http://localhost:3001/agents/support/run' });
agent.runAgent({ runId: 'r1', threadId: 't1', prompt: 'hi' });
```

**Honesty note**: this is a hand-extracted implementation of a subset of the AG-UI core events — it is NOT VERIFIED against the official
`@ag-ui/*` conformance test suite. Fields we're not sure about from the [upstream AG-UI
spec](https://github.com/ag-ui-protocol/ag-ui) are marked with comments in `types.ts`/`convert.ts`
(no made-up fields were added) — there is no vendored copy of the spec in this repo to check against.

## On the REST API (recommended)

`aguiSurface()` mounts the AG-UI format on `@gnldev/server`'s REST API, at `/agents/:name/agui`, so
the API's auth decides identity, organization and ownership:
`createRestApi(config, { auth, surfaces: [aguiSurface()] })`. `aguiSurface({ path })` changes the
path. The standalone `createAguiRoute` below is for a host that authenticates the request itself; in
every environment it refuses to start without `identify` (or `allowOpenAccess: true`). A visitor with no
session — `identify` answered `undefined` — is answered 401; `allowOpenAccess: true` next to `identify` serves
such visitors as anonymous, with the checks below.

## API
- `createAguiRoute(config, opts?)` — a single-endpoint fetch handler (`FetchHandler`: callable, and has `.fetch`) from `@gnldev/durable`'s `CreateGnlConfig`:
  `POST /agents/:name/run {runId, prompt|messages, threadId?, approvals?}` → AG-UI SSE. Deliberately
  small: the caller comes from `identify` (each run and thread is its caller's, inside its organization),
  roles are checked only when the route is handed `authorize` (see "Roles" below), and there is no
  budget gate. For budgets, mount the route on `@gnldev/server`'s `createRestApi` with `surfaces`.
- `pipeAguiStream(c, runId, result, opts?)` — the AG-UI-output counterpart of `pipeAgentStream` (takes a Hono `Context`
  + AI SDK `StreamTextResult`, starts with `RUN_STARTED`, ends with `RUN_FINISHED`/`RUN_ERROR`).
  If `opts.threadId` is not given, `runId` is used.
- `toAguiEvents(gnlEvent, ctx, state?)` — a PURE (I/O-free) converter: converts a single GNL SSE event
  (`{event, data}` — the schema from `@gnldev/server`'s W3 id contract) into an AG-UI event sequence. `state`
  is threaded in from outside (`initialAguiConvertState`) — a SINGLE state object must be threaded
  through from start to end for an ENTIRE run (this is required for text message framing START/END).

### Every export

What an app calls:

| Export | What it is |
|---|---|
| `aguiSurface(opts?)` | The AG-UI format as a surface of `createRestApi` (`surfaces: [aguiSurface()]`). Option: `path` (default `/agents/:name/agui`). The body takes `prompt`, `messages`, `threadId`, `approvals`, `context`, `runId`, `workKey`, `resourceId` |
| `createAguiRoute(config, opts?)` | A standalone AG-UI endpoint, `POST /agents/:name/run`. Options (`CreateAguiRouteOptions`): `identify`, `authorize`, `onDecision`, `allowOpenAccess`, `allowedHosts`, `allowCrossSite`, `protectionsBanner` (same meaning as on `@gnldev/chat-adapter`'s route), and `resolveThreadId(c, body)` (default: `body.threadId`, else the run id). An unknown option is refused by name |
| `pipeAguiStream(c, runId, result, opts?)` | For a host that runs the agent itself: writes a stream result as AG-UI SSE. Option (`PipeAguiStreamOptions`): `threadId` |

For code that reads or writes AG-UI events itself:

| Export | What it is |
|---|---|
| `EventType` | The enum of the eleven event kinds this package writes |
| `AguiEvent` | The union of the events below; `BaseAguiEvent` has `type`, `timestamp?`, `rawEvent?` |
| `RunStartedEvent`, `RunFinishedEvent`, `RunErrorEvent` | The run's start (`threadId`, `runId`), its end (`result?`: `{ finishReason, usage }`) and its failure (`message`, `code?`, and `runId?`, `retry?`, `retryAfter?`, `resumable?`) |
| `TextMessageStartEvent`, `TextMessageContentEvent`, `TextMessageEndEvent` | One assistant text message: `messageId`, then `delta`s |
| `ToolCallStartEvent`, `ToolCallArgsEvent`, `ToolCallEndEvent`, `ToolCallResultEvent` | A tool call: `toolCallId`, `toolCallName`, `delta` (arguments as JSON text), and the result as `content` (JSON text) |
| `CustomEvent` | `{ name, value }`: the escape hatch for what AG-UI core has no event for |
| `toAguiEvents(gnlEvent, ctx, state?)` | The pure converter. `ctx` is `{ threadId, runId }` (`AguiConvertContext`); it returns `{ events, state }` (`AguiConvertResult`) |
| `initialAguiConvertState`, `AguiConvertState` | The state to thread through one run: whether a text message is open, its id, a counter, and the tool calls already framed |
| `GnlSseEvent` | The input shape: `{ event, data }`, the frame GNL's own SSE writes |

### A request with no identity: what the route refuses

A request carries an identity when `identify` resolved a caller for it. One that did not — the route has
no `identify`, or `identify` answered nothing for it — has no identity to check. The route serves it only with `allowOpenAccess: true`, and then it is refused what a
REST API with no auth refuses — the same two checks, from the same `@gnldev/auth` functions (`doorGate`):

- a request addressed by a name other than `localhost`, a `*.localhost` name or an IP address → 403
  [`host_not_allowed`](../../docs/errors/host_not_allowed.md). That is what a DNS-rebinding page sends; it
  is same-origin to the browser, so without this it could replay a run and read the thread back.
- a state-changing request a page on another site sent (`Sec-Fetch-Site: cross-site`) → 403
  [`cross_site_refused`](../../docs/errors/cross_site_refused.md). A plain `<form>` on any site could
  otherwise run the model and write into a conversation.

Nothing changes on this machine: `localhost`, `127.0.0.1`, a LAN IP, a UI on another localhost port (or
on `127.0.0.1` calling `localhost`), curl or a mobile app with no `Origin`, and an in-process `fetch` are
answered. A name of your own (a tunnel, Codespaces, a Docker service) is one line:
`createAguiRoute(…, { allowedHosts: ['.ngrok-free.app'] })`, or `GNL_ALLOWED_HOSTS=.ngrok-free.app` in the
environment. An assistant embedded on other sites with no sign-in is one line too:
`createAguiRoute(…, { allowCrossSite: true, allowedHosts: ['assist.example.com'] })` — `allowCrossSite`
lifts the cross-site check only. A request `identify` resolved a caller for gets neither check.

**Its protections, printed when it is built.** `createAguiRoute` prints a short block — whether callers are named
(`identify`), which hosts an anonymous caller may use (`allowedHosts`), whether other sites may call it
(`allowCrossSite`) — as `createRestApi` prints its own matrix — to standard error, never standard output; `protectionsBanner: false` silences it.
An option given in the config (first argument) instead of the options is refused by name, not ignored.

## Who is calling? (`identify`)

This route declares auth out of scope, and that boundary is right. What it leaves you responsible for
is one function: `identify(req)`, which returns a `Principal` from `@gnldev/auth`. It is the same
function `@gnldev/chat-adapter`, `@gnldev/mcp` and `@gnldev/server` take — write "who is this caller" once,
mount any door. An `AuthProvider` is one as it is:

```ts
import { createAguiRoute } from '@gnldev/agui';
import { roleAuth } from '@gnldev/auth';

const auth = roleAuth({ endUsers: { secret: process.env.GNL_END_USER_SECRET!, orgId: 'acme' } })!;

const route = createAguiRoute(config, {
  identify: (req) => auth.authenticate(req), // an end user's signed token → that user, in acme
});
```

It receives the web `Request` (not the Hono context, so an Express or Fastify bridge can use it), is
called once per request, and may return nothing. The route maps the principal to the engine's caller
with `engineCallerOf`, the one mapping every door uses:

| `principal.kind` | The run acts for | Reaches |
|---|---|---|
| `subject` | that user (`principal.id`) | its own runs and threads |
| `operator` | staff | every run and thread in its organization |
| `application` | the end user it names in the body's `resourceId` | that user's runs and threads |
| *(nothing)* | `unknown` | nothing that belongs to a user or to staff |

**An application** (a backend holding an application credential) speaks for one of its users on each
request and names it in the body: `{ runId, prompt, resourceId: 'u-ayse' }`. `resourceId` is read
**for an application only** — the same field and rule as `@gnldev/server`'s REST routes. A user who
sends it is still itself; staff is still staff. An application that names nobody gets a `400` and
nothing runs.

**The organization** is `principal.orgId`, never the body's. A run of an org-bound caller is stored in
that organization's partition, where the REST API and Studio read it. Runs stored before 0.7 are in
the shared root; `@gnldev/chat-adapter`'s README says how to move them.

**The thread is checked, not trusted.** `resolveThreadId`, then `body.threadId`, then the runId picks
it. The engine checks the thread's owner against the caller: a user naming staff's thread or another
user's gets `409 thread_owner_mismatch`, and the model never sees that history.

**Read the principal from something the server trusts** — a session cookie, a verified JWT — never
from the request body. The route always seals the request context, so a body-supplied
`__gnl_resourceId` names nobody. A caller `identify` answers nothing for — or a principal the engine
names nobody with, like `{ kind: 'subject', id: undefined }` — is `unknown`, closed to every user's and
staff's data, and its request gets the host rule and the cross-site check above.

**A session cookie needs `SameSite`.** Once `identify` resolves a caller, the cross-site check does not
run for that request — by design: the identity is meant to defend it. A bearer token does (no other site can
read it); a cookie alone does not, because the browser attaches it to a plain `<form method="post">` from any
site. Set the session cookie `SameSite=Lax` (or `Strict`), or check `Origin` in `identify`, or use a bearer token.

**A presented credential the provider rejected is refused with 401**, not served as anonymous — a
revoked or deleted user's token used to answer 200 as an `unknown` caller, with an audit row saying
`allowed: true`. The route refuses when `identify` answers nothing and the provider noted the rejection
(`@gnldev/auth-ee` does for any credential its chain did not accept; your own `identify` calls
`markCredentialRejected(req)`); the row carries `detail: 'credential_rejected'`. No credential, or
`identify: () => undefined`, is still anonymous.

**Breaking in 0.7.** `identity: (req) => ({ resourceId, orgId, threadId })` was replaced by
`identify: (req) => Principal`: the old shape could not say "this caller is staff", and the standalone
route let an end user read a staff member's ownerless thread (measured). Passing `identity` now throws
at construction; `threadId` comes from `resolveThreadId` or the body. The package now depends on
`@gnldev/auth`.

**Roles (`authorize`).** `identify` says WHO is calling, not WHAT they may do. Without `authorize`,
every identified caller may run an agent here. Pass
`authorize: (principal, req, ctx) => auth.authorize(principal, req, ctx)` next to `identify` and the
route asks for `agents:run` before each run, as `@gnldev/server` does. `@gnldev/chat-adapter`'s README
has the example.

**Recording who asked (`onDecision`).** Without it, this route leaves no audit record. Pass
`onDecision: (d) => auth.onDecision?.(d)` next to `identify`: it is called once per request with who
asked and what they got, and a foreign thread or run (`409 …_owner_mismatch`) is recorded as an
ownership refusal. If the hook throws, the route answers 500.

`@gnldev/chat-adapter`'s README carries the long version of the same section.

## Which run is this? (`workKey`, and the two regimes)

Every request names one of two things, and exactly one:

- **`workKey`** — your name for a unit of work. The engine derives the run's id from it, so the same
  name always lands on the same run: durable replay, side effects once. It is a *business* name (the
  invoice being issued, tonight's reconciliation), so keep sensitive data out of it — it is reflected
  in error details and shown on Studio screens.
- **`runId`** — a raw id you already hold (a resume, a fork, an id you stored).

Sending both is a 400. Sending neither is a 400. `Idempotency-Key` is accepted when the body named
nothing itself.

**The derived id is not in a header.** `@gnldev/server` and `@gnldev/chat-adapter` return
`X-Gnl-Run-Id`; this route's answer is a stream of AG-UI events, so the id travels in the event
envelope where it belongs to the run rather than to the HTTP response.

### Two regimes, decided by whether the route can name a subject

Deriving an id from a name needs an **address** — otherwise the engine cannot tell whose job it is.
This route ships with no auth, so it has deployments that can name nobody, and the rules differ by
how the name arrived:

| What arrived | With a subject | With no subject |
| --- | --- | --- |
| `body.workKey` | Derived `run1_` id | **400** — fail-closed (the field is new; nobody loses anything) |
| `Idempotency-Key` | Derived `run1_` id | Stays a raw runId, as it has since FAZ-1 |
| `body.runId` | Raw id | Raw id |

The header is the forgiving one on purpose: it is usually stamped by a gateway, and turning a working
deployment's 200 into a 400 is not a fix. An `'org'` workScope is addressed by the organization, so
org-scoped work runs **without** a subject — that is the nightly-reconciliation case, not a hole:
an `operator` principal with an `orgId` (staff of that organization). The org comes from the
principal, as on `@gnldev/server`: without it, org-scoped work derives a *different* id here than it
does through REST, which duplicates silently rather than failing.

### Refusals

Errors thrown before the stream exists are typed, with the same codes `@gnldev/server` uses — a client
matches on `code`, never on the sentence.

**A conflict — 409, no `resumable`.** Something about the REQUEST has to change; no retry clears it.
All nine are `CALLER_CONFLICT_CODES` in `@gnldev/durable`. Seven reach the caller as 409 with their own code. The two that mean "this run is not yours" (`run_owner_mismatch`, `run_actor_mismatch`) are answered as **404 `run_not_found`**, so a caller guessing ids learns nothing; the audit record still says `ownership`:

| Code | Means |
| --- | --- |
| `run_thread_mismatch` | This id already belongs to a different conversation. |
| `run_input_mismatch` | Same derived id, different content — inside `run1_` this is unconditional. |
| `run_owner_mismatch` | The run belongs to a different subject. Answered as 404 `run_not_found`. |
| `run_actor_mismatch` | Started by one actor, re-used by another — the first is frozen into the input, first-wins. Answered as 404 `run_not_found`. |
| `thread_owner_mismatch` | The `resourceId` and the `threadId` belong to different people; nothing was appended. |
| `run_target_mismatch` | That id was started for another agent, workflow, network or batch item — `detail.startedFor` says which. |
| `run_swept` | Retention deleted the record; a tombstone (keyed by a digest of the id) says it existed. |
| `batch_plan_mismatch` | A `batchId` carries one plan, and these items are not it. |
| `approval_key_ambiguous` | 409. An approval named a tool call by the id the provider issued, and more than one open question carries that id; nothing was recorded. [Details](../../docs/errors/approval_key_ambiguous.md) |

**Blocked — the request is right, the moment is not.** The three 409s carry `resumable: true`:

| Code | Status | `resumable` | Means |
| --- | --- | --- | --- |
| `run_busy` | 409 | yes | A tool call (or a workflow run) is being executed by another executor right now — a second call for an agent run follows it instead. The **only** code that also sends `Retry-After: 5`. |
| `side_effect_retry_blocked` | 409 | yes | A side effect's outcome is unknown; the engine refuses to guess. |
| `step_retry_blocked` | 409 | yes | A workflow step's side-effect claim was refused for the same reason. |
| `retry_limit_exceeded` | 422 | **no** | Retries are spent. 422 and no flag, because waiting is exactly what will not help. |

`resumable` answers one question — can waiting help? — which is why the conflicts never carry it and
why `retry_limit_exceeded` does not either, despite arriving through the same code path. Full pages
for each are in [`docs/errors`](../../docs/errors).

## Mapping table (GNL SSE → AG-UI)
| GNL event | AG-UI event(s) | Note |
|---|---|---|
| `text-delta` (first) | `TEXT_MESSAGE_START` + `TEXT_MESSAGE_CONTENT` | GNL has no separate "text started" event — synthesized on the first delta |
| `text-delta` (subsequent) | `TEXT_MESSAGE_CONTENT` | |
| `tool-input-start` / `tool-input-delta` / `tool-input-end` | `TOOL_CALL_START` / `TOOL_CALL_ARGS` (one per delta) / `TOOL_CALL_END` | The arguments stream as the model writes them |
| `tool-call` | `TOOL_CALL_START` + `TOOL_CALL_ARGS` + `TOOL_CALL_END` | Arguments in a SINGLE delta. Skipped when the same call was already framed by `tool-input-*` |
| `tool-result` | `TOOL_CALL_RESULT` | `messageId = ${toolCallId}:result` |
| `tool-progress` | `CUSTOM {name:'gnl.tool-progress', value}` | An output a streaming tool gave before its last one. Only the last output is a `TOOL_CALL_RESULT` |
| `error` | `RUN_ERROR` | The last event of a run that failed or was canceled. `code` is carried, and so are `runId`, `retry`, `retryAfter` and `resumable` when the run's error has them; `detail`, if present, goes into `rawEvent` |
| `interrupt` (HITL/suspend) | `CUSTOM {name:'gnl.interrupt', value:{interrupts, runId}}` | Each interrupt carries the suspended run's `runId`: send it back with `approvals` to approve that run, not start a new one. **UNCERTAIN mapping** — we're not sure whether AG-UI core has a dedicated event type for HITL; moved to the spec's `CUSTOM` escape hatch |
| `reasoning-*`, `source`, `file`, `step-*`, `tool-error`, `raw` (and any event not listed) | `CUSTOM {name:'gnl.<event>', value: data}` | Never dropped silently. Does not close an open text message |
| `done` | `RUN_FINISHED` | `result: {finishReason, usage}` — we're not sure whether this field exists in the official spec (best-effort) |

If `tool-call`/`tool-result`/`interrupt`/`error`/`done` arrives while a text message is open,
`TEXT_MESSAGE_END` is written first (same state machine).

## How it works
`pipeAguiStream` reads the run through `agentStreamEvents` (`@gnldev/durable`), as `@gnldev/server`'s `/stream` does, and
passes each `{event,data}` to `toAguiEvents`. A run that failed or was canceled ends with one `RUN_ERROR`; no
`RUN_FINISHED` follows it. AG-UI SSE frames carry only a `data:` field (the type is inside the JSON) — the
`event:` field is not used.

## Known limits
- This adapter has **NO resumable stream (Last-Event-ID)** — `@gnldev/server`'s resumable-id contract is
  not carried here, so a dropped connection restarts the turn rather than resuming it.
- `createAguiRoute` has no budget gate, and checks roles only when handed `authorize` (see the API note above).

## License

Apache-2.0 — see [LICENSE](./LICENSE).
