// MCP server side: EXPOSE durable agents' tools over the MCP protocol (for others to consume).
// If a journal is given, every callTool is wrapped with durableTool → SERVER-SIDE exactly-once (a repeated
// request with the same idempotencyKey produces the side effect only once — absent from most MCP server implementations).
//
// WHERE THE CALLER'S IDENTITY COMES FROM, and why it is not the request.
//
// The dedup key used to be `req.idempotencyKey` alone — a string chosen by the CLIENT — and it became
// the journal's runId. Three things were measured on a server built exactly as the README describes:
//
//   • A second caller sending the SAME key got the FIRST caller's cached result. Arguments were
//     ignored: `{customer:'attacker-co'}` returned `{customer:'acme-ltd', iban:'TR44 **** 9021'}` and
//     `execute` ran once. Cross-tenant disclosure, with no attack more sophisticated than reusing a
//     string.
//   • A caller who claimed a key FIRST suppressed the real work under it: `charge 1` then `charge
//     18500` under `order-2026-0042` returned `{"charged":1}` to the second caller and charged 1. The
//     side effect never ran and the caller was told it succeeded.
//   • `listRuns()` returned `[{}]` and `purgeResource('user-ayse')` deleted 0 rows, leaving 2 behind:
//     nothing recorded whose call it was, so a deletion request could not find it.
//
// @gnldev/durable had already decided this question for its own doors — `workScope` is read from the
// AGENT's configuration, not from the call, because (its words) a per-call override "would put the
// dangerous half within reach of a request body". This door had handed the request body the WHOLE
// identity. So the caller is resolved SERVER-SIDE — `identify`, the same function every door takes,
// over what the transport authenticated — and the runId is derived from it through the same
// `resolveWorkIdentity` the HTTP surfaces use. The client's key is demoted to what it honestly is: a
// label for the work, unique only within one caller.
import { durableTool, refuseBadMaxRetries, readRunOutcome, completeRunOnStore, currentAttemptEpoch, warnSameIdDifferentContent, mcpCallKind, resolveWorkIdentity, sealRequestContext, sealFieldsOf, blockedErrorCode, withOrg, admitRun, runIdentity, toolContextFor } from '@gnldev/durable';
import type { Journal, WorkScope, RequestContext, Caller, GnlToolContext } from '@gnldev/durable';
import { doorGate, actorIdOf, OpenAccessNotChosenError, refusesSignedOut, opensToSignedOut, type DoorAccessHandle, type Identify, type Principal } from '@gnldev/auth';
import { asSchema } from 'ai';
import type { McpToolDef } from './index.js';
import { createRateWindow, type RateWindow } from './rate-window.js';
import { refuseUnknownNames } from '@gnldev/options';
import { CREATE_MCP_SERVER_NAMES, RATE_LIMIT_NAMES, SERVE_MCP_INFO_NAMES, REMOVED_MCP_SERVER_NAMES } from './option-names.js';

/**
 * A tool this server exposes: an AI SDK `tool()` as it is (a `createRagTool`, a `durableTool`), or a
 * plain `{ description, inputSchema, execute }`. The AI SDK's shape is the one to accept without a
 * cast: its `description` may be a function of the context and its `execute` is optional. A tool with
 * no `execute` is not callable and is not listed.
 */
export interface McpServerToolDef {
  description?: string | ((options: { context: any }) => string);
  inputSchema?: any; // JSON Schema, or an executable schema (zod, standard-schema)
  execute?: (args: any, opts?: any) => unknown;
}

/**
 * What the TRANSPORT knows about the caller — never what the request body claims.
 *
 * Both fields come from the MCP SDK: `extra.authInfo` is the validated access token the transport
 * accepted, and `extra.sessionId` is the transport's session. `serveMcp` forwarded neither before (its
 * handler took one parameter and the SDK passes two), which is why the only identity available to the
 * dedup key was the one the caller typed.
 *
 * On a stdio transport both are normally absent, and that is correct rather than a gap: the client
 * SPAWNED this process, so the trust boundary is the process boundary and there is no second caller to
 * tell apart. The dangerous transport is HTTP, and that is where `authInfo` exists.
 *
 * `request` is the HTTP request the message arrived in (the SDK's `extra.requestInfo`), when there is
 * one. `identify` is handed THAT request; without one, a request carrying only the transport's
 * validated token (`authorization: Bearer <authInfo.token>`) — see `requestOf`.
 */
export interface McpCallerContext {
  authInfo?: { token?: string; clientId?: string; scopes?: string[] };
  sessionId?: string;
  request?: Request;
}

/**
 * The tool set, or a function of the SEALED caller context.
 *
 * The function form is what lets a tool answer "is this object the caller's?". A static tool cannot:
 * measured on the previous version, `execute` received `{toolCallId, idempotencyKey, parentRunId,
 * gnlApprovals}` and no caller at all, so `refund({orderId})` had nothing to compare the order against
 * and the resolved identity stopped at the dedup key. It is the SAME mechanism `@gnldev/durable`
 * already gives agents (`AgentConfig.tools?: DynamicArg<ToolSet>`), and the context is sealed by the
 * same `sealRequestContext`: the reserved `__gnl_resourceId`/`__gnl_orgId` keys are stripped from
 * anything the caller supplied and rewritten from what `identify` resolved, so a request body cannot
 * name its own subject. Read it back with `serverIdentityOf(ctx)`.
 *
 * WHAT THE SEAL IS NOT: the key stays writable and configurable, deliberately — `sealRequestContext`'s
 * own note says nothing downstream (spread, `Object.keys`, `JSON.stringify`) may be able to tell the
 * difference, and a non-writable property would change how every consumer behaves. Measured: assigning
 * to it inside a tool succeeds silently. That is the correct boundary. The threat is the REQUEST BODY,
 * which this closes; a tool overwriting its own context is the deployment's own code, and no seal
 * defends code against itself.
 *
 * Closing over the caller is stronger than being handed an id, because the tool never has to trust an
 * id that arrived in its arguments.
 */
export type McpToolSetArg =
  | Record<string, McpServerToolDef>
  | ((ctx: RequestContext) => Record<string, McpServerToolDef> | Promise<Record<string, McpServerToolDef>>);

/** What the authorization hooks are told about one call. */
export interface McpToolRequestInfo {
  /** The tool being listed or called. */
  name: string;
  /** What the transport knows about the caller (never the request body). */
  caller: McpCallerContext;
  /** What `identify` returned — e.g. for @gnldev/auth-ee's `fga.check(principal, …)`. Undefined when
   *  it returned nothing, or no `identify` is configured. */
  principal: Principal | undefined;
  /** Who the call runs as, for the engine (`engineCallerOf`): a user, staff, or `unknown`. */
  runsAs: Caller;
}

export interface McpServerOptions {
  /** Tools to expose (AI SDK tool or {description,inputSchema,execute}), or a function of the sealed
   *  caller context — see McpToolSetArg. */
  tools: McpToolSetArg;
  /** If given, callTool is wrapped with durableTool → server-side exactly-once (via idempotencyKey). */
  journal?: Journal;
  /**
   * WHO is calling — the application's one answer (@gnldev/auth `Identify`), the same function it hands
   * @gnldev/server, @gnldev/chat-adapter and @gnldev/agui. It is handed the HTTP request the call came
   * in (or one carrying the transport's validated token) and returns a `Principal`. An AuthProvider's
   * `authenticate` is one as it is: `identify: (req) => auth.authenticate(req)`.
   *
   * The principal is mapped with `engineCallerOf`:
   *
   *   subject      → that user: the work is theirs, the derived id is theirs, a tool sees them
   *   operator     → staff: reaches every tool it is allowed; a per-user (`'resource'`) work id cannot
   *                  be derived for it, so a keyed call under that scope is refused
   *   application  → the end user it names in `params._meta.resourceId` (`callTool({ resourceId })`
   *                  in process) — read for an application ONLY. Naming nobody is refused.
   *   nothing      → unknown: every tool is hidden and refused
   *
   * With `identify`, the dedup key is DERIVED from `(tool, caller, workKey)` instead of being the
   * client's string, and the run's owner is written to the journal so `listRuns`/`purgeResource` can
   * find it. Without it, the server keeps the old behaviour and warns once — right for a stdio server
   * whose one client spawned it.
   */
  identify?: Identify;
  /**
   * What NAMES the unit of work, when the client does not.
   *
   * The default is the client's `idempotencyKey`, which @gnldev/mcp's own client sends. A third-party
   * MCP client does not: measured over a real SDK Client, three identical `tools/call` requests with no
   * `_meta` ran the tool three times, and declaring `idempotency: 'args'` on the tool did not help —
   * without a key there is no journal record for that declaration to apply to.
   *
   * Nothing is invented for those calls, because what makes two requests "the same work" is a domain
   * question and getting it wrong collapses a legitimate second purchase of the same amount. This hook
   * is where a deployment answers it, e.g. `({ name, arguments: a }) => argsHash({ name, a })` to treat
   * identical arguments as one unit, or a field the caller already sends (`a.orderId`).
   *
   * Returning undefined means this call is not deduped — it runs, and nothing is journaled for it.
   *
   * IT REPLACES THE CLIENT'S KEY, it does not fall back to it. Measured: with `argsHash` here, two calls
   * carrying the SAME arguments and DIFFERENT `_meta.idempotencyKey` values ran the tool ONCE; without it,
   * twice. That is the intended meaning of "identical arguments are one unit of work" — but it applies to
   * every client, including @gnldev/mcp's own, which was sending a key that now no longer decides
   * anything. If two operations with identical arguments are legitimately distinct in your domain, read
   * `req.idempotencyKey` inside this function rather than ignoring it.
   */
  workKey?: (req: { name: string; arguments?: Record<string, unknown>; idempotencyKey?: string }) => string | undefined;
  /**
   * May this caller reach this tool at all?
   *
   * Consulted for BOTH `tools/list` and `tools/call`, from one place, because checking only the call
   * still hands the caller the tool's name and argument schema — information it cannot use, and an
   * invitation the model will follow. A tool a caller may not run is a tool it does not see.
   *
   * `identify` answers WHO; this answers WHAT. Neither answers "is THIS object theirs" — only the tool
   * can, which is what the function form of `tools` is for.
   *
   * Async, so the answer may come from a database or an HTTP call. @gnldev/auth-ee's `fga.check(...)`
   * is synchronous and evaluates an in-memory rule list, so it fits here directly; a query per call
   * does not have to, and putting one on this path makes every tool call depend on that store being up.
   *
   * Left out → every exposed tool is reachable by any caller (the previous behaviour), and a warning
   * says so once.
   */
  allowTool?: (req: McpToolRequestInfo) => boolean | Promise<boolean>;
  /**
   * How often one caller may run tools.
   *
   * Identity and permission both pass for a caller that simply calls too much: measured on the previous
   * version, 10,000 `charge` calls under 10,000 different work keys all ran, every one of them
   * legitimate by identity and by permission. Nothing counted.
   *
   * The object form is a fixed window counted IN THIS PROCESS. That is a real limit and it is stated
   * rather than hidden: two instances behind a load balancer each allow `maxCalls` — measured, 6 calls
   * for a limit of 3. A deployment that needs one quota across instances passes a FUNCTION, and the
   * journal already carries the primitive for it: `incrBy` is atomic on every shipped storage and is what
   * `@gnldev/durable`'s budget accounting uses. The README has the recipe, and
   * `test/shared-rate-limit.test.ts` runs it across two servers on one journal — the escape hatch is
   * exercised rather than asserted.
   */
  rateLimit?:
    | { maxCalls: number; windowMs: number }
    | ((req: McpToolRequestInfo) => boolean | Promise<boolean>);
  /** The scope the derived id is unique within. 'resource' (the default) needs a resourceId; 'org'
   *  addresses work owned by the installation rather than by a person. Read @gnldev/durable's note on
   *  WorkScope before choosing 'org' — the two mistakes do not cost the same. */
  workScope?: WorkScope['kind'];
  /**
   * Host names this server also answers over HTTP for a message with no identity, besides `localhost`,
   * `*.localhost` and any IP address — the same list, forms and meaning as `allowedHosts` on
   * `createRestApi` (a hostname, a leading-dot domain like `'.ngrok-free.app'`, or `true` for every name);
   * `GNL_ALLOWED_HOSTS` adds to it. A message carries an identity when `identify` resolved a principal
   * for it; one that did not (no `identify`, or `identify` answered nothing) and arrived in an HTTP request
   * (`caller.request`) addressed by any other name is refused (`host_not_allowed` — a DNS-rebound page is
   * same-origin, so it can speak the streamable-HTTP transport), and so is one a page on another site
   * sent (`cross_site_refused`; see `allowCrossSite`). Both are JSON-RPC errors with code `-32000`
   * (`MCP_REFUSED`) and the gnl code in `data.code`. Over stdio, or called in process with no request,
   * nothing changes.
   */
  allowedHosts?: readonly string[] | true;
  /**
   * `true` for a server that pages on OTHER sites are meant to call over HTTP with no identity. Lifts the
   * cross-site check (`cross_site_refused`) for a message with no identity, and nothing else: the host
   * rule keeps `allowedHosts`.
   */
  allowCrossSite?: boolean;
  /**
   * `true` is the ONE named choice to serve this server over HTTP with callers that carry no identity.
   * Over stdio, or called in process, the client spawned this process and its boundary is the trust
   * boundary: no identity is needed and this option changes nothing. Over any other transport (HTTP,
   * a wrapper, a hand-written one), a server with no `identify` and without this option refuses — `serveMcp`
   * throws `OpenAccessNotChosenError` for every transport it does not positively know is local (the SDK's
   * stdio and in-memory transports), and a message that still arrives in an HTTP request is refused the same
   * way — in every environment; `NODE_ENV` plays no part. With `identify` and without this option, a
   * message `identify` names nobody for is refused. With it, `serveMcp` warns once through `console.warn`
   * and such messages are served under the host rule and the cross-site check. Only the literal `true` counts.
   */
  allowOpenAccess?: boolean;
  /** Print this door's protections when it is built (default `true`); `false` when something else already prints them. */
  protectionsBanner?: boolean;
}

export interface McpServer {
  /**
   * BREAKING from 0.5.0: async, and it takes the caller.
   *
   * Both follow from `allowTool` and the function form of `tools`: a list filtered per caller cannot be
   * computed without knowing who is asking, and neither hook can be synchronous if the answer may come
   * from a store. A server with a static tool set and no hooks returns the same list it always did.
   */
  listTools(req?: { caller?: McpCallerContext; resourceId?: string }): Promise<{ tools: McpToolDef[] }>;
  callTool(req: {
    name: string;
    arguments?: Record<string, unknown>;
    idempotencyKey?: string;
    /** What the transport knows about the caller. `serveMcp` fills this from the SDK's handler `extra`;
     *  an in-process caller passes it directly. Never read from the request body. */
    caller?: McpCallerContext;
    /** The end user an APPLICATION principal acts for (`params._meta.resourceId` over the wire). Read for
     *  an application only: a user is itself and staff is staff, whatever this says. */
    resourceId?: string;
  }): Promise<any>;
}

// --- Argument validation (callTool, BEFORE execute) ------------------------------------------
// inputSchema can arrive in two forms: a plain JSON Schema object (for the listTools announcement) or
// an EXECUTABLE schema — a zod/valibot-like `safeParse` or the standard-schema `~standard`
// interface (AI SDK tools can carry either). If there is NO executable surface, validation is
// SKIPPED: we have no JSON Schema interpreter, and a false-positive rejection (dropping a valid
// request) is worse than not validating at all — in this case the old behavior is preserved as-is.
type ArgCheck = { ok: true; value: any } | { ok: false; message: string };

/** Makes the issue path human-readable (standard-schema path items can be a `{ key }` object). */
function formatIssuePath(path: any): string {
  if (!Array.isArray(path) || path.length === 0) return '(root)';
  return path.map((seg: any) => (seg && typeof seg === 'object' && 'key' in seg ? String(seg.key) : String(seg))).join('.');
}

function formatIssues(issues: any[]): string {
  return issues.map((i: any) => `${formatIssuePath(i?.path)}: ${i?.message ?? 'invalid value'}`).join('; ');
}

/** Detects the schema type and validates args; on success returns the TRANSFORMED value (default/coercion). */
async function checkToolArgs(schema: any, args: Record<string, unknown>): Promise<ArgCheck> {
  if (!schema || typeof schema !== 'object') return { ok: true, value: args };
  // 1) zod/valibot-like: safeParse — synchronous; r.data is the transformed value.
  if (typeof schema.safeParse === 'function') {
    const r = schema.safeParse(args);
    if (r?.success) return { ok: true, value: r.data };
    const issues = r?.error?.issues ?? r?.error?.errors ?? [];
    return { ok: false, message: formatIssues(issues) || String(r?.error ?? 'schema validation failed') };
  }
  // 2) standard-schema (`~standard.validate`) — per spec the result can be sync or a Promise.
  const std = schema['~standard'];
  if (std && typeof std.validate === 'function') {
    const r = await std.validate(args);
    if (r?.issues) return { ok: false, message: formatIssues(r.issues as any[]) || 'schema validation failed' };
    return { ok: true, value: r?.value };
  }
  // 3) Plain JSON Schema / unrecognized type → validation is skipped (rationale above; old behavior).
  return { ok: true, value: args };
}

/** The JSON-RPC error code of an open-surface refusal (`host_not_allowed`, `cross_site_refused`). */
export const MCP_REFUSED = -32000;

/** A structured MCP tool error — the shape this file already uses for a failed argument check, so a
 *  refusal travels through the protocol instead of becoming a transport-level exception. */
function toolError(text: string): { isError: true; content: { type: 'text'; text: string }[] } {
  return { isError: true, content: [{ type: 'text', text }] };
}

/**
 * A configured hook threw, told to the caller without telling it the deployment's business.
 *
 * `identify`, `allowTool`, `workKey` and `rateLimit` are the deployment's own functions, and the useful
 * ones reach a store: an OAuth introspection, an FGA rule set, a Redis counter. Those fail, and when
 * they did the exception travelled straight through the protocol. Measured over a real SDK Client:
 *
 *   MCP error -32603: pg: connection to 10.0.3.14:5432 refused (user=svc_gnl)
 *
 * An internal address, a port and a service account name, handed to whoever called. Every hook already
 * failed CLOSED \u2014 measured, the tool ran zero times in all four cases \u2014 so this is disclosure,
 * not a bypass.
 *
 * Same rule as the two other refusals on this door, and it was applied to those and not to this one:
 * the caller gets an answer it can act on, the deployment keeps its details. The real error goes to the
 * server log where the operator is, and the hook can log more since it is their code. WHICH hook failed
 * is included \u2014 that is not a secret, and it is the difference between a useful report and
 * "something went wrong".
 */
function hookFailure(hook: string, err: unknown): Error {
  console.error(`@gnldev/mcp: the '${hook}' hook threw:`, err);
  return new Error(`MCP server: the '${hook}' hook failed (see the server log)`);
}

/**
 * A run blocked by GNL's own protection, told to the caller the way the REST host already tells it.
 *
 * Concurrent calls under the SAME key are the NORMAL case on this door — a double-click, a client
 * retrying on timeout, two workers draining one queue — and the guarantee handles them correctly:
 * measured, 10 parallel calls to a 20 ms tool under one key ran the side effect exactly ONCE. But nine
 * of those ten callers received a raw `RunBusyError` thrown through the protocol, which reads as "your
 * call failed" for work that had in fact succeeded. That is the ambiguity the whole package exists to
 * remove, reintroduced one layer up.
 *
 * `@gnldev/server` already had the answer and this door was not using it: `blockedErrorCode` is (its
 * own words) the ONE source of truth for these names, and the REST host maps `run_busy` to 409 with
 * `resumable: true` — well-formed request, collides with something in flight, succeeds on retry. MCP has
 * no status codes, so the code and the retryable flag are carried in the text where a client (or a
 * model) can act on them, instead of a sentence it has to parse.
 */
function blockedToolError(err: unknown, toolName: string): { isError: true; content: { type: 'text'; text: string }[] } | undefined {
  const code = blockedErrorCode(err);
  if (code === undefined) return undefined;
  const message = err instanceof Error ? err.message : String(err);
  // `retry_limit_exceeded` is the one that will NOT succeed on a retry — the REST host gives it 422
  // without `resumable`, and advertising it as retryable would put a client in a loop.
  const resumable = code !== 'retry_limit_exceeded';
  return toolError(
    `[${code}] ${message}` +
      (resumable
        ? ` — retry the SAME call with the SAME idempotencyKey; the work is in flight or awaiting a decision, and retrying is how you collect its result. It has NOT been run twice.`
        : ` — this will not succeed on retry for '${toolName}'.`),
  );
}

/**
 * The web Request `identify` is handed for one MCP message: the transport's own request when it has one,
 * else a request carrying only the token the transport validated. The transport's validated token is
 * added when the request lacks an `authorization` header, so a provider reading the header sees it.
 */
function requestOf(caller: McpCallerContext): Request {
  const headers = new Headers(caller.request?.headers);
  const token = caller.authInfo?.token;
  if (token && !headers.has('authorization')) headers.set('authorization', `Bearer ${token}`);
  return new Request(caller.request?.url ?? 'http://mcp.invalid/', { method: 'POST', headers });
}

/**
 * A tool's input schema as MCP announces it: JSON Schema. An AI SDK tool (a `createRagTool`) carries an
 * executable schema — zod, a standard-schema, or an AI SDK `jsonSchema()` wrapper — and announcing that
 * object as it is failed the SDK's own `tools/list` validation, so such a tool could be called in
 * process and never listed over the wire (measured). A plain JSON Schema is announced unchanged.
 */
async function announcedSchema(schema: any): Promise<any> {
  if (!schema || typeof schema !== 'object') return { type: 'object', properties: {}, additionalProperties: true };
  if ('jsonSchema' in schema) return await schema.jsonSchema;
  if (typeof schema.safeParse === 'function' || schema['~standard']) return await asSchema(schema).jsonSchema;
  return schema;
}

/** Produces an MCP server surface from a tool set (listTools + callTool). */
export function createMcpServer(opts: McpServerOptions): McpServer {
  refuseUnknownNames('createMcpServer', opts, CREATE_MCP_SERVER_NAMES, REMOVED_MCP_SERVER_NAMES);
  if (typeof opts.rateLimit === 'object') refuseUnknownNames('createMcpServer: rateLimit', opts.rateLimit, RATE_LIMIT_NAMES);
  // A tool's `maxRetries` is refused where the server is built, like every other door that defines tools (X6, AC9): a
  // server that came up with `Infinity` refused every call to that tool instead. A tool set built per caller (a
  // function) is checked by durableTool when the call is made, as before.
  if (opts.tools && typeof opts.tools === 'object') {
    for (const [name, t] of Object.entries(opts.tools)) refuseBadMaxRetries('createMcpServer', t as { maxRetries?: unknown }, name);
  }
  // Said once per server, not per call: a warning printed on every request is a warning nobody reads.
  let warnedAboutIdentity = false;
  const warnMissingIdentity = (toolName: string) => {
    if (warnedAboutIdentity) return;
    warnedAboutIdentity = true;
    console.warn(
      `@gnldev/mcp: this server dedupes by a key the CLIENT chooses (tool '${toolName}'), and resolves no ` +
        `caller identity.\n` +
        `  Two callers who send the same idempotencyKey share one journal record, so the second one is ` +
        `served the first one's RESULT without running the tool, and a caller who claims a key first ` +
        `suppresses the work later sent under it.\n` +
        `  Nothing records whose call it was either, so listRuns() and purgeResource() cannot find it.\n` +
        `  Pass \`identify\` to createMcpServer to resolve the caller from what the transport ` +
        `authenticated. On a stdio transport, where the client spawned this process, the current ` +
        `behaviour is the correct one and this warning can be ignored.`,
    );
  };

  let warnedAboutWorkKey = false;
  const warnMissingWorkKey = (toolName: string) => {
    if (warnedAboutWorkKey) return;
    warnedAboutWorkKey = true;
    console.warn(
      `@gnldev/mcp: a call to '${toolName}' named no unit of work, so it was NOT deduped — it ran, and ` +
        `nothing was journaled for it.\n` +
        `  The caller sent no \`_meta.idempotencyKey\`, which is normal for third-party MCP clients; ` +
        `@gnldev/mcp's own client sends one. A retry of this call runs the side effect again.\n` +
        `  Pass \`workKey\` to createMcpServer to say what identifies work here — for example ` +
        `\`argsHash\` over the tool name and arguments, or an id the caller already includes. This is ` +
        `left to you on purpose: collapsing identical arguments would also collapse a legitimate second ` +
        `purchase of the same amount.`,
    );
  };

  let warnedAboutAllowTool = false;
  const warnMissingAllowTool = () => {
    if (warnedAboutAllowTool) return;
    warnedAboutAllowTool = true;
    console.warn(
      '@gnldev/mcp: every exposed tool is reachable by every caller — no `allowTool` is configured.\n' +
        '  Knowing WHO is calling does not say WHAT they may call: a reporting integration that only needs ' +
        'to read can also invoke a delete, and it is handed the name and argument schema of every tool ' +
        'either way.\n' +
        '  Pass `allowTool` to createMcpServer. @gnldev/auth-ee\'s `fga.check(principal, { type: \'tool\', ' +
        "id: name }, 'run')` answers exactly this question and is synchronous.",
    );
  };

  // ONE checkpoint. The caller, the sealed context, the tool set and the permission answer are produced
  // here and nowhere else, because `tools/list` and `tools/call` must agree about them: a tool the list
  // shows and the call refuses (or worse, the reverse) is the shape this package has already been wrong
  // in twice. Both doors below call this and nothing else.
  type Prepared = { caller: McpCallerContext; principal: Principal | undefined; runsAs: Caller; tools: Record<string, McpServerToolDef>; context: RequestContext };
  // Who is calling, and the open-surface checks for a message with no identity: @gnldev/auth's
  // `doorGate`, the one preamble every door runs. The checks read the headers of the HTTP request the
  // message arrived in; over stdio, or called in process, `requestOf` carries none, so they pass.
  const admit = doorGate({ door: 'createMcpServer', identify: opts.identify, allowOpenAccess: opts.allowOpenAccess, processBoundary: true, allowedHosts: opts.allowedHosts, allowCrossSite: opts.allowCrossSite, protectionsBanner: opts.protectionsBanner, uncheckedWhen: 'a message with no HTTP request (stdio, in process) — there the process boundary is the trust boundary' });
  async function prepare(caller: McpCallerContext | undefined, named: string | undefined): Promise<Prepared | { refused: string }> {
    const c = caller ?? {};
    let who;
    try {
      // `http`: the message arrived in an HTTP request (or carries what an HTTP transport validated). Only
      // such a message is held to the K-8 rule; over stdio or in process no identity is needed.
      who = await admit(requestOf(c), { named, http: c.request !== undefined || c.authInfo !== undefined });
    } catch (err) {
      if (err instanceof OpenAccessNotChosenError) throw err;
      throw hookFailure('identify', err);
    }
    if ('refused' in who) {
      const { code, host, error } = who.refused.body;
      // An open-surface refusal is a protocol-level refusal, THROWN — a JSON-RPC error the client shows,
      // rather than a tool result the model reads or an empty list that would hide every tool from a
      // developer with no reason given. Its code is in the implementation-defined SERVER range: the SDK
      // answers -32603 (InternalError) for an error with no numeric code, which read as a crash. -32000
      // is what the SDK's own transport answers its DNS-rebinding refusal with; the gnl code is in `data`.
      if (code !== undefined) throw Object.assign(new Error(`${code}: ${error}`), { code: MCP_REFUSED, data: { code, ...(host !== undefined ? { host } : {}) } });
      return { refused: error };
    }
    const { principal } = who;
    const runsAs: Caller = who.caller;
    // Sealed BEFORE the user's function sees it: the reserved keys are stripped from whatever was
    // supplied and rewritten from the caller, so the tool set cannot be built from a subject the caller
    // named. Same function @gnldev/durable seals agent contexts with.
    const context = sealRequestContext({}, sealFieldsOf(runsAs, runsAs.kind === 'unknown' ? undefined : runsAs.orgId));
    let tools: Record<string, McpServerToolDef>;
    if (typeof opts.tools === 'function') {
      // Wrapped like the other hooks: this IS a hook — the deployment's own function, and the one most
      // likely to reach a database, since a per-caller tool set is usually built from one.
      try {
        tools = await opts.tools(context);
      } catch (err) {
        throw hookFailure('tools', err);
      }
    } else {
      tools = opts.tools;
    }
    return { caller: c, principal, runsAs, tools, context };
  }

  /**
   * What a tool is told about its caller, on the paths that do not go through `durableTool` (which
   * hands it the run's identity itself). These called `t.execute(args)` bare, so a tool that serves end
   * users had nobody to narrow to: `createRagTool` answered one user with another's documents.
   */
  function callerOptions(runsAs: Caller): { toolCallId: string; gnl: GnlToolContext } {
    return { toolCallId: 'mcp', gnl: toolContextFor(runIdentity(runsAs, 'mcp')) };
  }

  /** The permission answer, for one tool, asked the same way by both doors. */
  async function permitted(name: string, p: Prepared): Promise<boolean> {
    // A server that resolves identity does not serve a caller it could not attribute — on either door,
    // whether or not the call names a unit of work. Before, a call with no work key ran the tool for
    // an unknown caller: measured with an unknown token, `{"charged":9,"for":null}`. That is Claude
    // Desktop's default path, since it sends no `_meta`. The tool is hidden from listing too, so a
    // model never tries a tool it cannot call. A user and staff are attributable; `unknown` is not.
    // (Unless the server chose open access, `allowOpenAccess: true`: serving a caller with no identity is then the point.)
    if (opts.identify && refusesSignedOut(admit.access, p.principal)) return false;
    if (!opts.allowTool) {
      warnMissingAllowTool();
      return true;
    }
    try {
      return (await opts.allowTool({ name, caller: p.caller, principal: p.principal, runsAs: p.runsAs })) === true;
    } catch (err) {
      throw hookFailure('allowTool', err);
    }
  }

  // Fixed-window counter, per subject, in THIS process — see `rateLimit`'s note for why that limit is
  // stated rather than papered over. Keyed by the resolved subject when there is one; a server with no
  // `identify` has one bucket for everybody, which is the honest reading of "we cannot tell callers
  // apart".
  // The window table is its own module so that `size()` can be asserted — the half of the sweep that
  // no behaviour distinguishes. See rate-window.ts for the two measurement attempts that failed first.
  // Built lazily and only for the object form: a `rateLimit` function keeps its own count.
  let windows: RateWindow | undefined;
  async function withinRate(info: McpToolRequestInfo): Promise<boolean> {
    const rl = opts.rateLimit;
    if (!rl) return true;
    if (typeof rl === 'function') {
      try {
        return (await rl(info)) === true;
      } catch (err) {
        throw hookFailure('rateLimit', err);
      }
    }
    windows ??= createRateWindow(rl);
    // The caller, not the connection: a rate limit without one punishes whichever caller happens to
    // arrive after a noisy neighbour. A user is its own bucket (an application's users each theirs);
    // staff is its kind-qualified name. A server with no `identify` has one bucket for everybody, which
    // is the honest reading of "we cannot tell callers apart".
    //
    // AND ITS ORGANIZATION (0.7.0 release panel D-9): a caller id is unique within an organization, not
    // across them — keyed by the id alone, globex's `u1` exhausted acme's `u1`. The pair is JSON-encoded
    // so no id can spell another bucket's key.
    const r = info.runsAs;
    const org = r.kind === 'unknown' ? info.principal?.orgId : r.orgId;
    const who = r.kind === 'user' ? `user:${r.id}` : (actorIdOf(info.principal) ?? (r.kind === 'staff' ? 'staff' : '__anonymous'));
    return windows.bump(JSON.stringify([org ?? null, who]));
  }

  /** A tool's description as MCP announces it: a string, or the AI SDK's function of the context. */
  function describe(t: McpServerToolDef, context: RequestContext): string | undefined {
    if (typeof t.description !== 'function') return t.description;
    try {
      return t.description({ context });
    } catch (err) {
      throw hookFailure('description', err);
    }
  }

  const server: McpServer = {
    async listTools(req) {
      const p = await prepare(req?.caller, req?.resourceId);
      // A refused caller (an application that named nobody) sees nothing — the same as an unknown one.
      if ('refused' in p) return { tools: [] };
      const out: McpToolDef[] = [];
      for (const [name, t] of Object.entries(p.tools)) {
        if (typeof t.execute !== 'function' || !(await permitted(name, p))) continue;
        out.push({ name, description: describe(t, p.context), inputSchema: await announcedSchema(t.inputSchema) });
      }
      return { tools: out };
    },
    async callTool(req) {
      const p = await prepare(req.caller, req.resourceId);
      // Answered BEFORE the tool is looked up, so the refusal says nothing about which tools exist.
      if ('refused' in p) return toolError(p.refused);
      const { runsAs } = p;
      const t = p.tools[req.name];

      // MISSING AND FORBIDDEN ARE THE SAME ANSWER, and that is the whole point of filtering the list.
      //
      // These were two different answers, and the difference was an oracle. A caller whose `tools/list`
      // came back EMPTY could still enumerate the entire namespace by trying names and reading the
      // replies: an existing tool it had no permission for answered `{isError, "Not permitted:
      // 'delete_account'"}` while an invented name THREW `no such tool`. Two axes gave it away — the
      // text, and structured-error versus exception. Measured on a server with `allowTool: () => false`:
      // the list said nothing existed and the call door named `delete_account` and `rotate_secrets`
      // exactly. Filtering the list is a claim that a caller does not see these tools; a call door that
      // confirms them makes that claim false.
      //
      // The 404-for-403 trade is deliberate: an operator debugging "why can't my client call this" gets
      // a misleading message. The place to answer that is `allowTool` itself — it is the deployment's own
      // function and it already knows the reason, so logging belongs there rather than in a reply sent to
      // the caller being refused.
      //
      // Permission is asked BEFORE argument validation for the same reason: a refused caller must not be
      // able to map a tool's schema by reading which field the server complained about.
      const execute = t?.execute;
      const reachable = t !== undefined && typeof execute === 'function' && (await permitted(req.name, p));
      if (!reachable || !execute) throw new Error(`MCP server: no such tool: ${req.name}`);
      if (!(await withinRate({ name: req.name, caller: p.caller, principal: p.principal, runsAs }))) {
        return toolError(`Rate limit exceeded for '${req.name}'`);
      }
      // Validate arguments against inputSchema BEFORE execute (if the schema is executable).
      // Invalid arg → MCP's structured tool error ({ isError, content }) — the serveMcp bridge
      // doesn't touch results that already carry content, so this error passes through the protocol as-is.
      const checked = await checkToolArgs(t.inputSchema, req.arguments ?? {});
      if (!checked.ok) return toolError(`Invalid argument (tool: ${req.name}) — ${checked.message}`);

      if (!opts.journal) return execute(checked.value, callerOptions(runsAs));

      // The client's key is a LABEL for the work, unique only within one caller — never the id itself.
      // A deployment may name the work some other way; see the `workKey` option for why that is its
      // decision rather than a default here.
      let workKey: string | undefined;
      try {
        workKey = opts.workKey ? opts.workKey(req) : req.idempotencyKey;
      } catch (err) {
        throw hookFailure('workKey', err);
      }

      // ── the caller resolved server-side → derive the id, and record whose it is ──────────────────
      // (A caller `identify` named nobody for, at a server that chose open access, is served like a caller of
      // a server with no `identify`: the branch below.)
      if (opts.identify && !opensToSignedOut(admit.access, p.principal)) {
        // NO WORK NAMED, so there is nothing to dedupe against and nothing to journal — this call runs
        // exactly as it did before. Refusing instead was the first version of this branch, and it broke
        // every third-party client: measured over a real SDK Client, three ordinary `tools/call`
        // requests with no `_meta` were all rejected and the tool never ran. A server that refuses the
        // clients it exists to serve is not a safer server.
        if (workKey === undefined) {
          warnMissingWorkKey(req.name);
          return execute(checked.value, callerOptions(runsAs));
        }
        const scopeKind = opts.workScope ?? 'resource';
        const orgId = runsAs.kind === 'unknown' ? undefined : runsAs.orgId;
        let resolved;
        try {
          resolved = resolveWorkIdentity(`mcp:${req.name}`, {
            workKey,
            scopeKind,
            ...(runsAs.kind === 'user' ? { resourceId: runsAs.id } : {}),
            ...(orgId ? { orgId } : {}),
            // A resolver was configured, so an unattributable call is a refusal. Falling back to the
            // client's key here would reinstate the hole for exactly the calls that could not be
            // attributed — the ones an attacker controls.
            anonymous: 'refuse',
            surface: `mcp tools/call '${req.name}'`,
          });
        } catch (err) {
          return toolError(
            `Refusing to run '${req.name}': ${err instanceof Error ? err.message : String(err)}`,
          );
        }
        const runId = resolved.runId!;
        // WHICH ORGANIZATION'S JOURNAL. The derived id names the work within a subject, and two
        // organizations can each have a user `u1` with an invoice `inv-7`. Measured with one shared
        // journal: globex's charge of 1 returned acme's `{charged: 900}` and never ran. @gnldev/server
        // scopes each organization's journal with `withOrg`; this door does the same, so the record
        // also lands where that organization's own readers (listRuns, purgeResource) look for it.
        const journal = orgId ? withOrg(opts.journal, orgId) : opts.journal;
        // WHOSE RUN THIS IS — the same entry as every run kind (@gnldev/durable admitRun): the owner is
        // recorded at birth, a derived run someone else owns is refused, and a re-entry acts for the
        // recorded owner. `actor` is who acted, kind-qualified for staff and applications.
        const actor = actorIdOf(p.principal);
        const { acting } = await admitRun(journal, runId, runsAs, {
          ...(actor ? { actor } : {}),
          ...(resolved.work ? { workKey: resolved.work.workKey, workScope: resolved.work.workScope } : {}),
        });
        // The same key with other arguments is the K-7b warning, naming the key the caller sent (not the derived id), in place of the general divergence line.
        const dt = durableTool({ ...t, execute }, { journal, runId, identity: runIdentity(acting, runId), onArgsDivergence: () => warnSameIdDifferentContent(journal, mcpCallKind, runId, workKey) }, req.name);
        try {
          return await asOpenRun(journal, runId, async () => dt.execute(checked.value, { toolCallId: 'mcp' }));
        } catch (err) {
          const blocked = blockedToolError(err, req.name);
          if (blocked) return blocked;
          throw err;
        }
      }

      // ── no resolver: the previous behaviour, kept working and no longer silent ──────────────────
      if (workKey !== undefined) {
        warnMissingIdentity(req.name);
        // THE RUN IS BORN `running` here as on the identified path (admitRun with a birth): a call whose outcome is
        // unknown leaves its run open, so pendingWork lists it and a person can answer it (asOpenRun). Without the
        // admission the tool's claim births the row, which reads completed — refused on every retry, listed nowhere.
        // A plain call has no owner by design: the run is recorded for whoever this door serves (unknown).
        const { acting } = await admitRun(opts.journal, workKey, runsAs, {});
        const dt = durableTool({ ...t, execute }, { journal: opts.journal, runId: workKey, identity: runIdentity(acting, workKey), onArgsDivergence: () => warnSameIdDifferentContent(opts.journal!, mcpCallKind, workKey, workKey) }, req.name);
        try {
          return await asOpenRun(opts.journal, workKey, async () => dt.execute(checked.value, { toolCallId: 'mcp' }));
        } catch (err) {
          const blocked = blockedToolError(err, req.name);
          if (blocked) return blocked;
          throw err;
        }
      }
      return execute(checked.value);
    },
  };
  // Read by `serveMcp`: whether this server may be served over HTTP, and the warning of an open one.
  serverAccess.set(server, admit.access);
  return server;
}

/** What `doorGate` decided for each server, for `serveMcp` (the transport kind is known only there). */
const serverAccess = new WeakMap<object, DoorAccessHandle['access']>();
const warnedOpen = new WeakSet<object>();

/**
 * Is this transport POSITIVELY known to be local — the client spawned this process, or it is in this process —
 * so that the process boundary is the trust boundary? Only the SDK's own stdio and in-memory transports are.
 * Everything else (the streamable-HTTP and SSE transports, a wrapper around one, a hand-written transport over a
 * socket) is not known local, and so is held to the rule: without `identify` or `allowOpenAccess: true`,
 * `serveMcp` refuses it. "Unknown" means "closed".
 *
 * Recognised by `instanceof` the SDK's classes, imported where this is asked, or — for a second copy of the SDK
 * that `instanceof` cannot match — by class name plus the SDK's private fields (`looksLikeSdkLocalTransport`). If
 * the SDK renames or moves them, neither matches, nothing is recognised as local, and a server with no `identify`
 * refuses every transport, including stdio — closed, never open. A wrapper is not recognised either, on purpose.
 */
async function isKnownLocalTransport(transport: unknown): Promise<boolean> {
  try {
    const [{ StdioServerTransport }, { InMemoryTransport }] = await Promise.all([
      import('@modelcontextprotocol/sdk/server/stdio.js') as Promise<any>,
      import('@modelcontextprotocol/sdk/inMemory.js') as Promise<any>,
    ]);
    if ((typeof StdioServerTransport === 'function' && transport instanceof StdioServerTransport)
      || (typeof InMemoryTransport === 'function' && transport instanceof InMemoryTransport)) return true;
  } catch {
    /* the SDK moved or renamed them: fall through to the shape check, which can only say yes to the real thing */
  }
  return looksLikeSdkLocalTransport(transport);
}

/**
 * The same transports from ANOTHER copy of the SDK (the CommonJS build, another version, another path), where
 * `instanceof` cannot match. The SDK's stdio transport is a class named `StdioServerTransport` that holds its two
 * streams in `_stdin` and `_stdout`; its in-memory transport is `InMemoryTransport` and holds its peer in
 * `_otherTransport`. Both must also have the transport methods `start`, `send`, `close`. A hand-written or wrapping
 * transport satisfies this only by copying the SDK's class name AND its private field names — never by accident.
 */
function looksLikeSdkLocalTransport(transport: any): boolean {
  if (!transport || typeof transport !== 'object') return false;
  const name = transport.constructor?.name;
  const hasMethods = ['start', 'send', 'close'].every((m) => typeof transport[m] === 'function');
  if (!hasMethods) return false;
  if (name === 'StdioServerTransport') return '_stdin' in transport && '_stdout' in transport;
  if (name === 'InMemoryTransport') return '_otherTransport' in transport;
  return false;
}

/**
 * A call this door runs has no run around it (no model step, no run outcome), and a run with no recorded outcome reads
 * as completed — so a call whose outcome is unknown (its side-effecting body threw: `[outcome_unknown]`) was refused
 * on every retry while `pendingWork` listed nothing a person could answer (R20, Y8(a); measured). Its run is recorded
 * open (`running`) when the engine asks the outcome question, and completed once the call answers — a retry after
 * "it happened" or after a new attempt that succeeded.
 */
async function asOpenRun<T>(journal: Journal, runId: string, call: () => Promise<T>): Promise<T> {
  // The call's run is admitted `running` on the store; an OutcomeUnknownError leaves it so (open, listed by pendingWork).
  // Once the call answers, the run's "complete" (fenced by its current attempt) records it ended.
  const out: T = await call();
  if ((await readRunOutcome(journal, runId))?.status === 'running') {
    const epoch = await currentAttemptEpoch(journal, runId);
    if (epoch !== undefined && epoch >= 1) await completeRunOnStore(journal, runId, epoch);
  }
  return out;
}

/** The SDK's `extra.requestInfo` (headers, url) as a web Request — what `identify` reads. */
function requestFromInfo(info: { headers?: Record<string, string | string[] | undefined>; url?: URL }): Request {
  const headers = new Headers();
  for (const [k, v] of Object.entries(info.headers ?? {})) {
    if (typeof v === 'string') headers.set(k, v);
    else if (Array.isArray(v)) for (const x of v) headers.append(k, x);
  }
  return new Request(info.url ? String(info.url) : 'http://mcp.invalid/', { method: 'POST', headers });
}

/**
 * Lazily loads the `@modelcontextprotocol/sdk` Server and connects it to a transport; publishes
 * createMcpServer as a real MCP server (optional peer; string-import → build doesn't break without the SDK).
 */
export async function serveMcp(server: McpServer, transport: any, info: { name?: string; version?: string } = {}): Promise<void> {
  refuseUnknownNames('serveMcp', info, SERVE_MCP_INFO_NAMES);
  // The K-8 rule, at the moment the transport is known: only a transport positively known to be local is served with
  // no `identify` and no opt-in; any other is refused here. (A message that still arrives in an HTTP request is
  // held to the rule again, in `createMcpServer`'s admit.)
  const access = serverAccess.get(server);
  if (access && !(await isKnownLocalTransport(transport))) {
    if (access.refusal) {
      throw new OpenAccessNotChosenError(
        `this transport is not one gnl recognises as local (the SDK's stdio and in-memory transports are), so it is held to the rule for a door others can reach. ${access.refusal.message}`,
      );
    }
    if (access.open && !warnedOpen.has(server)) {
      warnedOpen.add(server);
      access.warn();
    }
  }
  const [{ Server }, { ListToolsRequestSchema, CallToolRequestSchema }] = await Promise.all([
    import('@modelcontextprotocol/sdk/server/index.js') as Promise<any>,
    import('@modelcontextprotocol/sdk/types.js') as Promise<any>,
  ]);
  const s = new Server({ name: info.name ?? 'gnl', version: info.version ?? '0.0.0' }, { capabilities: { tools: {} } });
  // setRequestHandler expects a REAL Zod schema (it reads the method literal from the schema) — a plain
  // `{ method: '...' }` object blows up in the SDK with "Schema is missing a method literal".
  // ONE reading of the SDK's handler context, used by both handlers. Built twice, the two doors would
  // eventually disagree about who is calling — and `tools/list` filtering is only as good as the
  // identity it filters by.
  const callerOf = (extra: any): McpCallerContext => ({
    ...(extra?.requestInfo?.headers ? { request: requestFromInfo(extra.requestInfo) } : {}),
    ...(extra?.authInfo
      ? {
          authInfo: {
            ...(typeof extra.authInfo.token === 'string' ? { token: extra.authInfo.token } : {}),
            ...(typeof extra.authInfo.clientId === 'string' ? { clientId: extra.authInfo.clientId } : {}),
            ...(Array.isArray(extra.authInfo.scopes) ? { scopes: extra.authInfo.scopes as string[] } : {}),
          },
        }
      : {}),
    ...(typeof extra?.sessionId === 'string' ? { sessionId: extra.sessionId } : {}),
  });
  // The LIST is filtered per caller too, so this handler needs `extra` exactly as much as the call
  // handler does. It took none, which is why a filtered list was not possible before.
  // The end user an APPLICATION names, from `params._meta` — written by the client's code, not by the
  // model (the model writes `arguments`). Read by the server for an application principal only.
  const namedOf = (req: any): { resourceId?: string } => {
    const r = req?.params?._meta?.resourceId;
    return typeof r === 'string' ? { resourceId: r } : {};
  };
  s.setRequestHandler(ListToolsRequestSchema, async (req: any, extra: any) =>
    server.listTools({ caller: callerOf(extra), ...namedOf(req) }),
  );
  // TWO parameters. The SDK passes `(request, extra)`, and this handler took only the first — so
  // `extra.authInfo` (the access token the transport validated) and `extra.sessionId` were dropped on
  // the floor, and the only thing left to identify a caller with was a string the caller had typed.
  s.setRequestHandler(CallToolRequestSchema, async (req: any, extra: any) => {
    // Defensive check: the SDK schema normally guarantees this, but the bridge must NEVER pass a
    // non-string name to createMcpServer — otherwise the error message would be misleading.
    const name = req?.params?.name;
    if (typeof name !== 'string' || name.length === 0) {
      throw new Error(`MCP bridge: 'params.name' for tools/call must be a non-empty string (received: ${name === '' ? 'empty string' : typeof name})`);
    }
    // MCP spec: params._meta is a free/'loose' meta field — the client (see src/index.ts
    // toolsFromDefs) carries idempotencyKey here. If present, pass it to createMcpServer.callTool →
    // journal-based server-side exactly-once is now also active for real MCP Client calls.
    const idempotencyKey = req.params?._meta?.idempotencyKey;
    // From the transport, not from the body. `_meta` is whatever the caller wrote; `extra.authInfo` is
    // what the transport accepted. Only the second can say who is calling.
    const caller = callerOf(extra);
    const result = await server.callTool({
      name,
      arguments: req.params?.arguments,
      ...(typeof idempotencyKey === 'string' && idempotencyKey ? { idempotencyKey } : {}),
      caller,
      ...namedOf(req),
    });
    // The SDK validates the handler's return against CallToolResultSchema (expects `{ content: [...] }`).
    // createMcpServer's tools can return a raw value (existing contract preserved) — here, ONLY in the
    // bridge, wrap it into MCP content format (if it's already in that format, DON'T TOUCH it).
    if (result && typeof result === 'object' && Array.isArray((result as any).content)) return result;
    return { content: [{ type: 'text', text: typeof result === 'string' ? result : JSON.stringify(result) }] };
  });
  await s.connect(transport);
}
