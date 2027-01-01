# @gnldev/studio

> Part of [GNL](https://github.com/gnlhq/gnldev), a full agent framework for TypeScript — works with the rest of it, or on its own.

Durable run **inspector + Playground**. Run history from the journal: timeline, time-travel, reconstructed
state, cost, an OTEL-like trace waterfall, fork, approval (resume). **Playground** (when `gnl` is given):
pick an agent from the browser → prompt → **streaming** response → interrupt approval → that run's trace.
The UI is @gnldev/studio-ui — a React + Vite build, served as prebuilt static assets. It must be built before running; without it the server answers with a "dist not found" page.

> Install: `pnpm add @gnldev/studio` — it ships with the prebuilt UI bundle the inspector serves. (Or build both from a [repo clone](https://github.com/gnlhq/gnldev): `pnpm install && pnpm -r build`.)

```bash
npm i @gnldev/studio @hono/node-server@1   # peer/dep: @gnldev/durable, hono, @hono/node-server
```

Pin `@hono/node-server` to `1`: Studio is built and tested against the 1.x line, and an unpinned install resolves 2.x, which npm then refuses next to `@gnldev/cli` (ERESOLVE).

## When to use it

It is the console for the people who run your agents: find a run, see each step and what it cost,
approve a tool call that is waiting, fork a run from a step, try an agent in the browser, manage
organizations, users and budgets. It goes **behind your own login**, next to (not inside) the API
your application calls, and it is for staff only.

## When you do not need it

- Your application calling agents over HTTP: that is [`@gnldev/server`](../server/README.md). Studio refuses `client` and end-user credentials.
- Nothing needs a person to look: logs and your own tooling over the journal are enough (`gnl run <id>` prints a run's timeline).
- Local development: `gnl dev` already mounts Studio at `/studio` next to the REST API.

## Minimal setup

Studio is closed by default, like every door: pass `auth`, or `allowOpenAccess: true` on purpose.

```ts
import { createStudioApp, createStudioRunner } from '@gnldev/studio';
import { createGnl } from '@gnldev/durable';
import { roleAuth } from '@gnldev/auth';

const config = { journal, agents: { support } };
const gnl = createGnl(config);

const studio = createStudioApp({
  reader: journal,
  auth: roleAuth({ admin: { token: process.env.STUDIO_ADMIN_TOKEN } }),
  gnl: createStudioRunner(gnl, config),   // ← turns on the Playground (run/stream agents)
  // resume: ... (for timeline approval/fork, optional)
});
```

`createStudioApp` returns a **web-standard fetch handler**, not a framework object, so it binds to
whatever your app already runs on:

```ts
// Hono
app.mount('/studio', studio);

// Express, Fastify, Koa, Nest, bare node:http — anything on Node
import { createServer } from 'node:http';
import { toNodeHandler } from '@gnldev/studio/node';
express().use('/studio', toNodeHandler(studio));       // mount BEFORE express.json()
await fastify.register(middie);                        // @fastify/middie
fastify.use('/studio', toNodeHandler(studio));
koa.use(c2k(mw));                                      // koa-connect, before koa-bodyparser
createServer(toNodeHandler(studio)).listen(4321);      // node:http

// On its own port
serve({ fetch: studio.fetch, port: 4321 });
```

Mount it **before** whatever parses request bodies. A parser that runs first reads the stream to the
end and hands the result to the framework, not to us — the handler then sees a POST with no body.
It is the one ordering rule this package has, it is the same rule better-auth's Node handler carries,
and getting it wrong now answers with `body_consumed_upstream` instead of blaming your request.
Your own routes keep the parser: it still runs for everything mounted after.

Bind at the **middleware** layer, not as a route. On Fastify that is the whole difference: middleware
runs before body parsing, a route runs after it — which is why `fastify.all('/studio/*', ...)` looks
correct, passes every GET, and answers 400 to a perfectly good POST.

Two things that bite quietly, so they are worth reading once:

**Mount order.** `app.mount()` registers one blanket wildcard per call, unlike `app.route()`. A
catch-all mount at `/` swallows everything registered after it — mount the specific paths first, or
Studio answers 404 and looks broken when it is only buried.

**Sub-path prefixes.** A host that mounts under a prefix has already stripped it from the request;
do not add it back when bridging by hand. `toNodeHandler` exists partly to keep you out of this, and
partly because a hand-written Node bridge that forgets `res.flushHeaders()` serves SSE with the head
withheld until the first chunk — a quiet event stream then hangs the browser and nothing throws.

CLI (standalone):
```bash
gnl-studio --db runs.db                 # inspector only, on a SQLite file
gnl-studio --config gnl.config.ts       # + Playground (run agents in the browser)
gnl-studio --config gnl.config.ts --port 4747 --host 127.0.0.1   # the defaults
```

Flags: `--db <file>` or `--config <file>` (one is required), `--port` (default `4747`), `--host`
(default `127.0.0.1`), `--allow-open-network`. From `--config` the CLI reads the project's `auth`
(an `AuthProvider`, or the `{ admin, viewer }` credential map `gnl add auth` writes).

By default the CLI only binds to `127.0.0.1` (so an auth-less Studio doesn't unintentionally spread across
the network); pass `--host 0.0.0.0` for external access — which requires either `auth` in the config or an
explicit `--allow-open-network`, because an unauthenticated admin surface on a network address is
refused rather than warned about, and the message says which of the two to pick. The port is never opened
either way. `gnl studio` then exits 1; `gnl dev` prints the refusal but does NOT exit — it runs the server
in a `tsx watch` child, and a watcher stays up waiting for a file change. Nothing is listening, but a
supervisor or CI step waiting on an exit code waits forever, so use `gnl studio` where an exit code is
what you are checking. `createStudioApp`/`createStudioApi` without `auth`
can only be set up open DELIBERATELY, via the `allowOpenAccess: true` option, in every environment — if
the flag is missing, setup throws `OpenAccessNotChosenError` naming both ways out; with it, Studio warns
once via `console.warn` when it is built. The CLI treats binding to loopback as an
intentional choice for open access (and still warns).

## How it works
**Runs view note:** nested runs (network steps `net:<parentRunId>:<i>`, agent-tool sub-agents
`agent:<toolCallId>`) show up in the list as SEPARATE top-level runs — by design (two-level durability;
details: the core-hardening review). To see the network's dynamic tree hierarchically, use the Networks
view (`getNetworkTrace`).

The UI rewrites `./api` relative to `apiBase` (admin↔API separation, can be mounted under any prefix). The
Playground's approval flow doesn't go through a separate resume — it goes to `/run` with the **same runId +
prompt + approvals** → the suspended tool is released (the run's [at-most-once guarantee](../durable/README.md#what-never-charged-twice-actually-means) is preserved). REST + Studio in one
command: [`@gnldev/cli`](../cli) `gnl dev`.

## API

Every factory returns a `FetchHandler`, and every one accepts a bare `JournalReader` as shorthand
for `{ reader }`:

- `createStudioApi(reader | StudioApiOptions)` — JSON API only, no UI.
- `createStudioApp(reader | StudioAppOptions)` — the API **plus** the served UI.
  `StudioAppOptions extends StudioApiOptions` with one extra field, `apiBase`.
- `createStudioAdmin({ apiBase? })` — the admin HTML on its own, for an API mounted elsewhere.

An option name that is not in the tables below is refused, naming the nearest one.

**Where the routes are.** `createStudioApi` serves the API at its own root; `createStudioApp` serves the
UI at `/` and the same API under **`/api`**. Every path in this README is relative to the API root:
`POST /users/:id/revoke` is `POST /api/users/:id/revoke` behind `createStudioApp` (and behind
`gnl dev`, which mounts it at `/studio`: `POST /studio/api/users/:id/revoke`). Two routes sit on
the app itself, outside `/api`, and need no credential: `GET /openapi.json` and `GET /swagger`
(the Swagger page is served with `frame-ancestors 'none'`). `createStudioApi` has neither.

### Options

`StudioApiOptions` is one option per surface, and a surface is off until you pass its option. Without
its option a route answers 501 (or an empty list), and the capability in `GET /capabilities` is `false`.

| Option | Default | Turns on |
|---|---|---|
| `reader` (**required**) | — | The run list and run detail. A `JournalReader`: `storage.runs` bridged with `toJournal`, or your `journal` |
| `resume` | off | Approval, fork, the Approvals view. `(runId, approvals, ctx?) => Promise<{ text?, interrupts?, finishReason? }>` (`StudioResume`) |
| `compensate` | off | `POST /runs/:id/compensate` — `(runId, { dryRun? }, ctx?) => Promise<unknown>`, wired to `compensateRun` with your tools. Irreversible: write-gated and audited |
| `chat` | off | Live chat — `(message, { runId? }, ctx?) => Promise<{ runId?, text?, interrupts?, finishReason? }>` (`StudioChat`) |
| `gnl` | off | The **Playground** — `createStudioRunner(gnl, config)` builds one from a `createGnl` instance (`StudioAgentRunner`) |
| `memory` | off | The Memory/Threads view. A `StudioMemory`, or a function of the organization |
| `memoryFactory` | off | `(reader) => StudioMemory`, used when `memory` is not given and the reader is writable |
| `workflows` | off | The Workflows view: `{ listWorkflows() }` (`StudioWorkflows`); the runner also lists code workflows |
| `workflowInputs` | none | Per-workflow input help `{ [name]: { schema?, example?, description? } }` |
| `workflowStore` | the journal | Where managed (UI-authored) workflows live: `{ list, get, set, delete }`. A store, or a function of the organization |
| `compileWorkflow` | off | Runs a managed workflow with the real engine; pass `compileManagedWorkflow` from `@gnldev/studio/workflow` |
| `scorers` | off | The Scorers view: `{ list(), score(runId, names, { expected? }) }` |
| `datasets` | off | The Evals view: `{ list(), run(id, { scorers? }, ctx?) }` |
| `evalGate` | off | `{ datasetId, minAvg? }` — a suite that must pass before a managed agent version is promoted: every average at or above `minAvg` (0 to 1, default `0.5`) and every case finished, the rule of `@gnldev/evals`' `checkEvalThresholds`. Otherwise 412, with `aggregate`, `minAvg` and the cases that did not finish in `unfinished` (`caseId`, `reason`). The decision is always audited. Needs `datasets`, which returns the cases with their `error`, as `evalDataset` does |
| `mcp` | off | The MCP Servers view: `{ id, name?, client: { listTools() } }[]` |
| `a2a` | `false` | `true`: the Networks view (agent-to-agent edges read from the journal) |
| `queue` | off | The Jobs view: `{ listJobs(ctx?), retry?(id, ctx?) }`. A queue, or a function of the organization |
| `events` | off | The **Dead-letter** view — quarantined `@gnldev/events` deliveries (see below) |
| `deadEventScan` | see below | Bounds on `GET /dead-events` |
| `cache` | off | The Cache view: `{ stats(ctx?), invalidate?(key?, ctx?) }` |
| `vectors` | off | The Knowledge view: `{ search(query, topK?, ctx?) }` |
| `org` | off | Multi-organization mode: `{ resolve?(req) }`, default reads the `x-gnl-org` header. A header scopes **reads only**; a write that names an organization by header is 403. A credential bound to an organization (`orgId`) scopes reads and writes |
| `auth` | none → refuses to build | An `AuthProvider` (`roleAuth`, `@gnldev/auth-ee`) or `StudioAuth` `{ read?, write? }` predicates. Studio admits **operators only** |
| `allowOpenAccess` | `false` | `true` builds with no auth, with one warning (`gnl studio` decides this itself, see above) |
| `allowedHosts` | `[]` | Names Studio answers for a request that carries no identity (no provider, or a provider that allowed a request it resolved to nobody), besides `localhost`, `*.localhost` and IP addresses; others get 403 [`host_not_allowed`](../../docs/errors/host_not_allowed.md) (DNS rebinding). `true` = every name. `GNL_ALLOWED_HOSTS` adds to it |
| `allowCrossSite` | `false` | `true` lets pages on other sites make state-changing requests with no credential (403 [`cross_site_refused`](../../docs/errors/cross_site_refused.md) otherwise); the host rule stays |
| `users` | off | The Users view (a paid surface — the contract is here, the implementation is in `@gnldev/auth-ee`): `StudioUserStore` |
| `userErasure` | off | `{ storage, erasers?, memory?, settleMs? }` — what `DELETE /users/:id` and `DELETE /organizations/:id` erase (see below). `settleMs` defaults to `10000` |
| `budgets` | none | `{ default?, perOrg? }`, each `{ usdLimit?, tokenLimit? }`: the limits `GET /organizations` reports against and `alerts` fires on. An organization's `perOrg` entry wins over `default` |
| `alerts` | none | `{ webhook?, timeoutMs? }` — one POST for an organization over budget (`type: 'budget-exceeded'`) and one per tool call waiting for approval (`'approval-pending'`), each sent once. `timeoutMs` defaults to `5000`; a failing webhook never breaks the request |
| `retention` | none | Defaults for `POST /retention/sweep`: `{ olderThanMs, keepSuspended = true, keepUnfinished = true, auditOlderThanMs?, suspendedTtlMs?, tombstoneTtlMs? }`. Nothing sweeps by itself: wire the route to your cron |
| `otelExport` | off | `(runId) => Promise<{ ok, target?, error? }>` — Studio only *triggers* it; your code calls `@gnldev/otel` with its own endpoint and key |
| `optimizer` | off | The Cost tab. Built by `studioOptimizer(...)` from `@gnldev/optimizer`; you do not write one |
| `lab` | off | The Lab tab. Built by `studioLab(...)` from `@gnldev/lab`; you do not write one |
| `modelSuggestions` | `[]` | Extra model ids for the Playground's model box (`GET /model-providers`) |
| `apiBase` | `''` | *(`createStudioApp`/`createStudioAdmin` only)* the prefix the UI fetches against |

`deadEventScan`: `timeoutMs` `30000`, `queueWaitMs` `5000`, `queueDepth` `64`, `maxAbandonedScans` `2`
(what each does: [Dead-letter](#dead-letter-when-events-is-given)).

**Host stores and organizations.** `memory`, `workflowStore`, `queue`, `events`, `cache` and
`vectors` are your objects, with your storage behind them. Each takes an object or a function of the
calling organization (`StudioScopedOption`):

```ts
import { createStudioApp } from '@gnldev/studio';
import { withOrgStorage } from '@gnldev/durable';
import { memoryPreset } from '@gnldev/memory';

createStudioApp({
  reader: journal,
  org: {},
  // Called once per organization (orgId undefined for the root operator), then kept.
  memory: ({ orgId }) => memoryPreset(orgId ? withOrgStorage(storage, orgId) : storage),
});
```

An **object** is one store for the whole deployment: it serves a single-tenant deployment and the
root operator, and a caller acting as an organization is refused with 403
[`org_scope_refused`](../../docs/errors/org_scope_refused.md). A **function** is called once per
organization (`orgId` undefined for the root operator) and each organization is served only from
the store returned for it. There is no flag that lets one object serve organizations — a store
Studio obtained for the organization is the only way.

**`capabilities` is not an export** — it is the body of `GET /capabilities`, computed per request
from the options above (and reported *for the calling identity*, so an organization-scoped caller
sees `false` for anything its scope cannot reach). The UI builds itself from it, which is why the
endpoint is deliberately public. Around three dozen booleans, including `resume`, `fork`, `chat`,
`playground`, `stream`, `tools`, `memory`, `workflows`, `queue`, `queueManage`, `cache`, `cacheManage`,
`deadEvents`, `eventsManage`, `knowledge`, `approvals`, `audit`, `organizations`, `authRequired`.
The `*Manage` pairs are button visibility only — the write action behind each one is enforced
server-side on every request regardless.

### Routes

**Permission.** A route is gated by a named permission, or by the coarse *write* check (`write` below).
With the free `roleAuth`, every read permission is open to `viewer` and `admin`, and everything else
(named writes and `write`) to `admin`. With `@gnldev/auth-ee` each named permission is assigned per
user ([`GET /permissions/catalog`](#routes) lists them). Studio admits **operators only**: a `client`
or end-user credential is refused with 403 on every route. *Platform* means the caller must also be
an operator of no single organization (or hold the `platform-admin` grant): an organization-bound
admin is refused 403.

**Errors that can happen on any route** and are left out below: 401 no or bad credential · 403
`host_not_allowed` / `cross_site_refused` (requests with no identity) · 403 organization rules
(`x-gnl-org` on a write, an identity with no organization, another organization) · 400 `invalid_json`.
A **501** means the option behind the route was not given (or the store is not writable). One page per
code: [docs/errors](../../docs/errors/README.md).

**Meta and identity**

| Method | Path | What it does | Permission | Main errors |
|---|---|---|---|---|
| GET | `/capabilities` | What this caller's UI may use: about three dozen booleans, and `scopeRefused` (capabilities the deployment has but this organization-scoped caller cannot reach) | none | — |
| GET | `/me` | The caller: `{ id, roles, orgId, operator, platformAdmin, scope, strictMultiOrg }` | any caller (coarse read) | 401 |
| GET | `/permissions/catalog` | `{ enabled, permissions, rolePresets }`; `enabled: false` and empty unless the provider reports `rbac` | any caller (coarse read) | — |
| GET | `/model-providers` | `{ providers, models }` for the Playground's model box | `catalog:read` | — |
| POST | `/auth/sse-ticket` | A one-use ticket for `GET /events`, valid 60 s: `{ ticket, expiresAt }` | any caller (coarse read) | — |
| GET | `/events` | **SSE** — the run list changed: `{ runIds, at }`. Send `?ticket=` (from above), `?token=` (a bearer token) or the header | `runs:read`, or a ticket | 401 invalid or expired ticket |

**Runs**

| Method | Path | What it does | Permission | Main errors |
|---|---|---|---|---|
| GET | `/runs` | Without `limit`: every run, a flat array. With `limit` (1–500): `{ items, nextCursor, total }`, newest first; `cursor`, `status`, and (with `limit`) `agent` and `q` (part of the run id) | `runs:read` | 400 bad `status` or `cursor` |
| GET | `/runs/:id` | The journal entries | `runs:read` | — |
| GET | `/runs/:id/state` | The state rebuilt at `?step=N` (default: the end) | `runs:read` | — |
| GET | `/runs/:id/diff` | What step `?step=N` added, and the pending calls before and after | `runs:read` | — |
| GET | `/runs/:id/trace` | A span waterfall `{ totalMs, cost, spans }` | `runs:read` | — |
| GET | `/runs/:id/cost` | Tokens and cost | `money:read` | — |
| GET | `/runs/:id/memory-context` | Where the model's context came from: `{ context, layout }` | `threads:read` | 500 `store_port_missing` |
| GET | `/runs/:id/scores` | Runtime scorer results `{ scores }` | `runs:read` | — |
| GET | `/runs/:id/processors` | Compliance reports of the processors `{ reports }` | `runs:read` | — |
| GET | `/runs/:id/incidents` | Guard incidents (duplicate guard, loop detection, limits) `{ incidents }` | `runs:read` | — |
| GET | `/runs/:id/network` | The routing trace of a network run `{ routes, steps }` | `runs:read` | — |
| GET | `/runs/:id/regression/:otherId` | Compares two runs | `runs:read` | — |
| POST | `/runs/:id/score` | Scores the run `{ scorers?, expected? }` with your `scorers`. The score is kept on the run, and a judge scorer calls a model | `run:write` | 501, 404, 400 |
| POST | `/runs/:id/fork` | Forks at `{ step?, newRunId? }` and resumes the fork | `run:write` | 501 (no `resume` or store), 404, 409 caller-conflict codes |
| POST | `/runs/:id/resume` | Answers the tool calls waiting for approval `{ approvals: { [toolCallId]: boolean } }` | `run:write` | 501, 404, 409 caller-conflict codes (`run_actor_mismatch` for a run an end user started) |
| POST | `/runs/:id/cancel` | Durable cancel: the run stops at its next model step, in any process. `{ ok, durable, ended? }` | `run:write` | 501, 404 |
| POST | `/runs/:id/compensate` | Undoes an abandoned run `{ dryRun? }` → `{ ok, report }` | `run:write` | 501 (no `compensate`), 404 |
| DELETE | `/runs/:id` | Purges the run (erasure). `?allowUnfinished=true` also deletes runs that have not ended | `run:delete`, platform | 409 `run_not_ended` or `run_not_a_run`, 501 |
| POST | `/runs/:id/otel-export` | Exports the trace through your `otelExport` | `write` | 501, 404 |
| GET | `/approvals` | Tool calls waiting for a person, across all suspended runs `{ items, serverNow }` | `runs:read` | 500 `store_port_missing` |
| GET | `/steps-in-doubt` | Workflow steps whose outcome is unknown | `runs:read` | — |
| POST | `/steps-in-doubt/answer` | Says whether a step happened: `{ runId, stepKey, happened, output?, confirmed? }`. "It happened" needs `output`; "it did not" needs `confirmed: true` | `run:write` | 400, 404 not in doubt, 409 changed since listed |
| GET | `/semantic-guard` | Semantic duplicate-guard telemetry | `runs:read` | — |
| GET | `/metrics` | Run counts, cost and tokens per day (`?days=`) | `runs:read` | — |
| GET | `/metrics/runs` | Per-run metrics (`?limit=` 1–1000) | `runs:read` | — |

**Governance**

| Method | Path | What it does | Permission | Main errors |
|---|---|---|---|---|
| GET | `/audit` | The audit trail, newest first: `?limit=` (1–1000, default 200), `?action=`, `?q=`, `?org=` (operators only) | `audit:read` | — |
| GET | `/organizations` | Organizations with usage, cost and budget status | `money:read` | — |
| POST | `/organizations` | Registers one: `{ id, label? }` | `org:write`, platform | 400 no id, `:` in id, `default`; 409 already registered or still being deleted; 501 multi-org off |
| DELETE | `/organizations/:id` | Erases everything the organization owns, in every store (`userErasure`) | `org:write`, platform | 404 `organization_not_found`, 409 no `userErasure`, 501 |
| PUT | `/organizations/:id/budget` | `{ usdLimit?, tokenLimit? }` | `budget:write` | 403 (another organization's), 501 |
| GET | `/users` | The user list (an organization admin sees its own members) | `users:read` | — |
| POST | `/users` | Creates a user: `{ email?, name?, roles?, permissions?, orgId?, kind?, ttlMs?, expiresAt? }` → `{ ok, user, token }`. The token is shown once | `users:write` | 400, 403 (cannot grant what you do not hold; other organization), 501 no `users` |
| PATCH | `/users/:id` | Changes `{ roles?, permissions?, kind? }`; at least one | `users:write` | 400, 403, 501 |
| POST | `/users/:id/revoke` | Revokes the token | `users:write` | 403, 501 |
| DELETE | `/users/:id` | Deletes the person and erases their data ([below](#deleting-a-user-when-users-is-given)) | `users:write` | 404, 409 `user_runs_in_flight` or no `userErasure`, 501 |
| GET | `/policy` | The tool policy: `version`, `rules` | `catalog:read` | — |
| PUT | `/policy` | Replaces the rules `{ rules: [{ tool, action, reason? }] }`, `action` one of `allow`, `deny`, `confirm`, `approve`, `require-approval` | `policy:write`, platform | 400, 409 `version_conflict`, 501 |
| GET | `/pricing` | `{ version, overrides, effective, editable }` | `money:read` | — |
| PUT | `/pricing` | Replaces the price overrides `{ models: { [id]: {…} } }` | `policy:write`, platform | 400, 409 `version_conflict`, 501 |
| POST | `/retention/sweep` | Deletes old runs. Body overrides the `retention` option: `olderThanMs` (required somewhere), `keepSuspended`, `keepUnfinished`, `auditOlderThanMs`, `suspendedTtlMs`, `tombstoneTtlMs` | `write`, platform | 400 no `olderThanMs`, 501 |
| GET | `/retention/orphans` | Thread state with no run behind it | `runs:read` | 500, 501 |

**Agents, tools and the Playground**

| Method | Path | What it does | Permission | Main errors |
|---|---|---|---|---|
| GET | `/agents` | Agents the caller may see, for the selector (`[]` without `gnl`) | `catalog:read` | — |
| GET | `/agents/registry` | The agent approval registry | `catalog:read`, platform | 403, 501 |
| POST | `/agents/registry/:name/approve` | Approves an agent (`{ note? }`) | `write`, platform | 403, 501 |
| POST | `/agents/registry/:name/block` | Blocks an agent | `write`, platform | 403, 501 |
| POST | `/agents/:name/run` | Runs an agent: `{ runId, prompt \| messages, threadId?, resourceId?, approvals?, model?, temperature?, topP?, system?, tools? }`. `runId` is required here (no `workKey`). → `{ ok, runId, text, interrupts, finishReason }` | `agents:run` | 501 no `gnl`, 400 no `runId`, 404 agent not visible, run errors as in `@gnldev/server` |
| POST | `/agents/:name/stream` | The same as **SSE** (schema of [`@gnldev/server`](../server/README.md#sse-schema-stream)) | `agents:run` | 501 no streaming runner, 400 |
| GET | `/tools` | Tools and which agents use them | `catalog:read` | — |
| POST | `/tools/:name/execute` | Test-runs a tool `{ input, durable?, approve? }` → `{ ok, result, runId? }` or `{ error, blocked?, runId? }` | `write` | 501 (needs `toolExec`) |
| POST | `/chat` | `{ message, runId? }` through your `chat` | `write` | 501, 400 no message |
| GET | `/managed-agents` | Versions of code-defined agents edited in Studio | `catalog:read` | — |
| POST | `/managed-agents` | Adds a version `{ name, model, system?, maxSteps?, note? }` | `write` | 400, 422 not a code-defined agent, 501 |
| POST | `/managed-agents/:name/promote` | Makes `{ version }` the active one (through `evalGate` when set) | `write` | 400, 404, 412 gate failed, 501 |
| DELETE | `/managed-agents/:name` | Removes the agent's versions | `write` | 404, 501 |
| DELETE | `/managed-agents/:name/versions/:version` | Removes one version | `write` | 400, 404, 409, 501 |

**Threads (when `memory` is given)**

| Method | Path | What it does | Permission | Main errors |
|---|---|---|---|---|
| GET | `/threads` | Conversations (`?resourceId=` filters) | `threads:read` | — |
| GET | `/threads/:id/messages` | The messages | `threads:read` | — |
| GET | `/threads/:id/working-memory` | The thread's working memory | `threads:read` | — |
| PATCH | `/threads/:id` | Updates `{ title?, metadata? }` | `write` | 400, 501 |
| DELETE | `/threads/:id` | Deletes the thread and its runs | `write` | 409 `thread_runs_in_flight`, 501 |
| DELETE | `/threads/:id/messages` | Deletes the messages after `{ afterIndex }` | `write` | 400, 501 |

**Workflows, evals and integrations**

| Method | Path | What it does | Permission | Main errors |
|---|---|---|---|---|
| GET | `/workflows` | Code workflows and managed ones (`source: 'code' \| 'managed'`) | `catalog:read` | — |
| GET | `/workflows/:name/def` | A managed workflow's definition | `catalog:read` | 404, 501 |
| POST | `/workflows` | Creates a managed workflow `{ name, description?, steps: [{ id, agentName, prompt? }] }` | `workflow:write` | 400, 501 |
| PUT | `/workflows/:name` | Replaces it | `workflow:write` | 400, 501 |
| DELETE | `/workflows/:name` | Deletes it | `workflow:write` | 403, 501 |
| POST | `/workflows/:name/run` | Runs a workflow `{ input, runId?, maxSteps?, dryRun?, resume? }` (`dryRun` only for managed ones) | `write` | 404, 400, 501 |
| POST | `/workflows/:name/run-stream` | The same, streamed | `write` | 404, 501 |
| POST | `/workflows/:name/runs/:id/fork` | Forks a workflow run | `write` | 404, 409, 501 |
| GET | `/workflows/run/:runId` | One workflow run's state | `runs:read` | 501 |
| GET | `/workflows/:name/runs` | A workflow's runs | `runs:read` | 501 |
| GET | `/workflows/runs` | All workflow runs: `?status=` (`suspended`, `paused`, `completed`, `failed`, `canceled`, `forked`), `?limit=`, `?cursor=` | `runs:read` | 400 bad `status`, 501 |
| POST | `/workflows/runs/:id/cancel` | Cancels a workflow run durably | `write` | 404, 501 |
| GET | `/scorers` | Scorer names | `catalog:read` | — |
| GET | `/datasets` | Eval datasets | `catalog:read` | — |
| POST | `/datasets/:id/run` | Runs the suite `{ scorers? }` | `write` | 400, 501 |
| GET | `/mcp-servers` | The MCP servers and their tools | `catalog:read` | — |
| GET | `/a2a-network` | Agent-to-agent call edges | `catalog:read` | — |
| GET | `/jobs` | The queue's jobs | `catalog:read` | — |
| POST | `/jobs/:id/retry` | Re-enqueues a failed job | `write` | 409 not retryable, 501 |
| GET | `/dead-events/topics` | The topic and consumer inventory | `catalog:read` | — |
| GET | `/dead-events` | Quarantined events `?topic=&consumer=` (both required) | `catalog:read`; `payloads:read` for the bodies and error text | 400, 429 `dead_scan_busy`, 503 `dead_scan_store_wedged`, 504 `dead_scan_timeout` |
| POST | `/dead-events/release` | Releases one `{ topic, consumer, id }` | `write` | 400, 409, 501 |
| GET | `/cache/stats` | `{ hits, misses, hitRate, size }` | `catalog:read` | — |
| POST | `/cache/invalidate` | Invalidates `{ key? }`; → `{ ok, deleted }` | `write` | 501 |
| GET | `/scheduler/triggers` | Scheduled triggers | `catalog:read`; `payloads:read` for `input` and `lastError` | — |
| POST | `/knowledge/search` | `{ query, topK? }` against your `vectors` | `catalog:read` and `payloads:read` | — |

**Cost optimizer and Lab** — answer 501 until `optimizer` / `lab` is given. Their bodies are defined
by `@gnldev/optimizer` and `@gnldev/lab`, not here.

| Method | Path | What it does | Permission |
|---|---|---|---|
| GET | `/optimizer` | The agents and candidate models | `catalog:read` |
| GET | `/optimizer/diagnosis` `/optimizer/history` `/optimizer/report` | Where an agent's money went; kept replays; a Markdown report. Each takes the agent (`?agent=`) | `money:read` |
| POST | `/optimizer/replay` | Replays an agent's latest runs with another model `{ agent, model, limit, keepLast? }` | `write` |
| GET | `/lab`, `/lab/scenarios`, `/lab/form-plan`, `/lab/playground/base` | Catalog, scenarios and plans | `catalog:read` |
| GET | `/lab/plan`, `/lab/prune-plan`, `/lab/words-plan`, `/lab/capsule`, `/lab/thread-plan` | What an explanation would take (no model is called) | `runs:read` |
| POST | `/lab/explain`, `/lab/capsule`, `/lab/thread`, `/lab/best-form`, `/lab/prune`, `/lab/words` | The experiments (they call a model) | `write` |
| GET, POST, PATCH, DELETE | `/lab/saved-scenarios`, `/lab/saved-scenarios/:agent/:id`, `/lab/saved-scenarios/run` | Kept scenarios | `write` |
| GET | `/lab/experiments` | Kept experiments: `?kind=` (`explain`, `capsule`, `thread` or `best-form`), `?target=` (the run id; not for `best-form`), `?limit=` (1–50, default 20) | `write` |
| POST | `/lab/playground/play`, `/lab/playground/measure`, `/lab/playground/scenario`, `/lab/playground/scenarios/run` | The lab's playground | `write` |

### Deleting a user (when `users` is given)

`DELETE /users/:id` deletes the person, not only the directory entry. It revokes the token, erases
their runs, threads, memory and documents with `@gnldev/durable`'s `eraseSubject`, then removes the
entry. Pass the storage your agents run on:

```ts
import { createStudioApi } from '@gnldev/studio';
import { toJournal } from '@gnldev/durable';
import { jobEraser } from '@gnldev/queue';
import { createJournalUserStore } from '@gnldev/auth-ee';

// `storage`: the root storage your agents run on.
const users = createJournalUserStore(storage.runs);
createStudioApi({ reader: toJournal(storage), users, userErasure: { storage, erasers: [jobEraser(storage)] } });
```

The answer carries the erasure report: `{ ok, id, erased: { journalRows, memoryThreads, … }, complete }`.
`complete: false` means the erasure found threads of this person it could not reach (a memory kept in
another storage: pass it as `userErasure.memory`), or a run of theirs started during the delete and was
still writing after it (`runsInFlight`). A member is erased in its own organization.

**A turn that is already running is waited for.** The revoke stops new requests, not a turn inside the
model; that turn writes its answer and the thread's messages when the model returns. (Measured: a
delete during a running turn answered `complete: true`, and the turn's text was in the thread
afterwards.) So the delete revokes, then waits up to `userErasure.settleMs` (default 10 000 ms) for the
person's runs to stop writing, erases, and looks again. Runs still writing at the deadline are
cancelled — they stop at their next model step — and the delete answers 409
[`user_runs_in_flight`](../../docs/errors/user_runs_in_flight.md) with `runs`, erasing nothing: the user
stays listed and revoked, and the same delete sent again finishes it. `?keepData=true` erases nothing,
so it does not wait.

Without `userErasure`, the delete is refused with 409. Revoke the user instead
(`POST /users/:id/revoke`), or delete with `?keepData=true` when keeping the data is deliberate (a
legal hold, or an erasure you run elsewhere). A user id is never handed to someone else afterwards:
the auth-ee stores give every new user a fresh random id, even for the same email.

### Playground (when `gnl` is given)

`GET /agents` lists the agents, `POST /agents/:name/run` and `POST /agents/:name/stream` run one (SSE,
the same schema as [`@gnldev/server`](../server/README.md#sse-schema-stream)). Running needs `agents:run`.
Unlike the REST API, the Playground names a run by `runId` only; `workKey` is not read. An operator may
send `resourceId` to run as that user (refused 400 if it is not an id a user can have). The run
is stamped with the operator's verified identity (`actor`), not the `resourceId` the body names, so
it falls under the same ownership lock as `POST /runs/:id/resume`.

### Dead-letter (when `events` is given)

`@gnldev/events` quarantines a delivery after `maxAttempts` failures. `events: StudioEvents` gives the
inspector a view of those records — and Studio takes **no dependency on `@gnldev/events`**: you wrap
your own `WorkStore`, the same pattern `queue` and `cache` use.

```ts
import { listDeadEvents, retryDeadEvent } from '@gnldev/events';

createStudioApp({
  reader: journal,
  events: {
    topics: () => [{ topic: 'refunds', consumers: ['refunder'] }],
    listDead: (topic, consumer) => listDeadEvents(storage.work!, topic, consumer),
    release: (topic, consumer, id) => retryDeadEvent(storage.work!, topic, consumer, id),
  },
});
// With organizations, pass a function instead: `events: ({ orgId }) => ({ ...same, over orgId's WorkStore })`.
```

- `topics` (optional) is the inventory the view is pointed at; without it the view asks for a topic
  and a consumer as free text, because `listDead` needs both.
- `listDead` is **expensive by construction** — it scans the topic log and does one `get` per event.
  It is a management call, not a feed: Studio never polls it, and the UI refreshes only on an explicit
  operator action.
- `release` (optional) turns on the release action. It is *not* the queue's retry: `queue.retry`
  re-enqueues under a new id and leaves two rows, a release stamps the existing record
  (`status: 'released'`, `releases` incremented) and leaves one. It is per-consumer on purpose —
  re-emitting the event would redeliver it to every healthy consumer too. Return `false` when there is
  nothing to release (never quarantined, or since delivered); the server answers 409. Note that
  `retryDeadEvent` has a **third** `false`: it gives up rather than clobbering a record that keeps
  changing underneath it (5 lost compare-and-swaps in a row — two operators, two tabs, a script racing
  a human). The 409 body names only the first two reasons, so a release that fails while the record is
  visibly still `quarantined` is worth simply retrying; nothing was overwritten.

Routes — `GET /dead-events/topics` · `GET /dead-events?topic=&consumer=` (both parameters required;
400 without them) · `POST /dead-events/release` `{ topic, consumer, id }` (write-gated, audited as
`event.release`).

**The event body is not in the default answer, and neither is the handler's error text.** The list
route requires `catalog:read`, the *configuration* permission, and a quarantined event's `payload` is
whatever the producer emitted. So two things must be true before a body leaves the process: the
caller **asked** (`?payload=1`) and the caller **may** (the `payloads:read` permission, new in
`PERMISSION_CATALOG`). A caller that asked without the permission still gets the list, with
`payloadRestricted: true` on each row — reading the quarantine is legitimately part of
`catalog:read`; only the bodies are not.

**`error` sits behind the same permission, and it is the sharper of the two restrictions** — it ships
in the *default* answer, so unlike `payload` it never needed asking for. It is
`String(err?.message ?? err)` from **your** handler, which ran on the payload, and every validation
library in common use quotes the value it rejected: measured against a real quarantine, a grant of
exactly `['runs:read','catalog:read']` got back
`{"error":"ValidationError: ssn '123-45-6789' invalid for customer jane@customer.example",…,"payloadRestricted":true}`
— one row announcing that the body was withheld while handing over its contents. A caller without
`payloads:read` now gets `errorRestricted: true` in its place, and only on records that actually have
an error (claiming it for a record with none would be inventing one). There is deliberately **no
`?payload=1`-style opt-in for it**: the opt-in guards `payload` because a body is bulk data a client
can receive by accident, while `error` is one short field the table renders in every row, and an
opt-in would blank that column for everyone including the callers entitled to it.

**So "the error column is empty" is a permission answer, not a bug.** Without `payloads:read` a
caller still gets id, topic, consumer, status, attempts, releases and both timestamps — enough for
"how much is stuck, is it growing, did releasing help" — but not "why". `@gnldev/events` also logs
the full error to the host's console at quarantine time, so the answer still exists for whoever may
read the logs.

**The same permission gates `GET /scheduler/triggers`.** `TriggerInfo.input` is the scheduled
workflow's own argument (the exact analogue of an event payload) and `TriggerInfo.lastError` is the
same `String(err?.message ?? err)` about it, so a caller without `payloads:read` gets the trigger
list with `input` **dropped entirely** and `lastError` replaced by `lastErrorRestricted: true`.
`input` gets no marker and `lastError` does because nothing in the UI has ever rendered `input` — its
absence cannot be misread — while a failed trigger with no `lastError` would read as "failed for no
stated reason".

Existing grants are unaffected: `*:read` matches `payloads:read` through the same wildcard every
other named read uses, and every role preset starts from `*:read`. Only an admin who has deliberately
narrowed someone to a named subset has to add it.

**One scan at a time, deployment-wide.** `GET /dead-events` is the most expensive read this API
serves (a whole topic log, one `get` per event — 1 470 ms for 20 000 events, measured on SQLite), so
exactly one runs at a time. What happens to everyone else depends on whether this deployment can tell
its callers apart:

* **Identical requests coalesce.** Two operators or two tabs on the same `(org, topic, consumer)`
  share the one scan and both get the real answer.
* **A different scan WAITS**, FIFO, and gets its answer a scan later. Past
  `deadEventScan.queueWaitMs` (default 5 s) or `deadEventScan.queueDepth` (default 64 waiting) it is
  refused with **429** + `Retry-After` and `code: 'dead_scan_busy'` — the deployment is saturated.
  A caller this process can NAME may hold the full queue depth; ones it cannot share half of it, so an
  anonymous flood cannot take every slot away from an authenticated operator.
* **An identified caller may hold TWO scans at once**, and is refused with the same 429 past that.
  The key is `Principal.credentialId` (what `roleAuth` derives from the presented bearer token) or
  `Principal.id`. A CAP, not a lock on one: `gnl add host` scaffolds a single bearer token for a team,
  so one holder taking the whole allowance and refusing every colleague on sight is the common case,
  not the exotic one — measured with one shared token and a single sequential attacker connection, a
  legitimate operator was served **0 times out of 20**, against 20 of 20 on the same deployment with
  no identity at all. Naming the caller has to help, not hurt.
* **A caller this process cannot name is charged nothing** and queues like everyone else; the only
  refusal it can see is the saturation one, which is true about the deployment rather than false about
  a scan it never started. If your auth provider supplies neither field, Studio says so once per
  process at runtime — the budget is off, and two callers it cannot tell apart cannot be protected
  from each other.
* **`Retry-After` is a measurement**, an EWMA of completed scans kept **per organization** (a single
  global number reports one tenant's dead-letter log size to another). Before this deployment has
  completed a scan, it is the queue budget rather than a hard-coded `1`.
* **A host that stops answering is not asked again.** `deadEventScan.timeoutMs` (default 30 s) gives
  up waiting and answers **504** `dead_scan_timeout`; the host's query may still be running, so those
  are counted, and past `deadEventScan.maxAbandonedScans` (default 2) new scans are refused with
  **503** `dead_scan_store_wedged` until they settle.

The UI cannot trip any of this on its own — its Load/Refresh button is disabled while a scan is in
flight.

Everything is addressed by the **triple** `(topic, consumer, id)` rather than an id:
a topic fans out, so one event carries one quarantine record per consumer and an id alone names N of
them. The triple travels in the query string / body rather than the path because topic names routinely
contain `.`, `:` and `/`. The routes are deliberately not under `/events` — that path is already this
API's SSE change stream — which is also why the capability is named `deadEvents`.

### Runner options and who a run belongs to

`createStudioRunner(gnl, config, opts)` options:

| Option | Default | Does |
|---|---|---|
| `toolExec` | `false` | `true` turns on test-running a tool from the Tools view (`POST /tools/:name/execute`). Non-durable unless the request body says `durable: true` and the config has a `journal`, then it is journaled exactly-once and shows in the Inspector. A guard on the agent still applies. Mind tools with side effects |
| `toJsonSchema` | none | `(schema) => jsonSchema`: turns a tool's input schema into a form for the Tools view. Without it the view says "no schema". `aiToolSchema` from `@gnldev/studio/ai` is the ready one for the AI SDK |

`createStudioRunner(gnl, config, opts?)` → `StudioAgentRunner`. `gnl` is what `createGnl(config)` returns,
`config` the same config (its `agents`, `tools`, `journal`, `workflows` are read). It lists agents and
tools (a dynamic `system` or `tools` is not shown), runs and streams agents, and — with `toolExec` —
runs tools.

Studio takes identity the way every door does: its `auth` provider yields a `Principal`, and the
engine gets `engineCallerOf(principal, named)` from `@gnldev/auth` on the callback ctx as `caller`.
Studio admits operators only, so a playground run, a code workflow run or a tool test-run is **staff's**;
an operator naming a user in the playground (`resourceId`) runs it as that user. The runner seals that
caller into the run, and a tool reads it with `identityOf(options)`. A host bridge that calls the
runner without a ctx runs as `unknown` (closed), not as staff.

### Exports

**What an application calls**

| Export | What it is |
|---|---|
| `createStudioApp(reader \| StudioAppOptions)`, `createStudioApi(reader \| StudioApiOptions)`, `createStudioAdmin({ apiBase? })` | The three factories above. Each returns a `FetchHandler` and refuses an unknown option name |
| `createStudioRunner(gnl, config, opts?)` | Turns a `createGnl` instance into the Playground/Tools runner ([below](#runner-options-and-who-a-run-belongs-to)) |
| `StudioApiOptions`, `StudioAppOptions`, `StudioOptions` | The option types. `StudioOptions` is an older alias of `StudioApiOptions` |
| `FetchHandler`, `RouteInfo` | The handler: a function `(request) => Promise<Response>` with `.fetch` and `.routeTable` (`{ method, path }[]`, frozen) |
| `toNodeHandler(handler)` from `@gnldev/studio/node` | Binds a handler to Express, Fastify (`@fastify/middie`), Koa, Nest or `node:http`. Mount it before any body parser; a drained body answers 500 `body_consumed_upstream` |
| `aiToolSchema(schema)` from `@gnldev/studio/ai` | zod / AI SDK schema to JSON Schema, for `toJsonSchema`. `undefined` when it cannot convert. The only module that imports `ai` |
| `compileManagedWorkflow(def, runAgent, input)` from `@gnldev/studio/workflow` | Pass it as `compileWorkflow`. Turns a UI-authored `WorkflowDef` into a real workflow: each step runs an agent (a durable sub-run `<runId>_<stepId>`) and passes its text on; `{{input}}` and `{{prev}}` in a step's prompt are the workflow input and the previous step's text |
| `bearerAuth(token)`, `basicAuth({ user, pass })` | `(req) => boolean` predicates for `StudioAuth` (constant-time). They name nobody: prefer `roleAuth` |
| `roleAuth(...)` | Re-exported from `@gnldev/auth` ([Which auth do I use?](../auth/README.md#which-auth-do-i-use)) |
| `AuthProvider`, `Principal`, `Decision`, `AuthCapabilities`, `Cred` | Types re-exported from `@gnldev/auth` |
| `StudioAuth` | `{ read?(req), write?(req) }` — the older pair: `read` gates GETs, `write` gates everything else |
| `PERMISSION_CATALOG`, `ROLE_PERMISSION_PRESETS`, `PermissionCatalogEntry` | The permissions a route can be gated by (`{ id, label, group?, description? }[]`: `agents:run`, `runs:read`, `threads:read`, `money:read`, `audit:read`, `users:read`, `catalog:read`, `payloads:read`, `run:write`, `run:delete`, `users:write`, `budget:write`, `org:write`, `policy:write`, `workflow:write`, and `*:read`), and the boxes the Users editor ticks for `viewer` (`*:read`), `member` (`*:read`, `agents:run`) and `admin` (`*`). Read-only: a permission does something only where a route enforces it |
| `STUDIO_ERROR_CODES`, `StudioErrorCode` | The codes this API puts on the wire: `org_scope_refused` 403, `version_conflict` 409, `dead_scan_busy` 429, `dead_scan_store_wedged` 503, `dead_scan_timeout` 504, `run_not_a_run` 409, `user_runs_in_flight` 409, `thread_runs_in_flight` 409, `run_not_ended` 409, `store_port_missing` 500, `organization_not_found` 404. Each has a page in [docs/errors](../../docs/errors/README.md) |
| `pipeAgentStream(c, runId, result)` | Writes an agent stream as SSE with resumable ids, for a route of your own on a Hono `Context` |

```ts
import { createStudioApp, createStudioRunner } from '@gnldev/studio';
import { aiToolSchema } from '@gnldev/studio/ai';
import { compileManagedWorkflow } from '@gnldev/studio/workflow';
import { createGnl } from '@gnldev/durable';
import { roleAuth } from '@gnldev/auth';

// Tools get input forms, a tool can be test-run, and UI-authored workflows run on the real engine.
export const studio = createStudioApp({
  reader: journal,
  auth: roleAuth({ admin: { token: process.env.STUDIO_ADMIN_TOKEN } }),
  gnl: createStudioRunner(createGnl(config), config, { toJsonSchema: aiToolSchema, toolExec: true }),
  compileWorkflow: compileManagedWorkflow,
});
```

**Types you fill in** (the contracts of the options above)

| Type | You write it for | Shape |
|---|---|---|
| `StudioResume` | `resume` | `(runId, approvals, ctx?) => Promise<{ text?, interrupts?, finishReason? }>` |
| `StudioChat` | `chat` | `(message, { runId? }?, ctx?) => Promise<{ runId?, text?, interrupts?, finishReason? }>` |
| `StudioCallbackCtx` | every callback's last argument | `{ orgId?, caller?, actor?, answerer? }` — who and which organization this request is, as Studio worked it out. Use it; do not read the body |
| `StudioMemory`, `StudioMemoryOption` | `memory` | A `Memory` with `getMessages`, `getWorkingMemory`, `listThreads`, `listAllThreads`, `updateThread`, `deleteThread`, `truncateMessagesAfter`; or `({ orgId }) => StudioMemory` |
| `StudioScopedOption<T>` | `queue`, `events`, `cache`, `vectors`, `workflowStore` | `T`, or `({ orgId }) => T` |
| `StudioWorkflows`, `WorkflowMeta` | `workflows` | `{ listWorkflows() }` of `{ name, steps: [{ id, kind? }], input?, source?, description? }` |
| `StudioScorers`, `ScoreRunResultLike` | `scorers` | `{ list(), score(runId, names, { expected? }) }` → `{ output?, scores: { [name]: { score, reason? } } }` |
| `StudioDatasets`, `DatasetMeta`, `EvalDatasetResultLike` | `datasets` | `{ list(), run(id, { scorers? }, ctx?) }` → `{ datasetId, cases: [{ caseId, output, scores, error? }], aggregate }` |
| `StudioMcpServer` | `mcp` | `{ id, name?, client: { listTools() } }` |
| `StudioUser`, `StudioUserStore` | `users` | The contract `@gnldev/auth-ee`'s `createJournalUserStore` implements: `list`, `create`, `remove`, and optional `revoke`, `update` |
| `AgentMeta`, `ToolMeta`, `ToolListItem` | `StudioAgentRunner` | The rows of `/agents` (`{ name, model, system?, hasTools, maxSteps, tools?, orgs? }`) and `/tools` |
| `StudioAgentRunner` | `gnl` | `{ listAgents, run, stream?, listTools?, runTool?, toolExecDurable?, listWorkflows?, runWorkflow? }`. `createStudioRunner` builds one; write your own only when your agents do not come from `createGnl` |
| `RunAgentFn` (from `@gnldev/studio/workflow`) | `compileManagedWorkflow` | `(name, { runId, prompt? }) => Promise<{ text? }>` |
| `GnlLike`, `RunnerConfigLike`, `RunnerAgentLike`, `RunnerToolLike`, `MakeRunnerOptions` | `createStudioRunner` | The structural shapes of its three arguments: what it reads of the `createGnl` instance, the config (`agents`, `tools`, `journal`, `workflows`), one agent and one tool. `MakeRunnerOptions` is `{ toJsonSchema?, toolExec? }` |

### Internal exports — do not build on these

`interruptsFromSteps` (re-export of `@gnldev/durable`'s, used by the SSE writer).

## License

Apache-2.0 — see [LICENSE](./LICENSE).
