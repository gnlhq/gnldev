# @gnldev/chat-adapter

> Part of [GNL](https://github.com/gnlhq/gnldev), a full agent framework for TypeScript — works with the rest of it, or on its own.

Compatibility with the Vercel AI SDK's UI layer: run a durable agent on the server, render it with
`useChat` on the client. It speaks the AI SDK's UI-message stream (`ai` 7) and nothing else.

## When to use it

- Your front end is built on the AI SDK (`useChat` from `@ai-sdk/react`, or any client that reads its UI-message stream) and you want the agent behind it to be a durable GNL agent.
- You need the tool-approval round trip (`data-gnl-interrupt`) and page-reload history (`readUIMessages`) for that front end.

## When you do not need it

- You write the front end yourself, or use React without the AI SDK: use [`@gnldev/client`](../client) (its hooks give messages, approvals and typed failures).
- Your front end speaks AG-UI (CopilotKit and other AG-UI clients): use [`@gnldev/agui`](../agui).
- You only call the agent from server code: call it directly; the chat wire format adds nothing there.

| Front end | Package |
|---|---|
| AI SDK `useChat` | `@gnldev/chat-adapter` (this package) |
| AG-UI client | `@gnldev/agui` |
| Your own UI, or a service | `@gnldev/client` |

## Install

> Install: `pnpm add @gnldev/chat-adapter` — or use it from a [repo clone](https://github.com/gnlhq/gnldev): `pnpm install && pnpm -r build`.

```bash
npm i @gnldev/chat-adapter   # peer: ai (^7), hono (^4)  ·  dep: @gnldev/durable, @gnldev/auth, @gnldev/options
```

## On the REST API (recommended)

Mount the chat format on `@gnldev/server`'s REST API. The API's auth decides who the caller is, which
organization they are in and whose run this is — the same gates as every REST route — and there is
no second identity resolver to write:

```ts
import { createRestApi } from '@gnldev/server';
import { chatSurface } from '@gnldev/chat-adapter';
import { roleAuth } from '@gnldev/auth';
import type { CreateGnlConfig } from '@gnldev/durable';

declare const config: CreateGnlConfig;

export const api = createRestApi(config, {
  auth: roleAuth({ endUsers: { secret: process.env.GNL_END_USER_SECRET!, orgId: 'acme' } }),
  surfaces: [chatSurface()], // POST /agents/:name/chat — useChat({ api: '/agents/pay/chat' })
  cors: { origins: ['https://app.example.com'] }, // if the browser calls this API directly
});
```

A request with no valid credential is refused before the model runs. An end user's turn is filed
under that user and their organization, shows up in their `GET /runs`, and is visible to their
organization's staff in Studio. `chatSurface({ path })` changes the mount path (default `/agents/:name/chat`).
The request body is the one `useChat` sends: `{ id?, messages, runId?, threadId?, approvals?, context?, resourceId? }`.
A body that is not that shape (no `messages`, `messages` empty, a `{ role, content }` message with no `parts`) is refused with a 400 that says what is wrong.

**Sending the user's token from `useChat`.** With end users, a request without a token is a 401, so
the browser attaches one on every request. `headers` may be an async function, so each request asks
your token route for a current one:

<!-- doccheck: skip — @ai-sdk/react is the browser app's dependency, not this repository's -->
```ts
import { useChat } from '@ai-sdk/react';
import { DefaultChatTransport } from 'ai';
import { tokenFrom } from '@gnldev/client';

const getToken = tokenFrom('/gnl-token'); // your app's route (subjectTokenEndpoint in @gnldev/auth)

const chat = useChat({
  transport: new DefaultChatTransport({
    api: 'https://api.example.com/agents/pay/chat',
    headers: async () => ({ authorization: `Bearer ${await getToken()}` }),
  }),
});
```

## Chat route (standalone)

For a host that authenticates the request itself (a session cookie — [with `SameSite`](#who-is-calling-identify) —
or a verified token) and tells the route who is calling through `identify`. Without `identify` it refuses to start, in every environment, unless you pass `allowOpenAccess: true`. A visitor with no
session — `identify` answered `undefined` — is answered 401; to serve such visitors (a public widget), pass
`allowOpenAccess: true` next to `identify`: they are then served as anonymous, with the checks below, and the route warns once at startup.

```ts
import { createChatRoute } from '@gnldev/chat-adapter';
import type { Principal } from '@gnldev/auth';

// Your session lookup: who this request is, as YOUR server established it.
declare function userOf(req: Request): Promise<string | undefined>;

app.route('/api', createChatRoute({ gnl }, {
  identify: async (req): Promise<Principal | undefined> => {
    const id = await userOf(req);
    return id ? { kind: 'subject', id, roles: [] } : undefined;
  },
}));
// POST /api/agents/:name/chat — useChat({ api: '/api/agents/pay/chat' }) works unchanged.
```

`createChatRoute(config, options)` returns a Hono app with one route, `POST /agents/:name/chat` (the path is fixed;
mount it where you want with `app.route(prefix, …)`). `config` is a `createGnl` config, or `{ gnl }` with an instance
you built. A `{ gnl }` instance cannot keep organizations apart, so a request whose principal has an `orgId` is answered 500;
pass the config instead. The options:

| Option | What it does |
|---|---|
| `identify` | Who is calling: `(req: Request) => Principal \| undefined` (see [below](#who-is-calling-identify)) |
| `authorize` | What they may do: the provider's `authorize`, asked for `agents:run` before each run |
| `onDecision` | Receives each request's outcome (who asked, allowed or refused, status); without it the route leaves no audit record |
| `allowOpenAccess` | `true` to serve a request that names nobody (a public widget). Without `identify` and without this the route refuses to be built |
| `allowedHosts` | Host names an anonymous request may use, besides `localhost`, `*.localhost` and IPs; `true` for any. `GNL_ALLOWED_HOSTS` adds to it |
| `allowCrossSite` | `true` to serve anonymous requests sent by pages on other sites |
| `protectionsBanner` | `false` silences the startup block (default `true`) |
| `resolveRunId(c, body)` | Return the run id yourself. Wins over the derived one; stays a raw id |
| `resolveThreadId(c, body)` | Return the conversation id yourself. Default: `body.threadId`, then `body.id` |

An option that is not in this list is refused by name, not ignored.

The route streams back in the AI SDK's UI-message format, so an existing `useChat` frontend works
unchanged — while the run behind it is journaled, replayable, and its side effects are
[at-most-once](../durable/README.md#what-never-charged-twice-actually-means).

You normally do NOT need `resolveRunId`: the default derivation `${body.id}:${lastMessage.id}` gives
one durable run PER TURN (a network retry of the same turn replays; a new turn runs fresh).
Anti-pattern to avoid: `resolveRunId: (_c, body) => body.id` — useChat's `body.id` is stable for the
WHOLE conversation, so every later turn would replay turn 1 from the journal forever. What that
derived string *is* — a name the engine hashes into an id, or the id itself — depends on whether the
route can name the user; see [the idempotency contract](#the-idempotency-contract).

### A request with no identity: what the route refuses

A request carries an identity when `identify` resolved a caller for it. One that did not — the route has
no `identify`, or `identify` answered nothing for it (an anonymous visitor; `identify: () => undefined`
for everyone) — has no identity to check. The route serves it only with `allowOpenAccess: true`, and then it is refused what a REST API with no auth refuses — the
same two checks, from the same `@gnldev/auth` functions (`doorGate`):

- a request addressed by a name other than `localhost`, a `*.localhost` name or an IP address → 403
  [`host_not_allowed`](../../docs/errors/host_not_allowed.md). That is what a DNS-rebinding page sends; it
  is same-origin to the browser, so without this it could replay a run and read the thread back.
- a state-changing request a page on another site sent (`Sec-Fetch-Site: cross-site`) → 403
  [`cross_site_refused`](../../docs/errors/cross_site_refused.md). A plain `<form>` on any site could
  otherwise run the model and write into a conversation.

Nothing changes on this machine: `localhost`, `127.0.0.1`, a LAN IP, a UI on another localhost port (or
on `127.0.0.1` calling `localhost`), curl or a mobile app with no `Origin`, and an in-process `fetch` are
answered. A name of your own (a tunnel, Codespaces, a Docker service) is one line:
`createChatRoute(…, { allowedHosts: ['.ngrok-free.app'] })`, or `GNL_ALLOWED_HOSTS=.ngrok-free.app` in the
environment. A widget embedded on other sites with no sign-in is one line too:
`createChatRoute(…, { allowCrossSite: true, allowedHosts: ['chat.example.com'] })` — `allowCrossSite`
lifts the cross-site check only. A request `identify` resolved a caller for gets neither check.

**Its protections, printed when it is built.** `createChatRoute` prints a short block — whether callers are named
(`identify`), which hosts an anonymous caller may use (`allowedHosts`), whether other sites may call it
(`allowCrossSite`) — as `createRestApi` prints its own matrix — to standard error, never standard output; `protectionsBanner: false` silences it.
An option given in the config (first argument) instead of the options is refused by name, not ignored.

## Who is calling? (`identify`)

This route ships with **no auth of its own** — deliberately, and the same posture as `@gnldev/agui`.
What that leaves you responsible for is one function: `identify(req)`, which returns a `Principal`
from `@gnldev/auth`. It is the same function `@gnldev/agui`, `@gnldev/mcp` and `@gnldev/server` take, so you
write "who is this caller" once. An `AuthProvider` is one as it is:

```ts
import { createChatRoute } from '@gnldev/chat-adapter';
import { roleAuth } from '@gnldev/auth';

const auth = roleAuth({ endUsers: { secret: process.env.GNL_END_USER_SECRET!, orgId: 'acme' } })!;

const chat = createChatRoute(config, {
  identify: (req) => auth.authenticate(req), // an end user's signed token → that user, in acme
});
```

The route maps the principal to the engine's caller with `engineCallerOf`, the one mapping every door
uses:

| `principal.kind` | The run acts for | Reaches |
|---|---|---|
| `subject` | that user (`principal.id`) | its own runs and threads |
| `operator` | staff | every run and thread in its organization |
| `application` | the end user it names in the body's `resourceId` | that user's runs and threads |
| *(nothing)* | `unknown` | nothing that belongs to a user or to staff |

The **organization** is `principal.orgId`. It is never read from the body: an org is an isolation
boundary, and a caller who picks their own has none. A run of an org-bound caller is stored in that
organization's partition, where the REST API and Studio read it.

**The thread is checked, not trusted.** `resolveThreadId`, then `body.threadId`, then `body.id` picks
the conversation — choosing one is not an identity claim. The engine checks the thread's owner against
the caller: a user naming staff's thread or another user's thread gets `409 thread_owner_mismatch`,
and the model never sees that thread's history.

### An application acting for its users

An `application` principal (a backend holding an application credential, `roleAuth`'s `client`) speaks
**for** one of its users on each request. It names that user in the body:

<!-- doccheck: skip — a JSON request body, not TypeScript -->
```json
{ "id": "conv-1", "messages": [ ... ], "resourceId": "u-ayse" }
```

`resourceId` is read **for an application only** — the same field, and the same rule, as
`@gnldev/server`'s REST routes. A user who sends it is still itself; staff is still staff. An
application that names nobody, or a name no user can carry (`operator:…`), gets a `400` and nothing
runs: it is never treated as staff and never as anonymous.

**Read the principal from something the server trusts** — a session cookie, a verified JWT, your
`AuthProvider` — and **never from the request body**. The route always seals the request context too,
so a body carrying `{"context":{"__gnl_resourceId":"VICTIM"}}` names nobody.

**A session cookie needs `SameSite`.** Once `identify` resolves a caller, the cross-site check does not
run for that request — by design: the identity is meant to defend it. A bearer token does (no other site can
read it); a cookie alone does not, because the browser attaches it to a plain `<form method="post">` from any
site. Set the session cookie `SameSite=Lax` (or `Strict`), or check `Origin` in `identify`, or use a bearer token.

**If `identify` answers nothing** (or `identify: () => undefined`, or a principal the engine names
nobody with — `{ kind: 'subject', id: session?.userId }` for a visitor with no user), the caller is `unknown`, and the
request gets the host rule and the cross-site check [above](#a-request-with-no-identity-what-the-route-refuses).
Its runs are closed to every user and to staff's threads. Memory has nothing to scope on, so per-user recall
and `listThreads` have no subject to key by.

**A credential that was presented and rejected is refused (401), not served as anonymous.** This route
lets anonymous callers in, so "no credential" and "a dead credential" used to look the same: a revoked
or deleted user's token answered 200 as an `unknown` caller, and the audit row said `kind: "unnamed",
allowed: true`. The caller had said who they were and it was not true; serving them anyway turns them
into somebody else without telling them, and their client never learns to sign in again. Now, when
`identify` answers nothing *and* the provider noted that the request carried a credential it did not
accept, the route answers `401` and nothing runs; the row says `reason: 'unauthenticated', detail:
'credential_rejected'`. `@gnldev/auth-ee`'s provider notes it for any `Authorization` header (or GET
`?token=`) that nothing in its chain accepted. A request with no credential is still anonymous, and
`identify: () => undefined` reads no credential at all, so a header changes nothing there. Your own
`identify` opts in by calling `markCredentialRejected(req)` from `@gnldev/auth` before it answers
`undefined`. The free `roleAuth` does not note it (0.7).

**Honest bound.** An `identify` that trusts an *unauthenticated* request asserts a caller nobody
verified. Put auth in front of this route — or mount `chatSurface()` on `@gnldev/server` instead.

**Roles (`authorize`).** `identify` says WHO is calling, not WHAT they may do. Without `authorize`,
every identified caller may run an agent here, including one your provider would refuse on the REST
API (a `viewer`, or an auth-ee role without `agents:run`). Hand the route your provider's `authorize`
and it asks for `agents:run` before each run, as `@gnldev/server` does:

```ts
import { createChatRoute } from '@gnldev/chat-adapter';
import { roleAuth } from '@gnldev/auth';

const auth = roleAuth({ endUsers: { secret: process.env.GNL_END_USER_SECRET!, orgId: 'acme' } })!;

const chat = createChatRoute(config, {
  identify: (req) => auth.authenticate(req),
  authorize: (principal, req, ctx) => auth.authorize(principal, req, ctx), // refused: 403, or 401 with no caller
});
```

**Recording who asked (`onDecision`).** Without it, this route leaves no audit record. Pass your
provider's hook next to `identify`:

```ts
import { createChatRoute } from '@gnldev/chat-adapter';
import { roleAuth } from '@gnldev/auth';

const auth = roleAuth({ endUsers: { secret: process.env.GNL_END_USER_SECRET!, orgId: 'acme' } })!;

const chat = createChatRoute(config, {
  identify: (req) => auth.authenticate(req),
  onDecision: (d) => auth.onDecision?.(d), // @gnldev/auth-ee's provider writes its audit trail here
});
```

It is called once per request, after the route answered, with who asked and what they got. A foreign
thread or run (the engine's `409 thread_owner_mismatch`, or `run_owner_mismatch` / `run_actor_mismatch`, which the route answers as `404 run_not_found`)
is recorded as `allowed: false, reason: 'ownership'`. If the hook throws, the route answers 500.

**Breaking in 0.7.** `identity: (req) => ({ resourceId, orgId, threadId })` was replaced by
`identify: (req) => Principal`: the old shape could not say "this caller is staff", and the standalone
route let an end user read a staff member's ownerless thread (measured). Passing `identity` now throws
at construction. `threadId` is no longer taken from the identity hook — use `resolveThreadId`. The
package now depends on `@gnldev/auth`.

## The idempotency contract

**Two regimes, decided by whether the route can name a subject.** The per-turn key
(`${body.id}:${lastMessage.id}`, or an `Idempotency-Key` header when a gateway sends one) is this
route's name for *the work this turn is*. When `identify` names a user for that turn (its
owner), the key is promoted to a **`workKey`**: the engine derives the run's id from it
(`run1_<digest>`) and the string you sent stops being a journal key. When there is nobody to name —
the anonymous quickstart, no auth, no session store — the same string stays the raw runId it has
always been, byte for byte. Deriving an id from a name needs an *address* to make it unique within,
and a route with no subject has none; refusing those requests would replace a working first five
minutes with an error message. Your retry contract is identical in both: the same message ids
produce the same key, and the same key lands on the same run.

One migration note, because the regime is decided by the resolver: **adopting this version — or
wiring `identify` into a deployment that ran without it — changes which id an in-flight turn's retry
lands on** (raw key on the old pods, `run1_` on the new). During that window a retried turn can run
once more. Close the window by draining in-flight requests over the deploy rather than rolling
through it.

**Turns stored before 0.7.** A turn whose caller belongs to an organization is stored in that
organization's partition (`org:<id>:`), the same place the REST API and Studio read. Earlier versions
stored every turn in the shared root, so those older turns are not in any organization's history.

- **One organization:** move the root into it once, with the deployment stopped. Check the counts
  first with `dryRun`:

  ```ts
  import type { Storage } from '@gnldev/durable';

  export async function moveOldTurns(storage: Storage) {
    const preview = await storage.adoptIntoOrg?.('acme', { dryRun: true });
    console.log(preview);
    return storage.adoptIntoOrg?.('acme');
  }
  ```

- **Several organizations:** the old rows do not record which organization they came from, so they
  cannot be split automatically. They stay readable to platform staff in the root scope. Move them
  only if you can tell them apart yourself.

- **`X-Gnl-Run-Id` on every response** (success and error): the opaque id of the run this call
  landed on — a **correlation handle** for logs, traces and Studio. It is **not your retry key**: to
  retry, send the same turn again (the same conversation id and the same last-message id). Explicit
  `body.runId` and `resolveRunId` still win, and both stay raw — they name an *id*, and a host
  holding one has already decided the addressing. The `Idempotency-Key` header is read AFTER them (a
  gateway-stamped header must not silently override an application decision).
- **One execution per run.** Two concurrent requests with the same runId (double-click, two tabs, a
  retry racing the original) follow the same execution: one effect, both responses carry the answer.
  The run executes apart from the request, so a closed tab does not stop it; a reconnect with the same
  turn reads the run again. (The `lock` option of 0.10 is gone: the process's executor keeps a run to
  one execution, and a frozen process keeps its run while a dead one releases it at once.)
- **`X-Gnl-Idempotency-Status` on success responses**: `new` on a fresh run, `replay` when this
  runId had prior journaled input (a retry/resume landing on journal state) — an observability
  contract for client-side reconciliation, not a byte-identity guarantee.
- **Typed errors instead of a flat 400**: `run_thread_mismatch` / `run_input_mismatch` /
  `run_swept` → 409 without `resumable` (fix the id, not the request); `run_owner_mismatch` / `run_actor_mismatch` → 404 `run_not_found`;
  `run_busy` → 409 + `Retry-After`; `retry_limit_exceeded` → 422; upstream provider failures →
  429/502/504. Malformed `messages` stays a 400 — with the header contract intact.
- **A failed run ends its turn on an `error` chunk, never on `finish`.** Once the stream has started
  (HTTP 200), how the run ended is read from the run itself, not only from the model's stream: a run
  that ended `failed` (a limit such as `limits.maxToolCalls`, a block) or `canceled` ends the turn with
  `{ type: 'error', errorText }` — `[code] message` for an error gnl authored, the masked default
  otherwise, or your own `onError`'s text — and no `finish` chunk, so `useChat` shows an error, as REST
  `/run` (422) and `/stream` and AG-UI do for the same run.

## Approvals round-trip (`approve` / `approvalPayload`)

When a tool suspends (a guard's `require-approval`, the `confirm` field, a duplicate/semantic
question), the stream carries a `data-gnl-interrupt` chunk whose entries include the **suspended
run's `runId`** — the approval's ADDRESS. A naive client that just re-POSTs its messages derives a
FRESH runId from the new last-message id: the approval lands on a brand-new run and the suspended
one waits forever. Use the helpers:

```ts
import { approvalPayload, approve } from '@gnldev/chat-adapter';

// useChat-style: merge the payload into YOUR next request body (same conversation id, same messages)
sendMessage(undefined, { body: approvalPayload(interrupt) });      // { runId, approvals: { [toolCallId]: true } }

// headless/manual: a convenience fetch that re-POSTs and returns the streaming Response
await approve('/api/agents/pay/chat', { interrupt, chatId, messages });
```

`approvalPayload` THROWS on an interrupt without `runId` rather than silently targeting a fresh run.
Product rules, stated plainly: approval is a BUTTON — the route reads decisions only from
`body.approvals`; a user typing "yes, do it" starts a fresh turn, it approves nothing. And
"regenerate" with the same runId gets the journal REPLAY (the safe default); genuinely re-running a
side effect goes through the approval ladder, never a silent re-execution.

## Rebuilding history from the journal

```ts
import { readUIMessages } from '@gnldev/chat-adapter';

const messages = await readUIMessages(journal, runId);
```

The journal is the source of truth, so a reconnecting client can rebuild the conversation without
the server holding session state.

The answer shown is the one the run returned: where an output processor changed it (a redactor), its text and not the
model's. A run that failed or was canceled with an answer it never returned shows none. A run that has not ended, and the
steps before the last, are shown in the model's own words: no output processor has run on a text before the turn ended.
`toUIMessages(entries)` alone has only what the model wrote; give it the run's `returnedText` yourself, or use
`readUIMessages`.

## Stream and history helpers (when you write the route yourself)

`createChatRoute` and `chatSurface` already do this. Use the helpers when your own handler runs the agent:

```ts
import { createGnl } from '@gnldev/durable';
import { toUIMessageStreamResponse } from '@gnldev/chat-adapter';
import type { CreateGnlConfig } from '@gnldev/durable';

declare const config: CreateGnlConfig;
const gnl = createGnl(config);

export async function POST(req: Request): Promise<Response> {
  const { id, prompt } = (await req.json()) as { id: string; prompt: string };
  const result = await gnl.stream('pay', { runId: id, prompt });
  return toUIMessageStreamResponse(result, { runId: id }); // masked: no internal sentinel reaches the browser
}
```

`toUIMessageStream(result, opts?)` returns the chunk stream and `toUIMessageStreamResponse(result, opts?)` wraps it in a
`Response`. They take the AI SDK's own `toUIMessageStream` options (`originalMessages`, `sendReasoning`, `onError`,
`messageMetadata`, …) plus `runId`, which is stamped onto `data-gnl-interrupt` chunks as the approval address; the
response form also takes `status`, `statusText`, `headers` and `consumeSseStream`. Defaults: `sendReasoning` follows the
agent's own setting, and `onError` gives a short text (`[code] message` for an error GNL authored, `Model provider error
(HTTP 429)…` for a provider failure, `An error occurred.` for anything else) while the full error goes to the server log.
A misspelled option is refused. `redactToolErrors: false` needs `ai` 7.0.171 or newer and is refused on an older one.

What the masking does to a tool result:

| The tool output carries | The browser gets |
|---|---|
| `__gnl_suspend` | `{ pending: 'approval' \| 'outcome', toolName, reason }`, and a `data-gnl-interrupt` chunk `{ interrupts: [{ toolCallId, toolName, args, reason?, runId? }, …] }` right after it. `'outcome'` means no approval answers it: a person settles it in `gnl pending` |
| `__gnl_limit_exceeded` or `__gnl_blocked` | `{ blocked: true, code, message }`; no internal detail |
| anything else | unchanged |

`maskSentinelOutput(output, toolNameHint?)` is that mapping on its own; it returns `{ display, interrupts? }`.
Use it when you render history yourself. A run that failed or was canceled ends its stream with an `error` chunk and no
`finish`, even though the model's own stream finished.

## API

### What an app calls

| Export | What it is |
|---|---|
| `chatSurface(opts?)` | The chat format as a surface of `createRestApi` (`surfaces: [chatSurface()]`). Option: `path`. Types: `ChatSurfaceOptions` |
| `createChatRoute(config, opts?)` | A standalone Hono app that runs an agent and streams UI messages; options in the table above. Type: `CreateChatRouteOptions` |
| `toUIMessageStream` / `toUIMessageStreamResponse` | A durable stream as the UI-message wire format, sentinels masked. Type: `ToUIMessageStreamResponseOptions` |
| `approvalPayload(interrupt, approved = true)` | The body fields `{ runId, approvals }` that make the next chat POST an approval. Throws when `interrupt.runId` is missing |
| `approve(endpoint, opts)` | Re-POSTs the approval and returns the raw streaming `Response`. Options (`ApproveOptions`): `interrupt`, `messages` (the same history as the original turn), `chatId`, `threadId`, `approved` (default `true`), `headers`, `fetchImpl` |
| `readUIMessages(journal, runId)` | One run's conversation as `UIMessage[]`, the user's message and the text the run returned included |
| `toUIMessages(entries, opts?)` | Journal entries → `UIMessage[]`. Options (`ToUIMessagesOptions`): `seed`, `runId`, `returnedText` |
| `Interrupt` (type) | Re-exported from `@gnldev/durable`: a tool call waiting for approval |

### For authors of your own UI code

| Export | What it is |
|---|---|
| `maskSentinelOutput` | The masking primitive shared by the live stream and history. `MaskedToolOutput` has `display`, `interrupts?` and a deprecated single `interrupt?` (it holds only the first question) |
| `GnlInterruptData` | The payload type of a `data-gnl-interrupt` chunk |
| `ApprovableInterrupt` | The least `approvalPayload` needs: `toolCallId` and `runId` |

## A note on history

`useChat` posts the entire client-side history on every turn. When the agent has memory and a
`threadId`, the server owns the history instead — the client's copy is a view, not the record. That
contract is enforced in the core, not here.

## License

Apache-2.0 — see [LICENSE](./LICENSE).
