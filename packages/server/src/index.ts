// @gnldev/server — serves the createGnl registry over HTTP (auto-REST + OpenAPI). Every endpoint
// descends into runDurable → exactly-once/durability inherited for free. (The durable counterpart of the common auto-REST pattern.)
import { listWorkflowStepRows, runRecordKey, runRecordPrefix, readRunInput, readRunTombstone, sweptRunRefusal, isDerivedRunId, RUN_ID_NAMED_BY } from '@gnldev/durable';
import { Hono, type Context } from 'hono';
import { toFetchHandler, type FetchHandler } from './handler.js';
import { verifyA2ARequest } from '@gnldev/a2a';
import { createGnl, agentVisibleToOrg, errorTextOf, withOrg, withOrgStorage, scopeConfigToOrg, assertMemorySplitsByOrganization, withSubjectJournal, withSubjectMemory, threadOwnerOf, type ThreadOwnership, isOrganizationRegistered, checkBudget, getOrgUsage, budgetsEnforceable, toJournal, asReaderJournal, appendAuditLine, endAnswerOf, withRunHandle, type RunEndAnswer, effectsRanIn, requestRefusal, limitValueProblem, REQUEST_ERROR_CODES, assertRootThreadId, orgPrefix, withRootScope, sealRequestContext, sealFieldsOf, fingerprintAgent, recordAgent, approveAgent, blockAgent, isAgentServable, listAgentRegistry, describeProtections, formatProtections, teachingError, resolveWorkIdentity, runOwnerOf, readRunOutcome, WORKFLOW_RUN_STATUSES, decideRunAccess, decideDoorRunAccess, runNotFound, userIdOf, type Caller, type RunDecision, type RunOwner, type RawJournal, type RequestContext, readJsonObject, isRunCursor, pageRunsFromArray, isRunRecorded } from '@gnldev/durable';
import type { CreateGnlConfig, Journal, JournalReader, BudgetLimit, UsageCostCache, RunLimits, ResolvedWorkIdentity, WorkScopeKind, StreamSurface as DurableStreamSurface, StreamSurfaceInput } from '@gnldev/durable';
import { makeGate, normalizeAuth, bindsIdentity, principalOf, isPlatformAdmin, callerKind, subjectIdProblem, actorIdOf, engineCallerOf, answererOf, markRefusal, settleDecision, decisionNotRecorded, type AuthProvider, type ReadWriteAuth, type Principal, type PrincipalKind, type RefusalReason, refuseMisplacedOptions, doorOptionKeys, printProtections } from '@gnldev/auth';
// P0.4 @gnldev/workflow is zero-dependency (see its package.json) — depending on it
// from @gnldev/server is a clean one-way edge (server→workflow), NOT circular: @gnldev/durable's registry.ts
// deliberately stays workflow-agnostic (WorkflowLike is a structural type, no import) to avoid a
// durable→workflow edge; server has no such constraint and needs the real functions at runtime.
import { listWorkflowRuns, getWorkflowRunStatus, cancelWorkflowRun } from '@gnldev/workflow';
import type { WorkflowRunStatus } from '@gnldev/workflow';
import { buildOpenApi } from './openapi.js';
import { EDGE_ERROR_CODES } from './edge-errors.js';
import { refuseRunLimitNames, refuseBudgetLimitNames } from '@gnldev/durable';
import { refuseUnknownNames, optionNames } from '@gnldev/options';
import { pipeAgentStream, sseResponse } from './sse.js';
import { drainProcess, type DrainOptions } from '@gnldev/durable';

/**
 * The request body as a JSON object (@gnldev/durable `readJsonObject`), or the 400 that says it is not
 * one. A body that was not JSON used to be read as `{}` and fail on a field it seemed to lack.
 */
async function jsonBody(c: Context): Promise<{ ok: true; value: Record<string, unknown> } | { ok: false; response: Response }> {
  const read = readJsonObject(await c.req.text());
  return read.ok ? read : { ok: false, response: c.json({ error: read.error, code: read.code }, 400) };
}

/**
 * Verifies the `x-gnl-signature`/`x-gnl-timestamp` pair with @gnldev/a2a's own definition
 * (`verifyA2ARequest`), over the method and the route this request reached — decoded, as the client
 * signed it. Missing → 401 a2a_signature_missing; outside ±300s → a2a_timestamp_invalid; no match
 * (including a signature made for another route) → a2a_signature_invalid.
 */
function verifyA2ASignature(c: Context, rawBody: string, secret: string): Response | undefined {
  let path: string;
  try { path = decodeURIComponent(c.req.path); } catch { path = c.req.path; }
  const verdict = verifyA2ARequest(secret, { method: c.req.method, path, body: rawBody, timestamp: c.req.header('x-gnl-timestamp'), signature: c.req.header('x-gnl-signature') });
  if (verdict === 'missing') return c.json({ error: 'A2A signature headers missing (x-gnl-signature/x-gnl-timestamp)', code: EDGE_ERROR_CODES.a2aSignatureMissing }, 401);
  if (verdict === 'stale') return c.json({ error: 'A2A timestamp outside window (±300s) — suspected replay', code: EDGE_ERROR_CODES.a2aTimestampInvalid }, 401);
  if (verdict === 'invalid') return c.json({ error: 'A2A signature invalid', code: EDGE_ERROR_CODES.a2aSignatureInvalid }, 401);
  return undefined;
}

/**
 * `Idempotency-Key` names the WORK — it is a `workKey` alias, and no longer a `runId` one.
 *
 * IT CHANGED AXIS, DELIBERATELY (package #5 of docs/RUNID-WORKKEY-HEYET-KARARI.md §8). FAZ-1 wired
 * this header to `body.runId`, which was the closest thing that existed at the time and the wrong
 * half of the pair: the IETF draft's key names the OPERATION a client is trying to perform, and a
 * client that retries sends the same key because it is the same job. That is a `workKey`'s
 * definition, word for word. A raw runId is an address the engine issued; nobody's gateway knows one.
 *
 * The consequence is visible and meant to be: the header now produces a derived `run1_` id, and in a
 * `'resource'` scope with nobody named it is REFUSED (§6) rather than run for nobody. That is louder
 * than what it replaced, and the loud direction is the cheap one — the quiet direction delivers one
 * caller's work to another caller's door.
 *
 * The precedence below is @gnldev/chat-adapter's, adopted rather than re-argued: whatever the BODY
 * said wins, the header only speaks when the body said nothing. A gateway, a proxy or a client
 * library commonly stamps this header on its own, while the body is a decision the calling
 * APPLICATION made — so header-first would let an intermediary silently change what a request means.
 *
 * Mutates the freshly parsed body rather than threading a new variable through ~60 lines of gates.
 * The object is per-request and local (readJsonObject), and the A2A signature — computed over the RAW
 * bytes — has already been verified by the time this runs, so nothing downstream is deciding anything
 * on the strength of the body being untouched.
 */
function adoptIdempotencyKey(c: Context, body: { runId?: string; workKey?: string }): void {
  if (body.runId || body.workKey) return;
  const header = c.req.header('Idempotency-Key');
  if (header) body.workKey = header;
}

/**
 * The id this call will run under, worked out BEFORE the door is called.
 *
 * Three things here need the id and none of them can wait for the run to start: the ownership gate
 * reads `<runId>:input`, the cancel registry is keyed by it, and `X-Gnl-Run-Id` has to name the run
 * that answered. So the route resolves the identity itself — with @gnldev/durable's OWN gate
 * function, not a local copy of it (see resolveWorkIdentity's note) — and then hands the door the
 * `workKey`, never the id it just computed. The door resolves the same tuple and gets the same
 * answer; passing the id instead would silently drop the declaration, and the declaration is the
 * only readable answer to "which run was the invoice job?".
 *
 * The scope comes from the AGENT (`gnl.agent(name).workScope`), never from the request body: which
 * address a name is unique within is a property of the work, and the dangerous half of that enum
 * ('org' — see AgentConfig.workScope) must not be reachable from a request. The workflow door is the
 * documented exception and states its own reason.
 */
function identityOrError(
  resolve: () => ResolvedWorkIdentity,
): ResolvedWorkIdentity | { error: string } {
  try {
    return resolve();
  } catch (e) {
    // The gate's refusals are teaching sentences (both-identities, missing address) — 400 with the
    // engine's own words, because re-wording them here is how two surfaces end up explaining the
    // same rule differently.
    return { error: errorTextOf(e) };
  }
}

/** Both halves absent — the one refusal the gate would phrase as an engine call, said as a route. */
const NO_IDENTITY = 'runId or workKey required (see docs: one names an id, the other names the work)';

/**
 * Is there WORK under this run already? — the one question behind two answers: the
 * `X-Gnl-Idempotency-Status` header (`replay` vs `new`) and the budget gate's exemption (a
 * continuation of existing work is not new spend).
 *
 * Asked of the run's owner, read the one way (`runOwnerOf`), and NOT of "does `<runId>:input`
 * exist". Every run birth writes its owner record first (ADR-0002), so a run that was born and failed
 * before it froze its input has a record and nothing else — and the engine runs its retry as a FIRST
 * run (`frozenInput` is undefined, `__gnlPriorRun` is false). Reading the bare record here made the
 * generate door answer `replay` where the stream door answered `new` for the same state, and let the
 * retry of an empty birth past the budget gate as a "resume" (measured,
 * test/prior-work-is-not-an-owner-record.test.ts).
 *
 *   - a record holding a frozen input (prompt/messages): prior work — the engine's own test;
 *   - a workflow record: prior work once its run has a workflow status on the store (suspended,
 *     completed, canceled, forked), or a step left a trace;
 *   - rows present with no record (legacy, or a record lost): prior work — something ran;
 *   - an owner record alone, a missing run, an unreadable one: no.
 *
 * The RAW journal: this is a decision, and a subject view hides rows.
 */
async function priorWork(journal: RawJournal, runId: string, known?: RunOwner): Promise<boolean> {
  const o = known ?? (await runOwnerOf(journal, runId));
  if (o.state !== 'owned') return false;
  if (!o.recorded) return true;
  const rec = o.record ?? {};
  if (rec.prompt !== undefined || rec.messages !== undefined) return true;
  if (o.kind !== 'workflow') return false;
  try {
    // The run's workflow status on the store (B8): whichever it is, the run has started or was forked.
    if ((await getWorkflowRunStatus(journal, runId)) !== undefined) return true;
    // A step that left an output with no status after it (a run that died mid-flight before its first suspend): its
    // recorded step rows on the store.
    return (await listWorkflowStepRows(journal, runId)).length > 0;
  } catch {
    return false; // a reader that cannot answer is not evidence of prior work: the gate stays on
  }
}

/**
 * The header pair every run/stream response carries (§8's header contract).
 *
 * `X-Gnl-Run-Id` is a CORRELATION handle — the opaque id of the run this call landed on, for logs,
 * traces and Studio. It is NOT the retry key: to retry, send the same `workKey` again. That
 * distinction is the whole point of the split, and it only becomes visible once the id is derived —
 * a caller who names work has no other way to learn which run answered.
 *
 * `X-Gnl-Work-Key` is deliberately NOT echoed: headers are a log surface in practice (proxies, CDNs,
 * HAR files), and free text does not go there by default.
 */
function stampRunHeaders(res: Response, runId: string, prior?: boolean): Response {
  res.headers.set('X-Gnl-Run-Id', runId);
  if (prior !== undefined) res.headers.set('X-Gnl-Idempotency-Status', prior ? 'replay' : 'new');
  return res;
}

/**
 * D4-FGA (EE-2): structural mirror of @gnldev/auth-ee's `FgaResource`/`FgaAction` — @gnldev/server does NOT
 * depend on the paid @gnldev/auth-ee package, so these are typed here rather than imported (see
 * `RestApiOptions.resourceAuth` below).
 */
export interface ResourceAuthResource {
  type: 'agent' | 'workflow' | 'tool' | 'run';
  id: string;
}
/**
 * The verbs @gnldev/server ACTUALLY dispatches, and the ones it does not.
 *
 * DISPATCHED: `'run'` (agent run/stream/resume, workflow run) and `'cancel'` (run/workflow cancel).
 *
 * NOT DISPATCHED: `'read'`. It is kept in the union because the union is open (`string & {}`) and a
 * host may dispatch its own verbs — but nothing in this package ever calls the gate with it, so a
 * host that writes an `action === 'read'` branch gets a rule that never runs. That was measured as a
 * real hazard rather than a cosmetic one: a signature that names a verb reads as a promise that the
 * verb is checked, and the read paths are exactly where subject binding was missing. Read
 * authorisation is decided by the caller's KIND (@gnldev/auth `callerKind`), not here.
 *
 * `'resume'` IS dispatched — but as `'run'`: resuming executes the agent and carries `approvals`,
 * so denying `run` while allowing `resume` would be the wrong way round (see the resume endpoint's
 * own note). The member stays for hosts that want to distinguish them in their own dispatch.
 */
export type ResourceAuthAction = 'run' | 'read' | 'cancel' | 'resume' | (string & {});

/** Per-request multi-organization (opt-in): resolve organization from the request → journal is scoped to that organization. */
export interface OrgOptions {
  /** Resolve the organization from the request. If not given, the `x-gnl-org` header is read. */
  /**
   * Takes a web `Request`, not a Hono `Context` — kept in step with @gnldev/studio, and for the same
   * reason: a host binding this handler from Express or Fastify has a Request and no Context.
   */
  resolve?: (req: Request) => string | undefined | Promise<string | undefined>;
  /** true → a request without an organization gets 400. false (default) → a request without an organization runs in the shared scope. */
  required?: boolean;
  /**
   * HARDENING (opt-in): reject any request whose resolved organization is NOT explicitly REGISTERED
   * (its store `organizations` row registered by studio's `POST /organizations`; a DELETED org's registration is
   * cleared by its purge → also rejected → its ghost tokens stop working). Default false = the legacy IMPLICIT-org
   * behavior (an org springs into existence on first activity, no registration needed) — byte-for-byte
   * unchanged. Turn ON for strict provisioning: only orgs you deliberately created may run. NOTE: requires
   * a registration PATH in the deployment (studio's org management, or `registerOrganizationOnStore`);
   * with it on and no such path, every org-scoped request is rejected. */
  requireRegistration?: boolean;
  /**
   * Ceiling on how many per-organization registries are held in memory at once (default 512).
   *
   * The cache is keyed by the RESOLVED organization id, and with `requireRegistration` off — the
   * default — that id is whatever `resolve` returned, i.e. the `x-gnl-org` header. Every distinct
   * value built a full `createGnl` registry and kept it forever, so a loop over random header values
   * grew the process until it died. Nothing in the request has to be valid for that: an unregistered
   * org is served, and serving it is what allocates.
   *
   * Least-recently-used entries are evicted past the cap. Eviction is state-preserving, and the parts
   * that could have made it otherwise were measured rather than assumed: an instance is a CACHE over
   * the org-scoped journal (memory comes from `memoryFactory(scoped)`, the frozen model spec lives in
   * the journal), `createGnl` opens no connections and starts no timers, the rebuild re-derives
   * `withOrg(base, id)` without double-scoping the key prefix, and cancellation is unaffected: an agent
   * run's cancel is a record in the journal, and a workflow's `inflight` controllers hang off the API
   * closure keyed `org:<id>:<runId>` — not off the instance — so the key survives a rebuild.
   *
   * The one exception is a `memoryFactory` that IGNORES its argument and returns a process-local store.
   * That is a split rather than a loss: an in-flight run holds the evicted instance by reference, so
   * for a window one organization has two live stores and half a conversation lands in the one nothing
   * will read again. A factory that uses the journal it is handed — which is why it is handed one —
   * has no such window.
   *
   * Raise it if you legitimately serve more than 512 organizations from one process and want them all
   * warm. A non-integer or a value below 1 is REJECTED at construction, `Infinity` included: the growth
   * this bounds is reachable by anyone who can send a header, so opting out of the bound is not a
   * setting, and a negative one used to spin the eviction loop forever.
   */
  maxInstances?: number;
}

export interface RestApiOptions {
  /** OpenAPI title. */
  title?: string;
  /**
   * Who may call the API. Accepts an AuthProvider (@gnldev/auth or the paid @gnldev/auth-ee) or a
   * backward-compatible {read,write} predicate pair. GET → read, POST → write. Without it the API refuses
   * to be built (`OpenAccessNotChosenError`) unless `allowOpenAccess: true`, in every environment.
   */
  auth?: AuthProvider | ReadWriteAuth;
  /**
   * The ONE named choice to serve callers with no identity. Without `auth`, `createRestApi` refuses to be
   * built (`OpenAccessNotChosenError`) unless this is the literal `true` — in every environment; `NODE_ENV`
   * plays no part. With it the API is built and prints one startup warning. Beside an `auth` that binds
   * identities it also serves a request that carries none (otherwise that request is answered 401),
   * under the host rule and the cross-site check.
   */
  allowOpenAccess?: boolean;
  /**
   * Host names this surface also answers, besides `localhost`, `*.localhost` and any IP address, for a
   * request that carries no identity: with no auth provider, with a `{ read, write }` pair, or with a
   * provider that names identities when this request resolved to no caller and the provider allowed it
   * anyway. Other names are refused 403 `host_not_allowed` — a DNS-rebinding page's shape. A request the
   * provider resolves to a caller is answered under any name. Leading dot = the domain and every name
   * under it (`'.ngrok-free.app'`); `true` = every name. `GNL_ALLOWED_HOSTS` (comma-separated, or `*`)
   * adds to it. See @gnldev/auth `GateOptions.allowedHosts`.
   */
  allowedHosts?: readonly string[] | true;
  /**
   * `true` when pages on other sites are meant to make state-changing requests to this REST API with no
   * credential the auth provider resolves — a public widget embedded on a customer's website. Lifts the
   * cross-site check (403 `cross_site_refused`) only; the host rule stays. A request that resolves to a
   * caller is never cross-site-checked. Same option, same meaning, as a standalone door's. See @gnldev/auth
   * `GateOptions.allowCrossSite`.
   */
  allowCrossSite?: boolean;
  /**
   * Opt-in multi-organization support: each request descends into that organization's journal (withOrg)
   * → runs, memory, and exactly-once guarantees are isolated per organization. The resolved organization
   * is injected into requestContext as `org` (visible to dynamic agents). The registry is lazily built
   * and cached per organization.
   */
  org?: OrgOptions;
  /**
   * Budget/quota FALLBACK limits (ENFORCED on the write path): an organization's effective limit is
   * the store's budget settings (the organization's own, else the platform default; managed from Studio) > `perOrg[id]` > `default`.
   * A new run/stream/workflow request from an organization that is over budget gets 402 (resume remains
   * free — suspended work can finish). Even without this option, budgets written to the journal are
   * enforced (no limit → cost-free early exit).
   */
  budgets?: { default?: BudgetLimit; perOrg?: Record<string, BudgetLimit> };
  /**
   * SERVER-SIDE UPPER BOUND (opt-in) for per-run cost cap + loop detection. The `limits` in the
   * request body (client request) CANNOT EXCEED this cap — the effective limit for each field is computed
   * as `min(server, client)` (see `clampLimits`); if the client doesn't specify a field, the server cap
   * applies, and if neither server nor client specifies it, that field is never enforced. If neither is
   * given (default), behavior is preserved EXACTLY AS IS (unlimited).
   */
  limits?: RunLimits;
  /**
   * (audit: A2A unsigned) — opt-in A2A request verification: if given, the `x-gnl-signature`/
   * `x-gnl-timestamp` header pair produced by `@gnldev/a2a`'s `createA2ATool({ secret })` becomes REQUIRED on
   * `/agents/:name/run` POSTs (see verifyA2ASignature) — missing/wrong signature or a timestamp outside
   * ±300s → 401. If not given, behavior is preserved EXACTLY AS IS (unsigned requests are accepted as
   * before). Works TOGETHER WITH the existing auth gate (opts.auth) — the two are independent layers,
   * both must pass.
   */
  a2aSecret?: string;
  /**
   * D4-FGA (EE-2) opt-in hook: fine-grained (resource-scoped) authorization, consulted AFTER the existing
   * coarse gate (opts.auth) already allowed the request — on agents run/stream, workflows run, and the
   * two cancel endpoints (`/runs/:id/cancel`, `/workflows/runs/:id/cancel`). A denial → 403
   * `{error, code: 'resource_denied'}`, distinct from the coarse gate's 403 (which carries no `code`).
   * Structurally typed (`ResourceAuthResource`/`ResourceAuthAction` above) — @gnldev/server does NOT import
   * @gnldev/auth-ee; an EE user wires this to `createEnterpriseAuth(...).checkResource` (see @gnldev/auth-ee's
   * `createFga`/`EnterpriseAuthProvider.checkResource`), e.g.:
   *   resourceAuth: (p, r, a) => enterpriseAuth.checkResource!(p, r, a).then((res) => res.allowed)
   * If NOT given, behavior is preserved EXACTLY AS IS (no resource-level gate — existing coarse auth only).
   */
  resourceAuth?: (principal: Principal | null, resource: ResourceAuthResource, action: ResourceAuthAction) => Promise<boolean> | boolean;
  /**
   * Agent approval registry (opt-in governance gate, default false — BACKWARD COMPAT: existing
   * deployments are byte-for-byte unchanged). When true, run/resume/stream ALSO require the target
   * agent to be `approved` in the journal-backed registry (@gnldev/durable's `isAgentServable`) — a
   * pending/changed/blocked agent gets 403 `{error, code: 'agent_not_approved'}`. Every `config.agents`
   * entry is recorded (idempotent, fingerprinted) once at construction so a platform-admin can review
   * it via `GET /agents/registry` and approve/block it (see the `/agents/registry*` endpoints below) —
   * those endpoints are ALWAYS available (regardless of this flag) so approval can be set up ahead of
   * turning the gate on.
   */
  requireAgentApproval?: boolean;
  /**
   * The startup protection matrix (default ON), printed to standard error by @gnldev/auth
   * `printProtections` — the one place every door's block goes. Set false when something ELSE is
   * already printing one for this config.
   *
   * That is not hypothetical: `gnl dev` mounts this host and prints its own matrix, with the rows only
   * the dev process can fill in (how identity is resolved there). Two blocks describing the same
   * config is how a reader learns to skip both. This flag exists so there is exactly one.
   *
   * It is an opt-OUT rather than an opt-in on purpose: the matrix is most needed by the deployment
   * that has not thought about any of these rows.
   */
  protectionsBanner?: boolean;
  /**
   * Other wire formats for the SAME agent stream door — `chatSurface()` from @gnldev/chat-adapter
   * (useChat) and `aguiSurface()` from @gnldev/agui (AG-UI/CopilotKit).
   *
   * A surface translates bytes and nothing else. Who the caller is, which organization it is in,
   * whose run this is, and every gate a run crosses (auth, org scope, agent visibility, approval,
   * resource auth, thread and run ownership, budget, cancel registry) are decided HERE, by the same
   * code `/agents/:name/stream` runs. A surface mounted standalone had none of those and a second
   * identity resolver to re-derive what `auth` already knew; mounted here it has no identity input at
   * all, so there is nothing to forget to wire.
   */
  surfaces?: StreamSurface[];
  /**
   * Cross-origin access for browsers calling this API directly — the point of `roleAuth({ endUsers })`.
   * OFF by default: no CORS headers, a cross-origin preflight is not answered (same as before). Name
   * the origins that may call; `'*'` is accepted because credentials here are bearer tokens, not
   * cookies (no `Allow-Credentials` is ever sent). The allowed request headers and the exposed
   * response headers are this API's own (`X-Gnl-Run-Id`, `Idempotency-Key`, `Last-Event-ID`, ...).
   */
  cors?: { origins: string[] | '*'; maxAge?: number };
}

/**
 * A wire format mounted on createRestApi's stream door. See `RestApiOptions.surfaces`. The contract
 * is owned by @gnldev/durable (so a door package can implement it without depending on this one);
 * here it is bound to Hono's `Context`.
 */
export type StreamSurface = DurableStreamSurface<Context>;
export type { StreamSurfaceInput };

/**
 * Merge the server cap with the client request — the STRICTER one (smaller number) wins, the
 * client can NEVER loosen the server cap. If neither side gives a field, that field ends up absent (never
 * enforced) — the existing unlimited behavior is preserved.
 */
/** Longest accepted `resourceId`. Generous for a user id / customer key, short of an accidental blob. */
const MAX_RESOURCE_ID = 200;

/**
 * The caller of a deployment with no principal model — no auth provider, or one that binds no
 * identity (the `{read,write}` pair): whoever got past it is staff, because nothing else exists. Named
 * as a principal so it goes through the same mapping (`engineCallerOf`) as every other caller.
 */
const SINGLE_OPERATOR: Principal = Object.freeze({ kind: 'operator', roles: [] as string[] });

/**
 * The one sentence a client credential gets when it names nobody — written once, sent from both the
 * read gate and the write gate.
 *
 * Two copies of this string used to sit twenty lines apart, and the sentence they held ("resourceId is
 * required for a client credential: name the end user this request acts for") was accurate and taught
 * nothing. Consider who reads it: somebody who swapped an operator token for an application token,
 * watched every request start answering 400, and has no reason to suspect the two credentials are
 * governed by DIFFERENT rules. That asymmetry is the whole answer, and the sentence did not contain it.
 *
 * NOTE carries the measured cost rather than a caution, because the cost is what makes this a refusal
 * instead of a default. It is recorded verbatim in resolveResourceId's own header: with one
 * application credential and no subject, the memory layer either wrote no thread record at all (bearer
 * → `principal.id` undefined → `listThreads` empty for everyone) or wrote ONE owner shared by every
 * end user — and in that state user B read user A's stored note.
 *
 * HELP names the REST exception on purpose. On the adapters, a body-supplied subject is the hole the
 * context seal exists to close; here it is the ONLY channel a client credential has, because a bearer
 * token carries no per-caller identity to derive one from. Someone who has read the adapter rule and
 * meets this error needs to be told why the same field is right in one place and forbidden in the
 * other, or the two rules read as a contradiction.
 */
const CLIENT_SUBJECT_REQUIRED = teachingError({
  error: 'resourceId is required: this request used an application credential and named no end user.',
  note:
    'an application credential acts on behalf of YOUR users — that is what separates it from an\n' +
    'operator credential, which works across the whole organization and names nobody. With no\n' +
    'subject there is nothing to scope threads, recall and ownership to: measured, every end user\n' +
    'shared one memory bucket and read each other\'s stored notes, or got no thread records at all.',
  help:
    'Send the id your own app already has for the logged-in user: `?resourceId=<user>` on reads,\n' +
    '`{ "resourceId": "<user>" }` in the body on writes.\n' +
    'Yes — the body, on THIS surface only. The chat/AG-UI adapters must never take a subject from\n' +
    'the body (a caller would be naming whoever they like); a bearer token has no per-caller\n' +
    'identity to derive one from, so naming it IS the credential\'s job here.',
});

/**
 * WHOSE run this is — the subject the memory layer scopes on (`ThreadRecord.resourceId`, and working
 * memory's `res:<id>` key).
 *
 * Two deployment shapes need two different answers, and the precedence falls out of which one is in
 * use rather than being a policy choice:
 *
 *   • The deployment binds an identity PER CALLER (basic auth, or @gnldev/auth-ee's per-user tokens).
 *     Then `principal.id` IS the subject, and a body field must never override it — otherwise a user
 *     names someone else and reads their memory.
 *   • The deployment holds ONE application credential (the `client` class: a customer's backend
 *     serving many end users). Then there is no per-caller identity — `principal.id` is undefined for
 *     a bearer token — so the subject can only come from the request. The credential is trusted to
 *     speak for its own users, which is the same trust that already lets it run agents at all.
 *
 * Measured before this existed: with a bearer token the server derived `resourceId` from `principal.id`
 * (undefined), the memory layer creates a thread record only when a resourceId is present, and so a
 * customer's backend produced ZERO thread records — `listThreads` had nothing to return for anyone.
 * Under basic auth it produced one shared owner (the application's own username), which put every end
 * user in ONE working-memory bucket: measured, user B read user A's stored note.
 *
 * An INVALID value is a 400, not a silent drop. A caller that sent a resourceId believes its data is
 * scoped; dropping it quietly would hand back exactly the shared-bucket behaviour above while the
 * caller thought it had asked for separation.
 */
function resolveResourceId(
  kind: PrincipalKind | 'unnamed',
  principalId: string | undefined,
  raw: unknown,
): { resourceId?: string } | { error: string } {
  // A USER speaks for itself: its own name wins over anything the body says. Keyed on the kind, not on
  // whether a name is present — a named member of staff filing work for Ayşe files it under Ayşe.
  if (kind === 'subject' && principalId) return { resourceId: principalId };
  // An APPLICATION credential acts FOR an end user — that is what distinguishes it from an operator
  // credential, and it is the only reason it is trusted to assert a subject at all. So it must name
  // one. Silence used to mean "unchecked", which put an application's own users in the position the
  // shared bucket did: nothing separated them, and nothing said so.
  //
  // Deliberately keyed on the CLASS, not on the route. An operator (superAdmin/admin/viewer) works
  // across an organization's data by design and names nobody; the same rule applied to it would be
  // wrong, which is exactly the mistake the first version made by treating "absent" the same way for
  // everyone.
  if (raw === undefined || raw === null) {
    return kind === 'application'
      ? { error: CLIENT_SUBJECT_REQUIRED }
      : {};
  }
  if (typeof raw !== 'string') return { error: 'resourceId must be a string' };
  if (raw.length === 0) return { error: 'resourceId must not be empty' };
  // ONE rule for "can this string be a user's id" — @gnldev/auth `subjectIdProblem`, the same one
  // `engineCallerOf` applies when it maps this name to the engine's caller. Two rules drifted here: this
  // one let C1 control characters and U+2028 through, and the mapping then read the same name as
  // nobody (`unknown`), so the run was born to no one while the caller believed it was scoped.
  // It becomes part of a storage key (`res:<id>`) and is echoed back in listings; everything printable
  // is left alone, because a customer's own user ids are not ours to shape. Staff ids are compared in
  // the same space, kind-qualified (`operator:ops`), so nobody may file work under those prefixes.
  const problem = subjectIdProblem(raw);
  if (problem === 'length') return { error: `resourceId must be at most ${MAX_RESOURCE_ID} characters` };
  if (problem === 'control characters') return { error: 'resourceId must not contain control characters' };
  if (problem === 'reserved prefix') return { error: 'resourceId must not start with a reserved prefix (operator:, application:, role:, token:)' };
  return { resourceId: raw };
}

/**
 * What each of a run's limits does when the server and the request both give one. TOTAL over RunLimits:
 * a limit added to the type does not compile until someone decides here. The hand-written copy this
 * replaces carried the four numbers only, so every other limit the server set (taintedSideEffects,
 * sideEffectDuplicates, strict, loopDetection.onRepeat) was dropped without a word —
 * measured: five server limits in, `{"maxToolCalls":5}` frozen on the run.
 *
 * 'stricter': the smaller of the two applies — a request may tighten it, never loosen it.
 * 'server':   the server's value applies; a request cannot set it (refused, not ignored).
 */
const LIMIT_MERGE = {
  maxCostUsd: 'stricter', maxTokens: 'stricter', maxToolCalls: 'stricter', maxConcurrency: 'stricter', loopDetection: 'stricter',
  sideEffectDuplicates: 'server', taintedSideEffects: 'server', taintScope: 'server',
  taintLifetime: 'server', strict: 'server',
} as const satisfies Record<keyof RunLimits, 'stricter' | 'server'>;
const REQUEST_LIMITS = Object.keys(LIMIT_MERGE).filter((k) => LIMIT_MERGE[k as keyof RunLimits] === 'stricter');

/**
 * Every field a request body may carry, per route — the ONE list. A name outside it is not ignored in
 * silence: the call still runs (this release warns; a later one may refuse) and the log names the field, so a
 * misspelled `strcitInput` is seen instead of quietly turning a protection off. Warned once per route and
 * field, so a client sending the same stray field on every call does not fill the log.
 */
const BODY_FIELDS = {
  run: ['runId', 'workKey', 'prompt', 'messages', 'threadId', 'approvals', 'context', 'limits', 'resourceId', 'strictInput', 'stream'],
  stream: ['runId', 'workKey', 'prompt', 'messages', 'threadId', 'approvals', 'context', 'limits', 'resourceId', 'strictInput', 'stream', 'lastEventId', 'turnKey'],
  resume: ['runId', 'approvals', 'limits', 'resourceId'],
} as const;
const warnedBodyFields = new Set<string>();

/**
 * What a request body asks for, read once: the limits (`requestLimits`), `strictInput` (the same run id with
 * a different input is refused, as the config's `strictInput` does for every call) and `stream`
 * (`{ reasoning }`, see @gnldev/durable `StreamFeed`), plus the warning for a field nobody reads.
 */
function requestBody(route: keyof typeof BODY_FIELDS, body: Record<string, unknown>, server: RunLimits | undefined):
  { value: RunLimits | undefined; strictInput?: boolean; stream?: { reasoning?: boolean } } | { error: string; code?: string } {
  const known: readonly string[] = BODY_FIELDS[route];
  for (const k of Object.keys(body)) {
    const id = `${route}:${k}`;
    if (known.includes(k) || warnedBodyFields.has(id)) continue;
    warnedBodyFields.add(id);
    console.warn(`@gnldev/server: the ${route} body has a field '${k}' that nothing reads, so it was ignored. A misspelled option would be ignored the same way. Fields read here: ${known.join(', ')}.`);
  }
  const limits = requestLimits(server, body.limits);
  if ('error' in limits) return limits;
  if (body.strictInput !== undefined && typeof body.strictInput !== 'boolean') return { error: '`strictInput` must be true or false' };
  if (body.stream !== undefined && (body.stream === null || typeof body.stream !== 'object' || Array.isArray(body.stream))) return { error: '`stream` must be an object like { reasoning: true }' };
  return { value: limits.value, ...(body.strictInput !== undefined ? { strictInput: body.strictInput } : {}), ...(body.stream !== undefined ? { stream: body.stream as { reasoning?: boolean } } : {}) };
}

/** The limits a run gets: the server's, tightened by the request's. A request naming anything else is refused. */
function requestLimits(server: RunLimits | undefined, client: unknown): { value: RunLimits | undefined } | { error: string; code?: string } {
  if (client != null) {
    if (typeof client !== 'object' || Array.isArray(client)) return { error: '`limits` must be an object', code: REQUEST_ERROR_CODES.invalidLimits };
    for (const k of Object.keys(client)) {
      if (!REQUEST_LIMITS.includes(k)) {
        // A key that only `Object.prototype` knows (`JSON.parse` makes an own `__proto__` of that key; `constructor`) is
        // not a limit, and `k in LIMIT_MERGE` is true for it: it would be called "the server's to set" (K2-28).
        if (k in LIMIT_MERGE && !Object.hasOwn(LIMIT_MERGE, k)) {
          return { error: `\`limits.${k}\` is not a limit; a request may tighten ${REQUEST_LIMITS.join(', ')}`, code: REQUEST_ERROR_CODES.invalidLimits };
        }
        return { error: k === 'approvalScope'
          ? '`limits.approvalScope` was removed: an approval no longer reaches a call whose process died or whose side-effecting body threw — such a call is asked about (did its effect happen?). Remove it.'
          : k in LIMIT_MERGE
          ? `\`limits.${k}\` is the server's to set; a request may only tighten ${REQUEST_LIMITS.join(', ')}`
          : `\`limits.${k}\` is not a limit; a request may tighten ${REQUEST_LIMITS.join(', ')}` };
      }
    }
    // A value that is not a limit is refused here, before the merge: `Math.min(5, "9")` is 5 and would hide it, and
    // `Math.min(120, "x")` is NaN, which no check ever trips on (K2-12).
    const problem = limitValueProblem(client);
    if (problem) return { error: problem, code: REQUEST_ERROR_CODES.invalidLimits };
    const loop = (client as RunLimits).loopDetection;
    if (loop != null && (typeof loop !== 'object' || Object.keys(loop).some((k) => k !== 'maxRepeats'))) {
      return { error: '`limits.loopDetection` in a request may only tighten `maxRepeats`' };
    }
  }
  const c = (client ?? undefined) as RunLimits | undefined;
  if (!server && !c) return { value: undefined };
  const stricter = (s?: number, r?: number): number | undefined => (s == null ? r : r == null ? s : Math.min(s, r));
  const out: RunLimits = {};
  for (const k of Object.keys(LIMIT_MERGE) as (keyof RunLimits)[]) {
    if (LIMIT_MERGE[k] === 'server' && server?.[k] !== undefined) (out as Record<string, unknown>)[k] = server[k];
  }
  for (const k of ['maxCostUsd', 'maxTokens', 'maxToolCalls', 'maxConcurrency'] as const) {
    const v = stricter(server?.[k], c?.[k]);
    if (v != null) out[k] = v;
  }
  const maxRepeats = stricter(server?.loopDetection?.maxRepeats, c?.loopDetection?.maxRepeats);
  if (server?.loopDetection || maxRepeats != null) {
    out.loopDetection = { ...server?.loopDetection, ...(maxRepeats != null ? { maxRepeats } : {}) };
  }
  return { value: Object.keys(out).length ? out : undefined };
}

/** Leak-free metadata from agent records (the model object is hidden → only string id / 'custom'). */
export interface AgentMeta {
  name: string;
  model: string;
  system?: string;
  hasTools: boolean;
  maxSteps: number;
  /** Orgs this org-scoped agent belongs to (UI label); undefined for global agents. */
  orgs?: string[];
}

/** Agent metadata FILTERED by the caller's org (an invisible org-scoped agent doesn't appear in the list). */
function listAgentMeta(config: CreateGnlConfig, callerOrgId?: string): AgentMeta[] {
  const sharedTools = config.tools ? Object.keys(config.tools).length : 0;
  return Object.entries(config.agents ?? {})
    .filter(([, a]) => agentVisibleToOrg(a, callerOrgId))
    .map(([name, a]) => ({
      name,
      model: typeof a.model === 'string' ? a.model : 'custom', // dynamic/chain/object → 'custom'
      system: typeof a.system === 'string' ? a.system : undefined, // dynamic system is never leaked
      hasTools: sharedTools + (a.tools && typeof a.tools === 'object' ? Object.keys(a.tools).length : 0) > 0,
      maxSteps: a.maxSteps ?? 12,
      ...(a.orgs?.length ? { orgs: a.orgs } : {}),
    }));
}

/**
 * Produces a Hono router from a createGnl configuration:
 * POST /agents/:name/run       {runId, prompt|messages, threadId?, approvals?}
 * POST /agents/:name/resume    {runId, approvals?}   (input is read from the journal)
 * POST /agents/:name/stream    SSE
 * GET  /agents                 agent metadata
 * POST /workflows/:name/run    {runId?, input, resume?}  (suspend/resume/cancel safe)
 * GET  /workflows              workflow metadata (name + steps)
 * GET  /workflows/runs         P0.4: workflow-run status query (?status=suspended|completed|canceled)
 * POST /workflows/runs/:id/cancel  P0.4: durable cross-process workflow cancel
 * GET  /runs/:id               journal timeline
 * GET  /runs                   run summaries
 * GET  /usage                  scope's token/cost usage + effective budget limit
 * GET  /openapi.json           generated schema (agent + workflow)
 */
/**
 * A run's ending as the REST door answers it — rendered from @gnldev/durable#endAnswerOf, THE one mapping
 * from "how this run ended" to status, code and body (limits 422, caller conflicts 409 / "not your run" 404,
 * blocked and waiting-for-an-operator runs 409, a canceled run 409 `run_canceled`, request refusals 400/503,
 * provider failures 429/502/504, the run's own work or its store 500). This door only writes it. Undefined: no run ended with it, the
 * error is about the request — the caller falls through to the generic 400.
 */
async function endResponse(c: Context, e: unknown, workKey?: string, run?: { runId: string; journal: Journal }): Promise<Response | undefined> {
  const raw = endAnswerOf(e, workKey);
  if (!raw) return undefined;
  // A provider failure also names the run it ended and whether a tool call of it already completed (one shape, @gnldev/durable `withRunHandle`).
  return writeEnd(c, run ? await withRunHandle(raw, run.runId, () => effectsRanIn(run.journal, run.runId)) : raw);
}

function writeEnd(c: Context, a: RunEndAnswer): Response {
  // The engine's ownership refusal is a refusal, whatever status carries it (see onDecision).
  if (a.ownership) markRefusal(c.req.raw, 'ownership', { detail: a.code });
  return c.json(a.body, a.status as 409, a.headers);
}

function restApiApp(config: CreateGnlConfig, opts: RestApiOptions = {}): Hono {
  // storage.runs (RunJournal) returns paginated listRuns → toJournal bridges it to the old array contract
  // (routes /runs, /usage, withOrg, and the budget gate all see the same shape).
  // `storage` is bridged by toJournal; `journal` is whatever the host passed — and the README's own
  // quickstart passes `new SqliteStorage(...).runs`, a RunJournal whose listRuns returns a Page. Every
  // reader-side consumer here (GET /runs, /usage, withOrg, the budget gate) expects the array contract,
  // so GET /runs?limit= died on `all.filter is not a function` and the bare GET /runs returned a page
  // Object where its documented contract promises an array. asReaderJournal presents one shape for both.
  const baseJournal = (config.storage ? toJournal(config.storage.runs) : asReaderJournal(config.journal as object)) as Journal & JournalReader;
  // B2: the agent approval registry is a row family of the store behind the host's own journal (the root scope). The
  // store's port is read from the journal the host handed over (`asReaderJournal` may have wrapped it in a Proxy,
  // which is not a made object and carries no port). The budget reads take it too: the budget settings (`readBudget`),
  // and a run's cost, priced by the store's pricing document (`registry:pricing`) read through the same port.
  const registryJournal = (config.storage ? baseJournal : config.journal) as Journal & JournalReader;
  // A conversation store handed over as an OBJECT is split per organization, or refused, by ONE rule in
  // @gnldev/durable (`scopeConfigToOrg` → `memoryForOrganization`): an AgentMemory is rebuilt over each
  // organization's partition; an object that cannot be split is a `MemoryNotSplittableError`. With `org`
  // configured this host KNOWS it serves organizations, so it asks that rule now rather than at the first
  // organization's request. An organization learnt only from a credential (`roleAuth` `orgId`) cannot
  // be known here: that request gets the same error, rendered as a 500 by `app.onError` below.
  if (opts.org) assertMemorySplitsByOrganization(config);
  // The server's bound a request may only tighten: the engine's own `createGnl({ limits })` — the default of
  // every run the instance begins — with this door's `limits` over it, field by field. Counting only the door's,
  // a request could loosen what the config set (the engine lets a per-call value win).
  const serverLimits: RunLimits | undefined = config.limits || opts.limits ? { ...config.limits, ...opts.limits } : undefined;
  // The ROOT scope reads through `withRootScope`: every organization's runs are hidden from it (ADR-0001),
  // as its memory store already hides their threads. Platform-level records keep `baseJournal`, raw.
  const defaultInstance = { gnl: createGnl(config), journal: withRootScope(baseJournal), orgId: undefined as string | undefined };
  const names = Object.keys(config.agents ?? {});
  const workflowNames = Object.keys(config.workflows ?? {});
  const app = new Hono();
  // A refusal the engine names that escapes a route — today a conversation store that cannot be split
  // for the organization this request was bound to (`MemoryNotSplittableError`, thrown by
  // `scopeConfigToOrg`) — answered as every door answers it (@gnldev/durable `requestRefusal`: status,
  // code, the sentence that names the fix). Anything else keeps Hono's own answer.
  app.onError((e, c) => {
    const refused = requestRefusal(e);
    if (refused) return c.json(refused.body, refused.status, refused.headers);
    // Hono's default handler, unchanged for everything else.
    if ('getResponse' in e) {
      const res = (e as { getResponse: () => Response }).getResponse();
      return c.newResponse(res.body, res);
    }
    console.error(e);
    return c.text('Internal Server Error', 500);
  });

  /**
   * Agent approval registry: every `config.agents` entry is recorded into `baseJournal` ONCE at
   * construction (idempotent — recordAgent handles first-sight/drift/unchanged). `createRestApi` itself
   * stays SYNCHRONOUS (returns the Hono app directly, existing callers `const api = createRestApi(...)`
   * would break if this returned a Promise) — so boot recording is fire-and-forget from here, but the
   * promise is CACHED and every request path that depends on registry state (the approval gate below,
   * `GET /agents/registry`, approve/block) `await`s it first, so no request can race ahead of boot.
   * A failure (e.g. a non-writable journal) is warned, not thrown — the registry becomes best-effort
   * stale rather than breaking the server (mirrors the budget/warn patterns elsewhere in this file).
   */
  const agentRegistryBoot: Promise<void> = (async () => {
    for (const [agentName, cfg] of Object.entries(config.agents ?? {})) {
      await recordAgent(registryJournal, agentName, fingerprintAgent(agentName, cfg));
    }
  })().catch((e) => {
    console.warn('@gnldev/server: agent registry boot recording failed (approval state may be stale):', e);
  });
  // The auth gate: without a provider the API refuses to be built unless `allowOpenAccess: true`
  // (`makeGate` → closed-door.ts, the one rule every door asks), in every environment.
  const authProvider = normalizeAuth(opts.auth);
  const { allow, allowP, deny } = makeGate(authProvider, { door: 'createRestApi', allowOpenAccess: opts.allowOpenAccess, ...(opts.allowedHosts !== undefined ? { allowedHosts: opts.allowedHosts } : {}), ...(opts.allowCrossSite !== undefined ? { allowCrossSite: opts.allowCrossSite } : {}) });
  /**
   * Record why this request is refused, and answer it — the response may hide the reason (a foreign
   * run reads as a 404); the record must not. `withDecisions` reports it once the request is answered.
   */
  const refused = (c: Context, reason: RefusalReason, res: Response, detail?: string): Response => {
    markRefusal(c.req.raw, reason, detail !== undefined ? { detail } : {});
    return res;
  };

  // WHAT IS ACTUALLY PROTECTING THIS HOST, printed once at construction.
  //
  // The rows come from @gnldev/durable's describeProtections and are NOT re-derived here — deliberately. A
  // banner maintained next to the config rather than derived from it is how `gnl dev` came to print
  // "(auth: protected)" for a project whose only credential was one this framework had published.
  // One derivation, every surface.
  //
  // The identity row is the half durable cannot see, so this file fills it in — and it says only what
  // it can prove. WITHOUT a provider there is no principal at all, so the subject can only come from
  // the request body: provable, and stated. WITH one, this host sees a provider and not its
  // credentials, and whether a principal carries a name is a property of those: `roleAuth` fills
  // `principal.id` only from `cred.user`, so the bearer-token shape `gnl add auth` generates carries
  // none, `resolveResourceId` never reaches the principal, and runs are born ownerless. This line used
  // to print `✓ bound via the authenticated principal` for that deployment — the claim measured false,
  // on the shape the scaffold itself writes. `gnl doctor` and `gnl dev` read the config's credentials
  // and can answer it; this surface cannot, so it says `unknown` and names where the answer lives.
  // END USERS CAN START REGISTERED WORK. `workflow:run` / `agents:run` are one permission each and cover EVERY
  // registered workflow and agent, so an end user holding their own credential can start the back-office one
  // too (a monthly billing run, an admin agent). 0.17.1 does not change that; it says so, once per built API,
  // and independently of the protections banner (a deployment that silences the banner is not unwarned).
  // The way out today is `resourceAuth`; a per-definition `access` field is planned for 0.18.
  if (authProvider?.capabilities?.().endUsers === true && (names.length > 0 || workflowNames.length > 0)) {
    const kinds = [workflowNames.length > 0 ? 'workflow' : '', names.length > 0 ? 'agent' : ''].filter(Boolean).join(' and ');
    console.warn(`@gnldev/server: end users hold their own credential here, and they can start EVERY registered ${kinds} (${[...workflowNames, ...names].join(', ')}) — including back-office ones; restrict it per ${kinds} with \`resourceAuth\`.`);
  }

  if (opts.protectionsBanner !== false) printProtections(
    formatProtections(
      describeProtections(config, {
        surface: 'createRestApi',
        // Whether a request can arrive as an organization's: configured (`org`), or possible through an
        // identity the provider may bind to one (`roleAuth` `orgId` — invisible from here).
        organizations: opts.org ? true : authProvider && authProvider.bindsIdentity !== false ? 'possible' : false,
        identity: authProvider
          ? {
              bound: 'unknown',
              via: 'the authenticated principal, IF its credential carries a name',
              from: 'explicit',
              note: 'an end user\'s own token binds them; staff and an application name the user in the request (an application with `?resourceId=`); `gnl doctor` reads the credentials and can tell you which classes are configured',
            }
          : {
              bound: false,
              from: 'default',
              note: 'no auth in front: the subject comes from `body.resourceId`, so ownership gates are only as good as the caller',
            },
      }),
      { title: `gnl ${opts.title ?? 'api'} — protections` },
    ),
  );

  // F1 — read the raw body and, when an a2aSecret is configured, verify the A2A HMAC signature over it
  // BEFORE parsing. Applied to EVERY agent-invoking endpoint (run/resume/stream + workflow run), not
  // just /run — otherwise the same agents were invocable UNSIGNED via /stream or /resume, bypassing the
  // replay/integrity gate by changing the endpoint. Returns the parsed body, or a deny Response.
  async function readSignedBody(c: Context): Promise<{ body: any } | { denied: Response }> {
    const rawBody = await c.req.text();
    if (opts.a2aSecret) {
      const sigDenied = verifyA2ASignature(c, rawBody, opts.a2aSecret);
      if (sigDenied) return { denied: sigDenied };
    }
    const read = readJsonObject(rawBody);
    if (!read.ok) return { denied: c.json({ error: read.error, code: read.code }, 400) };
    return { body: read.value };
  }
  // STRICT multi-org model = PAID gate: on ONLY when the auth provider (paid @gnldev/auth-ee, valid
  // license) reports the `multiOrganization` capability. When on, an unbound identity is NO LONGER a
  // super-admin by default — it must carry the EXPLICIT platform-admin grant (scope: 'platform'),
  // otherwise it is fail-closed. It no longer decides isolation on its own: with `org` configured the
  // same fail-closed rules apply on the free tier (orgIsolationActive, below).
  const strictMultiOrg = authProvider?.capabilities?.().multiOrganization === true;
  /**
   * Whether this deployment has organizations at all — and therefore whether the fail-closed rules
   * below apply.
   *
   * It used to be `strictMultiOrg` alone, deliberately: the fail-closed net was described as a
   * paid-only behaviour change. Measured consequence, on the free tier with `org` configured: an
   * authenticated admin carrying NO org binding read BOTH organizations' runs (200), while the same
   * request under a provider declaring `multiOrganization: true` was refused (403). Declaring the
   * PAID capability was what made the deployment safe — so the sentence "the tier that does not pay
   * is the less isolated one" was literally true. Isolation must not depend on a paid feature flag.
   *
   * `capabilities()` cannot carry this either way: it is an object the CALLER supplies (auth/types.ts),
   * so it states an intent, never proves one. What does prove it is that the host configured `org` —
   * a deployment that routes by organization is one where an identity belonging to none is not the
   * accidental operator.
   *
   * Single-operator deployments are untouched: with no `org` option and no capability, this is false
   * and every path below behaves exactly as before.
   *
   * The `authProvider` term carries the no-auth case, and belongs HERE rather than at each call site.
   * An ABSENT provider is the deliberate no-auth mode: there is no identity to isolate ON, so every
   * caller is the operator. `scope()` below spelled that out inline, but the studio twin did not, and
   * the omission locked a no-auth `org: {}` deployment out of its own `/organizations` surface. One
   * derived expression is the fix that cannot be forgotten at the next call site. `strictMultiOrg`
   * already implies a provider (it reads one), so this only affects the `opts.org` branch.
   */
  const orgIsolationActive = !!authProvider && (strictMultiOrg || !!opts.org);
  // HARDENING: one-time warn when a multi-org deployment serves an org-less request in the shared scope (see scope()).
  let warnedSharedOrgFallback = false;


  // Multi-organization: lazy registry per organization (same agent config, journal scoped to the
  // organization). Since the registry is per-org, model-fallback freezing and memory are also isolated
  // per organization.
  type Instance = typeof defaultInstance;
  const orgs = new Map<string, Instance>();
  // See OrgOptions.maxInstances. A `Map` iterates in insertion order, so re-inserting on every hit
  // makes the first key the least recently used one.
  //
  // REJECTED at construction rather than clamped. This started as `Math.max(1, …)`, and the clamp was
  // doing far more than reading like a tidy default: with a negative cap, `orgs.size > -5` is
  // permanently true while `orgs.delete(undefined)` never shrinks the map, so the eviction loop spins
  // forever and the request never returns. A silent clamp also hides the milder version of the same
  // typo — `maxInstances: 0` would quietly rebuild every organization's registry on every request. A
  // value that can only be a mistake should say so at boot, where it costs one line to see.
  const maxOrgInstances = opts.org?.maxInstances ?? 512;
  if (!Number.isInteger(maxOrgInstances) || maxOrgInstances < 1) {
    throw new Error(
      `createRestApi: \`org.maxInstances\` must be a positive integer (got ${String(opts.org?.maxInstances)}). ` +
        'It is the ceiling on how many per-organization registries are cached in memory; omit it for the default of 512.',
    );
  }
  let warnedOrgEviction = false;
  function orgInstance(id: string): Instance {
    let inst = orgs.get(id);
    if (inst) orgs.delete(id); // re-inserted below, moving it to the most-recently-used end
    if (!inst) {
      // Storage: all six ports via `withOrgStorage` (a `Storage` has six, and an earlier version kept
      // one — every organization's threads, corpus, queue, cache and metadata then shared keys);
      // journal-only: `withOrg`. A `memory` object is split for the organization or refused there
      // (`MemoryNotSplittableError`) — never carried through the spread, never dropped in silence (this
      // line used to strip it, which is how a `roleAuth` `orgId` deployment ran with memory quietly off).
      // Built in @gnldev/durable (`scopeConfigToOrg`) so the chat, AG-UI and A2A doors scope an
      // organization's work the same way.
      const scopedOrg = scopeConfigToOrg(config, id);
      inst = { gnl: createGnl(scopedOrg.config), journal: scopedOrg.journal, orgId: id };
    }
    orgs.set(id, inst);
    while (orgs.size > maxOrgInstances) {
      const lru = orgs.keys().next().value as string;
      orgs.delete(lru);
      // Once, not per eviction: a deployment genuinely serving more orgs than the cap would otherwise
      // print a line per request, and the operator only needs to learn the ceiling exists.
      if (!warnedOrgEviction) {
        warnedOrgEviction = true;
        console.warn(
          `@gnldev/server: more than ${maxOrgInstances} organizations are active in this process — evicting the least recently used registry (starting with '${lru}'). ` +
            'Evicted organizations are rebuilt on their next request and read the same journal keys. Raise `org.maxInstances` if this is your real organization count rather than header noise.',
        );
      }
    }
    return inst;
  }
  // One per server: runs started here execute here; runs whose process is gone are continued here.
  const instanceFor = (scopeId: string | undefined): Instance => (scopeId === undefined ? defaultInstance : orgInstance(scopeId));
  /** The reader's cursor a request carries: `Last-Event-ID` (what EventSource resends), or `?after=` / body `lastEventId`. */
  // Handed on as it came: the engine reads it (`readCursor`) and refuses one that is not a cursor
  // (`invalid_cursor`, 400) — a cursor the door could not read used to become no cursor, and the reader
  // was sent the whole run again.
  function cursorOf(c: Context, body?: { lastEventId?: unknown }): string | number | undefined {
    const raw = c.req.header('Last-Event-ID') ?? c.req.query('after') ?? body?.lastEventId;
    if (raw === undefined || raw === null) return undefined;
    return typeof raw === 'number' ? raw : typeof raw === 'string' ? raw.trim() : String(raw);
  }

  /**
   * Resolve the request scope. An organization bound to identity (Principal.orgId, verified during
   * allow()) OVERRIDES the header and enforces isolation even if the org option is NOT SET UP (the
   * Cred.orgId promise: "organization isolation is enforced by identity"). If the bound identity requests
   * a different organization, 403.
   */
  /**
   * Refuses when the caller STATED whose run it expects (`?resourceId=`) and the run says otherwise.
   *
   * The owner is read from the run's own frozen `:input` entry — the same place `threadId` and `agent`
   * live — so there is no second source to keep in sync and no extra table to migrate. Reading it
   * costs one point-read on a key the journal already holds.
   *
   * Silent on: no expectation stated, no owner recorded, or a journal that cannot answer. See the
   * route JSDoc for why neither absence is treated as a denial.
   */
  /**
   * WHAT this caller is: operator, application, subject, or unnamed. Every ownership decision below
   * asks this and nothing else — see @gnldev/auth `callerKind`, and `Principal.kind` for why it is
   * stamped where the principal is minted instead of inferred here from whether it carries a name.
   *
   * No provider, or one with no principal model (`bindsIdentity: false`, the {read,write} pair), is
   * the deliberate single-operator mode: whoever got past it is staff, because nothing else exists.
   */
  const principalFor = (c: Context): Principal | null =>
    !authProvider || !bindsIdentity(authProvider) ? SINGLE_OPERATOR : principalOf(c.req.raw);
  const kindOf = (c: Context): PrincipalKind | 'unnamed' => callerKind(principalFor(c));
  /** Whether THIS caller is an application credential — one that speaks for a user it names. */
  const isClient = (c: Context): boolean => kindOf(c) === 'application';

  /**
   * Refuses a client-credential request that names no end user.
   *
   * The single choke point for the rule, and a conformance test walks `routeTable` to prove every
   * route touching end-user data reaches it — the alternative is a rule that holds on the routes
   * someone remembered, which is how the first version of this shipped with the write paths open.
   *
   * Operators are untouched: `superAdmin`/`admin`/`viewer` work across an organization by design and
   * name nobody. That asymmetry IS the rule — it is about which credential is asking, not which route.
   */
  function clientSubjectDenied(c: Context, supplied?: unknown): Response | undefined {
    if (!isClient(c)) return undefined;
    const named = typeof supplied === 'string' ? supplied : c.req.query('resourceId');
    if (named) return undefined;
    // The SAME constant the read gate returns — not a second copy of the sentence. Two copies is
    // where this started, and a test now asserts the two paths answer byte for byte.
    return refused(c, 'unauthenticated', c.json({ error: CLIENT_SUBJECT_REQUIRED }, 400), CLIENT_SUBJECT_REQUIRED);
  }

  /**
   * Refuses when a request names a thread that belongs to a different end user.
   *
   * The READ side had this from the start; the WRITE side did not, and the gap was not theoretical.
   * Measured before this existed, with one `client` credential serving two end users: Mallory posted
   * `{ threadId: 'thread-alice', resourceId: 'mallory' }` to `POST /agents/:name/run` and the prompt
   * handed to the model was Alice's history verbatim — `[{user:'my PIN is 4417'}, {assistant:'ok'},
   * {user:'what did I say before?'}]`. The identical claim on `GET /threads/:id/messages` answered 403.
   * Worse than disclosure: the turn is APPENDED to that thread, so the next reader of Alice's own
   * conversation sees a stranger's message inside it.
   *
   * Why it was missed, written down because the shape recurs: the ownership rule was applied to the
   * routes that were open on the screen. Runs got it at the read path, then at cancel and resume; the
   * SUBJECT of a thread never got it anywhere but the read. The conformance walk that exists to stop
   * exactly this drove every route with a subject-less client and proved a subject is REQUIRED — it
   * never once paired a valid subject with a thread belonging to someone else, so 3645 tests passed
   * over the hole. A helper rather than a fourth copy: the copies are how the first three sites
   * drifted apart.
   *
   * SILENT when the store cannot answer (`getThreadResource` is optional on `Memory`) or when the
   * thread has no recorded owner — a first turn creates the thread, so refusing an unknown owner would
   * refuse every new conversation. Same permissiveness as the read route, same wording on refusal:
   * it reveals neither the real owner nor whether the thread exists.
   */
  /**
   * A root-scope request that names a thread in the organizations' reserved space (`org:`), refused
   * before anything reads or writes it — for every caller kind, since the root scope cannot name an
   * organization's rows whoever asks (ADR-0001). The id is the client's to choose, and organization
   * threads sit in the root store as `org:<id>:<threadId>`: served, `org:acme:t` would read acme's
   * thread, and `org:acme:fresh` would put a root user's conversation inside acme. An organization's
   * request is not checked: its view prefixes whatever id it sends. The root-scope `AgentMemory`
   * refuses the same ids (`ReservedThreadIdError`); this is the door's clean 400 in front of it.
   */
  function reservedThreadRefused(c: Context, s: Instance, threadId: unknown): Response | undefined {
    if (s.orgId !== undefined || typeof threadId !== 'string') return undefined;
    // The memory's own rule and its own error, asked early: the check is the root-scope memory's
    // (`assertRootThreadId`), the answer is durable's (`requestRefusal`) — this door only asks
    // before the ownership lookup below reads anything.
    try {
      assertRootThreadId(threadId);
      return undefined;
    } catch (e) {
      const a = endAnswerOf(e);
      if (a) return writeEnd(c, a);
      throw e;
    }
  }

  async function threadOwnershipDenied(
    c: Context,
    s: Instance,
    threadId: unknown,
    subject: string | undefined,
  ): Promise<Response | undefined> {
    { const reserved = reservedThreadRefused(c, s, threadId); if (reserved) return reserved; }
    if (typeof threadId !== 'string' || !threadId || !subject) return undefined;
    const raw = rawOf(s);
    // The thread's owner RECORD, asked the way every door asks it (@gnldev/durable `threadOwnerOf`):
    // derived from whichever runs were left, the owner moved — a sweep of her runs made her thread
    // "new" for the next caller, and one foreign run locked her out of it.
    let o: ThreadOwnership;
    try {
      o = await threadOwnerOf(raw.journal, raw.gnl.memory, threadId);
    } catch {
      return undefined; // a store that cannot answer is not evidence of a mismatch
    }
    if (o.owner === subject) return undefined;
    // Typed like the engine's own refusal: the code a consumer branches on, and what the CALLER sent
    // (its own name, the thread it named) — never the owner's.
    const refusal = () => refused(c, 'ownership', c.json({
      error: 'access denied: this thread belongs to a different resourceId',
      code: 'thread_owner_mismatch',
      detail: { threadId, requested: subject },
    }, 403), 'thread_owner_mismatch');
    if (o.owner) return refusal();
    // NO OWNER. A thread that does not exist yet is this caller's to start — the first turn creates
    // it. One that EXISTS with no owner is staff's work (or pre-dates ownership), and only staff may
    // write into it: measured, an end user appended to a staff member's thread and read its history.
    if (!o.exists || kindOf(c) === 'operator') return undefined;
    return refusal();
  }

  /**
   * The subject a caller is BOUND to: its own name, when it is a user. `undefined` for staff and for
   * an application, which name the subject in the request instead. An unnamed caller never gets here:
   * `scope` refuses it first.
   */
  function boundSubjectOf(c: Context): string | undefined {
    return kindOf(c) === 'subject' ? principalOf(c.req.raw)?.id : undefined;
  }

  /**
   * THE caller of this request, as the engine's `Caller` — through the one mapping every door uses,
   * @gnldev/auth `engineCallerOf` (ADR-0002). No route builds a caller by hand.
   *
   * `named` is the user the request names: the body's `resourceId` on a write, `?resourceId=` on a
   * read (the body wins when a route has one — it is what the run is filed under).
   *
   *   subject      → that user; a name in the request is ignored (a user speaks only for itself)
   *   application  → the user it names; `unknown` when it names nobody or an id no user can have
   *   operator     → staff. When it NAMES a user it speaks FOR that user on this request, which is
   *                  what the `application` kind means (`engineCallerOf` says so): work it starts is
   *                  filed under that user, a list it asks for is that user's, and a run it asks about
   *                  is held to that user (`runDecision` keeps the one staff exception)
   *   unnamed      → unknown (`scope` refuses it before any route gets here)
   *
   * Single-operator mode (no provider, or one with no principal model) is `SINGLE_OPERATOR`.
   */
  function callerOf(c: Context, named?: unknown): Caller {
    const p = principalFor(c);
    const name = typeof named === 'string' && named !== '' ? named : undefined;
    return engineCallerOf(p, name);
  }
  /**
   * WHO answers the `approvals` this request carries — through the one mapping every door uses, @gnldev/auth
   * `answererOf`, beside `callerOf`: `callerOf` is whose RUN it is (a staff member resuming Ayşe's run is
   * Ayşe's), this is who is clicking. A door never decides what an answerer may answer; the engine does.
   */
  function answererOfRequest(c: Context) {
    const a = answererOf(principalFor(c));
    return a ? { answerer: a } : {};
  }
  /** The user a read names: its own for a subject, `?resourceId=` for anyone else. */
  const namedOnRead = (c: Context): string | undefined => c.req.query('resourceId') || undefined;

  /**
   * THE run gate: one decision (@gnldev/durable `runOwnerOf` + `decideRunAccess`), asked of the RAW
   * instance for every run kind, with the caller `callerOf` maps. Each route maps `allow | deny |
   * missing` to its own answer (a foreign run reads as missing to a non-staff caller where the route's
   * target must exist); there is no flag. An unreadable owner is `deny` — `runOwnerOf` says so.
   *
   * ONE staff exception: staff naming a user is held to that user's runs, but still reaches a run that
   * is nobody's (staff's own, or an unknown caller's) — naming a user narrows what staff may touch, it
   * does not take away staff's own work.
   */
  async function runAccess(c: Context, s: Instance, runId: string, named?: unknown): Promise<{ decision: RunDecision; owner: RunOwner }> {
    const owner = await runOwnerOf(rawOf(s).journal as RawJournal, runId);
    // The DOOR's reading: a composed id nobody has made (run-id-grammar.ts) is `deny`, as a foreign run is — no door
    // may begin one, so "absent" is not the caller's to start (decideDoorRunAccess).
    const decision = decideDoorRunAccess(owner, callerOf(c, named ?? namedOnRead(c)), runId);
    if (decision === 'deny' && kindOf(c) === 'operator' && owner.state === 'owned' && owner.owner.kind !== 'user') return { decision: 'allow', owner };
    // Every route answers a `deny` as a refusal — `runRefused` below.
    if (decision === 'deny') markRefusal(c.req.raw, 'ownership', { detail: 'run belongs to another caller' });
    return { decision, owner };
  }
  const runDecision = async (c: Context, s: Instance, runId: string, named?: unknown): Promise<RunDecision> =>
    (await runAccess(c, s, runId, named)).decision;

  /**
   * The engine's input for a caller: the request context sealed with that caller (a user's id, or the
   * staff flag) and the organization. The seal is what the engine reads identity from, and what a
   * dynamic `system`/`model`/`tools` function sees — written from a `Caller`, never field by field.
   * An `unknown` caller seals neither, and the engine reads it as `unknown`.
   */
  const sealFor = (ctx: RequestContext, caller: Caller, orgId: string | undefined): RequestContext =>
    sealRequestContext(ctx, sealFieldsOf(caller, orgId));
  /** The address a declared `workKey` is unique within, for a caller: its user, when it has one. */
  const workAddressOf = (caller: Caller): { resourceId?: string } => {
    const id = userIdOf(caller);
    return id === undefined ? {} : { resourceId: id };
  };
  const foreignRun = (c: Context) => refused(c, 'ownership', c.json({ error: 'access denied: this run belongs to a different resourceId' }, 403));
  /** A run this caller may not reach, answered as durable's one answer (`runNotFound`): absent and foreign alike. */
  const runNotFoundResponse = (c: Context): Response => {
    const a = runNotFound();
    return c.json(a.body, a.status);
  };
  /**
   * THE answer to a `deny` on every run route. Anyone but staff gets `runNotFoundResponse` — the bytes an
   * absent run gets, so a refusal cannot say "this one exists" (it used to: 403 here, 404 or 409 there).
   * Staff naming a user keep the 403 for a run that EXISTS: staff list every run of their organization,
   * so there is nothing for this answer to hide from them, and the 403 tells them the user they named is
   * the wrong one. An absent composed id is not a run, so staff get the 404 for it too.
   */
  const runRefused = (c: Context, runId: string, owner: RunOwner): Response => {
    // A store that cannot be read because it is due an upgrade answers so (503 `upgrade_required`, as 0.18 did): the
    // same answer for every run id, so it says nothing about which runs exist.
    const due = owner.state === 'unreadable' ? requestRefusal(owner.error) : undefined;
    if (due && due.status === 503 && due.body.code === 'upgrade_required') return c.json(due.body, 503);
    return kindOf(c) === 'operator' && owner.state === 'owned' ? foreignRun(c) : runNotFoundResponse(c);
  };

  /**
   * The question the ENGINE would have asked, asked here because on `/resume` the engine cannot.
   *
   * Everywhere else a re-drive of somebody else's raw runId meets `RunActorMismatchError`: the run's
   * `actor` is stamped at birth from the sealed identity, and the second caller arrives with their
   * own. Measured on `POST /agents/:name/run` with a run belonging to 'u-ayse' — a caller whose
   * credential carries the name 'mallory' gets 409 `run_actor_mismatch`, whether they declare nothing
   * or declare the victim's name to satisfy `ownershipDenied`. That lock is unconditional.
   *
   * `/resume` was the hole, and for a structural reason rather than a missing line. A resume is
   * self-contained: it reads the subject back out of the FROZEN `:input` and seals THAT (see the
   * route), which is right — the second half of a conversation must not change owner. But the actor
   * stamp is printed from the same seal, so the engine ends up comparing the run's owner with the
   * run's own owner and can never disagree. Measured: the same 'mallory', the same runId, 409 on
   * `/run` and 200 + the victim's text on `/resume` — with `approvals` in the body, which is the
   * exact sentence the route's own comment forbids.
   *
   * So the comparison is made against the caller's OWN name and nothing they said: a claim in the
   * query or the body is the attacker's to write, and naming the victim is how the edge gate gets
   * satisfied.
   *
   * SAME EXEMPTIONS AS THE ENGINE, on purpose, so the parity claim stays true in both directions: a
   * credential with no name of its own (the operator bearer, whose `id` is absent by design, and the
   * `client` application credential, which speaks for a user rather than as one) stamps no actor and
   * so is asked nothing; a run with no stamp — everything born before the stamp existed — is not
   * refused either, because `/run` does not refuse it. This gate never refuses what `/run` serves.
   *
   * ONE EXEMPTION THE ENGINE DOES NOT HAVE: platform-admin. The engine's actor lock would 409 an
   * admin re-driving someone's run on `/run`; this gate waves the same admin through on `/resume`,
   * deliberately — Studio's approve flow IS an operator resuming a stranger's run, and refusing it
   * here would break the inbox. So the parity claim is one-directional for admins: never stricter
   * than the engine, knowingly looser on this one credential.
   */
  async function actorParityDenied(c: Context, s: Instance, runId: unknown, asMissing?: () => Response): Promise<Response | undefined> {
    if (typeof runId !== 'string' || !runId) return undefined;
    // Only a USER is held to its own runs; staff resume strangers' runs by design (Studio's approve flow).
    const own = boundSubjectOf(c);
    if (!own) return undefined;
    let stamped: string | undefined;
    try {
      // The raw instance, as `ownershipDenied` reads it: the caller's view hides a stranger's input,
      // and a gate that saw "no stamp" there would wave the stranger's run through.
      const actor = (await readRunInput(rawOf(s).journal, runId))?.actor;
      stamped = typeof actor === 'string' ? actor : undefined;
    } catch {
      return undefined; // a reader that cannot serve the entry is not evidence of a mismatch
    }
    if (!stamped || stamped === own) return undefined;
    markRefusal(c.req.raw, 'ownership', { detail: 'run_actor_mismatch' });
    if (asMissing) return asMissing(); // only a user reaches here — see ownershipDenied's `asMissing`
    // Word for word what `ownershipDenied` answers on this same route: the refusal names neither the
    // real owner nor whether the run exists, and one route should not have two vocabularies for one
    // refusal. The engine's 409 carries both names and stays where it is — it is reached by callers
    // who are re-driving their OWN work, not by the caller this gate is for.
    return c.json({ error: 'access denied: this run belongs to a different resourceId' }, 403);
  }

  /** The instance a view was built over. Gates ask it whether a record EXISTS, which a view hides. */
  const rawInstances = new WeakMap<object, Instance>();
  const rawOf = (s: Instance): Instance => rawInstances.get(s) ?? s;

  /** Whose data this caller reads: its own name if it is a user; the user it names if it is an application. */
  function viewSubjectOf(c: Context): string | undefined {
    const kind = kindOf(c);
    if (kind === 'subject') return boundSubjectOf(c);
    if (kind === 'application') return c.req.query('resourceId') || undefined;
    return undefined;
  }

  /**
   * The ONE place a caller who speaks for a user is narrowed to that user. Every route takes its
   * journal and memory from here, so a route that forgets a gate still holds a reader that cannot
   * produce another user's run or thread — see @gnldev/durable `withSubjectJournal`/`withSubjectMemory`
   * for the ownerless (fail-closed) and root rules. Staff get the organization's instance unchanged.
   * The per-route gates stay: they refuse WRITES, which no reader can.
   */
  async function scope(c: Context): Promise<Instance | { error: string; status: 400 | 403 }> {
    const s = await scopeOrg(c);
    if ('error' in s) return s;
    const subject = viewSubjectOf(c);
    if (!subject) return s;
    const root = s.orgId === undefined;
    const memory = s.gnl.memory
      ? withSubjectMemory(s.gnl.memory, subject, { root, journal: s.journal })
      : undefined;
    const gnl = new Proxy(s.gnl, { get: (t, k) => (k === 'memory' ? memory : Reflect.get(t, k, t)) });
    const view = { ...s, journal: withSubjectJournal(s.journal, subject, { root }), gnl } as Instance;
    rawInstances.set(view, s);
    return view;
  }

  async function scopeOrg(c: Context): Promise<Instance | { error: string; status: 400 | 403 }> {
    const s = await resolveOrgScope(c);
    // Every caller answers this error as the response, so the refusal is recorded here, once.
    if ('error' in s) markRefusal(c.req.raw, kindOf(c) === 'unnamed' ? 'unauthenticated' : 'organization', { detail: s.error });
    return s;
  }

  async function resolveOrgScope(c: Context): Promise<Instance | { error: string; status: 400 | 403 }> {
    // A caller that names nobody and is not staff can be held to nothing, so it reaches nothing. This
    // is the case the old `!p?.id ⇒ operator` inference turned into staff: a subject whose provider
    // gave it no name (a numeric JWT `sub`, a missing claim) read every user's data.
    if (kindOf(c) === 'unnamed') {
      return { error: 'access denied: this caller is not staff and names no user, so there is nothing it may reach', status: 403 };
    }
    const principal = principalOf(c.req.raw);
    const bound = principal?.orgId;
    // B2 — organization isolation must NOT depend on the paid license capability: when the host configured
    // per-request orgs (opts.org) with an auth provider that produces NO principal (e.g. legacy
    // {read,write} auth whose authenticate()=null), the raw `x-gnl-org` header would drive the scope
    // with ZERO identity binding — cross-organization read/write. There is no identity to isolate on, so this
    // combination is unsafe regardless of the license → fail closed. (An ABSENT auth provider is the
    // deliberate single-operator/no-auth mode and is unaffected.)
    if (orgIsolationActive && authProvider && !principal) {
      return { error: 'access denied: organization isolation is configured but this auth provider binds no identity to an organization (fail-closed)', status: 403 };
    }
    // FAIL-CLOSED: with organization isolation on, an authenticated identity with NO org binding AND
    // NO explicit platform-admin grant gets 403 — it is NOT the accidental super-admin. This holds in
    // the free core, with or without a licence (ADR-0001 §6: isolation is free); a cross-org operator
    // is granted explicitly (superAdmin), never implied by a missing org.
    if (orgIsolationActive && principal && !bound && !isPlatformAdmin(principal)) {
      return { error: 'access denied: no organization scope and no platform-admin grant (fail-closed)', status: 403 };
    }
    // If neither the org option nor an identity-bound organization exists → shared default (existing behavior).
    if (!opts.org && !bound) return defaultInstance;
    const resolve = opts.org?.resolve ?? ((req: Request) => req.headers.get('x-gnl-org') ?? undefined);
    const requested = await resolve(c.req.raw);
    if (bound && requested && requested !== bound) {
      return { error: `organization mismatch: identity is bound to organization '${bound}'`, status: 403 };
    }
    const id = bound ?? requested;
    if (!id) {
      if (opts.org?.required) return { error: 'organization required (x-gnl-org header)', status: 400 };
      // HARDENING (silent cross-organization mixing): multi-org IS configured (`opts.org` set — we passed the
      // single-org early-return above) yet this request carries NO org and NO org-bound identity, so
      // it lands in the SHARED (unprefixed) scope alongside every other org-less request. That is a
      // potential data-mixing footgun a misconfigured client (missing x-gnl-org header) hits SILENTLY.
      // Behavior is unchanged (still served in shared scope — an operator who set `required:false`
      // opted into this), but it is no longer silent: warn ONCE so the operator discovers they likely
      // want `org.required = true` for strict organization isolation.
      if (!warnedSharedOrgFallback) {
        warnedSharedOrgFallback = true;
        console.warn('@gnldev/server: multi-org is configured but a request resolved NO organization → served in the SHARED scope (its data mixes with other org-less requests). Set `org.required = true` to reject such requests instead (fail-closed). This warning fires once.');
      }
      return defaultInstance;
    }
    // HARDENING (opt-in): the resolved org must be EXPLICITLY REGISTERED. Without this, an org-bound
    // identity (or an x-gnl-org header) runs under `org:<id>:` whether or not that org was ever created
    // a deleted org's still-valid tokens keep working, and a typo'd header silently forks a new
    // namespace. The store's `organizations` row (studio POST /organizations) is the registration; a deleted
    // organization's purge clears it → also rejected. Read through the root's port (baseJournal, not
    // org-scoped). Default off → legacy implicit-org behavior unchanged.
    if (opts.org?.requireRegistration) {
      if (!(await isOrganizationRegistered(baseJournal, id))) return { error: `organization '${id}' is not registered`, status: 403 };
    }
    try {
      return orgInstance(id);
    } catch (e: any) {
      // A refusal the engine names (a conversation store that cannot be split by organization) is the
      // deployment's fault, not the caller's: it goes to `app.onError`, which answers it as every door
      // does (`requestRefusal`). What remains is an organization id that cannot be one — the caller's.
      if (requestRefusal(e)) throw e;
      return { error: errorTextOf(e), status: 400 };
    }
  }

  /**
   * D4-FGA (EE-2): consults `opts.resourceAuth` (if configured) AFTER the caller's existing coarse gate
   * (allow/allowP) — a distinct, ADDITIVE narrowing layer, never a replacement for it. No-op (undefined)
   * when `resourceAuth` is unset → existing behavior is preserved exactly.
   */
  async function resourceGate(
    c: Context,
    principal: Principal | null,
    resource: ResourceAuthResource,
    action: ResourceAuthAction,
  ): Promise<Response | undefined> {
    if (!opts.resourceAuth) return undefined;
    const allowed = await opts.resourceAuth(principal, resource, action);
    return allowed ? undefined : refused(c, 'resource', c.json({ error: `resource access denied: ${resource.type}:${resource.id}`, code: EDGE_ERROR_CODES.resourceDenied }, 403));
  }

  /**
   * Org-scoped agent gate (run/resume/stream). An unknown agent AND an org-invisible agent return the
   * EXACT SAME 404 → a non-owning org cannot even learn the agent EXISTS (no existence leak). Runs
   * AFTER the write gate, BEFORE execute. Global agents (no `orgs`) and operators (orgId undefined /
   * auth off) always pass → full backward-compat.
   */
  function agentGate(c: Context, name: string, orgId: string | undefined): Response | undefined {
    const cfg = config.agents?.[name];
    if (!cfg || !agentVisibleToOrg(cfg, orgId)) return c.json({ error: `agent '${name}' not registered` }, 404);
    return undefined;
  }

  /**
   * WHICH ADDRESS a `workKey` is unique within, for this agent — read from the AGENT's declaration
   * and never from the request.
   *
   * Read off `config` rather than the per-org registry because they are the same declaration: an
   * org-scoped instance is built from this very config, so there is nothing per-instance to consult.
   * `agentGate` has already answered "is there such an agent" by the time this is called.
   *
   * The default matters more than it looks: `'resource'` is the noisy-and-cheap mistake (the work
   * runs twice), `'org'` is the quiet-and-dangerous one (two tenants share one run). §6 chooses which
   * way to be wrong.
   */
  function agentWorkScope(name: string): WorkScopeKind {
    return config.agents?.[name]?.workScope ?? 'resource';
  }

  /**
   * Agent approval gate (opt-in via `opts.requireAgentApproval`) — a SEPARATE async check called RIGHT
   * AFTER `agentGate` in run/resume/stream (visibility 404 stays first: an org that can't even see the
   * agent gets 404, not a 403 about its approval status). No-op when the flag is off → byte-for-byte
   * existing behavior. Awaits `agentRegistryBoot` first so a request can never race ahead of the
   * construction-time registry recording (see its JSDoc above).
   */
  async function agentApprovalGate(c: Context, name: string): Promise<Response | undefined> {
    if (!opts.requireAgentApproval) return undefined;
    await agentRegistryBoot;
    if (await isAgentServable(registryJournal, name)) return undefined;
    return refused(c, 'policy', c.json({ error: 'agent not approved to serve', code: EDGE_ERROR_CODES.agentNotApproved }, 403));
  }

  /**
   * PLATFORM-ADMIN gate for the agent registry endpoints below — mirrors @gnldev/studio's
   * `requirePlatformAdmin` (packages/studio/src/server.ts). Approval is a PLATFORM decision (should this
   * code-agent serve AT ALL), never per-org, so an org-bound identity is always denied; in the strict
   * multi-org model an unbound identity additionally needs the EXPLICIT platform-admin grant.
   */
  function requirePlatformAdmin(c: Context, orgBoundMsg: string): Response | undefined {
    // A role is not the grant: a user holding `platform-admin` is still a user.
    if (kindOf(c) !== 'operator') return refused(c, 'rbac', c.json({ error: 'staff only: this is an operator surface' }, 403));
    const p = principalOf(c.req.raw);
    if (p?.orgId) return refused(c, 'organization', c.json({ error: orgBoundMsg }, 403));
    if (orgIsolationActive && !isPlatformAdmin(p)) {
      return refused(c, 'organization', c.json({ error: 'platform-admin required (fail-closed: no org scope and no platform-admin grant)' }, 403));
    }
    return undefined;
  }

  // Budget/quota WRITE PATH gate. Budgets are PER-ORG:
  // org ON + a request without an organization (root) → the root scope is NOT an organization, it
  //    spans the total across all organizations; the per-org `default` limit does not apply to it
  //    (otherwise it would produce a false 402).
  // org OFF → a single global scope can use the `default` limit (a legitimate global cap).
  // Effective limit: the store's budget settings (managed from Studio) > opts.budgets fallback. Completed run
  // costs are memoized in costCache → a full deep journal read isn't repeated on every write.
  const usageCostCache: UsageCostCache = new Map();
  const budgetsConfigured = !!(opts.budgets?.default || opts.budgets?.perOrg);
  if (budgetsConfigured && !budgetsEnforceable(baseJournal)) {
    console.warn('@gnldev/server: budgets configured but journal does not support listRuns → quota CANNOT be enforced (fail-open).');
  }
  const effectiveFallback = (orgId?: string): BudgetLimit | undefined =>
    (orgId ? opts.budgets?.perOrg?.[orgId] : undefined) ?? opts.budgets?.default;
  async function budgetGate(c: Context, s: Instance): Promise<Response | undefined> {
    // If not an organization (org on + root scope), per-org budget doesn't apply.
    if (!s.orgId && opts.org) return undefined;
    const check = await checkBudget(registryJournal, s.orgId, effectiveFallback(s.orgId), usageCostCache);
    return check.exceeded
      ? c.json({ error: 'budget/quota exceeded — new run rejected', code: EDGE_ERROR_CODES.budgetExceeded, usage: check.usage, limit: check.limit }, 402)
      : undefined;
  }

  /**
   * "Resume intent" (H2/1.3): work that ALREADY exists under the runId (a pending tool approval, a
   * suspended workflow, the exactly-once repeat of a completed run) is a continuation, not new work —
   * budgetGate is SKIPPED, or suspended work in an over-budget organization could never finish. A
   * runId with no work under it is new work and the gate is ENFORCED. "Work" is `priorWork`'s answer,
   * the same one the replay header gives: an owner record alone is not work.
   */
  const isResumeIntent = (s: Instance, runId: string): Promise<boolean> => priorWork(rawOf(s).journal as RawJournal, runId);

  /**
   * P0.4 in-process registry of the AbortControllers backing CURRENTLY IN-FLIGHT workflow runs
   * (`POST /workflows/:name/run`), keyed by an ORG-SCOPED key (NOT the raw runId — two different
   * organizations may legitimately use the SAME client-supplied runId for unrelated work; a flat
   * `runId → controllers` map would let org A's cancel abort org B's run, a cross-organization
   * correctness/security bug). `POST /workflows/runs/:id/cancel` aborts every controller registered
   * under an id. An AGENT run is not here: it executes on the process's executor, and its cancel
   * reaches it wherever it executes (`gnl.cancel`).
   */
  const inflight = new Map<string, Set<AbortController>>();
  const inflightKey = (s: Instance, runId: string): string => (s.orgId ? `${orgPrefix(s.orgId)}${runId}` : runId);
  function registerInflight(key: string, ctrl: AbortController): void {
    let set = inflight.get(key);
    if (!set) { set = new Set(); inflight.set(key, set); }
    set.add(ctrl);
  }
  function unregisterInflight(key: string, ctrl: AbortController): void {
    const set = inflight.get(key);
    if (!set) return;
    set.delete(ctrl);
    if (set.size === 0) inflight.delete(key);
  }

  /**
   * Actor attribution — the SAME derivation `audit()` below uses, extracted so the agent-registry
   * approve/block endpoints can pass it as `approveAgent`/`blockAgent`'s `by` argument without
   * duplicating the logic. Priority: an authenticated principal.id > the `x-gnl-actor` header (the
   * PERSON behind a shared token) > `role:<role>` > 'anon'.
   */
  function actorOf(c: Context): string {
    const p = principalOf(c.req.raw);
    // `actorIdOf`, not the raw id: staff are `operator:<id>`, so an end user whose token says `sub: 'ops'`
    // and the operator `ops` are two actors in the trail, not one.
    return actorIdOf(p) ?? c.req.header('x-gnl-actor') ?? (p?.roles[0] ? `role:${p.roles[0]}` : 'anon');
  }

  /**
   * P0.3: minimal governance log for this package's own mutating endpoints — mirrors @gnldev/studio's
   * `audit()` helper (packages/studio/src/server.ts) but scoped down: @gnldev/server has no broader
   * governance surface (org/user CRUD, agent versioning, …) to log — `run.cancel`/`workflow.cancel` plus
   * the agent-registry `agent.approve`/`agent.block` actions. Writes to the SAME audit trail studio
   * writes (the store's `audit_log` rows) so a consumer reading either surface sees one merged trail.
   * Best-effort: a write failure never breaks the request that triggered it.
   */
  async function audit(c: Context, orgId: string | undefined, action: 'run.cancel' | 'workflow.cancel' | 'agent.approve' | 'agent.block', target: string, detail?: unknown): Promise<void> {
    try {
      const actor = actorOf(c);
      const p = principalOf(c.req.raw);
      const org = p?.orgId ?? orgId;
      /**
       * `actingAs` — an UNBOUND identity operating inside an organization, which `org` cannot express.
       *
       * `org` answers "which organization was this about" and fills from the actor's own binding or
       * from the scope the request resolved. Both give the same value for a platform-admin working
       * inside someone else's organization, so the record cannot distinguish "acme's admin cancelled
       * acme's run" from "the operator cancelled acme's run" — and the second is the event a customer
       * would ask about.
       *
       * Set only when the actor has NO organization of their own and the request resolved into one.
       * A bound identity never has it: acting inside your own organization is not acting as anyone.
       *
       * It lives here rather than in @gnldev/studio because this is the only surface where it can
       * happen. Studio refuses an explicit org header on every non-GET (its v1 read-only rule), so on
       * a write its ALS only ever holds the caller's own binding — I put the field there first and
       * measured that it could never fill.
       *
       * `reason` is whatever the caller sent in `x-gnl-reason`. Optional on purpose: required would
       * break every existing operator script the day it shipped, and a trail nobody can write to is
       * worse than one with blanks.
       */
      const actingAs = !p?.orgId && orgId ? orgId : undefined;
      const reason = c.req.header('x-gnl-reason')?.slice(0, 300);
      // The store's audit trail (B11, §7d `audit_log`): the line is filed under the organization it is about
      // (`org`, the root `''` when none), written through the ROOT journal's port so an organization's view
      // never decides where it lands. Studio's `GET /audit` reads the same rows (its operator view merges every
      // organization's lines; an organization's view reads its own).
      await appendAuditLine(baseJournal, {
        orgId: org ?? '',
        actor, action, targetKind: action === 'agent.approve' || action === 'agent.block' ? 'agent' : 'run', targetId: target,
        ...(actingAs ? { actingAs } : {}),
        ...(reason ? { reason } : {}),
        ...(detail !== undefined ? { detail } : {}),
      });
    } catch { /* audit is best-effort — swallow */ }
  }

  app.post('/agents/:name/run', async (c) => {
    // Running an agent is the `agents:run` permission (member + admin; viewer denied). In the free tier
    // this reduces to 'write' → identical to the previous allow(c,'write') (admin only) → no regression.
    if (!(await allowP(c.req.raw, 'agents:run'))) return deny(c.req.raw, 'write');
    const name = c.req.param('name');
    // Signature verification operates on the raw body bytes (the SAME string HMAC'd on the client side).
    const parsed = await readSignedBody(c);
    if ('denied' in parsed) return parsed.denied;
    const body = parsed.body as any;
    adoptIdempotencyKey(c, body);
    if (!body.runId && !body.workKey) return c.json({ error: NO_IDENTITY }, 400);
    const limits = requestBody('run', body, serverLimits);
    if ('error' in limits) return c.json({ error: limits.error, ...(limits.code ? { code: limits.code } : {}) }, 400);
    const s = await scope(c);
    if ('error' in s) return c.json({ error: s.error }, s.status);
    const gated = agentGate(c, name, s.orgId);
    if (gated) return gated;
    const approvalDenied = await agentApprovalGate(c, name);
    if (approvalDenied) return approvalDenied;
    // P1.7: computed once here (was previously re-derived below) — also needed by the D4-FGA resourceGate
    // check right below, which runs AFTER the coarse allowP('agents:run') gate above.
    const principal = principalOf(c.req.raw);
    const resourceDenied = await resourceGate(c, principal, { type: 'agent', id: name }, 'run');
    if (resourceDenied) return resourceDenied;
    // WHOSE run this is — see resolveResourceId (it refuses a name no user can have) and callerOf (the
    // one mapping). A user's own identity wins; otherwise the request names the user.
    const subject = resolveResourceId(kindOf(c), principal?.id, body.resourceId);
    if ('error' in subject) {
      const res = c.json({ error: subject.error }, 400);
      return subject.error === CLIENT_SUBJECT_REQUIRED ? refused(c, 'unauthenticated', res, CLIENT_SUBJECT_REQUIRED) : res;
    }
    const caller = callerOf(c, subject.resourceId);
    // WHICH RUN — see identityOrError. From here on `runId` is the run's id (raw or derived) and
    // `declared` is the caller's name for the work: the door is handed the NAME, the gates below use
    // the ID, and a refusal reflects the name back.
    const identity = identityOrError(() => resolveWorkIdentity(`agent:${name}`, {
      ...(body.runId !== undefined ? { runId: body.runId } : {}),
      ...(body.workKey !== undefined ? { workKey: body.workKey } : {}),
      scopeKind: agentWorkScope(name),
      ...workAddressOf(caller),
      ...((s.orgId ?? principal?.orgId) ? { orgId: s.orgId ?? principal?.orgId } : {}),
      anonymous: 'refuse',
      surface: `POST /agents/${name}/run`,
    }));
    if ('error' in identity) return c.json({ error: identity.error }, 400);
    const runId = identity.runId!;
    const declared = identity.work?.workKey;
    { const denied = await threadOwnershipDenied(c, s, body.threadId, subject.resourceId); if (denied) return denied; }
    // KOŞUM SAHİPLİĞİ — `/resume`'un kapattığı deliğin aynısı buraya da geliyordu. Bu rotanın kendi
    // yorumu "aynı runId + approvals = resume niyeti" diyor (aşağıdaki bütçe kapısı da öyle
    // davranıyor), ama sahiplik yalnız THREAD üzerinden sorulup KOŞUM üzerinden hiç sorulmuyordu:
    // threadId gönderilmeyen bir istekte tek kapı da sessiz kalıyordu. Sömürü, sahipsiz doğan
    // koşumlara dayanıyordu — bu turda o üretim de kapandı (persistInput benimsenen sahibi yazıyor),
    // ama iki düzeltme birbirinin yerine geçmez: biri sahipsizliği azaltır, bu onu SORAR.
    // Türetilmiş id'de kapı yine sorar: `'org'` kapsamında iki özne TEK digest paylaşır, yani
    // sahipliği hash'in kendisi garanti etmez.
    { const a = await runAccess(c, s, runId, subject.resourceId); if (a.decision === 'deny') return runRefused(c, runId, a.owner); }
    // CONSISTENT with 1.3: continuing a suspended run from this endpoint with the SAME runId + approvals
    // (like stream does) is also resume intent → if there's a trace in the journal the budget gate is
    // skipped; new runIds are still ENFORCED (no regression).
    if (!(await isResumeIntent(s, runId))) {
      const over = await budgetGate(c, s);
      if (over) return over;
    }
    // §8's replay signal, read BEFORE the run — see priorWork.
    const prior = await priorWork(rawOf(s).journal as RawJournal, runId);
    try {
      // P1.7 seal the AUTHENTICATED identity into context — a body-supplied
      // `context.__gnl_orgId`/`__gnl_resourceId`/`__gnl_threadId` (spoof attempt) is stripped and
      // replaced by (or removed in favor of) the server-derived value. See sealRequestContext.
      const r = await s.gnl.run(name, {
        // The NAME when the caller declared one (so the door writes it into the run's record), the
        // raw id otherwise. Never both — the gate above already refused that.
        ...(declared !== undefined ? { workKey: declared } : { runId }),
        prompt: body.prompt,
        messages: body.messages,
        threadId: body.threadId,
        approvals: body.approvals,
        ...answererOfRequest(c),
        context: sealFor(
          // Not merged here, because sealRequestContext writes `org` itself from the server-derived
          // value. This is a simplification, NOT a fix: measured over 21 body shapes × 4 server states
          // — including a prototype-polluted body, a getter for `org`, a null-prototype object and an
          // empty-string orgId — the merge and the seal never disagree, because the seal's first act is
          // an unconditional delete that dominates anything written here. The security property lives
          // entirely in sealRequestContext; the earlier version of this comment claimed otherwise.
          body.context ?? {},
          caller,
          s.orgId ?? principal?.orgId,
        ),
        limits: limits.value,
        ...(limits.strictInput !== undefined ? { strictInput: limits.strictInput } : {}),
        ...(limits.stream ? { stream: limits.stream } : {}),
        // The run executes apart from this request (@gnldev/durable, design decision D2): a client that
        // disconnects leaves it running, and its answer is there when it comes back. The request's own
        // signal is therefore NOT wired here — an abort would be a cancellation. Only an explicit cancel
        // (POST /runs/:id/cancel) stops the run, in whichever process executes it.
      });
      // `finishReason` is here because without it an empty answer is unreadable. A run whose model
      // returned nothing answers 200 with `text: ""` — identical, on the wire, to a model that
      // legitimately chose to say nothing. Measured in the field: a provider returned an empty
      // response with `finishReason: 'unknown'`, the run was journaled as completed, and the caller
      // had no way to tell the two apart. The framework already knows which happened; it just was
      // not saying. Additive field, so existing clients are unaffected.
      // `replayedToolCalls` rides along for the same reason as finishReason: the engine knows this
      // answer came from the journal instead of executing (replay-disclosure envelope), and a UI that
      // wants to badge it should not have to infer it from prose. Additive; absent on fresh work.
      return stampRunHeaders(
        c.json({ ok: true, runId, text: r.text, interrupts: r.interrupts, finishReason: r.finishReason, ...((r as { replayedToolCalls?: unknown[] }).replayedToolCalls?.length ? { replayedToolCalls: (r as { replayedToolCalls?: unknown[] }).replayedToolCalls } : {}) }),
        runId,
        prior,
      );
    } catch (e: any) {
      // The correlation handle rides on refusals too: a caller who named work and got a 409 has no
      // other way to learn which run it collided with. Not on `run_not_found`: there is no run to
      // correlate, and the gate's answer for the same case carries none.
      const res = await endResponse(c, e, declared, { runId, journal: rawOf(s).journal as Journal }) ?? c.json({ error: errorTextOf(e) }, 400);
      return endAnswerOf(e)?.hidden ? res : stampRunHeaders(res, runId);
    }
  });

  app.post('/agents/:name/resume', async (c) => {
    if (!(await allowP(c.req.raw, 'agents:run'))) return deny(c.req.raw, 'write');
    const name = c.req.param('name');
    const parsed = await readSignedBody(c); // F1: A2A signature enforced here too
    if ('denied' in parsed) return parsed.denied;
    const body = parsed.body as any;
    if (!body.runId) return c.json({ error: 'runId required' }, 400);
    const limits = requestBody('resume', body, serverLimits);
    if ('error' in limits) return c.json({ error: limits.error, ...(limits.code ? { code: limits.code } : {}) }, 400);
    const s = await scope(c);
    if ('error' in s) return c.json({ error: s.error }, s.status);
    const gated = agentGate(c, name, s.orgId);
    if (gated) return gated;
    const approvalDenied = await agentApprovalGate(c, name);
    if (approvalDenied) return approvalDenied;
    // Resume needs the same resource gate the other five endpoints have, and it needs it MORE than
    // they do: the body carries `approvals`, so a caller who is denied /run could otherwise resume a
    // run someone else started and approve the exact tool call the human gate had stopped. Denying
    // the cheap path while leaving the dangerous one open is the wrong way round.
    const resourceDenied = await resourceGate(c, principalOf(c.req.raw), { type: 'agent', id: name }, 'run');
    if (resourceDenied) return resourceDenied;
    // …and the FREE-tier half of the same concern. `resourceGate` is the paid FGA surface; a deployment
    // without it had nothing here at all, so one end user could resume another's run — and `approvals`
    // is exactly the field that decides a tool call a human gate had stopped. The caller states whose
    // run it believes this to be (`?resourceId=`, or `resourceId` in the body it is already sending)
    // and is refused when the run says otherwise. Unstated stays permitted: see ownershipDenied.
    { const denied = clientSubjectDenied(c, body.resourceId); if (denied) return denied; }
    // A resume needs a run. One that does not exist is a 404 — and so, for a caller who is not staff, is
    // one that is someone else's (`asMissing`), so the two cannot be told apart.
    const missingRun = () => runNotFoundResponse(c);
    const access = await runAccess(c, s, String(body.runId), body.resourceId);
    // A run retention SWEPT is not an unknown id: its tombstone says it existed, and the engine says so as
    // `run_swept` (409) — the same answer `/run` and `/stream` give — instead of a 404.
    if (access.decision === 'missing') {
      const tomb = await readRunTombstone(rawOf(s).journal as Journal, String(body.runId));
      if (tomb === undefined) return missingRun();
      return await endResponse(c, sweptRunRefusal(String(body.runId), tomb, isDerivedRunId(String(body.runId))).error, undefined, { runId: String(body.runId), journal: rawOf(s).journal as Journal }) ?? missingRun();
    }
    if (access.decision === 'deny') return runRefused(c, String(body.runId), access.owner);
    const owner = access.owner;
    if (owner.state !== 'owned') return missingRun(); // `allow` is only ever given for a run that exists
    // …and the half of the same rule that no declaration can satisfy. The gate above asks about the
    // subject the CALLER STATED; this one asks the question the engine asks on every other route and
    // cannot ask on this one, because the identity this route seals is the run's own. See
    // actorParityDenied — measured, `/run` answered 409 and `/resume` answered 200 to the same caller.
    { const denied = await actorParityDenied(c, s, body.runId, missingRun); if (denied) return denied; }
    // CONSISTENT with H2/1.3: only a REAL resume (there's a trace in the journal) skips the budget
    // gate — otherwise this endpoint would be an unlimited backdoor (bypassing the quota with a
    // traceless/made-up runId). Without a trace (typo/abuse) it's ENFORCED normally; input also comes
    // back empty and the request fails harmlessly.
    if (!(await priorWork(rawOf(s).journal as RawJournal, body.runId, owner))) {
      const over = await budgetGate(c, s);
      if (over) return over;
    }
    // The run's thread, from the owner read the gate already made. The prompt is NOT re-sent: the
    // engine continues an existing run from its own recorded input. Re-sending it made the recorded
    // input look like this request's input, so the caller-system-message rule refused a run the host
    // had started with a system message of its own.
    const input: any = owner.record ?? {};
    try {
      const r = await s.gnl.run(name, {
        runId: body.runId,
        approvals: body.approvals,
        ...answererOfRequest(c),
        // Sealed like run and stream. This path built the context by hand and therefore carried
        // neither `__gnl_resourceId` nor `__gnl_threadId`, so a dynamic `system`/`model`/`tools`
        // function saw an identity on a fresh run and none on the resume of that same run — the two
        // halves of one conversation disagreeing about who the caller is.
        // Sealed with the run's RECORDED owner (`runOwnerOf`), for the same reason the threadId
        // below comes from the frozen input: a resume is self-contained, and the second half
        // of a conversation must not change owner. It is also who the engine runs an existing run as
        // (`actingCaller`), so the seal and the engine agree — staff resuming Ayşe's run runs it as
        // Ayşe. Read through the one reading, so an unstamped record names nobody here either.
        context: sealFor({}, owner.owner, s.orgId ?? principalOf(c.req.raw)?.orgId),
        limits: limits.value,
        // The threadId comes from `:input`: a resume is self-contained and the client does not
        // re-send it. Without it the registry's memory has no thread to append to — runDurable's
        // append is conditioned on `memory && threadId` — so the
        // assistant's reply to an approved call never entered the conversation. Measured: the user
        // asks for a charge, a human approves it, the charge goes through, and the thread still holds
        // only the user's message. The next turn's model sees no charge and no answer.
        ...(input.threadId ? { threadId: input.threadId } : {}),
      });
      // `finishReason` is here because without it an empty answer is unreadable. A run whose model
      // returned nothing answers 200 with `text: ""` — identical, on the wire, to a model that
      // legitimately chose to say nothing. Measured in the field: a provider returned an empty
      // response with `finishReason: 'unknown'`, the run was journaled as completed, and the caller
      // had no way to tell the two apart. The framework already knows which happened; it just was
      // not saying. Additive field, so existing clients are unaffected.
      // `replayedToolCalls` rides along for the same reason as finishReason: the engine knows this
      // answer came from the journal instead of executing (replay-disclosure envelope), and a UI that
      // wants to badge it should not have to infer it from prose. Additive; absent on fresh work.
      return c.json({ ok: true, runId: body.runId, text: r.text, interrupts: r.interrupts, finishReason: r.finishReason, ...((r as { replayedToolCalls?: unknown[] }).replayedToolCalls?.length ? { replayedToolCalls: (r as { replayedToolCalls?: unknown[] }).replayedToolCalls } : {}) });
    } catch (e: any) {
      return await endResponse(c, e, undefined, { runId: String(body.runId), journal: rawOf(s).journal as Journal }) ?? c.json({ error: errorTextOf(e) }, 400);
    }
  });

  /**
   * ── Liveness and readiness ──────────────────────────────────────────────────────────────────
   *
   * Deliberately UNAUTHENTICATED. Every orchestrator that would use these — Docker, Fly, Cloud Run,
   * Kubernetes, a load balancer — probes before it has, or ever will have, a credential. A health
   * check behind auth is a health check nothing can call.
   *
   * That makes what they SAY the design question. They report reachability and nothing else: no agent
   * names, no org information, no counts, no configuration. In particular `/ready` never returns the
   * underlying error text — a Postgres connection failure routinely carries the host, database and
   * user in its message, and this endpoint is world-readable. The operator gets the reason from the
   * logs; the probe gets a status code.
   *
   * TWO ROUTES, because they answer two different questions and conflating them causes the wrong
   * action:
   *   /health  — is this process alive? No I/O at all. A failing DEPENDENCY must not make an
   *              Orchestrator kill and restart a perfectly healthy process; restarting it does not
   *              Reconnect anyone's database.
   *   /ready   — can it serve? Touches the journal, so a process whose storage is unreachable is
   *              Pulled OUT of the load balancer while staying alive to recover.
   * Point liveness probes at the first and readiness/traffic probes at the second.
   */
  app.get('/health', (c) => c.json({ status: 'ok', uptimeSec: Math.floor(process.uptime()) }));

  /**
   * `/ready` is unauthenticated, so anyone who can reach the port decides how often it touches the
   * database. The read itself is cheap (5000 sequential in-memory gets ≈ 66ms), so this is not about
   * CPU — it is about what a BURST costs against a real database: each request is a real query, and
   * when storage HANGS each one parks an uncancelled promise, and its connection, for the whole 2s
   * budget. Two bounds, both closed over THIS app instance:
   *   - one probe in flight at a time — concurrent requests await the same promise, so a burst parks
   *     One connection rather than one per request;
   *   - a settled answer is reused for 1s. Readiness probes fire on second-scale periods (Kubernetes'
   *     PeriodSeconds defaults to 10, Fly and Cloud Run sit in the same range), so a 1s window changes
   *     No orchestrator's view of this process while collapsing any burst to ≤1 query per second.
   * Deliberately NOT module-level state: `createRestApi` can be called more than once in a process
   * (tests do, and so does anyone mounting two APIs over different storage), and two apps sharing one
   * cache would answer for each other's journal.
   * The 2s budget and the response contract are unchanged by any of this.
   */
  const readyBudgetMs = 2_000;
  const readyCacheMs = 1_000;
  // The warning is one line per FAILED probe, and a failing probe is exactly the moment an unauthenticated
  // caller can repeat cheaply — an outage plus a probe loop (or a hostile client) turns the operator's log
  // into noise that hides the first, useful line. 30s is the shortest interval that still keeps the failure
  // visible in a log tail while surviving an hour of outage in ~120 lines. The first failure after a quiet
  // period always warns again, so a recurrence is never silent.
  const readyWarnEveryMs = 30_000;
  let readyCache: { at: number; ok: boolean } | undefined;
  let readyInFlight: Promise<boolean> | undefined;
  let readyWarnedAt = 0;

  /** Resolves the readiness answer, from cache, from a probe already running, or from a new one. */
  const probeReady = (): Promise<boolean> => {
    // Date.now rather than a timer so the window is readable — and testable — without a clock of its own.
    if (readyCache && Date.now() - readyCache.at < readyCacheMs) return Promise.resolve(readyCache.ok);
    if (readyInFlight) return readyInFlight;
    const probe = (async () => {
      // B1 (IN6, D:7533; CHANGELOG A12): the store answers `ping`. The port is found through THE STRUCTURAL
      // LINK, read as the packages that do not reach durable's internals read it (store/link.ts
      // `structuralPortOf`). A journal with no port (a hand-made one, a wrapper) has no store to ask: not ready.
      let port: { store?: { ping?: () => Promise<void> } } | undefined;
      try {
        const link = (baseJournal as unknown as Record<symbol, ((g: unknown) => unknown) | undefined>)[Symbol.for('@gnldev/durable.storeLink')];
        port = link?.(baseJournal) as typeof port;
      } catch { port = undefined; }
      if (typeof port?.store?.ping !== 'function') return false;
      await port.store.ping();
      return true;
    })();
    let timer: ReturnType<typeof setTimeout> | undefined;
    // Bounded on purpose: an unreachable database usually HANGS rather than refusing, and a probe that
    // hangs is read as a timeout by some orchestrators and as success by others. Answer either way.
    const timeout = new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), readyBudgetMs); });
    // Assigned synchronously — anything that arrives before the race settles must find this promise.
    readyInFlight = Promise.race([probe.catch(() => false), timeout]).then((ok) => {
      if (timer) clearTimeout(timer);
      readyCache = { at: Date.now(), ok };
      readyInFlight = undefined;
      return ok;
    });
    return readyInFlight;
  };

  app.get('/ready', async (c) => {
    const ok = await probeReady();
    if (!ok) {
      // The reason stays in the logs; the response says only that storage is not reachable.
      const now = Date.now();
      if (now - readyWarnedAt >= readyWarnEveryMs) {
        readyWarnedAt = now;
        console.warn('@gnldev/server: readiness probe failed — the journal did not answer within ' + readyBudgetMs + 'ms (repeats suppressed for ' + readyWarnEveryMs / 1000 + 's)');
      }
      return c.json({ status: 'unavailable', storage: 'unreachable' }, 503);
    }
    return c.json({ status: 'ready' });
  });

  // Metadata list of registered agents (for the client/playground agent selector).
  // Org-scoped: an org-bound caller only sees GLOBAL agents + agents whose `orgs` include their org.
  app.get('/agents', async (c) => {
    if (!(await allowP(c.req.raw, 'catalog:read'))) return deny(c.req.raw, 'read');
    const s = await scope(c);
    if ('error' in s) return c.json({ error: s.error }, s.status);
    return c.json(listAgentMeta(config, s.orgId));
  });

  // ── Agent approval registry (governance surface — see RestApiOptions.requireAgentApproval) ──────
  // Platform-level: "should this code-agent serve AT ALL" is never a per-org decision, so every endpoint
  // here is platform-admin gated (requirePlatformAdmin) REGARDLESS of whether requireAgentApproval is
  // turned on — an operator can review/approve agents ahead of flipping the enforcement flag.
  app.get('/agents/registry', async (c) => {
    if (!(await allowP(c.req.raw, 'catalog:read'))) return deny(c.req.raw, 'read');
    { const denied = requirePlatformAdmin(c, 'an org-bound identity cannot view the agent registry (operator required)'); if (denied) return denied; }
    await agentRegistryBoot;
    try {
      return c.json(await listAgentRegistry(registryJournal));
    } catch (e: any) {
      return c.json({ error: errorTextOf(e) }, 501);
    }
  });

  app.post('/agents/registry/:name/approve', async (c) => {
    if (!(await allowP(c.req.raw, 'agents:approve'))) return deny(c.req.raw, 'write');
    { const denied = requirePlatformAdmin(c, 'an org-bound identity cannot approve an agent (operator required)'); if (denied) return denied; }
    await agentRegistryBoot;
    const name = decodeURIComponent(c.req.param('name'));
    const parsedBody = await jsonBody(c); if (!parsedBody.ok) return parsedBody.response;
    const body = parsedBody.value as { note?: string };
    const rec = await approveAgent(registryJournal, name, actorOf(c), body.note);
    await audit(c, undefined, 'agent.approve', name, body.note !== undefined ? { note: body.note } : undefined);
    return c.json({ ok: true, record: rec });
  });

  app.post('/agents/registry/:name/block', async (c) => {
    if (!(await allowP(c.req.raw, 'agents:block'))) return deny(c.req.raw, 'write');
    { const denied = requirePlatformAdmin(c, 'an org-bound identity cannot block an agent (operator required)'); if (denied) return denied; }
    await agentRegistryBoot;
    const name = decodeURIComponent(c.req.param('name'));
    const parsedBody = await jsonBody(c); if (!parsedBody.ok) return parsedBody.response;
    const body = parsedBody.value as { note?: string };
    const rec = await blockAgent(registryJournal, name, actorOf(c), body.note);
    await audit(c, undefined, 'agent.block', name, body.note !== undefined ? { note: body.note } : undefined);
    return c.json({ ok: true, record: rec });
  });

  // Streaming run: text-delta/tool-call/... SSE events, finally interrupt + done (same durability).
  app.post('/agents/:name/stream', async (c) => {
    if (!(await allowP(c.req.raw, 'agents:run'))) return deny(c.req.raw, 'write');
    const name = c.req.param('name');
    const parsed = await readSignedBody(c); // F1: A2A signature enforced here too
    if ('denied' in parsed) return parsed.denied;
    return streamDoor(c, name, parsed.body as any, ({ result, runId }) => {
      // Disconnect-recovery: the stream was asked for from the client's cursor (`Last-Event-ID`, sent
      // automatically by EventSource, or body.lastEventId) — it carries only what the client has not seen,
      // and every event's `id` is its place in the run's log (sse.ts).
      return pipeAgentStream(c, runId, result);
    });
  });

  // A RUN'S EVENTS — a run executes apart from the request that started it; any process serves its events
  // from the reader's cursor (`Last-Event-ID`), live until it ends or waits on a human.
  app.get('/runs/:id/events', async (c) => {
    if (!(await allowP(c.req.raw, 'runs:read'))) return deny(c.req.raw, 'read');
    const s = await scope(c);
    if ('error' in s) return c.json({ error: s.error }, s.status);
    const runId = decodeURIComponent(c.req.param('id'));
    { const d = clientSubjectDenied(c); if (d) return d; }
    // The same rule as GET /runs/:id: not yours and not there answer the same 404.
    if ((await runDecision(c, s, runId)) !== 'allow') return runNotFoundResponse(c);
    const after = cursorOf(c);
    let followed;
    try {
      followed = await s.gnl.follow(runId, after !== undefined ? { after } : {});
    } catch (e) {
      const r = await endResponse(c, e);
      if (r) return r;
      throw e;
    }
    return pipeAgentStream(c, runId, followed);
  });

  // THE OTHER WIRE FORMATS, on the same door. Registered here, after `/stream`, so a surface cannot
  // shadow a REST route — and refused at construction if it tries to take one of REST's own paths.
  for (const surface of opts.surfaces ?? []) {
    if (!surface.path.includes(':name')) throw new Error(`createRestApi: surface path '${surface.path}' must contain ':name' (the agent)`);
    if (['/agents/:name/run', '/agents/:name/resume', '/agents/:name/stream'].includes(surface.path)) {
      throw new Error(`createRestApi: surface path '${surface.path}' is a REST route; mount the surface on its own path (e.g. '/agents/:name/chat')`);
    }
    app.post(surface.path, async (c) => {
      if (!(await allowP(c.req.raw, 'agents:run'))) return deny(c.req.raw, 'write');
      const name = c.req.param('name') as string;
      const parsed = await readSignedBody(c);
      if ('denied' in parsed) return parsed.denied;
      let input: StreamSurfaceInput;
      try {
        input = await surface.decode(parsed.body ?? {}, c.req.raw);
      } catch (e: any) {
        return c.json({ error: errorTextOf(e) }, 400);
      }
      return streamDoor(c, name, { ...input }, ({ result, runId, threadId }) => surface.encode(result, { runId, threadId, c }));
    });
  }

  /**
   * The agent stream door: every gate between "a caller asked for a stream" and "the stream exists",
   * written once. `/agents/:name/stream` and every `surfaces` entry go through it; they differ only
   * in how the body was decoded and how the result is encoded.
   */
  async function streamDoor(
    c: Context,
    name: string,
    body: any,
    encode: (m: { result: any; runId: string; threadId?: string }) => Response,
  ): Promise<Response> {
    adoptIdempotencyKey(c, body);
    if (!body.runId && !body.workKey && !body.turnKey) return c.json({ error: NO_IDENTITY }, 400);
    const limits = requestBody('stream', body, serverLimits);
    if ('error' in limits) return c.json({ error: limits.error, ...(limits.code ? { code: limits.code } : {}) }, 400);
    const s = await scope(c);
    if ('error' in s) return c.json({ error: s.error }, s.status);
    const gated = agentGate(c, name, s.orgId);
    if (gated) return gated;
    const approvalDenied = await agentApprovalGate(c, name);
    if (approvalDenied) return approvalDenied;
    // P1.7: computed once here (was previously re-derived below) — also needed by the D4-FGA resourceGate
    // check right below, which runs AFTER the coarse allowP('agents:run') gate above.
    const principal = principalOf(c.req.raw);
    const resourceDenied = await resourceGate(c, principal, { type: 'agent', id: name }, 'run');
    if (resourceDenied) return resourceDenied;
    // WHOSE run this is — see the same lines in /agents/:name/run.
    const subject = resolveResourceId(kindOf(c), principal?.id, body.resourceId);
    if ('error' in subject) {
      const res = c.json({ error: subject.error }, 400);
      return subject.error === CLIENT_SUBJECT_REQUIRED ? refused(c, 'unauthenticated', res, CLIENT_SUBJECT_REQUIRED) : res;
    }
    const caller = callerOf(c, subject.resourceId);
    // A surface's turn key: a NAME when there is a subject to address it under, the raw id it has
    // always been otherwise (the standalone chat/agui regime, kept so an operator's playground turn
    // without a subject still runs).
    // The surface says what its turn name is made of (run.ts RUN_ID_NAMED_BY) — kept only where it becomes the raw id.
    let namedBy: unknown;
    if (!body.runId && !body.workKey && body.turnKey) {
      if (subject.resourceId) body.workKey = body.turnKey;
      else { body.runId = body.turnKey; namedBy = body[RUN_ID_NAMED_BY]; }
    }
    // WHICH RUN — the same resolution `/agents/:name/run` makes, and deliberately not a variation of
    // it: a rule that held on one of these two doors is a rule missing from the other.
    const identity = identityOrError(() => resolveWorkIdentity(`agent:${name}`, {
      ...(body.runId !== undefined ? { runId: body.runId } : {}),
      ...(body.workKey !== undefined ? { workKey: body.workKey } : {}),
      scopeKind: agentWorkScope(name),
      ...workAddressOf(caller),
      ...((s.orgId ?? principal?.orgId) ? { orgId: s.orgId ?? principal?.orgId } : {}),
      anonymous: 'refuse',
      surface: `POST ${c.req.routePath.replace(':name', name)}`,
    }));
    if ('error' in identity) return c.json({ error: identity.error }, 400);
    const runId = identity.runId!;
    const declared = identity.work?.workKey;
    { const denied = await threadOwnershipDenied(c, s, body.threadId, subject.resourceId); if (denied) return denied; }
    // KOŞUM SAHİPLİĞİ — `/resume`'un kapattığı deliğin aynısı buraya da geliyordu. Bu rotanın kendi
    // yorumu "aynı runId + approvals = resume niyeti" diyor (aşağıdaki bütçe kapısı da öyle
    // davranıyor), ama sahiplik yalnız THREAD üzerinden sorulup KOŞUM üzerinden hiç sorulmuyordu:
    // threadId gönderilmeyen bir istekte tek kapı da sessiz kalıyordu. Sömürü, sahipsiz doğan
    // koşumlara dayanıyordu — bu turda o üretim de kapandı (persistInput benimsenen sahibi yazıyor),
    // ama iki düzeltme birbirinin yerine geçmez: biri sahipsizliği azaltır, bu onu SORAR.
    { const a = await runAccess(c, s, runId, subject.resourceId); if (a.decision === 'deny') return runRefused(c, runId, a.owner); }
    // 1.3: resume intent via approvals+runId (a pending tool approval) → the budget gate is skipped
    // CONSISTENTLY with /agents/:name/resume (otherwise a pending interrupt in an over-budget
    // organization would never finish).
    if (!(await isResumeIntent(s, runId))) {
      const over = await budgetGate(c, s);
      if (over) return over;
    }
    let result: any;
    try {
      // P1.7: same identity-sealing as /agents/:name/run above — see sealRequestContext.
      result = await s.gnl.stream(name, {
        // The name when one was declared, the raw id otherwise — see the same line in /run.
        ...(declared !== undefined ? { workKey: declared } : { runId }),
        ...(namedBy !== undefined ? { [RUN_ID_NAMED_BY]: namedBy } : {}),
        prompt: body.prompt,
        messages: body.messages,
        threadId: body.threadId,
        approvals: body.approvals,
        ...answererOfRequest(c),
        context: sealFor(
          // Not merged here, because sealRequestContext writes `org` itself from the server-derived
          // value. This is a simplification, NOT a fix: measured over 21 body shapes × 4 server states
          // — including a prototype-polluted body, a getter for `org`, a null-prototype object and an
          // empty-string orgId — the merge and the seal never disagree, because the seal's first act is
          // an unconditional delete that dominates anything written here. The security property lives
          // entirely in sealRequestContext; the earlier version of this comment claimed otherwise.
          body.context ?? {},
          caller,
          s.orgId ?? principal?.orgId,
        ),
        limits: limits.value,
        ...(limits.strictInput !== undefined ? { strictInput: limits.strictInput } : {}),
        ...(limits.stream ? { stream: limits.stream } : {}),
        // Same as /agents/:name/run: a disconnect ends this response's reading, not the run; only an
        // explicit cancel stops it. A reconnecting client sends its cursor and reads on from it.
        ...(cursorOf(c, body) !== undefined ? { after: cursorOf(c, body) } : {}),
      });
    } catch (e: any) {
      // As on `/run`: `run_not_found` names no run, so it carries no correlation header.
      const res = await endResponse(c, e, declared, { runId, journal: rawOf(s).journal as Journal }) ?? c.json({ error: errorTextOf(e) }, 400);
      return endAnswerOf(e)?.hidden ? res : stampRunHeaders(res, runId);
    }
    // `__gnlPriorRun` is streamDurable's own answer to the replay question (run.ts), so the streamed
    // path uses it rather than the pre-read: same question, asked by the code that already knows.
    return stampRunHeaders(
      encode({ result, runId, ...(body.threadId !== undefined ? { threadId: body.threadId } : {}) }),
      runId,
      (result as { __gnlPriorRun?: boolean })?.__gnlPriorRun === true,
    );
  }

  // Metadata list of registered workflows (name + steps + kind).
  app.get('/workflows', async (c) => ((await allowP(c.req.raw, 'catalog:read')) ? c.json(defaultInstance.gnl.listWorkflows()) : deny(c.req.raw, 'read')));

  // Run the workflow durably: {runId?, input}. If runId is given, it can be resumed with the same runId.
  app.post('/workflows/:name/run', async (c) => {
    if (!(await allowP(c.req.raw, 'workflow:run'))) return deny(c.req.raw, 'write');
    const name = c.req.param('name');
    if (!workflowNames.includes(name)) return c.json({ error: `workflow '${name}' not registered` }, 404);
    const parsed = await readSignedBody(c); // F1: A2A signature enforced here too
    if ('denied' in parsed) return parsed.denied;
    const body = parsed.body as any;
    const s = await scope(c);
    if ('error' in s) return c.json({ error: s.error }, s.status);
    // D4-FGA: runs AFTER the coarse allow(c,'write') gate above.
    const principal = principalOf(c.req.raw);
    const resourceDenied = await resourceGate(c, principal, { type: 'workflow', id: name }, 'run');
    if (resourceDenied) return resourceDenied;
    // KİMLİK KAPILARI. Bu rota ajan rotalarındaki üç kapının HİÇBİRİNE uğramıyordu, ve eksiklik
    // görünmüyordu çünkü iş akışı koşumları sahipsiz doğuyordu: sorulacak bir sahip yoktu. Sahip
    // kaydı geldi (registry.ts runWorkflowInner) — kapılar da gelmeli, yoksa yazılan sahibi kimse
    // sormuyor demektir.
    //
    // (a) A USER'S OWN NAME OVERRIDES THE BODY — otherwise Mallory writes the victim's name into the
    // body and the owner record becomes a tool for impersonation instead of a protection. Staff and
    // applications name the subject in the body; staff may name none, because an org-level workflow
    // ("nightly reconciliation") has no subject and this route's documented exemption keeps it so.
    const caller = callerOf(c, body.resourceId);
    const subject = userIdOf(caller);
    // WHICH RUN. The workflow door takes its scope PER CALL — unlike the agent doors, where it is the
    // agent's declaration — and this route passes the body's through, because a workflow has no
    // config site to declare it on and `workScope: 'org'` is the whole point of the jobs that arrive
    // here: a nightly reconciliation belongs to the installation, not to whoever's cron fired it.
    // The value is VALIDATED rather than coerced: an unrecognised string silently becoming
    // `'resource'` would be the quiet half of §6's asymmetry, and a typo is not a scope decision.
    if (body.workScope !== undefined && body.workScope !== 'resource' && body.workScope !== 'org') {
      return c.json({ error: "workScope must be 'resource' or 'org'" }, 400);
    }
    const identity = identityOrError(() => resolveWorkIdentity(`wf:${name}`, {
      ...(body.runId !== undefined ? { runId: String(body.runId) } : {}),
      ...(body.workKey !== undefined ? { workKey: body.workKey } : {}),
      scopeKind: (body.workScope as WorkScopeKind | undefined) ?? 'resource',
      ...workAddressOf(caller),
      ...((s.orgId ?? principal?.orgId) ? { orgId: s.orgId ?? principal?.orgId } : {}),
      // This door keeps its loud anonymous fallback — `runWorkflow` generates a name and says so.
      anonymous: 'allow',
      surface: `POST /workflows/${name}/run`,
    }));
    if ('error' in identity) return c.json({ error: identity.error }, 400);
    const runId = identity.runId;
    const declared = identity.work?.workKey;
    // (b) AYNI runId'yle YENİDEN GİRİŞ. Aşağıdaki H2 notu bu rotanın iş akışı için TEK resume
    // mekanizması olduğunu söylüyor: aynı runId = devam. Yani runId'yi bilen biri kurbanın koşumunu
    // sürdürüp dönen `steps[].output` içinde adım çıktılarını okuyabiliyordu — `/agents/:name/resume`
    // için kapatılan deliğin kelimesi kelimesine aynısı, komşu uçta. runId beyan edilmemişse
    // sorulacak bir koşum da yok (üretilen ad yepyeni).
    if (body.resume !== undefined) {
      // A RESUME NEEDS A RUN (0.7.0 release panel D-8). Without this, a resume naming an id that did not
      // exist ran the workflow with no input — a 400 carrying an internal TypeError, and a "completed"
      // run owned by the caller left in the listing. A missing run is a 404 and nothing is written; for
      // a caller who is not staff a foreign run is the same 404 (ADR-0001), as on `/agents/:name/resume`.
      if (!runId) return c.json({ error: 'resume needs the runId (or workKey) of the run to resume' }, 400);
      const a = await runAccess(c, s, runId, subject);
      if (a.decision === 'missing') return runNotFoundResponse(c);
      if (a.decision === 'deny') return runRefused(c, runId, a.owner);
    } else if (runId) {
      const a = await runAccess(c, s, runId, subject);
      if (a.decision === 'deny') return runRefused(c, runId, a.owner);
    }
    // The thread, as on the agent doors. This route took the body's `threadId` as given, so an end user
    // attached a workflow run to another user's thread — locking her out of it, and (the run being
    // his) taking her messages with his account when it was deleted.
    { const denied = await threadOwnershipDenied(c, s, body.threadId, subject); if (denied) return denied; }
    // H2: this endpoint with the same runId is the ONLY resume mechanism for a workflow. If runId is
    // given AND there's already a trace in the journal (suspended/paused) this is a resume → the budget
    // gate is skipped (new work is still ENFORCED).
    if (!(runId && (await isResumeIntent(s, runId)))) {
      const over = await budgetGate(c, s);
      if (over) return over;
    }
    // P0.4: register an org-scoped AbortController in the SAME `inflight` map used by agent runs, but
    // under a `wf:` sub-namespace — a client-supplied workflow runId and an agent runId could collide,
    // so keying them into the SAME bucket would let `/runs/:id/cancel` (agent-only) abort a workflow run
    // by accident. Only `POST /workflows/runs/:id/cancel` below targets this namespace; only registered
    // when body.runId is known (an auto-generated runId has no addressable key for a future cancel).
    const ctrl = new AbortController();
    const wfKey = runId ? 'wf:' + inflightKey(s, runId) : undefined;
    if (wfKey) registerInflight(wfKey, ctrl);
    try {
      const wfOpts = {
        // The name when the caller declared one, the raw id otherwise, nothing when neither — the
        // door's own anonymous fallback then mints (and announces) a name.
        ...(declared !== undefined
          ? { workKey: declared, ...(body.workScope ? { workScope: body.workScope as WorkScopeKind } : {}) }
          : runId ? { runId } : {}),
        // KİMLİK. İş akışı koşumları yapısal olarak sahipsiz doğuyordu ve bunun görünür sonucu şuydu:
        // `POST /workflows/runs/:id/cancel` sahiplik kapısını çağırıyor ama kapı sahibi hiç bulamıyor,
        // yani kontrol her zaman sessizce geçiyordu. Muafiyet ("org düzeyi iş, öznesi yok") ajan
        // İÇİNDEN doğan iş akışları için yanlış: o, belli bir kullanıcının koşumundan çıkıyor.
        // Beyan edilmezse hiçbir şey yazılmaz — muafiyet korunur, uydurulmuş sahip olmaz.
        // The CALLER, as the one mapping gave it — not a resourceId string re-read into one.
        caller,
        ...(body.threadId ? { threadId: String(body.threadId) } : {}),
        // (c) MÜHÜR — ajan rotalarındaki desenin aynısı (`sealRequestContext`). Gövdenin kendi
        // `context`'i BİLEREK alınmıyor: bu rota bugün onu hiç okumuyor, dolayısıyla mühürlenecek bir
        // sızma yüzeyi de yok; `body.context`'i buraya bağlamak, kapatmak için var olan yüzeyi ÖNCE
        // açmak olurdu. Mühürlenen tek şey sunucunun kendi türettiği kimlik — /agents/:name/resume
        // ile birebir aynı biçim. Motorun içindeki `serverIdentityOf` mühürlü değeri gövdeden gelene
        // tercih ediyor, yani thread sahiplik kapısı ve sahip kaydı aynı çifti görüyor.
        context: sealFor({}, caller, s.orgId ?? principal?.orgId),
        // P0.4 typed resume: `{ [waitId]: payload }` — journaled before any step runs (see waitForResume).
        ...(body.resume ? { resume: body.resume } : {}),
        // Composed with the client's disconnect signal — same non-destructive semantics as P0.2/P0.3 for
        // agent runs: an abort just stops new steps, the journal keeps whatever prefix already completed.
        signal: AbortSignal.any([c.req.raw.signal, ctrl.signal]),
      };
      const result = await s.gnl.runWorkflow(name, body.input, wfOpts);
      // The result already carries the id (the door generates one when nobody named anything), so
      // the header echoes THAT rather than the route's guess — the two agree, and only one of them
      // is authoritative.
      const res = c.json({ ok: true, ...result });
      const effective = (result as { runId?: string }).runId ?? runId;
      return effective ? stampRunHeaders(res, effective) : res;
    } catch (e: any) {
      const res = await endResponse(c, e, declared) ?? c.json({ error: errorTextOf(e) }, 400);
      return runId && !endAnswerOf(e)?.hidden ? stampRunHeaders(res, runId) : res;
    } finally {
      if (wfKey) unregisterInflight(wfKey, ctrl);
    }
  });

  /**
   * P0.4 the suspended/completed/canceled workflow-run query — every workflow run's status on the store (see
   * @gnldev/workflow's listWorkflowRuns), in the runs' birth order, newest first. Org-scoped via `scope(c)`/
   * `s.journal`: the store reads through that journal's port, bound to the organization.
   */
  app.get('/workflows/runs', async (c) => {
    if (!(await allowP(c.req.raw, 'runs:read'))) return deny(c.req.raw, 'read');
    const s = await scope(c);
    if ('error' in s) return c.json({ error: s.error }, s.status);
    const statusRaw = c.req.query('status');
    let status: WorkflowRunStatus['status'] | undefined;
    if (statusRaw != null) {
      status = WORKFLOW_RUN_STATUSES.find((s) => s === statusRaw);
      if (status === undefined) return c.json({ error: `invalid status '${statusRaw}' (expected one of ${WORKFLOW_RUN_STATUSES.join(', ')})` }, 400);
    }
    // WHOSE workflow runs — `/runs` next door does exactly this, and the two lists were reachable
    // with the SAME credential: the gate went onto the agent-run inventory and this one was left
    // showing every subject's row to anyone who could read. The exemption this route used to claim
    // ("org-level bookkeeping, not per-end-user") stopped being true the moment a workflow run
    // started carrying an owner.
    const resourceId = boundSubjectOf(c) ?? c.req.query('resourceId');
    // Before anything is read, for the reason the cancel route states: the requirement is about the
    // CREDENTIAL, not the target, so an application that has not said who it acts for must not learn
    // what exists.
    { const denied = clientSubjectDenied(c, resourceId); if (denied) return denied; }
    try {
      const runs = await listWorkflowRuns(s.journal, status ? { status } : {});
      if (!resourceId) return c.json(runs); // operatör: org boyunca çalışır, kimseyi adlandırmaz
      // WHOSE ROW: the gates' own answer, row by row — `runOwnerOf` (the one reading: the `_v` rule,
      // a record lost while rows remain) and `decideRunAccess` (the one rule), for the caller the list
      // is for. The status carries no subject; the owner is the run's (`runOwnerOf`).
      // This route used to read `resourceId` off that record by hand (M5): an unstamped record naming
      // Ayşe — staff's to every gate — was listed as hers, and a mutation letting ownerless rows in
      // failed no test. A row the gates would refuse this user is not in this user's list: ownerless,
      // unknown, lost-record and unreadable rows are all `deny` here, with no exception for staff —
      // staff asking for Ayşe's list asks for Ayşe's rows.
      const raw = rawOf(s).journal as RawJournal;
      const listFor = callerOf(c, resourceId);
      const mine: WorkflowRunStatus[] = [];
      for (const r of runs) {
        if (decideRunAccess(await runOwnerOf(raw, r.runId), listFor) === 'allow') mine.push(r);
      }
      return c.json(mine);
    } catch (e: any) {
      return c.json({ error: errorTextOf(e) }, 501);
    }
  });

  /**
   * P0.4: durably cancels a workflow run — reaches it on OTHER workers at its next step boundary (the
   * run's cancel flag is checked before EVERY step by run and runResumable), terminal (a canceled run refuses to
   * resume forever). Visibility: the run is a workflow run in this scope (a workflow status on the store, or a
   * workflow run's row executing before its first suspend) — anything else answers as a run that doesn't exist
   * IN THIS SCOPE (cross-org 404, same no-existence-leak pattern as
   * agentGate/`/runs/:id/cancel`). ALSO aborts any in-flight controller registered for this workflow run
   * (the `wf:`-namespaced bucket registered by POST /workflows/:name/run above) — best-effort, same
   * multi-worker honesty caveat as `/runs/:id/cancel`.
   */
  app.post('/workflows/runs/:id/cancel', async (c) => {
    if (!(await allowP(c.req.raw, 'run:cancel'))) return deny(c.req.raw, 'write');
    const runId = decodeURIComponent(c.req.param('id'));
    const s = await scope(c);
    if ('error' in s) return c.json({ error: s.error }, s.status);
    // BEFORE the visibility 404: the requirement is about the CREDENTIAL, not about the target, so a
    // client that names nobody must not get as far as learning whether a run exists. Ordered the other
    // way it answered 404-vs-403 to a caller who had not identified who it was acting for, which is a
    // (small) existence oracle handed out for free.
    { const denied = clientSubjectDenied(c); if (denied) return denied; }
    // Existence from the raw instance, as on `/runs/:id/cancel`: a stranger's run is the ownership 403
    // below, like every write — the view would turn it into a 404.
    const raw = rawOf(s).journal;
    // VISIBLE when the run is a workflow run in this scope: it has a workflow status (B8: a suspend writes its status
    // and its wait in one transaction, so a suspended run always has one), or it is a workflow run's row with none yet
    // (a run executing before its first suspend, canceled at its next step boundary; or one that ended, answered below).
    if ((await getWorkflowRunStatus(raw, runId)) === undefined) {
      const o = await runOwnerOf(raw as RawJournal, runId);
      if (o.state !== 'owned' || o.kind !== 'workflow') return runNotFoundResponse(c);
    }
    // Same expectation-check as the agent-run cancel next door — a workflow run carries an owner for
    // the same reason and stopping one is the same act.
    {
      const a = await runAccess(c, s, runId);
      if (a.decision === 'deny') return runRefused(c, runId, a.owner);
    }
    // D4-FGA: runs AFTER the coarse allow(c,'write') gate above.
    const resourceDenied = await resourceGate(c, principalOf(c.req.raw), { type: 'workflow', id: runId }, 'cancel');
    if (resourceDenied) return resourceDenied;
    // A WRITE decided on the truth: the raw journal, never the caller's view (whose reads hide rows).
    let cancelled: boolean;
    try {
      cancelled = await cancelWorkflowRun(raw, runId, {});
    } catch (e) {
      // A workflow run's row that has not started and holds no workflow record yet is not a workflow run to cancel.
      if ((e as { name?: unknown } | null)?.name === 'RunNotFoundError') return runNotFoundResponse(c);
      throw e;
    }
    // A run that had already ENDED (completed or failed) is not rewritten: nothing was written, nothing is aborted, and
    // the answer names the ending the run's own outcome records.
    if (cancelled) {
      const set = inflight.get('wf:' + inflightKey(s, runId));
      if (set) for (const ctrl of set) ctrl.abort();
    }
    await audit(c, s.orgId, 'workflow.cancel', runId, { cancelled });
    if (cancelled) return c.json({ ok: true, cancelled: true });
    const ended = (await readRunOutcome(raw as never, runId))?.status;
    return c.json({ ok: true, cancelled: false, note: `run already ${ended === 'failed' ? 'failed' : 'completed'}` });
  });

  /**
   * P0.3 GET /runs — paginated + filtered when any query param is given;
   * EXACTLY the legacy array response with NO params (backward compat — existing clients/tests that
   * assert on `runs[0].runId` etc. see byte-identical behavior).
   *   ?limit=      clamped to [1, 1000] (default 50 — same default every adapter's own listRuns uses)
   *   ?cursor=     opaque — pass back a page's `nextCursor` verbatim
   *   ?status=     'completed' | 'suspended' | 'failed' | 'running' | 'canceled' | 'pending' — else 400
   *   ?agent=      exact match against RunSummary.agent
   */
  app.get('/runs', async (c) => {
    if (!(await allowP(c.req.raw, 'runs:read'))) return deny(c.req.raw, 'read');
    const s = await scope(c);
    if ('error' in s) return c.json({ error: s.error }, s.status);
    const limitRaw = c.req.query('limit');
    const cursor = c.req.query('cursor');
    const statusRaw = c.req.query('status');
    const agent = c.req.query('agent');
    // Requests only, not the sub-agents they started (RunSummary.parentRunId) — what a person's run list
    // wants. Kept out of the shortcut's condition below so the array shape stays for a client that only
    // asks for this.
    const topLevelRaw = c.req.query('topLevel');
    if (topLevelRaw != null && topLevelRaw !== 'true' && topLevelRaw !== 'false') {
      return c.json({ error: `invalid topLevel '${topLevelRaw}' (expected true or false)` }, 400);
    }
    const topLevel = topLevelRaw === 'true';
    // WHOSE runs. An application credential serving many end users lists one user's runs with this;
    // it is the read half of the `resourceId` the run was started with (see resolveResourceId).
    // STRICT: bağlı kimlik kendi listesine iner ve beyanı EZER. Bu satır olmadan /threads'ten
    // silinen envanter buradan aynen okunuyordu — üstelik `threadId` + `resourceId` alanlarıyla,
    // yani kapanan deliğin HEDEF LİSTESİNİ geri veriyordu. Aynı sınıf, komşu uç: kapıyı üç yere
    // koyup dördüncüsünü atlamak, kapıyı hiç koymamakla aynı kapıdan geçilmesini engellemiyor.
    // The REQUEST's own word for the subject, kept apart from the RESOLVED one below: the legacy
    // shortcut keys on this, so the response SHAPE stays a fact about the request. Keyed on the
    // resolved subject it made the same parameterless URL answer an array to an operator and
    // `{items:[…]}` to a bound end user — and @gnldev/client's `listRuns()` casts to an array, so
    // turning on the switch that closes a leak broke the typed client for the caller it protects.
    const declaredResource = c.req.query('resourceId');
    const resourceId = boundSubjectOf(c) ?? declaredResource;
    // Checked BEFORE the no-params shortcut below, which is the branch that would otherwise hand a
    // client the whole organization's run list — the exact read this rule exists to scope.
    { const denied = clientSubjectDenied(c, resourceId); if (denied) return denied; }
    if (limitRaw == null && cursor == null && statusRaw == null && agent == null && declaredResource == null) {
      // Shape unchanged; the BOUND subject is still applied, because a stable shape that stopped
      // filtering would hand this caller the whole organization — see the line above.
      const rows = await s.journal.listRuns();
      return c.json(rows.filter((r) => (resourceId ? r.resourceId === resourceId : true) && (topLevel ? !r.parentRunId : true)));
    }
    // A list rather than a chain of !==: this validation has lagged the vocabulary at every widening
    // ('failed', then 'running', now 'canceled'), and a chain invites the next one. The message is
    // built from the same list, so it can never advertise a smaller vocabulary than it accepts.
    // A cursor the run listing cannot read is the caller's mistake, said as one — the listing itself
    // throws on it rather than serving page one again (run-cursor.ts in @gnldev/durable).
    if (cursor && !isRunCursor(cursor)) {
      return c.json({ error: `invalid cursor '${cursor}': pass back the nextCursor from the previous page verbatim (row-number cursors from 0.10 and earlier are no longer read)` }, 400);
    }
    const RUN_STATUSES = ['completed', 'suspended', 'failed', 'running', 'canceled', 'pending'] as const;
    let status: (typeof RUN_STATUSES)[number] | undefined;
    if (statusRaw != null) {
      if (!(RUN_STATUSES as readonly string[]).includes(statusRaw)) {
        return c.json({ error: `invalid status '${statusRaw}' (expected one of ${RUN_STATUSES.join(', ')})` }, 400);
      }
      status = statusRaw as (typeof RUN_STATUSES)[number];
    }
    const limit = limitRaw != null ? Math.max(1, Math.min(1000, Math.trunc(Number(limitRaw)) || 50)) : undefined;
    const q = {
      ...(limit != null ? { limit } : {}),
      ...(cursor ? { cursor } : {}),
      ...(status ? { status } : {}),
      ...(agent ? { agent } : {}),
      ...(resourceId ? { resourceId } : {}),
      ...(topLevel ? { topLevel } : {}),
    };
    const paged = (s.journal as Partial<JournalReader>).listRunsPaged;
    if (typeof paged === 'function') {
      return c.json(await paged.call(s.journal, q));
    }
    // P0.3 fallback: the scoped journal doesn't offer the paged capability (e.g. a bare custom
    // JournalReader) — apply the SAME filter+limit semantics over the legacy array instead of failing
    // the request. Honest cost: this materializes EVERY run before filtering/slicing (the array method
    // already does that internally); acceptable since it only triggers when the paged capability is
    // genuinely absent. `source` is intentionally NOT stamped on the response — the shape stays
    // identical to the paged branch above ({items, nextCursor}) so callers don't need to branch on it.
    const all = await s.journal.listRuns();
    return c.json(pageRunsFromArray(all, q));
  });

  /**
   * Cancels a run, in whichever process executes it (@gnldev/durable `gnl.cancel`): the durable cancel
   * record — which every executor obeys, and which refuses every later resume — and the holder told to
   * read it now. The answer says which happened: `cancel: 'delivered'` (it executed in THIS process and
   * was stopped now), `cancel: 'recorded'` (it executes in another process, which stops it at its next
   * event — at once when the processes share a signal — or nowhere), or `cancel: 'none'` with `ended`
   * (the run had already ended, `completed` or `failed`: nothing was changed, nothing was stopped). The
   * `?durable=` switch is gone: an in-process-only cancel stopped nothing a load balancer had sent
   * elsewhere, and said `ok`.
   */
  app.post('/runs/:id/cancel', async (c) => {
    if (!(await allowP(c.req.raw, 'run:cancel'))) return deny(c.req.raw, 'write');
    const runId = decodeURIComponent(c.req.param('id'));
    const s = await scope(c);
    if ('error' in s) return c.json({ error: s.error }, s.status);
    // Org-scope visibility: a run from another organization is invisible through THIS scope's prefixed
    // journal (withOrg strips/prefixes every key) — `:input` is written by every run() /stream() call
    // (persistInput, run.ts) so its absence means either the run never existed or it belongs to a
    // different organization; both cases return the SAME 404 (no existence leak, same pattern as agentGate).
    // BEFORE the visibility 404: the requirement is about the CREDENTIAL, not about the target, so a
    // client that names nobody must not get as far as learning whether a run exists. Ordered the other
    // way it answered 404-vs-403 to a caller who had not identified who it was acting for, which is a
    // (small) existence oracle handed out for free.
    { const denied = clientSubjectDenied(c); if (denied) return denied; }
    // Existence is asked of the raw instance: the caller's view hides a stranger's run, and this route
    // answers a stranger's run with the ownership 403 below, like every write, not with a 404.
    // Stopping someone else's work is a write, and an application credential serves many end users
    // under one token — so the SAME `?resourceId=` expectation the read path honours is honoured here.
    {
      const a = await runAccess(c, s, runId);
      if (a.decision === 'missing') return runNotFoundResponse(c);
      if (a.decision === 'deny') return runRefused(c, runId, a.owner);
    }
    // D4-FGA: runs AFTER the coarse allow(c,'write') gate above.
    const resourceDenied = await resourceGate(c, principalOf(c.req.raw), { type: 'run', id: runId }, 'cancel');
    if (resourceDenied) return resourceDenied;
    const cancel = await s.gnl.cancel(runId, { reason: 'api-cancel' });
    // A run that had already ENDED is not rewritten: nothing was recorded, and the answer names the ending.
    if (typeof cancel === 'object') {
      await audit(c, s.orgId, 'run.cancel', runId, { cancel: 'none', ended: cancel.ended });
      return c.json({ ok: true, cancel: 'none', ended: cancel.ended, note: `run already ${cancel.ended}: nothing was changed` });
    }
    await audit(c, s.orgId, 'run.cancel', runId, { cancel });
    return c.json(cancel === 'delivered'
      ? { ok: true, cancel }
      : { ok: true, cancel, note: 'not executing in this process: the cancel is recorded, and the process executing the run (if any) stops it at its next event' });
  });
  // Token-based usage report: total usage of the request scope (organization/shared) + effective limit.
  app.get('/usage', async (c) => {
    if (!(await allowP(c.req.raw, 'money:read'))) return deny(c.req.raw, 'read');
    // Spend is metered PER ORGANIZATION — there is no end-user dimension for a client credential to
    // name, so the rule that every client request names a subject cannot be satisfied here. That is
    // the answer, not an exception to work around: an application serving end users has no business
    // reading its customer's billing, and this route was the one place the client class could.
    // The same holds for an end user, which reads its own work and not its organization's bill.
    if (isClient(c)) return refused(c, 'rbac', c.json({ error: 'usage is organization-level: not available to a client credential' }, 403));
    if (kindOf(c) !== 'operator') return refused(c, 'rbac', c.json({ error: 'usage is organization-level: staff only' }, 403));
    const s = await scope(c);
    if ('error' in s) return c.json({ error: s.error }, s.status);
    // In root scope (org on), the per-org limit doesn't apply → only usage is reported, limit is null.
    const rootUnderOrg = !s.orgId && !!opts.org;
    const check = rootUnderOrg
      ? { exceeded: false, usage: await getOrgUsage(registryJournal, s.orgId, usageCostCache), limit: undefined }
      : await checkBudget(registryJournal, s.orgId, effectiveFallback(s.orgId), usageCostCache);
    const usage = check.limit ? check.usage : await getOrgUsage(registryJournal, s.orgId, usageCostCache);
    return c.json({ org: s.orgId ?? null, usage, limit: check.limit ?? null, exceeded: check.exceeded });
  });
  /**
   * `?resourceId=` here is a CHECK, not a filter: "I believe this run belongs to X — confirm it."
   *
   * It exists because the deployment shape this server is built for cannot answer that question on its
   * own. An application credential (the `client` class) serves many end users under ONE token, so the
   * caller's own identity says nothing about whose run this is; without an ownership check the
   * customer's backend has to keep a private runId→user table and trust itself to consult it on every
   * request. Passing the expectation and being refused is the cheaper, harder-to-forget shape.
   *
   * DELIBERATELY not fail-open on an absent expectation, and deliberately not fail-CLOSED on an absent
   * owner either: a run started before this field existed (or by a single-operator deployment that
   * never sets one) has no owner to compare against, and refusing those would break every existing
   * caller to protect data that has no subject. The rule is only: when BOTH sides are known and they
   * disagree, refuse. What that rules out is the mistake worth ruling out — a caller that DID state an
   * expectation being handed someone else's run anyway.
   */
  /**
   * Conversations, READ ONLY.
   *
   * The data was already here — every run with a `threadId` writes one — but only @gnldev/studio had
   * routes to it, so the API a customer's backend actually talks to could create a user's threads and
   * never list them. Serving a per-user conversation list meant either giving that backend a Studio
   * credential or keeping a parallel copy of the mapping.
   *
   * The write half (rename, delete, purge messages) deliberately stays in Studio: it is operator
   * surgery on stored history, not something an application does while serving a request.
   *
   * `?resourceId=` here is a FILTER, matching Studio's route of the same name — the underlying
   * `listThreads` has taken this argument since threads existed. Without it an org-scoped caller gets
   * its organization's threads, which is the same breadth `GET /runs` already answers with.
   */
  app.get('/threads', async (c) => {
    if (!(await allowP(c.req.raw, 'threads:read'))) return deny(c.req.raw, 'read');
    const s = await scope(c);
    if ('error' in s) return c.json({ error: s.error }, s.status);
    const memory = s.gnl.memory;
    // An empty list, not a 404/501: "this deployment keeps no conversations" and "this user has none"
    // are the same answer to the caller, and the route existing is what lets a client stop branching.
    { const denied = clientSubjectDenied(c); if (denied) return denied; }
    // STRICT: bağlı kimlik KENDİ listesini görür. Bu satır olmadan parametresiz istek
    // `listAllThreads()`e düşüyor ve tek çağrıda TÜM öznelerin envanterini veriyor — ölçüldü.
    const resourceId = boundSubjectOf(c) ?? (c.req.query('resourceId') || undefined);
    // Two METHODS, not one with an optional argument — see Memory.listThreads. Passing a bare string
    // to the one-resource method is what silently unfiltered @gnldev/studio's own thread list.
    if (resourceId) {
      if (!memory?.listThreads) return c.json([]);
      return c.json(await memory.listThreads({ resourceId }));
    }
    if (!memory?.listAllThreads) return c.json([]);
    return c.json(await memory.listAllThreads());
  });
  /**
   * A thread's messages. `?resourceId=` is a CHECK here rather than a filter — the same shape
   * `GET /runs/:id` uses, and for the same reason: the caller names the thread, so the only useful
   * question left is whether it belongs to who the caller thinks it does.
   *
   * Enforced against the THREAD's own record rather than a run's, because a thread outlives the run
   * that created it and is the thing being asked for. Silent when the store cannot answer who owns a
   * thread — a Memory implementation is free to omit `getThreadResource`, and a missing capability is
   * not evidence of a mismatch.
   */
  app.get('/threads/:id/messages', async (c) => {
    if (!(await allowP(c.req.raw, 'threads:read'))) return deny(c.req.raw, 'read');
    const s = await scope(c);
    if ('error' in s) return c.json({ error: s.error }, s.status);
    const memory = s.gnl.memory;
    if (!memory?.getMessages) return c.json([]);
    { const denied = clientSubjectDenied(c); if (denied) return denied; }
    const threadId = decodeURIComponent(c.req.param('id'));
    { const reserved = reservedThreadRefused(c, s, threadId); if (reserved) return reserved; }
    // STRICT: beklenti çağıranın BEYANI değil KİMLİĞİ. Beyan tek başına bir kontrol değildir —
    // saldırgan kurbanın adını yazınca eşleşme sağlanıyordu, yani kapı kendi anahtarını dağıtıyordu.
    const expected = boundSubjectOf(c) ?? c.req.query('resourceId');
    if (expected) {
      const o = await threadOwnerOf(rawOf(s).journal, rawOf(s).gnl.memory, threadId);
      // Names neither the real owner nor whether the thread exists — a caller guessing ids would
      // otherwise learn both from the refusal (same wording as the run-ownership check).
      if (o.owner && o.owner !== expected) return refused(c, 'ownership', c.json({ error: 'thread not found' }, 404));
    }
    // A caller who speaks for a user reads only that user's thread. Asked of OWNERSHIP, not of the
    // messages: a user's own empty thread is still theirs ([]), and a thread that is not theirs — or
    // has no owner, or a store that cannot say — is the same 404 as one that does not exist.
    const subject = viewSubjectOf(c);
    if (subject) {
      const raw = rawOf(s);
      const rawMemory = raw.gnl.memory!;
      let o: ThreadOwnership | undefined;
      try {
        o = await threadOwnerOf(raw.journal, rawMemory, threadId);
      } catch {
        o = undefined;
      }
      if (o?.owner !== subject) {
        const res = c.json({ error: 'thread not found' }, 404);
        // The same 404 either way; the record says which. A thread that exists and is not theirs is a refusal.
        return o?.exists ? refused(c, 'ownership', res) : res;
      }
    }
    return c.json(await memory.getMessages(threadId));
  });
  app.get('/runs/:id', async (c) => {
    if (!(await allowP(c.req.raw, 'runs:read'))) return deny(c.req.raw, 'read');
    const s = await scope(c);
    if ('error' in s) return c.json({ error: s.error }, s.status);
    const runId = decodeURIComponent(c.req.param('id'));
    { const d = clientSubjectDenied(c); if (d) return d; }
    // A run this caller may not read and a run that does not exist answer the SAME 404: a refusal
    // that differs from "not found" tells an id-guesser which ids are real.
    const notFound = () => runNotFoundResponse(c);
    // A caller who speaks for a user holds the subject view (see `scope`): its reader returns nothing
    // for a run that is not that user's, so the view alone decides. The gate stays for staff who
    // state an expectation (`?resourceId=`), which no view expresses.
    if (!viewSubjectOf(c) && (await runDecision(c, s, runId)) === 'deny') return notFound();
    const entries = await s.journal.readRun(runId);
    if (entries.length) return c.json(entries);
    // A run recorded WITHOUT steps (its first model call was refused) is listed by GET /runs, so it opens:
    // an empty list is its truthful journal. (A subject's view hides records that are not theirs, so this
    // read is the same ownership answer as above.)
    if (await isRunRecorded(s.journal, runId)) return c.json([]);
    // The view hid it, or there is nothing: the caller gets the same 404, and the record asks the raw
    // run which one it was (runAccess records a `deny` as the ownership refusal it is).
    if (viewSubjectOf(c)) await runDecision(c, s, runId);
    return notFound();
  });
  /**
   * Agent names FILTERED by the caller's org, exactly as `/agents` and `agentGate` filter them.
   *
   * `names` is every agent in the config, computed once at construction. Serving that verbatim handed
   * a caller from org B a complete list of org A's agent names, which is the one fact `agentGate` is
   * written to withhold — it answers the same 404 for "no such agent" and "not yours" precisely so a
   * non-owning org cannot learn an agent EXISTS. The schema route published the list next door.
   *
   * Built per request rather than once, because the answer depends on who is asking. Workflows have no
   * org dimension anywhere in the config, so `workflowNames` stays whole.
   */
  app.get('/openapi.json', async (c) => {
    if (!(await allowP(c.req.raw, 'catalog:read'))) return deny(c.req.raw, 'read');
    const s = await scope(c);
    if ('error' in s) return c.json({ error: s.error }, s.status);
    const visible = names.filter((n) => agentVisibleToOrg(config.agents?.[n] ?? {}, s.orgId));
    return c.json(buildOpenApi(visible, workflowNames, opts.title, (opts.surfaces ?? []).map((surface) => surface.path)));
  });

  return app;
}

export type { FetchHandler, RouteInfo } from './handler.js';
export { buildOpenApi } from './openapi.js';
// The edge's own codes, exported for the same reason durable exports its two maps: a check can
// enumerate them. The two limit codes are durable's `LIMIT_ERROR_CODES`. See edge-errors.ts.
export { EDGE_ERROR_CODES, type EdgeErrorCode } from './edge-errors.js';
export { pipeAgentStream, interruptsFromSteps, sseResponse } from './sse.js';

/**
 * The REST API as a fetch handler.
 *
 * Hono host:      app.mount('/api', createRestApi(config))
 * Anything else:  bridge it (see @gnldev/studio/node for the same job on the Studio side)
 * Standalone:     serve({ fetch: createRestApi(config).fetch })
 *
 * The `run?: never; agent?: never` is a guard, not decoration. Every field of `CreateGnlConfig` is
 * optional, so ANY object satisfies it — including the REGISTRY that `createGnl(config)` returns,
 * which is the one thing callers reach for by mistake (`createRestApi(gnl)` instead of
 * `createRestApi(config)`). It typechecked, started, and then answered every request from an empty
 * config: no agents, no journal, and nothing anywhere saying so. `run` and `agent` exist on the
 * registry and on no config, so naming them `never` rejects exactly that object and costs a real
 * config nothing. Documented because it was shipped wrong in the guide first, and because a
 * signature that looks decorative is the kind that gets "simplified" away.
 */
/**
 * Every option `createRestApi` takes in its SECOND argument, by name. Pinned to `RestApiOptions` just
 * below: an option added to the interface and not here fails `pnpm typecheck`.
 */
export const REST_API_OPTION_KEYS = doorOptionKeys<RestApiOptions>()([
  'title', 'auth', 'allowOpenAccess', 'allowedHosts', 'allowCrossSite', 'org', 'budgets', 'limits',
  'a2aSecret', 'resourceAuth', 'requireAgentApproval', 'protectionsBanner', 'surfaces', 'cors',
]);
/**
 * Options a project's gnl.config also carries for `gnl dev`, which passes that config here whole.
 * Not `auth`: whoever passes a config carrying `auth` passes the provider in the options too (gnl dev
 * and the scaffold do, and the both-places rule accepts that); a config with `auth` and options
 * without it is an API served open, which is the case this refusal exists for.
 * `limits` is the engine's own too (`createGnl({ limits })`): given in the config, it is this door's
 * server-side bound as well (a request may only tighten it), and the options' `limits` win field by field.
 */
const SHARED_WITH_DEV_CONFIG: ReadonlySet<string> = new Set(['title', 'surfaces', 'limits']);
/** Door options that are also the engine's: kept in the config createGnl is handed. */
const ENGINE_NAMES_TOO: ReadonlySet<string> = new Set(['limits']);

const ORG_OPTION_NAMES = optionNames<OrgOptions>()(['resolve', 'required', 'requireRegistration', 'maxInstances']);
const BUDGETS_NAMES = optionNames<NonNullable<RestApiOptions['budgets']>>()(['default', 'perOrg']);
const CORS_NAMES = optionNames<NonNullable<RestApiOptions['cors']>>()(['origins', 'maxAge']);

/** The bags inside createRestApi's options, each by its own reader; the run limits by the engine's. */
function refuseRestOptionNames(opts: RestApiOptions): void {
  refuseUnknownNames('createRestApi: org', opts.org, ORG_OPTION_NAMES);
  refuseUnknownNames('createRestApi: budgets', opts.budgets, BUDGETS_NAMES);
  refuseBudgetLimitNames('createRestApi: budgets.default', opts.budgets?.default);
  for (const [org, limit] of Object.entries(opts.budgets?.perOrg ?? {})) refuseBudgetLimitNames(`createRestApi: budgets.perOrg.${org}`, limit);
  refuseRunLimitNames('createRestApi: limits', opts.limits);
  refuseUnknownNames('createRestApi: cors', opts.cors, CORS_NAMES);
}

/**
 * The engine's part of a config that also carries this door's options. A project's gnl.config does
 * (gnl dev passes it whole); `refuseMisplacedOptions` has already made sure each such name is either
 * shared or given in the options too, so dropping them here loses nothing — and createGnl, which
 * refuses a name it does not take, is handed only its own.
 */
function engineConfigOf<C extends object>(config: C): C {
  const names = new Set<string>(REST_API_OPTION_KEYS.filter((k) => !ENGINE_NAMES_TOO.has(k)));
  if (!Object.keys(config).some((k) => names.has(k))) return config;
  return Object.fromEntries(Object.entries(config).filter(([k]) => !names.has(k))) as C;
}


export function createRestApi(
  config: CreateGnlConfig & { run?: never; agent?: never },
  opts: RestApiOptions = {},
): FetchHandler {
  refuseMisplacedOptions('createRestApi', config, opts, REST_API_OPTION_KEYS, SHARED_WITH_DEV_CONFIG);
  refuseRestOptionNames(opts);
  const provider = normalizeAuth(opts.auth);
  const app = restApiApp(engineConfigOf(config), opts);
  const routed = toFetchHandler(app);
  const handler = provider?.onDecision ? withDecisions(routed, provider) : routed;
  const out = opts.cors ? withCors(handler, opts.cors) : handler;
  // Graceful drain (SIGTERM): the PROCESS's (@gnldev/durable drainProcess) — no new run (503), the
  // running tool finishes, no new step, runs released; the queue and the scheduler take nothing new.
  return Object.assign(out, { drain: (o?: DrainOptions) => drainProcess(o) });
}

/**
 * THE OUTCOME, reported once per request when it has been answered (@gnldev/auth `onDecision`).
 *
 * The provider's `authorize` is asked before this package's own gates — ownership, organization,
 * resource — so its verdict is not what the caller got: measured, `GET /runs/<another user's run>`
 * answered 404 while the record written from `authorize` said allowed. Each gate that refuses records
 * why (`refused` / `markRefusal`), and this reports the status the caller actually got.
 *
 * Around the handler rather than an `app.use('*')`: the route inventory stays a list of routes (this
 * package registers no `ALL` entries). A record that cannot be written withholds the response.
 */
function withDecisions(h: FetchHandler, provider: AuthProvider): FetchHandler {
  const call = async (req: Request, ...rest: unknown[]): Promise<Response> => {
    const res = await h(req, ...rest);
    try {
      await settleDecision((d) => provider.onDecision!(d), req, res.status);
    } catch (err) {
      return decisionNotRecorded(err);
    }
    return res;
  };
  return Object.assign(call, { fetch: call, routeTable: h.routeTable });
}

/**
 * CORS around the whole handler, OUTSIDE routing: a preflight is answered before any gate (it carries
 * no credential by specification — gating it is a 401 the browser reports as a CORS failure), and the
 * route inventory stays a list of routes. Bearer credentials only, so no `Allow-Credentials`, ever.
 */
function withCors(h: FetchHandler, cfg: NonNullable<RestApiOptions['cors']>): FetchHandler {
  const allowedOrigin = (origin: string | null): string | undefined =>
    !origin ? undefined : cfg.origins === '*' ? '*' : cfg.origins.includes(origin) ? origin : undefined;
  const call = async (req: Request, ...rest: unknown[]): Promise<Response> => {
    const allowed = allowedOrigin(req.headers.get('origin'));
    if (req.method === 'OPTIONS' && req.headers.has('access-control-request-method')) {
      const headers = new Headers({ Vary: 'Origin' });
      if (allowed) {
        headers.set('Access-Control-Allow-Origin', allowed);
        headers.set('Access-Control-Allow-Methods', 'GET, POST, DELETE');
        headers.set('Access-Control-Allow-Headers', 'authorization, content-type, idempotency-key, last-event-id, x-gnl-org');
        headers.set('Access-Control-Max-Age', String(cfg.maxAge ?? 600));
      }
      return new Response(null, { status: 204, headers });
    }
    const res = await (h as (r: Request, ...a: unknown[]) => Promise<Response>)(req, ...rest);
    if (!allowed) return res;
    // A new Response rather than mutating: a response's headers may be immutable (one produced by fetch).
    const headers = new Headers(res.headers);
    headers.set('Access-Control-Allow-Origin', allowed);
    headers.set('Access-Control-Expose-Headers', 'X-Gnl-Run-Id, X-Gnl-Idempotency-Status, Retry-After');
    headers.append('Vary', 'Origin');
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
  };
  return Object.assign(call, { fetch: call, routeTable: (h as { routeTable?: unknown }).routeTable }) as unknown as FetchHandler;
}
