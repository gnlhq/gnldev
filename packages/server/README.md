# @gnldev/server

> Part of [GNL](https://github.com/gnlhq/gnldev), a full agent framework for TypeScript — works with the rest of it, or on its own.

Exposes the `createGnl` registry as **auto-REST + OpenAPI + SSE**. Every endpoint bottoms out in `runDurable` → the journal, replay and the [at-most-once side-effect guarantee](../durable/README.md#what-never-charged-twice-actually-means) are inherited for free. (The durable counterpart of the common auto-REST pattern.)

> Install: `pnpm add @gnldev/server` — or use it from a [repo clone](https://github.com/gnlhq/gnldev): `pnpm install && pnpm -r build`.

```bash
npm i @gnldev/server @gnldev/auth @hono/node-server@1   # peer: @gnldev/durable  ·  dep: hono
```

`@hono/node-server` is only for the `serve(...)` example below; pin it to `1` — the CLI, server and Studio are built and tested against the 1.x line, and an unpinned install resolves 2.x, which npm then refuses next to `@gnldev/cli` (ERESOLVE).

## When to use it

Reach for it when something that is not your agent's own process has to start, follow, resume or
cancel runs over HTTP: your web backend, a mobile app's backend, a cron service, another language.
It goes at the edge of your deployment, in front of the `createGnl` config you already have.

- Your own backend calls it with an **application credential** (`client`) and names the end user on each call.
- A browser or app calls it directly with an **end user's own token** (`roleAuth({ endUsers })` + `cors`).
- Operators and scripts call it with an `admin` or `viewer` credential.

## When you do not need it

- Your code runs agents in the same process: call the registry that `createGnl` returns (`gnl.run`, `gnl.stream`). No HTTP, no auth layer to set up.
- You only want a chat UI or AG-UI on the agent: `surfaces` mounts them on this API, or use `createChatRoute` / `createAguiRoute` from `@gnldev/chat-adapter` / `@gnldev/agui` standalone.
- You only want the inspector and Playground: that is [`@gnldev/studio`](../studio/README.md) (`gnl dev` mounts both).
- Agents as MCP tools: `@gnldev/mcp`.

## Minimal setup

The API is closed by default. It needs `auth`, or the deliberate choice `allowOpenAccess: true`;
without one of them `createRestApi` throws `OpenAccessNotChosenError`, in every environment.

```ts
import { createRestApi } from '@gnldev/server';
import { roleAuth } from '@gnldev/auth';
import { serve } from '@hono/node-server';
import { SqliteStorage } from '@gnldev/durable/sqlite';

const api = createRestApi(
  {
    storage: new SqliteStorage('runs.db'),
    agents: { support: { model: 'anthropic/claude-opus-4-8', tools, guard, maxSteps: 8 } },
  },
  {
    // `roleAuth` returns undefined when no token is set, and then createRestApi refuses to start.
    auth: roleAuth({
      client: { token: process.env.GNL_CLIENT_TOKEN },   // your backend
      admin: { token: process.env.GNL_ADMIN_TOKEN },     // an operator
    }),
  },
);
serve({ fetch: api.fetch, port: 3000 });        // on its own port
// app.mount('/api', api)                      // inside a Hono app
```

`createRestApi(config, options)` takes the `createGnl` config first and the door's options second.
A door option given in the first argument is refused by name (`refuseMisplacedOptions`): an `auth`
there was never read, so the API would have run open. Unknown option names are refused too.

Call it:

```bash
curl -X POST localhost:3000/agents/support/run \
  -H "authorization: Bearer $GNL_CLIENT_TOKEN" -H 'content-type: application/json' \
  -d '{"workKey":"ticket-1042","prompt":"where is my order","resourceId":"u-ayse"}'
```

## Binding it to a Node server

`createRestApi` returns a fetch handler — callable, and carrying `.fetch`. On Node, bind it with the
bridge on this package's own subpath:

```ts
import { createServer } from 'node:http';
import { toNodeHandler } from '@gnldev/server/node';

express().use('/api', toNodeHandler(api));                            // Express
await fastify.register(middie); fastify.use('/api', toNodeHandler(api));   // Fastify + @fastify/middie
koa.use(c2k((req, res, _next) => toNodeHandler(api)(req, res)));      // Koa + koa-connect
createServer(toNodeHandler(api)).listen(3000);                        // node:http
nestApp.use('/api', toNodeHandler(api));                              // Nest (Express or Fastify)
```

Three rules, all measured on live servers rather than reasoned about — and held there by a test that
boots Express 5, Fastify 5 and Koa 3 on a socket (`a-node-framework-serves-the-api.test.ts`):

**Bind at the middleware layer, not as a route.** On Fastify the difference is the whole story:
middleware runs before body parsing, a route runs after it. `fastify.all('/api/*', …)` looks correct,
passes every GET, and refuses a perfectly good POST — Fastify's built-in JSON parser has already
drained the stream, and the bridge answers 500 `body_consumed_upstream`.

**On Koa, declare the third parameter.** `koa-connect` switches on `fn.length`: a middleware with
fewer than three parameters is assumed not to terminate the response, so it calls `next()` straight
after and Koa sends its own 404 first — measured, 404 on every route (Koa 3.2; Koa 2 also logged
`ERR_HTTP_HEADERS_SENT`). Naming `next` without calling it selects the branch that waits, which is what a
handler that owns the response needs. `koa-connect` takes no path, so bound as above the API answers
every request, 404 included: to keep routes of your own, put it behind a check on `ctx.path` that calls
`next()` for anything outside the API's prefix (and strips the prefix from `ctx.req.url`), as the test does.

**Mount before whatever parses request bodies.** A parser that runs first reads the stream to the end
and hands the result to the framework, not to us. Get it wrong and the bridge says so
(`body_consumed_upstream`) instead of blaming your request. Your own routes keep the parser: it still
runs for everything mounted after.

## Next.js (App Router)

No bridge: a route handler takes a `Request` and returns a `Response`, which is what the API is. One
catch-all route hands it every request under its folder, with that folder's prefix cut, since the API's
routes start at `/agents`:

```ts
// app/api/[...path]/route.ts
import { createRestApi } from '@gnldev/server';
import { PostgresStorage } from '@gnldev/durable/postgres';
import { roleAuth } from '@gnldev/auth';

const api = createRestApi(
  { storage: new PostgresStorage({ connectionString: process.env.DATABASE_URL }), agents: {} },
  { auth: roleAuth({ client: { token: process.env.GNL_CLIENT_TOKEN } }) },
);

function handle(req: Request): Response | Promise<Response> {
  const url = new URL(req.url);
  url.pathname = url.pathname.replace(/^\/api(?=\/|$)/, '') || '/';
  return api.fetch(new Request(url, req));
}
export { handle as GET, handle as POST, handle as PUT, handle as PATCH, handle as DELETE, handle as OPTIONS };
```

Measured on Next.js 16.4 with `next build` and `next start`, no `next.config` entry: the agent list, a
run, and a `/stream` read as server-sent events, on memory and on Postgres.
That is the Node runtime, a route handler's default; the Edge runtime was not tried, and the stores need
Node (a process liveness, a driver). As everywhere, `createRestApi` refuses to start
without `auth` (or a deliberate `allowOpenAccess: true`), in every environment.

## Endpoints

Every route is gated by a **permission**. With the free `roleAuth`, a read permission (anything
`*:read` covers) is open to every class, `agents:run`, `workflow:run` and `run:cancel` to `client`
and end users as well as `admin`, and every other write to `admin` only. `viewer` reads. With
`@gnldev/auth-ee` each permission is assigned per user. A request with no credential is 401; a
credential without the permission is 403 (the `{ error }` body carries the reason). See
[@gnldev/auth](../auth/README.md#which-auth-do-i-use).

Errors that can happen on almost any route, so they are left out of the table: 401 no or bad
credential · 403 [`host_not_allowed`](../../docs/errors/host_not_allowed.md) or
[`cross_site_refused`](../../docs/errors/cross_site_refused.md) (requests with no identity) ·
400 [`invalid_json`](../../docs/errors/invalid_json.md) (body is not a JSON object) · 403/400 from the
organization rules (`org`, below) · 400 for a `client` request that names no `resourceId`. One page per
run-level code: [docs/errors](../../docs/errors/README.md).

| Method | Path | What it does | Permission | Main errors |
|---|---|---|---|---|
| POST | `/agents/:name/run` | Durable run. Body below. → `200 {ok, runId, text, interrupts, finishReason, replayedToolCalls?}` | `agents:run` | 404 unknown or invisible agent · 400 no/both of `runId` + `workKey`, bad `limits` · 403 `agent_not_approved`, `resource_denied`, `thread_owner_mismatch`, not your run · 402 `budget_exceeded` · 409 `run_busy`, `run_input_mismatch`, `run_canceled`, … · 422 `run_limit_exceeded` · 429/502/504 provider failure · 503 `draining` · 500 `run_failed` |
| POST | `/agents/:name/stream` | Same run as **SSE** (events below). Every event has an `id`; send `Last-Event-ID` (or body `lastEventId`) to continue | `agents:run` | as `/run`, before the stream starts. A failure after it starts is an `error` event |
| POST | `/agents/:name/resume` | `{runId, approvals?, limits?, resourceId?}` — continues a suspended run; the input and thread come from the journal | `agents:run` | 400 no `runId` · 404 no such run (or not yours) · 409 `run_swept` · 403 not your run · as `/run` |
| `surfaces[].path` | e.g. `/agents/:name/chat`, `/agents/:name/agui` | Another wire format on the same stream door (`surfaces`) | `agents:run` | as `/stream` |
| GET | `/agents` | Agent metadata the caller may see (`AgentMeta[]`): name, model id (`custom` for a dynamic one), static `system`, `hasTools`, `maxSteps`, `orgs?` | `catalog:read` | 403 organization rules |
| GET | `/agents/registry` | The agent approval registry: each agent's fingerprint and status | `catalog:read`, and a platform-level operator | 403 not staff / org-bound · 501 store cannot list |
| POST | `/agents/registry/:name/approve` | Approve an agent (`{note?}`) — audited as `agent.approve` | `agents:approve`, platform-level operator | 403 · 400 invalid JSON |
| POST | `/agents/registry/:name/block` | Block an agent (`{note?}`) — audited as `agent.block` | `agents:block`, platform-level operator | 403 · 400 |
| POST | `/workflows/:name/run` | Durable workflow run. Body: `{input, runId?, workKey?, workScope?, threadId?, resourceId?, resume?}` → `200 {ok, runId, …result}`. `resume: {[waitId]: payload}` continues a suspended one | `workflow:run` | 404 unknown workflow · 400 bad identity, bad `workScope`, `resume` without a run · 404 no run to resume · 402 · 409 `run_busy` |
| GET | `/workflows` | Registered workflows: name, steps | `catalog:read` | — |
| GET | `/workflows/runs` | Workflow-run statuses, newest first. `?status=` one of `suspended`, `paused`, `completed`, `failed`, `canceled`, `forked`; `?resourceId=` | `runs:read` | 400 bad `status` · 501 store cannot list |
| POST | `/workflows/runs/:id/cancel` | Cancel a workflow run at its next step boundary, in any process. `{ok, cancelled, note?}` | `run:cancel` | 404 not a workflow run here · 403 not your run |
| GET | `/runs` | Run summaries. With no query: a flat array. With `limit` (1–1000), `cursor`, `status`, `agent` or `resourceId`: `{items, nextCursor}`. `topLevel=true` hides sub-agent runs | `runs:read` | 400 bad `status`, `cursor`, `topLevel` |
| GET | `/runs/:id` | The run's journal entries (`[]` for a run recorded without steps) | `runs:read` | 404 `run_not_found` (also for someone else's run) |
| GET | `/runs/:id/events` | **SSE** — follow a run already started, by any process, from `Last-Event-ID` (or `?after=`) | `runs:read` | 404 as above · 400 `invalid_cursor` |
| POST | `/runs/:id/cancel` | Cancel an agent run, in whichever process executes it. `{ok, cancel: 'delivered' \| 'recorded' \| 'none', ended?, note?}` | `run:cancel` | 404 · 403 not your run · 403 `resource_denied` |
| GET | `/usage` | The organization's tokens, cost and effective budget: `{org, usage, limit, exceeded}` | `money:read`, staff only | 403 for `client` and end users |
| GET | `/threads` | Conversations (`?resourceId=` filters; an end user sees its own) | `threads:read` | 400 `client` without `resourceId` |
| GET | `/threads/:id/messages` | A thread's messages | `threads:read` | 404 `thread not found` (also for someone else's) |
| GET | `/openapi.json` | Generated OpenAPI 3.1 schema, limited to the agents the caller can see | `catalog:read` | — |
| GET | `/health` | Liveness: `{status: 'ok', uptimeSec}`. No storage access. **Unauthenticated** | none | — |
| GET | `/ready` | Readiness: `{status: 'ready'}`, or 503 `{status: 'unavailable', storage: 'unreachable'}`. **Unauthenticated** | none | 503 |

The full list for a given handler is `api.routeTable` (`{ method, path }[]`). There is no route that
lists, creates or edits users, organizations, budgets or policy: those are
[`@gnldev/studio`](../studio/README.md)'s.

### Request body of `/run`, `/stream`

Exactly one of `workKey` or `runId` is required (both, or neither, is a 400; the `Idempotency-Key`
header is accepted as a `workKey` when the body names neither). Other fields:

| Field | Meaning |
|---|---|
| `prompt` or `messages` | The input |
| `threadId` | The conversation to append to (needs `memory`) |
| `approvals` | `{ [toolCallId]: true \| false }` — answers to suspended tool calls |
| `resourceId` | The end user this run belongs to. Required for `client`; ignored for an end user's own token |
| `context` | An object your dynamic `system` / `tools` functions read. The server overwrites its identity keys (org, user, thread) |
| `limits` | Tightens the server's run limits: `maxCostUsd`, `maxTokens`, `maxToolCalls`, `maxConcurrency`, `loopDetection: { maxRepeats }`. It can never loosen them; any other key is a 400 `invalid_limits` |
| `strictInput` | `true`: the same run id with a different input is refused |
| `stream` | `{ reasoning?: boolean }` — ask for reasoning events |
| `lastEventId` | (`/stream`) continue after this event id |

A field the route does not read is ignored, with one `console.warn` per route and field, so a
misspelling is seen instead of quietly doing nothing. `/resume` reads `runId`, `approvals`, `limits`,
`resourceId`.

### Health checks

`/health` and `/ready` answer two different questions, and pointing the wrong probe at the wrong one
causes the wrong action:

- **`/health`** — is the process alive? It touches nothing. A failing *dependency* must not make an
  orchestrator kill and restart a healthy process: restarting it does not reconnect your database, it
  only discards whatever the process still had in flight. Use this for liveness probes.
- **`/ready`** — can it serve? It asks the store to answer a ping, with a 2 s budget because an unreachable
  database usually *hangs* rather than refusing. One probe runs at a time and its answer is reused for 1 s,
  so a burst of requests costs the database one query per second. A journal that has no store behind it
  (a hand-made one) cannot be pinged, so it answers 503. On failure the instance leaves the load
  balancer while staying alive to recover. Use this for readiness/traffic probes.

Both are deliberately unauthenticated — probes run before any credential exists, and usually never get
one. For the same reason they report reachability and nothing else: no agent names, no counts, no
configuration, and never the underlying error, which for a database failure routinely carries the host,
database and user. That detail goes to your logs.

```yaml
# Kubernetes
livenessProbe:  { httpGet: { path: /health, port: 3000 } }
readinessProbe: { httpGet: { path: /ready,  port: 3000 } }
```

### SSE schema (`/stream`)
`event` + JSON `data` (the schema is `agentStreamEvents` in `@gnldev/durable`):

- `text-delta {text}` · `tool-call {toolCallId,toolName,input}` · `tool-result {toolCallId,toolName,output}` ·
  `tool-progress {toolCallId,toolName,progress}` (a streaming tool's earlier output) ·
  `tool-error {toolCallId,toolName,error}` (not terminal: the run carries on)
- `reasoning-start {id}` · `reasoning-delta {id,text}` · `reasoning-end {id}` — the model's reasoning text, when it returns any
- `tool-input-start {toolCallId,toolName}` · `tool-input-delta {toolCallId,delta}` · `tool-input-end {toolCallId}` — the model writing a call's arguments, before `tool-call`
- `step-start {}` · `step-finish {finishReason,usage}` · `source {sourceType,id,url,title}` · `file {mediaType,base64}`
- `status {state}` — sent to a reader that follows a run waiting for another process to take it over (`state: 'waiting-takeover'`)
- `interrupt {interrupts[]}` (when the stream ends; each `{toolCallId,toolName,args,reason?}`) · `error {error,code?,…}` (terminal: the last event of a run that failed or was canceled, sent once) · `done {runId,finishReason,usage}`
- `raw {type}` — a part this list does not know: its type only, never its payload

A suspended tool, a limit stop and a blocked call are never a `tool-result`: they arrive as `interrupt` or `error`. The run's id is in the `X-Gnl-Run-Id` response header from the first byte. Approvals go to `/stream` as well as `/resume` (same `runId` + `approvals`). The same schema is also used in the `@gnldev/studio` playground → [`@gnldev/client`](../client) connects to both ends.

### A run outlives its connection; a reader resumes where it left off
A run executes apart from the request that started it, on the process's executor. A closed tab, a
dropped connection or a proxy timeout stops the reading, never the run; only `POST /runs/:id/cancel`
(or an `abortSignal` your own code passes) stops it. A second request for a run in flight follows the
same execution — one effect, both get the answer.

Every SSE event's `id:` is its place in the run's event log: the event's `seq`, or `seq.offset` in the
middle of an answer (how much of the next segment's text the reader already holds). The browser's
`EventSource` sends the last `id:` it saw as `Last-Event-ID` when it reconnects; `/stream` (also
`lastEventId` in the body) and `GET /runs/:id/events` (also `?after=`) continue right after it — from
any process, with no gap and nothing sent twice. A reader on the executing process gets each delta as
it is produced; the store gets the text in segments of about one second, which is what a reader on
another process reads.

## Options

`createRestApi(config, options)`. Every option is optional; a name not in this table is refused
with the nearest known name. `REST_API_OPTION_KEYS` holds the list.

| Option | Default | What it does |
|---|---|---|
| `auth` | none → refuses to build | An `AuthProvider` (`roleAuth`, `@gnldev/auth-ee`) or a `{ read, write }` pair of predicates (no identity: every caller is staff, and only local host names are answered) |
| `allowOpenAccess` | `false` | `true` is the one named choice to serve callers with no identity. Builds and prints one warning. Beside an `auth` it also serves requests that carry no credential (otherwise 401) |
| `allowedHosts` | `[]` (`localhost`, `*.localhost`, IPs) | Host names also answered for a request with no identity. Leading dot = the domain and everything under it; `true` = every name. `GNL_ALLOWED_HOSTS` (comma list, or `*`) adds to it |
| `allowCrossSite` | `false` | `true` lifts the cross-site check (`cross_site_refused`) for a public widget; the host rule stays |
| `title` | `'gnl agents'` | The OpenAPI title; also the banner title |
| `org` | off | Multi-organization, below |
| `budgets` | none | Fallback spend limits `{ default?, perOrg? }`, each `{ usdLimit?, tokenLimit? }`. The store's own budget (set in Studio) wins. A **new** run over the limit is 402 `budget_exceeded`; a resume is not |
| `limits` | none | Server-side upper bound on a run's limits (`RunLimits`). A request may only tighten `maxCostUsd`, `maxTokens`, `maxToolCalls`, `maxConcurrency` and `loopDetection.maxRepeats`. The other fields are the server's to set. The config's own `limits` is the base; these win field by field |
| `a2aSecret` | none | Turns on A2A signatures: `x-gnl-signature` and `x-gnl-timestamp` (from `@gnldev/a2a`'s `createA2ATool({ secret })`) become required on every POST. Missing 401 `a2a_signature_missing`, outside ±300 s 401 `a2a_timestamp_invalid`, wrong 401 `a2a_signature_invalid` |
| `resourceAuth` | none | `(principal, { type, id }, action) => boolean`. Asked after the coarse gate for an agent run/stream/resume, a workflow run and the two cancels; `false` is 403 `resource_denied`. `type` is `agent`, `workflow` or `run`; `action` is `run` or `cancel` (resume asks `run`; `read` is never asked). The way to keep an end user out of a back-office agent |
| `requireAgentApproval` | `false` | `true`: an agent must be `approved` in the registry to run, stream or resume (403 `agent_not_approved`). Every agent is recorded once at start. Approve with `POST /agents/registry/:name/approve` |
| `protectionsBanner` | `true` | Print the protections matrix to standard error once. `false` when something else (`gnl dev`) already prints it |
| `surfaces` | `[]` | Other wire formats on the stream door (below) |
| `cors` | off | `{ origins: string[] \| '*', maxAge? }` (below) |

`org` — one registry and one journal scope per organization:

| Option | Default | What it does |
|---|---|---|
| `org.resolve` | reads the `x-gnl-org` header | `(req: Request) => string \| undefined` (may be async). An organization bound to the credential (`roleAuth` `orgId`) overrides it; naming another is 403 |
| `org.required` | `false` | `true`: a request with no organization is 400. `false`: it runs in the shared scope (one warning) |
| `org.requireRegistration` | `false` | `true`: an organization must be registered (Studio's `POST /organizations`) or the request is 403 |
| `org.maxInstances` | `512` | How many per-organization registries stay in memory (least recently used leaves first). A non-integer or value below 1 throws |

With `org` set and an `auth` provider, the API is fail-closed: an identity with no organization and no
`platform-admin` grant (`roleAuth({ superAdmin })`) is refused 403, and a `{ read, write }` pair is
refused outright on every organization-scoped route, because it names no identity to bind an
organization to. Without `org`, a credential that carries an `orgId` is still held to that organization.

## Other wire formats and browsers (`surfaces`, `cors`)

`surfaces` mounts another wire format on the agent stream: `chatSurface()` from
`@gnldev/chat-adapter` (useChat) at `/agents/:name/chat` by default, `aguiSurface()` from `@gnldev/agui` at
`/agents/:name/agui`. A surface only translates the format. Auth, organization, ownership, budget
and cancel are this API's, the same as `/agents/:name/stream`. A surface path must contain `:name` and may
not be `/agents/:name/run`, `/resume` or `/stream`; either mistake throws where the API is built.

`cors` lets a browser on another origin call this API, which is what an end user holding their own
token needs. It is off by default. Name the origins, or `'*'`:

```ts
import { createRestApi } from '@gnldev/server';
import type { CreateGnlConfig } from '@gnldev/durable';

declare const config: CreateGnlConfig;

export const api = createRestApi(config, { cors: { origins: ['https://app.example.com'], maxAge: 600 } });
```

A preflight is answered before any gate (204). It allows the methods `GET, POST, DELETE` and the request
headers `authorization`, `content-type`, `idempotency-key`, `last-event-id` and `x-gnl-org`, for
`maxAge` seconds (default 600). Another header (`x-gnl-actor`, `x-gnl-reason`, A2A signatures) is not
allowed cross-origin. No `Access-Control-Allow-Credentials` is sent: credentials here are bearer
tokens. `X-Gnl-Run-Id`, `X-Gnl-Idempotency-Status` and `Retry-After` are exposed.

## Frontend
For type-safe calls use [`@gnldev/client`](../client) (core) + `@gnldev/client/react` (hooks). For REST + Studio Playground in one command use [`@gnldev/cli`](../cli) `gnl dev`.

## How it works
Every call to `/run` and `/stream` names one of two things, and exactly one:

- **`workKey`** — your name for a unit of work, not for a conversation. The engine derives the run's
  id from it and returns that id in the `X-Gnl-Run-Id` header. Calling again with the same `workKey`
  is routed to the same run: durable replay, side effects once. A `workKey` is a *business name* (the
  invoice being issued, tonight's reconciliation batch) — keep sensitive data out of it, because it
  is reflected in error details and shown on Studio screens. Coming from `thread_id`? There the same
  key means *continue this conversation*; here it means *this is the same job*. A conversation is
  `threadId`, a separate field you can send at the same time.
- **`runId`** — a raw id you already hold (a resume, a fork, an id you stored).

Sending both is a 400: two identities for one call is a question with no honest answer. Sending
neither is also a 400. `Idempotency-Key` is accepted as a `workKey` alias — it names the work, which
is what that header has always meant — and it is read only when the body named nothing itself.

A `workKey` in the default `resource` scope needs a subject to be unique *within*: name the end user
(`resourceId`, or an authenticated principal), or the call is refused rather than run for nobody.

**How long a `workKey` stays unique:** as long as the run record lives — not a minute longer. Your
retention window should not be shorter than the longest retry your clients can produce.

**Was this call new work, or an answer you already had?** Every response to `/run` and `/stream`
carries `X-Gnl-Idempotency-Status`: `new` when this call started the run, `replay` when the run had
already been driven and the answer came from the journal. Nothing re-ran in the `replay` case — no
model call, no tool, no charge. It is the header to log if you want to know how much of your traffic
is retries, and the one to assert on if you are verifying that your client's retry logic is actually
deduplicating.

**A concurrent second call for an agent run follows it.** A double-click, two tabs, a retry racing
its original: the second call attaches to the execution in flight — in this process or another — and
gets the same answer; nothing executes twice. A run that has already **finished** replays (see the
header above). Workflow runs still answer a concurrent duplicate `409 run_busy` + `Retry-After`: the
same request is correct, only early.

**On SIGTERM the process drains.** `drainOnSignal()` from `@gnldev/durable` (the handler also has an `api.drain()` at runtime, but it is not in the `FetchHandler` type): a new run gets [`503 draining`](../../docs/errors/draining.md)
with `Retry-After`, the tool a run is executing finishes and is recorded, then the process exits and
another one continues the run. Give your process manager more time than the drain's 25 s.

**Auth (closed by default, in every environment):** `createRestApi(config, { auth })` accepts an `AuthProvider` (the free `@gnldev/auth` `roleAuth`, or the paid `@gnldev/auth-ee`) or a backward-compatible `{read, write}` pair. If `auth` is not given, setup throws `OpenAccessNotChosenError` naming both ways out — whatever `NODE_ENV` says. Open access is one named choice, `allowOpenAccess: true`: the API is built and prints a warning at startup. With an `auth` that names identities, a request that carries none is answered 401 unless `allowOpenAccess: true` is also set.

Without auth (or with only a `{read, write}` pair, which has no identity), the API answers only requests addressed to it as `localhost`, a `*.localhost` name or an IP address; any other `Host` gets 403 [`host_not_allowed`](../../docs/errors/host_not_allowed.md), reads included — a DNS-rebinding page's requests are same-origin to the browser, so only the name it used gives it away. List your own names with `allowedHosts: ['mybox.test', '.ngrok-free.app']` (leading dot: every name under it; `true`: every name), or `GNL_ALLOWED_HOSTS=mybox.test` in the environment. With an identity-binding provider, a request it resolves to a caller is answered under any name; one that resolved to nobody and that the provider allowed anyway is held to the same rule. A state-changing request from a page on another site that carries no identity is refused 403 [`cross_site_refused`](../../docs/errors/cross_site_refused.md); `allowCrossSite: true` lifts that check alone, for a public widget.

## Identity

**Your application's and your operators' credentials are not for browsers.** A `client` token is a
backend credential: your users reach your application, and your application reaches this. The one
credential built to reach a browser is an end user's own token (`roleAuth({ endUsers })`), together
with `cors`. No other credential below is safe to ship to a client device.

**Which credential your application carries:** `client`, not `admin` — see
[@gnldev/auth](../auth/README.md) for the four classes. `admin` cancels runs, reads the whole
organization's history and reads `/usage`; an application that runs agents needs none of that. A
`client` credential is a whitelist (`agents:run`, `workflow:run`, `run:cancel`, plus reads), so routes
added in later versions are refused rather than silently granted.

**Every `client` request names the end user it acts for.** One application credential serves many
users, so `resourceId` in the body (or `?resourceId=` on a read) says which one:

```
POST /agents/:name/run   { runId, prompt, threadId, resourceId }   → 400 without resourceId
GET  /runs?resourceId=u-ayse                                       → only that user's runs
GET  /threads?resourceId=u-ayse                                    → only that user's conversations
GET  /runs/:id?resourceId=u-mehmet                                 → 404 if the run is someone else's
```

That id is what keeps two of your users' conversations, memories and runs apart — the memory layer
scopes on it. Operator credentials may omit it; they work across the organization by design.

**If your end users carry their OWN credentials, they are bound to themselves.** A principal minted
as `kind: 'subject'` (the default for @gnldev/auth-ee's user stores and SSO logins) speaks only for
itself. Its own name wins over any `resourceId` in the request:

```
GET  /runs                              → only its own runs
GET  /runs/:id                          → 404 if the run is someone else's, even with ?resourceId=<owner>
GET  /threads/:id/messages              → 404 if the thread is someone else's
POST /agents/:name/run { resourceId }   → filed under its own name, whatever the body says
GET  /usage                             → 403: organization-wide, staff only
```

Staff (`kind: 'operator'`) works across the organization and may name any end user, or none. A caller
that is not staff and carries no name is refused. See [@gnldev/auth](../auth/README.md) for how the
kind is set.

**How a request becomes the engine's caller.** `auth.authenticate(req)` is the one place a request
is identified — it has the shape of `@gnldev/auth`'s `Identify`, the same function chat-adapter,
agui and mcp take. The server then maps the principal the ONE way every door does,
`engineCallerOf(principal, named)`, where `named` is the `resourceId` the request carries (body on a
write, `?resourceId=` on a read):

| principal `kind` | names a user? | engine caller | a run it starts belongs to |
|---|---|---|---|
| `subject` | ignored | that user | that user |
| `application` | yes | the named user | the named user |
| `application` | no | `unknown` (the agent routes and the reads answer 400 first) | nobody it can reach again |
| `operator` | no | staff | nobody (staff's own work) |
| `operator` | yes | the named user: staff speaks for her on this request | the named user |
| none, or no principal model (`{read, write}`, no `auth`) | — | staff (single-operator mode) | nobody |

A name no user can have (over 200 characters, a control character, a line separator, or a reserved
prefix such as `operator:`) is a 400, not a run filed under nobody. Staff that names a user is held to
that user's runs (a run of someone else's answers 403), and still reaches staff's own runs. Whose a run
is, is read one way everywhere — `@gnldev/durable` `runOwnerOf` + `decideRunAccess` — including the
lists: `GET /workflows/runs?resourceId=u-ayse` holds exactly the runs the gates would let Ayşe open.

**Replay and budget read the same "work".** `X-Gnl-Idempotency-Status: replay` and the budget gate's
exemption for a continuation both ask whether work exists under the run: a frozen input, a workflow
step or registry row, or rows with no owner record. An owner record alone (a run born and failed
before it froze its input) is `new`, and over budget its retry is a 402 like any new run.

## API

Everything `@gnldev/server` exports, by who needs it. `@gnldev/server/node` is a second entry.

### What an application calls

**`createRestApi(config, options?) → FetchHandler`** — the whole package. `config` is the
`createGnl` config (`CreateGnlConfig`: `agents`, `tools`, `workflows`, `storage`/`journal`, `memory`, …);
`options` is `RestApiOptions` ([Options](#options)). Do not pass the registry that `createGnl` returns
as `config`: the type refuses it (`run?: never; agent?: never`), because it would start and serve an
empty config. The handler is a function `(request) => Promise<Response>` with:

- `.fetch` — the same function, for `serve({ fetch: api.fetch })` and `app.mount('/api', api)`;
- `.routeTable` — `readonly RouteInfo[]`, every `{ method, path }` it serves (frozen; copy before sorting);
- `.drain(opts?)` — at runtime only, see [How it works](#how-it-works).

**`toNodeHandler(handler) → (req, res) => …`** from `@gnldev/server/node` — binds the handler to
Express, Fastify (through `@fastify/middie`), Koa, Nest or `node:http` ([above](#binding-it-to-a-node-server)).
Marked `@experimental`. It refuses anything that is not a fetch handler, and answers 500
`body_consumed_upstream` when a body parser ran first.

**`RestApiOptions`**, **`OrgOptions`** — the option shapes ([Options](#options)). Fill in
`RestApiOptions` with a type annotation; `org`, `budgets` and `cors` are plain objects.

```ts
import type { RestApiOptions } from '@gnldev/server';

export const options: RestApiOptions = {
  title: 'support api',
  org: { required: true },
  budgets: { default: { usdLimit: 50 } },
  limits: { maxCostUsd: 1 },
  requireAgentApproval: true,
  cors: { origins: ['https://app.example.com'] },
};
```

**`AgentMeta`** — one row of `GET /agents`: `{ name, model, system?, hasTools, maxSteps, orgs? }`.
`model` is the id when the agent's model is a string, `'custom'` otherwise; a dynamic `system` is never shown.

**`ResourceAuthResource`**, **`ResourceAuthAction`** — the argument types of `resourceAuth`:
`{ type: 'agent' | 'workflow' | 'tool' | 'run'; id: string }` and `'run' | 'read' | 'cancel' | 'resume' | string`.

```ts
import { createRestApi } from '@gnldev/server';

// Keep end users out of the back-office agent; staff may run everything.
createRestApi(config, {
  auth,
  resourceAuth: (principal, resource, action) =>
    resource.type !== 'agent' || resource.id !== 'billing-admin' || principal?.kind === 'operator',
});
```

### For an author of a wire format or a custom route

| Export | What it is | Who needs it |
|---|---|---|
| `StreamSurface`, `StreamSurfaceInput` | The contract of a `surfaces` entry: `path` (contains `:name`), `decode(body, req) → StreamSurfaceInput`, `encode(result, { runId, threadId?, c }) → Response`. Defined in `@gnldev/durable`; `StreamSurface` here is bound to Hono's `Context` | An author of a wire format (`chatSurface`, `aguiSurface` are two) |
| `pipeAgentStream(c, runId, result, opts?)` | Writes an agent stream as SSE with resumable `id:` lines. `opts.lastEventId` skips events the client has seen | A host route of your own that streams a `gnl.stream()` result from a Hono `Context` |
| `sseResponse(c, cb, onError?)` | Hono's `streamSSE` plus `Cache-Control: no-cache, no-transform` and `X-Accel-Buffering: no`, so a compressing proxy does not buffer a live stream | The same |
| `buildOpenApi(agentNames, workflowNames?, title?, surfacePaths?)` | The OpenAPI 3.1 document `GET /openapi.json` serves, for a fixed list of names | A host that serves or stores the schema itself |
| `EDGE_ERROR_CODES`, `EdgeErrorCode` | The codes this package's edge puts on the wire that the engine does not: `agent_not_approved`, `resource_denied`, `budget_exceeded`, the three `a2a_*`, `body_consumed_upstream` | A client or check that enumerates codes; each has a page in [docs/errors](../../docs/errors/README.md) |
| `FetchHandler`, `RouteInfo` | The handler type, and one `{ method, path }` of `routeTable` | Anyone typing a handler, or a test that walks the routes |

### Internal exports — do not build on these

`REST_API_OPTION_KEYS` (the option names, read by the misplaced-option check) ·
`interruptsFromSteps` (re-export of `@gnldev/durable`'s, used by the SSE writer).

## License

Apache-2.0 — see [LICENSE](./LICENSE).
