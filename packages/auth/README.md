# @gnldev/auth

> Part of [GNL](https://github.com/gnlhq/gnldev), a full agent framework for TypeScript — works with the rest of it, or on its own.

The auth contract the rest of the framework speaks, plus a role-based default you can use as-is.

Every door starts **closed**. Wire a provider in and every route is gated; leave it out and the door
refuses to be built (`OpenAccessNotChosenError`) — in every environment, whatever `NODE_ENV` says. Serving
callers with no identity is one named choice, `allowOpenAccess: true`, which builds the door and prints a
warning at startup. The rule lives in one place (`closed-door.ts`) and every door asks it: the REST API,
chat, AG-UI, A2A, Studio and (over HTTP) MCP.

## When to use it

Every GNL door (`createRestApi`, Studio, chat, AG-UI, A2A, MCP) needs an answer to "who is calling, and
may they do this?". This package is that answer, in three parts:

- `roleAuth` — a ready provider: bearer or basic credentials for your backend and your operators, and
  tokens your end users carry themselves. Start here.
- The contract (`AuthProvider`, `Principal`, `Identify`) — write your own provider or `identify` function when you already have a session or an identity service.
- The shared rules the doors are built from (closed door, host rule, cross-site check, permission matcher, `doorGate`) — for an author of a new door or of an auth package.

## When you do not need it

- You call agents in your own process (`gnl.run`): nothing is a door, nothing is gated.
- You need single sign-on, per-user permissions or an audit trail: that is `@gnldev/auth-ee`, which implements the same `AuthProvider`. Nothing in your doors changes.
- You only want a local demo: `allowOpenAccess: true` on the door builds it with no auth and a warning. It is a deliberate choice, not a default.

## Install

> Install: `pnpm add @gnldev/auth` — or use it from a [repo clone](https://github.com/gnlhq/gnldev): `pnpm install && pnpm -r build`.

```bash
npm i @gnldev/auth   # peer: hono
```

## Which auth do I use?

Pick by who holds the credential.

| The caller is… | Use | Kind it becomes | Example |
|---|---|---|---|
| your own **backend**, serving many end users | `roleAuth({ client })` — an application credential | `application` | [1](#1-my-backend-calls-gnl) |
| a **person on your team** (Studio, scripts) | `roleAuth({ admin })` or `{ viewer }`, bearer token or basic user/password | `operator` | [2](#2-my-team-uses-studio) |
| **you, the platform operator**, across all organizations | `roleAuth({ superAdmin })` | `operator` (with the `platform-admin` role) | [3](#3-i-run-many-organizations) |
| an **end user's browser or app**, with a token your backend signs | `roleAuth({ endUsers: { secret } })` + `signSubjectToken` | `subject` | [4](#4-my-end-users-call-gnl-directly) |
| an end user signed in with **Auth0, Clerk, Supabase, Firebase** | `roleAuth({ endUsers: { jwks } })` | `subject` | [5](#5-my-users-sign-in-with-an-identity-provider) |
| a visitor of a **chat or AG-UI route** you host, identified by your session | your own `identify` function | whatever you stamp | [6](#6-my-app-already-knows-who-the-user-is-identify) |
| something else (API keys in a database, mTLS, your SSO) | your own `AuthProvider` | whatever you stamp | [7](#7-my-own-provider) |
| nobody — a local demo, a public widget | `allowOpenAccess: true` | none | [8](#8-no-auth-on-purpose) |
| an old `{ read, write }` predicate pair | `auth: { read, write }` — no identity | none (every caller is staff) | [9](#9-a--read-write--pair) |

**An application credential or an end-user credential?** The first is yours, lives on your server and
can claim any `resourceId`. The second is one user's, is short-lived, can be put in a browser and
claims only itself.

| | `client` (application) | `endUsers` token (subject) |
|---|---|---|
| Who holds it | your backend | one logged-in user's browser or app |
| Lifetime | until you rotate it | 15 minutes by default, 1 hour at most (30 days with `isRevoked`) |
| Who the request acts for | the `resourceId` it names on each call | the token's `sub`; a `resourceId` in the request is ignored |
| Safe in a browser | **no** | yes |
| Writes | `agents:run`, `workflow:run`, `run:cancel` | the same |
| Reads | all, for the user it names | its own runs and threads only; `GET /usage` is 403 |

Each example builds the provider and hands it to a door. Use the same provider for every door.

### 1. My backend calls GNL

```ts
import { roleAuth } from '@gnldev/auth';
import { createRestApi } from '@gnldev/server';

// GNL's process: the token your backend must send.
const auth = roleAuth({ client: { token: process.env.GNL_CLIENT_TOKEN, orgId: 'acme' } });
export const api = createRestApi(config, { auth });

// Your backend's process: name the end user on every call.
// `requestId` is minted once per user action and reused on every retry of it: the same `workKey` is the same run.
export async function ask(userId: string, requestId: string, prompt: string): Promise<unknown> {
  const res = await fetch(`${process.env.GNL_URL}/agents/support/run`, {
    method: 'POST',
    headers: { authorization: `Bearer ${process.env.GNL_CLIENT_TOKEN}`, 'content-type': 'application/json' },
    body: JSON.stringify({ workKey: `ask-${userId}-${requestId}`, prompt, resourceId: userId }),
  });
  return res.json();
}
```

### 2. My team uses Studio

```ts
import { roleAuth } from '@gnldev/auth';
import { createStudioApp } from '@gnldev/studio';

export const studio = createStudioApp({
  reader: journal,
  auth: roleAuth({
    admin: { user: 'ops', pass: process.env.STUDIO_ADMIN_PASS },   // basic auth: sends `Authorization: Basic …`
    viewer: { token: process.env.STUDIO_VIEWER_TOKEN },            // bearer token
  }),
});
```

Studio admits operators only: a `client` or end-user credential is refused there (403).

### 3. I run many organizations

```ts
import { roleAuth } from '@gnldev/auth';
import { createRestApi } from '@gnldev/server';

// One operator across every organization, and one organization's own admin and backend.
const auth = roleAuth({
  superAdmin: { token: process.env.GNL_PLATFORM_TOKEN },           // no orgId: the whole platform
  admin: { token: process.env.GNL_ACME_ADMIN, orgId: 'acme' },     // bound to acme
  client: { token: process.env.GNL_ACME_CLIENT, orgId: 'acme' },
});
export const api = createRestApi(config, { auth, org: { required: true } });
```

An `orgId` on a credential binds its holder to that organization; a request naming another one is 403.
A credential with no `orgId` and no `superAdmin` is refused once `org` is set.

### 4. My end users call GNL directly

```ts
import { roleAuth, signSubjectToken } from '@gnldev/auth';
import { createRestApi } from '@gnldev/server';

const secret = process.env.GNL_END_USER_SECRET!;   // at least 32 bytes, shared by both processes

// GNL's process:
export const api = createRestApi(config, {
  auth: roleAuth({ endUsers: { secret, orgId: 'acme' } }),
  cors: { origins: ['https://app.example.com'] },
});

// Your backend, after YOUR login succeeded:
export const tokenFor = (userId: string): string => signSubjectToken({ sub: userId }, secret, { ttlSec: 900 });
```

### 5. My users sign in with an identity provider

```ts
import { roleAuth } from '@gnldev/auth';
import { createRestApi } from '@gnldev/server';

export const api = createRestApi(config, {
  auth: roleAuth({
    endUsers: {
      orgId: 'acme',
      jwks: 'https://acme.eu.auth0.com/.well-known/jwks.json',
      issuer: 'https://acme.eu.auth0.com/',
      audience: 'https://api.acme.example',
    },
  }),
});
```

### 6. My app already knows who the user is: `identify`

A standalone door takes `identify(req)`: the one place your app says who a request is, from a session
cookie or anything else it verified.

```ts
import { createChatRoute } from '@gnldev/chat-adapter';
import type { Identify } from '@gnldev/auth';

declare function userIdOf(req: Request): Promise<string | undefined>;   // your session lookup

const identify: Identify = async (req) => {
  const id = await userIdOf(req);
  return id ? { kind: 'subject', id, roles: [] } : undefined;          // undefined: signed out → 401
};

export const chat = createChatRoute(config, { identify });
```

`identify` may return `undefined` or `null` for "nobody". Never read the user from the request body.

### 7. My own provider

```ts
import type { AuthProvider } from '@gnldev/auth';
import { createRestApi } from '@gnldev/server';

declare function lookupApiKey(key: string): Promise<{ owner: string; org: string } | undefined>;

const auth: AuthProvider = {
  async authenticate(req) {
    const key = req.headers.get('x-api-key');
    const row = key ? await lookupApiKey(key) : undefined;
    // Stamp `kind` yourself: a service holding an API key speaks FOR users, so it is an application.
    return row ? { kind: 'application', roles: ['client'], orgId: row.org } : null;
  },
  authorize(principal) {
    return principal ? { allow: true } : { allow: false, status: 401, reason: 'unauthorized' };
  },
};
export const api = createRestApi(config, { auth });
```

`authenticate` says who; `authorize(principal, req, ctx)` says whether this permission (`ctx.permission`,
e.g. `agents:run`) is allowed. Returning `allow: true` for every principal, as above, is only right if
every holder of a key may do everything a `client` may; read `ctx.permission` and use `grantsAllow`
to narrow it.

### 8. No auth, on purpose

```ts
import { createRestApi } from '@gnldev/server';

// A laptop demo. Every caller is served; the API prints a warning at startup.
export const api = createRestApi(config, { allowOpenAccess: true });
```

Only local host names (`localhost`, `*.localhost`, IP addresses) are answered until you list yours in
`allowedHosts`. A door with no `auth` and no `allowOpenAccess: true` refuses to be built.

### 9. A `{ read, write }` pair

```ts
import { safeEqual } from '@gnldev/auth';
import { createRestApi } from '@gnldev/server';

const expected = `Bearer ${process.env.GNL_TOKEN}`;
export const api = createRestApi(config, {
  auth: {
    read: () => true,   // reads are open — but still only to local host names, see below
    write: (req) => safeEqual(req.headers.get('authorization') ?? '', expected),
  },
});
```

A pair names nobody, so there is no per-user isolation: whoever passes `write` is staff. Like a door with
no auth, it answers only local host names. With `org` set it is refused on every organization-scoped
request. Prefer `roleAuth`; the pair exists for code written before it. Leave a predicate out and
that direction is open.
## Four credential classes

Pick the class by **who holds the token**, not by how much it needs to do. Credentials can be a bearer
token or a user/password pair for basic auth — comparison is constant-time.

| Class | Who holds it | Organization | Can |
|---|---|---|---|
| `superAdmin` | you, running the platform | none, by design | everything, across every organization |
| `admin` | a customer's operator | bound | manage that organization: Studio, budgets, users, workflows |
| `client` | a customer's **backend server** | bound | run agents, cancel runs, read — nothing else |
| `viewer` | a read-only operator | bound | read |

```ts
import { roleAuth } from '@gnldev/auth';
import { createRestApi } from '@gnldev/server';

const auth = roleAuth({
  // The credential your APPLICATION carries. It serves many end users under one token, so every
  // request names the end user it acts for (see below).
  client: { token: process.env.GNL_CLIENT_TOKEN, orgId: 'acme' },
  // The credential a PERSON carries, for Studio.
  admin: { token: process.env.GNL_ADMIN_TOKEN, orgId: 'acme' },
});

const app = createRestApi(config, { auth });
```

`roleAuth` returns `undefined` when no class is configured — and a door handed `undefined` refuses to be built unless it also has `allowOpenAccess: true`.

Details of the classes:

- A class takes a `Cred`: `token` (bearer), `user` + `pass` (basic auth), or both — either one opens the class. `orgId` binds the holder to one organization. `platformAdmin: true` adds the `platform-admin` role to any class (the class `superAdmin` says it by name; prefer it).
- A basic-auth credential names its holder: the principal's `id` is `user`. A bearer token names nobody; the principal carries `credentialId` instead, a hash of the token used only to key spend limits and admission, never as an owner.
- If one token is configured for two classes, the stronger one wins: `superAdmin`, then `admin`, `client`, `viewer`; an `endUsers` token is tried last.
- A bearer token is also read from `?token=` on a **GET** request, because `EventSource` cannot send headers. A URL lands in logs and browser history; where the door offers it (Studio's `POST /auth/sse-ticket`), use the one-time ticket instead.
- An unknown option name (or a misspelled class) throws where `roleAuth` is called.

### Give your application `client`, not `admin`

`admin` is an operator credential: it cancels runs, edits budgets, manages users and reads the whole
organization's history. An application that only needs to run an agent has no business holding that,
and if it leaks, none of those are things you wanted a leaked key to reach.

`client` is a **whitelist** — `agents:run`, `workflow:run`, `run:cancel`, plus reads. Anything else is
refused, including routes added in later versions. That is the direction you want the default to fail.

### A `client` names the end user it acts for

One application credential serves many end users, so the request says which one:

```ts
const GNL = process.env.GNL_URL!;
const CLIENT_TOKEN = process.env.GNL_CLIENT_TOKEN!;

await fetch(`${GNL}/agents/support/run`, {
  method: 'POST',
  headers: { authorization: `Bearer ${CLIENT_TOKEN}`, 'content-type': 'application/json' },
  body: JSON.stringify({
    runId: 'r-882',
    prompt: 'where is my order',
    threadId: 't-ayse-1',
    resourceId: 'u-ayse',   // ← WHOSE request this is
  }),
});
```

`resourceId` is what separates one end user's conversation, memory and runs from another's. A `client`
request that omits it is refused (`400`) rather than served unscoped — without a subject there is
nothing to keep two of your users apart. Operator classes may omit it: they work across the
organization by design.

You can then ask for one user's data, and have ownership checked:

```
GET /runs?resourceId=u-ayse             → only that user's runs
GET /threads?resourceId=u-ayse          → only that user's conversations
GET /runs/r-882?resourceId=u-mehmet     → 404, the run belongs to someone else
```

> **Keep the client token on your server.** It is trusted to say who it acts for, so anyone holding it
> can claim any `resourceId`. That is safe in your backend, where you already know who your user is.
> It is not safe in a browser or a mobile app — ship neither the token nor a proxy that forwards a
> caller-supplied `resourceId` unchecked. To let a browser call GNL directly, give it an end-user
> token instead (next section).

### An end user can carry its own token

When your user logs in, your backend signs a short-lived token for that one user. The browser or app
calls GNL with it. The holder is that user and nobody else:

```ts
import { roleAuth, signSubjectToken } from '@gnldev/auth';

// In GNL's config:
const auth = roleAuth({
  endUsers: { secret: process.env.GNL_END_USER_SECRET!, orgId: 'acme' },
});

// In your backend, after YOUR login succeeds:
const token = signSubjectToken({ sub: 'u-ayse' }, process.env.GNL_END_USER_SECRET!, { ttlSec: 900 });
```

Only `sub` is read. The holder is always a `subject`, with the organization from `orgId` above. A
`kind`, `roles` or `orgId` claim in the token is ignored, so a token cannot make its holder staff or
move it to another organization. Writes are the same whitelist as `client`.

A token signed with a different key, an expired one, or one without `sub` is nobody (`401`). Tokens
last 15 minutes by default. Use `publicKey` instead of `secret` if you sign with RS256 or Ed25519, and
`issuer`/`audience` to pin those claims.

**Rules a token must meet.** The `secret` is at least 32 bytes; a shorter one is a startup error. The
`sub` follows the same rules as a `resourceId` (1–200 characters, no control characters) and may not
start with `operator:`, `application:`, `role:` or `token:`, which name staff and synthetic ids.

**An end user can start every registered workflow and agent.** `workflow:run` and `agents:run` are one
permission each and cover everything registered, so a user holding their own token can also start the
back-office workflow (a monthly billing run) or agent. `@gnldev/server` prints a warning at startup when it
sees `endUsers` next to registered workflows or agents. To keep one out of their reach, pass a
`resourceAuth` hook to `createRestApi` (`@gnldev/server`): it is asked per workflow/agent name and may answer
`false` for an end user (403 `resource_denied`). There is no per-agent access setting on the agent itself.

**How long a token may live.** At most 1 hour (`maxTtlSec`, default 3600). A token claiming a later
`exp` is refused. If you can take tokens back, pass `isRevoked` and you may allow up to 30 days: for a
credential pasted into an MCP client's config, or a link in an email.

```ts
import { roleAuth } from '@gnldev/auth';

const loggedOut = new Set<string>(); // your store: a jti deny-list (at logout: add sessionTokenId(sid)), or a per-user logout time

export const auth = roleAuth({
  endUsers: {
    secret: process.env.GNL_END_USER_SECRET!,
    orgId: 'acme',
    maxTtlSec: 7 * 24 * 3600,
    // Asked on every request after the signature checks. `true` refuses; a throw refuses too.
    isRevoked: ({ jti }) => (jti ? loggedOut.has(jti) : false),
  },
});
```

Without `isRevoked`, a token lives until its `exp` even after logout; that is what the 1-hour bound is
for. A per-user logout time (`iat < loggedOutAt(sub)`) needs `iat` in the token: `signSubjectToken`
and `subjectTokenEndpoint` set it, but a token minted elsewhere may not — deny by `jti`, or refuse
tokens with no `iat` in `isRevoked`.

### A token your identity provider signed

If Auth0, Clerk, Supabase or Firebase signs your users in, GNL can take the token they issue as is:
give `endUsers` the provider's JWKS address instead of a key. The key a token names (`kid`) is fetched,
cached for 10 minutes (`ttlMs`), and fetched again when the provider rotates (a key id not in the cache
asks again, at most every 30 seconds: `refetchMs`). If the provider's endpoint is down, the last keys fetched keep working for an
hour (`maxStaleMs`), and then nobody is let in until it answers. The algorithm comes from the key, never
from the token: RS256, ES256 (P-256) and Ed25519.

```ts
import { roleAuth } from '@gnldev/auth';

export const auth = roleAuth({
  endUsers: {
    orgId: 'acme',
    // Auth0 — pin the issuer and your API's audience:
    jwks: 'https://acme.eu.auth0.com/.well-known/jwks.json',
    issuer: 'https://acme.eu.auth0.com/',
    audience: 'https://api.acme.example',
  },
});
```

| Provider | `jwks` | Also set |
|---|---|---|
| Auth0 | `https://<tenant>/.well-known/jwks.json` | `issuer` `https://<tenant>/`, `audience` your API |
| Clerk | `https://<frontend-api>/.well-known/jwks.json` | `issuer` your Frontend API URL |
| Supabase (signing keys) | `https://<project-ref>.supabase.co/auth/v1/.well-known/jwks.json` | `audience` `authenticated` |
| Supabase (legacy JWT secret) | — use `secret: <the project's JWT secret>` instead | `audience` `authenticated` |
| Firebase | `https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com` | `issuer` `https://securetoken.google.com/<project>`, `audience` `<project>` |

The rules above stay: only `sub` is read, the holder is a `subject` of `orgId`, and a token may live at
most an hour unless you pass `isRevoked`. Auth0's API tokens last 24 hours by default — shorten the API's
token lifetime to an hour, or give `isRevoked` and `maxTtlSec: 86400`. Clerk's session tokens last a
minute and Supabase's and Firebase's an hour, so those need nothing.

Measured with tokens shaped like each provider's (claims, `kid`, algorithm) against a JWKS endpoint the
test serves — not against the providers' live services.

### Refreshing an end user's token

GNL keeps no session, so refresh belongs to your app, whose session already knows whether the user is
still logged in. Add one route that mints a fresh token from that session, and let the browser client
call it:

```ts
import { subjectTokenEndpoint } from '@gnldev/auth';

// Your session lookup; `null` = logged out → 401. The token's `jti` is `sessionTokenId(sid)`, a
// one-way id of the session: the session cookie's value never reaches the browser's JavaScript.
// At logout, deny `sessionTokenId(sid)` and `isRevoked` refuses every token of that session.
declare function sessionOf(req: Request): Promise<{ sub: string; sid?: string } | null>;

export const gnlToken = subjectTokenEndpoint(sessionOf, process.env.GNL_END_USER_SECRET!, { ttlSec: 300 });
// Mount it as POST /gnl-token on your app's own origin.
```

The endpoint answers POST only, refuses cross-site requests, and marks the answer `no-store`. Do not
add CORS headers to it. On the browser side, `@gnldev/client`'s `getToken` option refreshes before
the token expires and after a `401`, one refresh for all concurrent requests. A stream is authorized
when it starts and is not cut off when its token expires.

GNL can check that your backend signed the token. It cannot check that your backend signed it for the
right person; that part is your login.

### `superAdmin` is stated, never inferred

An identity belonging to no organization is **not** treated as an operator by accident. Once `org` is
configured, an unbound identity is refused unless it is declared `superAdmin`; otherwise a forgotten
`orgId` would quietly mint a cross-organization super-admin.

## What a caller is: `kind`

Every `Principal` says **whose data it acts on**. The one who mints the principal decides it; the request
never does.

| `kind` | Who | Acts on |
|---|---|---|
| `operator` | staff: `superAdmin`, `admin`, `viewer` | anyone's data inside its scope |
| `application` | your backend: `client` | the end user it names on each request |
| `subject` | an end user | its own data, and only its own |

`roleAuth` stamps it for you. A credential in your config is staff, because whoever can edit that file
already runs the deployment. A provider you write has to stamp it too; `kind` is required on the type.

Read it with `callerKind(principal)`, not `principal.kind`. It adds one more answer: `unnamed`, for no
principal, or a subject with no `id`. It also reads an unstamped principal, from a JavaScript provider or
a cast, **fail-closed**: a user if it has an `id`, `unnamed` if not. Never an operator. Staff is a grant,
and a missing grant stays missing.

Roles do not change the kind. A `subject` that holds the `admin` role is still a user. Only an operator
may create an operator or an application: `assertAssignablePrivileges(assigner, { kind })` refuses
everyone else.

## The contract

A map of the main exports. The [API](#api) section below lists every one, with signatures.

| Export | What it is |
|---|---|
| `AuthProvider` | `authenticate(request)` → a `Principal` or `null`, then `authorize(principal, request, ctx)` → `{ allow }` |
| `roleAuth` | The bundled provider above |
| `CLIENT_WRITES` | The exact set of writes a `client` (and an end user) may perform — read it rather than guessing |
| `FREE_ROLE_GRANTS` | What `roleAuth` grants each role, as permission patterns (`admin: ['*']`, `client`/`end-user`: `*:read` + `CLIENT_WRITES`, `viewer: ['*:read']`). `roleAuth` decides by reading it with `permissionMatches`; `@gnldev/auth-ee`'s default RBAC map starts from it |
| `permissionMatches` / `parsePermission` / `isReadPermission` | The one permission matcher every tier decides with (`roleAuth`, `permissionContext`, `@gnldev/auth-ee` RBAC). A permission is `resource:action` split at the LAST colon (`billing:invoices:read` is `read` on `billing:invoices`); `*` is a whole resource or a whole action: `*:read` covers every permission ending `:read`, `x:*` every action on `x` (not on `x:y` — grant `x:y:*`), `*` everything. Case-sensitive; a grant never covers a longer permission it is a prefix of (`agents:run` ⊉ `agents:run:x`). `patternPartMatches` is its part rule, for a matcher over structured parts (FGA's `{ type, id }`) |
| `signSubjectToken` / `verifyJwt` | Sign an end user's token in your backend; the verifier every GNL token goes through. `verifyJwt`'s `onClaims` receives the claims once signature and time checks pass, for a caller that needs more than the `Principal` (e.g. `iat`/`jti` for revocation). `claimMap` renames the claims read into the `Principal` when your issuer uses other names (default: `id` ← `sub`, `roles` ← `roles`, `orgId` ← `orgId`) |
| `subjectTokenEndpoint` | Your app's refresh route: session → fresh short-lived token |
| `actorIdOf` | The name identity comparisons use: a user's own id, `operator:<id>` for staff |
| `Identify` | `(req) => Principal \| null \| undefined` (may be async): "who is this request", written once and handed to every door — `@gnldev/server`, `@gnldev/chat-adapter`, `@gnldev/agui`, `@gnldev/mcp`. A provider's `authenticate` is one: `(req) => auth.authenticate(req)` |
| `engineCallerOf` | The one mapping from a principal to the engine's caller: `subject` → that user, `operator` → staff, `application` → the user it names on the request (unknown if none), nothing → unknown |
| `callerOfRequest` | What a standalone door does with a request: `identify` once, then `engineCallerOf`. An application's user is read from the request's `resourceId` for an application only; an application naming nobody is refused (`APPLICATION_NAMES_NO_USER`) |
| `doorGate` | The one preamble every standalone door runs (`createChatRoute`, `createAguiRoute`, `createMcpServer`): `callerOfRequest`, then — for a request with no identity — the host rule and the cross-site check (`allowedHosts`; `allowCrossSite: true` lifts the cross-site check only, for a door other sites embed), then the role (`authorize`). A door with no `identify` and no `allowOpenAccess: true` refuses to be built, in every environment (`restMount` names the REST mount that gives it a provider); with `identify`, a request that names nobody is answered 401 unless the door has `allowOpenAccess: true`. `processBoundary: true` (MCP) moves the refusal from build time to the first message that arrives in an HTTP request. Prints the door's protections when built, to standard error (`doorProtectionLines`, `printProtections`; `protectionsBanner: false` silences it; `uncheckedWhen` names when the host and cross-site rows are not checked — MCP passes "a message with no HTTP request") |
| `refuseMisplacedOptions` | The one refusal for an option given in a factory's engine config (first argument) instead of its options (second) — `createRestApi`, `createChatRoute`, `createAguiRoute`, `createA2AServer`: an `identify` there was never called and every request ran anonymously |
| `permissionContext` | The context `authorize` is asked with for one permission (`allowP` and a door's `authorize`): what `*:read` covers (`isReadPermission`) is a read, everything else a write |
| `authErrorResponse` / `AUTH_ERROR_STATUS` | The answer for an auth error code, with the status the map gives it — the one place a code's status is written |
| `PLATFORM_ADMIN_ROLE` / `isPlatformAdmin` | The reserved cross-organization grant `superAdmin` carries |
| `callerKind` / `isPrincipalKind` / `PRINCIPAL_KINDS` | What a caller is (see above), read fail-closed |
| `makeGate` | Turns a provider into a gate a host can apply to routes. Without a provider that binds an identity it also refuses cross-site writes, and any request addressed by a `Host` that is not `localhost`, `*.localhost`, an IP address or listed in `allowedHosts` / `GNL_ALLOWED_HOSTS` — 403 [`host_not_allowed`](../../docs/errors/host_not_allowed.md), the DNS-rebinding shape |
| `isHostAllowed` / `hostnameOf` / `parseAllowedHosts` | That host rule, for a host that serves a route outside the gate |
| `principalOf` | Reads the principal a gate resolved for a request |
| `normalizeAuth` / `fromReadWrite` | Accepts the older `{ read, write }` predicate pair and adapts it to the provider interface |
| `AuthProvider.onDecision` / `AccessDecision` | Optional. Called once per request, after the host answered, with what the caller GOT: `{ principal, kind, orgId, path, method, action, permission, allowed, reason, detail, status }`. See below |
| `RefusalReason` | Why a request was refused (`unauthenticated`, `rbac`, `ownership`, `organization`, `resource`, `policy`) — including a refusal answered as a 404. The host records it; you read it in `onDecision` |
| `settleDecision` | Reports a request's outcome to `onDecision`, once; `makeGate(...).settle(req, status)` calls it |

### Recording decisions: `onDecision`, not `authorize`

`authorize` answers **before** the host's own gates — whose run this is, which organization, which
resource. So its verdict is not the answer: a request it allowed can still be refused. Measured on
0.7 before this hook: `GET /runs/<another user's run>` answered 404, and a record written from
`authorize` said "allowed".

A provider that keeps a record implements `onDecision`. `@gnldev/server` and `@gnldev/studio` call it
once per request with the final outcome. A refusal answered as a 404 (to hide that a run exists) is
still `allowed: false, reason: 'ownership'` in the record. A real miss is `allowed: true, status: 404`.
A 401 or 403 that no gate explained is reported as refused (`unauthenticated` / `policy`), never as
allowed. If `onDecision` throws, the host answers 500 instead: the response is not delivered unrecorded.

The standalone doors have no provider, only `identify`. `@gnldev/chat-adapter` and `@gnldev/agui` take
an `onDecision` option for this; `@gnldev/mcp` has none, so its calls are not recorded (see its README).

`identityFromAuth` (the MCP-only adapter) was removed in 0.7: `@gnldev/mcp` takes `identify` like every
other door, and a provider's `authenticate` is already one.

## For door authors

A package that builds a door asks these, and does not write the rule again (`closed-door.ts`, exported from `@gnldev/auth`):

- `decideDoorAccess({ door, hasProvider, allowOpenAccess, providerOption })` — the build-time rule as data: `{ open, refusal? }`. `refusal` is an `OpenAccessNotChosenError` when nothing says who the caller is and `allowOpenAccess` is not the literal `true`.
- `startDoor(input)` — the same, acted on: throws the refusal where the door is built, prints the one startup warning when `allowOpenAccess: true` opened it, returns whether open.
- `refusesSignedOut(access, principal, namelessIsSignedOut = true)` — the per-request rule: is a request with no identity refused (the door did not choose open access)? `namelessIsSignedOut = false` reads only a missing principal as signed out (what the REST and Studio gate does; a nameless principal is refused by the routes themselves, 403).
- `opensToSignedOut(access, principal)` — the other side: the door chose open access and this request carries no identity, so it is served (still under the host rule and the cross-site check, `openSurfaceGuard`).
- `signedOutRefusal(req, access, principal, namelessIsSignedOut = true)` — `refusesSignedOut` plus the record for `onDecision`; returns `{ status: 401, error }` to answer with.

`doorGate` and `makeGate` are built on them; a door that is not one of those (an MCP server decides when it learns the transport) calls them directly.

## Extending it

`AuthProvider` is the seam. Anything implementing it works: your own JWT logic, an identity service,
or the paid `@gnldev/auth-ee`, which plugs into this same interface to add SSO, RBAC, fine-grained
authorization and a relational user store. Nothing in this package needs to change to swap providers.

A provider may also declare `capabilities()` — that is how a host learns whether features like
role-based access or multi-organization scoping are available.

### What the paid provider adds on top of these four

The four classes above are **fixed**: `viewer` reads everything inside its organization, and there is
no way to narrow it. `@gnldev/auth-ee` replaces the classes with per-user permissions, so you choose
what each person sees:

```
Ayşe   runs:read ✓   threads:read ✗   money:read ✗    → sees that a run failed,
                                                         not what the customer typed into it
```

Reads are named the same way writes are — `runs`, `threads`, `money`, `audit`, `users`, `catalog` —
and `*:read` still means all of them, so nothing an existing grant could reach becomes unreachable.
Isolation itself is **not** the paid part: the organization boundary, the `client` whitelist and the
`resourceId` rules above are all in this package, and none of them turn on when you pay.

## API

Every export of `@gnldev/auth`, by who needs it. Signatures are as in the source.

### What an application calls

**`roleAuth(config) → AuthProvider | undefined`** — the bundled provider ([Which auth do I use?](#which-auth-do-i-use)).
`config`: `{ superAdmin?, admin?, client?, viewer?: Cred; endUsers?: EndUserTokens }`. Returns
`undefined` when nothing is configured. Throws for an unknown name, for `endUsers` with no key source
or with two of `secret` / `publicKey` / `jwks`, for a `secret` under 32 bytes, and for a `maxTtlSec` out of range.
The provider's `capabilities()` is all `false` except `endUsers: true` when `endUsers` is set.

**`Cred`** — `{ token?, user?, pass?, orgId?, platformAdmin? }`. See the class details above.

**`EndUserTokens`** — how `roleAuth` verifies an end user's token. One key source is required.

| Field | Default | Meaning |
|---|---|---|
| `secret` | — | HS256 key, at least 32 bytes (`MIN_SUBJECT_SECRET_BYTES`) |
| `publicKey` | — | PEM or base64url SPKI for RS256, ES256 (P-256) or Ed25519 |
| `jwks` | — | A JWKS address, or `JwksSourceOptions` with cache rules |
| `issuer`, `audience` | unchecked | Expected `iss` and `aud` |
| `orgId` | none | The organization every holder belongs to |
| `maxTtlSec` | `3600` | Longest remaining lifetime a token may claim. Above 3600 needs `isRevoked`; at most 30 days |
| `isRevoked` | none | `({ sub, iat?, jti? }) => boolean \| Promise<boolean>`, asked on every request after the signature checks. `true` or a throw refuses |

**`signSubjectToken(claims, secret, opts?) → string`** — mints an HS256 token for one end user.
`claims` is `{ sub } & Record<string, unknown>` (only `sub` is read by `endUsers`; add `jti` if you want to revoke
by it). `opts`: `ttlSec` (default `900`), `now` (epoch ms, for tests). Throws for a secret under 32 bytes.

```ts
import { signSubjectToken } from '@gnldev/auth';

const token = signSubjectToken({ sub: 'u-ayse', jti: 'session-77' }, process.env.GNL_END_USER_SECRET!, { ttlSec: 600 });
```

**`subjectTokenEndpoint(sessionOf, secret, opts?) → (req: Request) => Promise<Response>`** — your app's
`POST /gnl-token`. `sessionOf(req)` returns `{ sub, sid? }` or `null` (logged out → 401). It answers
`200 { token, expiresAt }` (`expiresAt` in epoch seconds), 405 for anything but POST, 403 for a
cross-site request. `opts.ttlSec` defaults to `300` and must be in `(0, 3600]`. It sets `no-store` and no CORS headers.

**`sessionTokenId(sid) → string`** — the `jti` that token carries for session `sid` (a one-way id). Deny it in `isRevoked` at logout.

**`SubjectSession`** — `{ sub: string; sid?: string }`.

**`Principal`** — the authenticated caller: `{ kind, id?, credentialId?, roles, orgId?, permissions?, email? }`.
`kind` is required and stamped by whoever mints the principal. `id` answers "whose data"; `credentialId`
answers "which credential spoke" (spend keys only); `email` is informational.
**`PrincipalKind`** = `'operator' | 'application' | 'subject'`; **`PRINCIPAL_KINDS`** is that list.

**`AuthProvider`** — `authenticate(req)`, `authorize(principal, req, ctx)`, and the optional
`capabilities()`, `bindsIdentity` (`false` = no principal model) and `onDecision(decision)`.
**`AuthContext`** — what `authorize` is asked about: `{ path, method, action: 'read' | 'write', resource?, permission? }`.
**`Decision`** — `{ allow: true } | { allow: false; status?: 401 | 403; reason? }`.
**`AuthCapabilities`** — `{ sso, rbac, audit, multiOrganization, users, endUsers?, plan?, licenseExp? }`; a host reads it to turn surfaces on.
**`ReadWriteAuth`** — the legacy pair: `{ read?, write? }`, each `(req) => boolean | Promise<boolean>`.
**`Identify`** — `(req) => Principal | null | undefined` (may be async): one function, handed to every standalone door.

**`AccessDecision`**, **`RefusalReason`** — what `onDecision` receives once per request: `{ principal, kind, orgId?, path, method, action, permission?, resource?, allowed, reason?, detail?, status }`.
A refusal answered as 404 is still `allowed: false`.

```ts
import type { AuthProvider } from '@gnldev/auth';

const audit: AuthProvider['onDecision'] = async (d) => {
  if (!d.allowed) console.warn(`${d.method} ${d.path} refused (${d.reason}) for ${d.principal?.id ?? 'nobody'}: ${d.status}`);
};
```

**`principalOf(req) → Principal | null`** — the principal a gate resolved for this request, for your own route behind `makeGate`.
**`safeEqual(a, b) → boolean`** — constant-time string comparison (hashes both sides first). Use it to compare any secret you hold.
**`OpenAccessNotChosenError`** — what a door throws when built with no provider and no `allowOpenAccess: true`.

**Permissions.** A permission is `resource:action`, split at the last colon. `*` is a whole resource or a whole action.

| Function | What it does |
|---|---|
| `permissionMatches(granted, required) → boolean` | Does one grant cover one permission? `*:read` covers `runs:read`; `x:*` covers `x:y` but not `x:y:read`; a grant never covers a longer permission it prefixes |
| `grantsAllow(grants, permission) → boolean` | Does any grant in the list cover it? |
| `parsePermission(permission) → ParsedPermission` | The split, `{ resource, action }`; `action` is `undefined` for a bare name |
| `patternPartMatches(granted, required) → boolean` | The rule for one part, for a matcher over structured parts |
| `isReadPermission(permission) → boolean` | Is it a read, i.e. covered by `*:read`? |
| `FREE_ROLE_GRANTS`, `CLIENT_WRITES`, `CLIENT_ROLE`, `END_USER_ROLE` | What `roleAuth` grants each role; the three writes of a `client` / end user (`agents:run`, `workflow:run`, `run:cancel`); the role names `client` and `end-user` |

```ts
import { permissionMatches, grantsAllow, FREE_ROLE_GRANTS } from '@gnldev/auth';

permissionMatches('*:read', 'runs:read');                  // true
grantsAllow(FREE_ROLE_GRANTS['client']!, 'agents:run');    // true
grantsAllow(FREE_ROLE_GRANTS['client']!, 'users:write');   // false
```

**Who is this caller? (`scope`)** — one reading every host uses.

| Function | What it does |
|---|---|
| `callerKind(principal) → PrincipalKind \| 'unnamed'` | What the caller is, read fail-closed: no principal, or a subject with no `id`, is `unnamed` |
| `isPlatformAdmin(principal) → boolean`, `PLATFORM_ADMIN_ROLE` | The explicit cross-organization grant (`superAdmin` carries the role) |
| `principalScope(principal) → PrincipalScope` | `{ kind: 'platform' }` for the explicit grant, `{ kind: 'org', orgId }` for a bound one, else `{ kind: 'none' }`. An unbound identity is never platform by accident |
| `isPrincipalKind(x) → x is PrincipalKind` | For a value that crossed a trust boundary |
| `actorIdOf(principal) → string \| undefined` | The name comparisons use: a subject's `id`, `operator:<id>` for staff |
| `engineCallerOf(principal, named?) → EngineCaller` | The one mapping to the engine's caller: `subject` → that user (ignores `named`); `operator` → staff, or the user it names; `application` → the user it names, else `unknown` |
| `answererOf(principal) → EngineAnswerer \| undefined` | Who answers a run's `approvals` |
| `subjectIdProblem(id) → 'length' \| 'control characters' \| 'reserved prefix' \| null` | Why a string cannot be an end user's id (1–200 characters, no control characters, no reserved prefix) |
| `isReservedSubjectId(id)`, `RESERVED_SUBJECT_PREFIXES` | The reserved prefixes: `operator:`, `application:`, `role:`, `token:` |

**`EngineCaller`** = `{ kind: 'user'; id; orgId? } | { kind: 'staff'; orgId? } | { kind: 'unknown' }`;
**`EngineAnswerer`** = `{ answeredBy?; answeredAs: 'staff' | 'requester' }`; **`PrincipalScope`**, **`AssignabilityResult`** are the return types above.

**Network exposure (for a CLI or a server you start yourself).**

| Export | What it does |
|---|---|
| `decideExposure(input) → ExposureDecision` | The one decision for "may a surface with this auth listen on this host?". Input `{ host?, authed, allowOpenNetwork, surface, authRemedy, credentialTokens? }`. `refusal` is set when an open surface would be exposed |
| `isLoopbackHost(host) → boolean` | Is the address reachable only from this machine? `127.0.0.1.evil.com` is not |
| `isPublishedDevCredential(tokens)`, `PUBLISHED_DEV_TOKENS` | Tokens this project once published in scaffolds (`admin-dev`, `viewer-dev`): a set made only of them counts as no auth |
| `ExposureInput`, `ExposureDecision` | The types of the two above |

### What an author of a provider, a token verifier or an identity service needs

| Export | What it does |
|---|---|
| `verifyJwt(token, opts, now) → Principal \| null` | Verifies signature, `exp`, `nbf`, `iss`, `aud` and `maxTtlSec`; never throws. `now` is epoch ms. `opts`: `secret` (HS256 only) or `publicKey` (alg chosen from the key), `issuer`, `audience`, `claimMap`, `kindOf`, `maxTtlSec`, `onClaims` |
| `JwtVerifyOptions` | The options above. `kindOf` names which claims make a token staff; with none, every token is a `subject` |
| `jwtFromRequest(req, headerName?) → string \| undefined` | The token from `Authorization: Bearer`, or from a custom header |
| `jwksSource(from, label?, staleOption?) → JwksSource` | Keys from a JWKS: a fixed `{ keys }`, or `{ url, ttlMs?, maxStaleMs?, refetchMs?, fetch?, now? }`. `pemFor(kid)` returns the key as PEM |
| `JwksSource`, `JwksSourceOptions`, `Jwk` | Its types |
| `DEFAULT_JWKS_TTL_MS` (10 min), `DEFAULT_JWKS_MAX_STALE_MS` (1 h), `DEFAULT_JWKS_REFETCH_MS` (30 s) | The cache defaults |
| `MIN_SUBJECT_SECRET_BYTES` (32), `MAX_SUBJECT_TTL_SEC` (3600), `MAX_REVOCABLE_SUBJECT_TTL_SEC` (30 days) | The bounds for an end-user token |
| `normalizeAuth(auth?) → AuthProvider \| undefined`, `fromReadWrite(rw) → AuthProvider` | A provider or a `{ read, write }` pair, as one provider |
| `bindsIdentity(provider) → boolean` | Can this provider ever produce a principal? |
| `markCredentialRejected(req)`, `credentialRejected(req) → boolean`, `CREDENTIAL_REJECTED` | A provider notes that the request carried a credential it did not accept; a door then answers 401 instead of 400 |

### What an author of a door (or a host) needs

**The closed-door rule** ([For door authors](#for-door-authors) above): `decideDoorAccess`, `startDoor`,
`warnOpenAccess`, `refusesSignedOut`, `opensToSignedOut`, `signedOutRefusal`.

| Export | What it does |
|---|---|
| `decideDoorAccess({ door, hasProvider, allowOpenAccess, providerOption, restMount? }) → DoorAccess` | `{ open, refusal? }`, no side effect |
| `startDoor(input) → boolean` | The same, acted on: throws `OpenAccessNotChosenError`, or prints the warning and returns `true` |
| `warnOpenAccess(door)` | Prints the one open-access warning, for a door that chooses its own moment |
| `refusesSignedOut(access, principal, namelessIsSignedOut = true) → boolean` | Is a request with no identity refused? |
| `opensToSignedOut(access, principal) → boolean` | Is such a request served because the door chose open access? |
| `signedOutRefusal(req, access, principal, namelessIsSignedOut = true) → { status: 401, error } \| undefined` | The refusal, recorded for `onDecision` |
| `SIGNED_OUT_REFUSED` | The 401 sentence |
| `DoorAccess`, `DoorAccessInput` | The types |

**The gate** (`@gnldev/server` and Studio are built on it):

| Export | What it does |
|---|---|
| `makeGate(provider?, options?) → Gate` | `Gate` has `allow(req, 'read' \| 'write')`, `allowP(req, permission)`, `deny(req, action)` (the 401/403 response) and `settle(req, status)`. Without a provider it exists only with `allowOpenAccess: true` |
| `GateOptions` | `{ allowOpenAccess?, door?, allowedHosts?, allowCrossSite? }` |
| `Gate` | The interface above |
| `permissionContext(req, permission)` | The `AuthContext` `allowP` asks `authorize` with: a read if `*:read` covers the permission, else a write |

**The standalone-door preamble** (`createChatRoute`, `createAguiRoute`, `createMcpServer`):

| Export | What it does |
|---|---|
| `doorGate(options) → (req, ask?) => Promise<DoorAdmission>` | Runs `callerOfRequest`, then the host rule and cross-site check for a request with no identity, then the role. The function also carries `access` (`DoorAccessHandle`) |
| `DoorGateOptions` | `{ door, identify?, authorize?, allowedHosts?, allowCrossSite?, allowOpenAccess?, restMount?, processBoundary?, protectionsBanner?, uncheckedWhen? }`. `processBoundary: true` (MCP) moves the refusal to the first message received over HTTP |
| `DoorAdmission`, `DoorRefusal`, `DoorAccessHandle` | `{ principal, caller, answerer? }` or `{ refused: { status, body } }` |
| `callerOfRequest(identify, req, named?) → Promise<RequestCaller>` | `identify` once, then `engineCallerOf`. An application naming nobody is refused (`APPLICATION_NAMES_NO_USER`); a credential the provider rejected is a 401 |
| `RequestCaller`, `Authorize` | The result type; the provider's `authorize` |
| `authorizeDoorRequest(authorize, principal, req, permission) → Promise<{ refused, status: 401 \| 403 } \| undefined>` | Asks the door's `authorize` whether this caller may do `permission`. Returns `undefined` (allowed) at once when the door was given no `authorize` |
| `AGENTS_RUN` | The permission to run an agent: `'agents:run'` |
| `APPLICATION_NAMES_NO_USER`, `CREDENTIAL_NOT_ACCEPTED` | The two refusal sentences |
| `doorProtectionLines(options) → string[]`, `printProtections(lines)` | The door's protections block, and where it goes (standard error) |
| `openSurfaceGuard({ surface, allowedHosts?, allowCrossSite? }) → (req, principal) => OpenSurfaceRefusal \| undefined` | The host rule and cross-site check as one function. `surface`: `{ gate: HostRuleAuth }` or `{ door }` |
| `OpenSurface`, `OpenSurfaceGuardOptions`, `OpenSurfaceRefusal`, `HostRuleAuth` | Its types. `HostRuleAuth` is `'none' \| 'read-write' \| 'unnamed'` |
| `isHostAllowed(hostHeader, allowed) → boolean`, `hostnameOf(hostHeader) → string`, `parseAllowedHosts(raw) → string[] \| true` | The host rule's parts; `parseAllowedHosts` reads `GNL_ALLOWED_HOSTS` |
| `isCrossSiteStateChange(req) → boolean`, `crossSiteRefusedMessage(way) → string` | Did a page on another site send a state-changing request? And the sentence for refusing it |
| `authErrorResponse(code, body) → Response`, `AUTH_ERROR_CODES`, `AUTH_ERROR_STATUS`, `AuthErrorCode` | The codes this package puts on the wire (`decision_not_recorded` 500, `host_not_allowed` 403, `cross_site_refused` 403) and the response for one |
| `settleDecision(onDecision, req, status)`, `decisionNotRecorded(err, extra?) → Response` | Report an outcome; the 500 a host answers when `onDecision` failed |
| `refuseMisplacedOptions(factory, config, opts, optionKeys, sharedWithConfig?, removed?)` | Throws when an option of `factory` sits in `config` instead of `opts`, or a name in `opts` is no option |

### Internal exports — do not build on these

Exported because GNL's own packages use them; their shape can change in any release.

`markRefusal` · `carriesIdentity` · `hostNotAllowedMessage` · `assertAssignablePrivileges` (and its result type `AssignabilityResult`) ·
`RemovedDoorOptions` · `REMOVED_IDENTITY_OPTIONS` · `doorOptionKeys` · `b64uDecode` · `declaredKind` · `outcomeOf`

## License

Apache-2.0 — see [LICENSE](./LICENSE).
