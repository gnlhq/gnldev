// The one reading every standalone door makes of a request: who is calling, as the engine's caller.
//
// A door (the chat and AG-UI routes, an MCP server) has a web Request and the application's `identify`.
// It asks `identify` once and maps the answer with `engineCallerOf` — the one mapping (ADR-0002) — so
// the same principal is the same caller whichever door the request came in through.
import { refuseUnknownNames, optionNames } from '@gnldev/options';
import type { AuthProvider, Principal } from './types.js';
import { callerKind, engineCallerOf, answererOf, type EngineCaller, type EngineAnswerer, type Identify } from './scope.js';
import { markRefusal, notePrincipal, noteVerdict, credentialRejected, CREDENTIAL_REJECTED } from './decision.js';
import { permissionContext } from './gate.js';
import { openSurfaceGuard } from './open-surface.js';
import { decideDoorAccess, warnOpenAccess, signedOutRefusal, type OpenAccessNotChosenError } from './closed-door.js';

/**
 * Why a door refuses an application that names no user. The sentence @gnldev/server answers an
 * application credential that sends no `resourceId`, so the doors have one vocabulary for it.
 */
export const APPLICATION_NAMES_NO_USER = 'resourceId is required: this request used an application credential and named no end user.';

/**
 * Why a door refuses a request whose credential the provider rejected (`markCredentialRejected`).
 * Sent with 401: the caller said who they are and it was not true, so serving them as anonymous would
 * quietly turn them into somebody else.
 */
export const CREDENTIAL_NOT_ACCEPTED = 'the credential this request carried was not accepted (revoked, expired, deleted or never issued). Send a valid one — or none, to call as an anonymous caller.';

export type RequestCaller =
  /** `principal` is what `identify` returned (undefined for an anonymous request); `caller` is the engine's. */
  | { principal: Principal | undefined; caller: EngineCaller }
  /**
   * Nothing runs. `status` 401: the request carried a credential the provider rejected. Absent (400):
   * an application that named no user, or a name no user can carry.
   */
  | { refused: string; status?: 401 };

/**
 * Who a request is, for the engine.
 *
 *   subject      → that user; a name in the request is ignored — a user speaks only for itself
 *   operator     → staff; a name in the request is ignored too — staff is staff, not a user
 *   application  → the user it names in `named`; REFUSED when it names nobody (never staff, never unknown)
 *   nothing      → unknown, which the engine keeps closed
 *
 * `named` is read for an application ONLY. It comes from the request, because an application is the one
 * caller trusted to say which of its users it acts for on each request — the same rule, and the same
 * field (`resourceId`), as @gnldev/server's REST routes. The organization always comes from the
 * principal, never from the request.
 *
 * `identify` absent means the door was built without one: every request is unknown.
 */
export async function callerOfRequest(identify: Identify | undefined, req: Request, named?: unknown): Promise<RequestCaller> {
  const principal = (await identify?.(req)) ?? undefined;
  // Noted for the door's `onDecision` (settleDecision): the record names who asked, whatever came of it.
  notePrincipal(req, principal);
  // A credential was presented and rejected: refused, not served as anonymous. Only a provider that
  // noted it says so — `identify: () => undefined` reads no credential and keeps every caller anonymous.
  if (!principal && credentialRejected(req)) {
    markRefusal(req, 'unauthenticated', { detail: CREDENTIAL_REJECTED });
    return { refused: CREDENTIAL_NOT_ACCEPTED, status: 401 };
  }
  if (callerKind(principal) === 'application') {
    const caller = engineCallerOf(principal, typeof named === 'string' ? named : undefined);
    if (caller.kind === 'user') return { principal, caller };
    markRefusal(req, 'unauthenticated', { detail: APPLICATION_NAMES_NO_USER });
    return { refused: APPLICATION_NAMES_NO_USER };
  }
  return { principal, caller: engineCallerOf(principal) };
}

/**
 * The provider's `authorize`, as a door takes it: `authorize: (p, req, ctx) => auth.authorize(p, req, ctx)`.
 * The same function @gnldev/server and @gnldev/studio ask through `makeGate`, so a role means the same
 * thing on every door that is handed it.
 */
export type Authorize = AuthProvider['authorize'];

/** The permission running an agent takes: the one @gnldev/server's run, stream and surface routes ask. */
export const AGENTS_RUN = 'agents:run';

/**
 * May this caller do `permission` on this door? Asked ONLY when the door was handed `authorize`: a door
 * built with `identify` alone keeps checking identity and ownership, and no roles.
 *
 * The context is `permissionContext`, the one `makeGate().allowP` asks with, so an RBAC provider matches
 * the exact permission and a free provider reduces it to read/write. The verdict is noted for the door's `onDecision`, which then
 * records a refusal as `rbac` (or `unauthenticated`), as @gnldev/server's gate does.
 *
 * Returns undefined when allowed, or what to answer with.
 */
export async function authorizeDoorRequest(
  authorize: Authorize | undefined,
  principal: Principal | undefined,
  req: Request,
  permission: string,
): Promise<{ refused: string; status: 401 | 403 } | undefined> {
  if (!authorize) return undefined;
  const ctx = permissionContext(req, permission);
  const decision = await authorize(principal ?? null, req, ctx);
  noteVerdict(req, ctx, decision);
  if (decision.allow) return undefined;
  return { refused: decision.reason ?? `permission denied: ${permission}`, status: decision.status ?? (principal ? 403 : 401) };
}

export interface DoorGateOptions {
  /** How the door is built, for every refusal's way through — e.g. `'createChatRoute'`. */
  door: string;
  /** The door's `identify`. Without it every request is anonymous. */
  identify?: Identify;
  /** The door's `authorize`; asked only when the door passes a `permission`. */
  authorize?: Authorize;
  /** The host rule's list (`makeGate`'s `allowedHosts`; GNL_ALLOWED_HOSTS adds to it). */
  allowedHosts?: readonly string[] | true;
  /** `true` for a door other sites are meant to embed: lifts the cross-site check only. */
  allowCrossSite?: boolean;
  /**
   * `true` serves callers with no identity: the ONE named choice (closed-door.ts). Without it a door with no
   * `identify` refuses to be built, and a request `identify` names nobody for is answered 401. With it the
   * door is built, warns once at startup, and serves such a request under the host rule and the cross-site check.
   */
  allowOpenAccess?: boolean;
  /**
   * The REST mount that replaces this door, e.g. `'createRestApi(config, { auth, surfaces: [chatSurface()] })'`.
   * Named in the refusal of a door that has no `identify` — a way out that needs no provider of its own.
   */
  restMount?: string;
  /**
   * An MCP server is built before anyone says over which transport it is served, and over stdio or in
   * process the client spawned this process: its process boundary is the trust boundary, and no identity
   * is correct. `true` moves the refusal from where the door is built to the message that arrives in an
   * HTTP request (`ask.http`) — `admit` throws `OpenAccessNotChosenError` for it — and the warning of
   * `allowOpenAccess: true` to `access.warn()`, which the host prints where it is served over HTTP.
   */
  processBoundary?: boolean;
  /**
   * Print this door's protections when it is built (default `true`), as @gnldev/server prints its own —
   * to standard error (`printProtections`). `false` when something else already prints them.
   */
  protectionsBanner?: boolean;
  /**
   * When the host and cross-site rows are NOT checked, said on the block itself — a door that also
   * serves messages with no HTTP request (MCP over stdio, a call in process) has nothing to read them
   * from, and a `✓` with no qualifier would claim a check that never runs there.
   */
  uncheckedWhen?: string;
}

/**
 * Where every door's protections block goes: standard error, the stream for diagnostics. Not standard
 * output — an MCP server over stdio speaks JSON-RPC on it, and a CLI's output may be piped into another
 * program. Measured: a stdio MCP server built with `createMcpServer` put 4 non-JSON lines on the
 * JSON-RPC channel, and the MCP SDK's client reported 4 parse errors before `initialize`. One function,
 * so the doors and @gnldev/server cannot disagree about it.
 */
export function printProtections(lines: readonly string[]): void {
  console.error(lines.join('\n'));
}

/**
 * The protections only the door decides, one line each: whether callers are named, which hosts an
 * anonymous caller may address it by, and whether another site may call it from a browser. @gnldev/
 * server printed its matrix at startup and the standalone doors (chat, AG-UI, MCP, A2A) printed
 * nothing, so how a door was protected was visible only by reading the code that built it.
 */
export function doorProtectionLines(opts: Pick<DoorGateOptions, 'door' | 'identify' | 'allowedHosts' | 'allowCrossSite' | 'uncheckedWhen'>): string[] {
  const hosts = opts.allowedHosts === true
    ? '○ host rule    any host — `allowedHosts: true`'
    : opts.allowedHosts?.length
      ? `✓ host rule    anonymous callers: localhost, IP addresses, ${opts.allowedHosts.join(', ')} (+ GNL_ALLOWED_HOSTS)`
      : '✓ host rule    anonymous callers: localhost and IP addresses only (+ GNL_ALLOWED_HOSTS)';
  return [
    `gnl ${opts.door} — door protections   ✓ on · ○ off`,
    opts.identify
      ? '  ✓ identity     `identify` names each caller; a named caller skips the two rows below'
      : '  ○ identity     no `identify` — every caller is anonymous and runs as nobody',
    `  ${hosts}`,
    opts.allowCrossSite
      ? '  ○ cross-site   another site may call it from a browser — `allowCrossSite: true`'
      : '  ✓ cross-site   refused for anonymous callers from another site',
    ...(opts.uncheckedWhen ? [`  · not checked  host rule and cross-site, for ${opts.uncheckedWhen}`] : []),
  ];
}

/** What a door answers when it refuses: the status and the JSON body. */
export interface DoorRefusal {
  status: number;
  body: { error: string; code?: string; host?: string };
}

export type DoorAdmission =
  /** `answerer`: who is answering any `approvals` of this request (`answererOf`) — absent for an anonymous request, which the engine reads from `caller`. */
  | { principal: Principal | undefined; caller: EngineCaller; answerer?: EngineAnswerer }
  | { refused: DoorRefusal };

export interface DoorAccessHandle {
  /** The decision, for a host that refuses or warns at its own moment (`processBoundary`). */
  readonly access: { open: boolean; refusal?: OpenAccessNotChosenError; warn(): void };
}

/**
 * The preamble every standalone door runs before it does anything — ONE copy, which the chat, AG-UI and
 * MCP doors call (it was three, cloned line for line, and the clones shared a wrong rule: "the door was
 * given `identify`, so skip the open-surface checks").
 *
 * Per request, in order — the same order @gnldev/server's and Studio's gate (`makeGate`) runs:
 *   1. who: `callerOfRequest` — `identify` once, then `engineCallerOf` (a rejected credential → 401, an
 *      application naming nobody → 400);
 *   2. the role, when `permission` is given and the door was handed `authorize` (`authorizeDoorRequest`);
 *   3. the open-surface protections: `openSurfaceGuard`, the one function every surface asks, with the
 *      principal step 1 resolved (the host rule, then the cross-site check; `allowCrossSite: true` lifts
 *      the latter).
 * Every refusal is recorded for the door's `onDecision` (`markRefusal` / `noteVerdict`).
 *
 * Built once, where the door is built: an `allowedHosts` entry that can never match throws there, and so
 * does a door with no `identify` and no `allowOpenAccess: true` (`OpenAccessNotChosenError`), in every
 * environment. A request `identify` names nobody for is refused 401 unless the door has `allowOpenAccess: true`.
 */
export function doorGate(opts: DoorGateOptions): ((req: Request, ask?: { named?: unknown; permission?: string; http?: boolean }) => Promise<DoorAdmission>) & DoorAccessHandle {
  refuseUnknownNames('doorGate', opts, DOOR_GATE_NAMES);
  // ONE rule for every door (closed-door.ts): no `identify` and no `allowOpenAccess: true` → refuse, in every environment.
  const decided = decideDoorAccess({ door: opts.door, hasProvider: !!opts.identify, allowOpenAccess: opts.allowOpenAccess, providerOption: 'identify', restMount: opts.restMount });
  if (!opts.processBoundary) {
    if (decided.refusal) throw decided.refusal;
    if (decided.open) warnOpenAccess(opts.door);
  }
  if (opts.protectionsBanner !== false) printProtections(doorProtectionLines(opts));
  const guard = openSurfaceGuard({ surface: { door: opts.door }, allowedHosts: opts.allowedHosts, allowCrossSite: opts.allowCrossSite });
  const admit = async (req: Request, ask: { named?: unknown; permission?: string; http?: boolean } = {}): Promise<DoorAdmission> => {
    // A door that trusts its process boundary refuses only what arrives in an HTTP request.
    const reached = !opts.processBoundary || ask.http === true;
    if (reached && decided.refusal) throw decided.refusal;
    const who = await callerOfRequest(opts.identify, req, ask.named);
    if ('refused' in who) return { refused: { status: who.status ?? 400, body: { error: who.refused } } };
    // A provider is present but this request carries no identity: refused unless the door chose open access.
    // (A `processBoundary` door keeps its own answer for it: MCP hides every tool from a caller `identify` cannot place.)
    if (!opts.processBoundary) {
      const signedOut = signedOutRefusal(req, decided, who.principal);
      if (signedOut) return { refused: { status: signedOut.status, body: { error: signedOut.error } } };
    }
    if (ask.permission !== undefined) {
      const denied = await authorizeDoorRequest(opts.authorize, who.principal, req, ask.permission);
      if (denied) return { refused: { status: denied.status, body: { error: denied.refused } } };
    }
    const open = guard(req, who.principal);
    if (open) return { refused: { status: open.status, body: { error: open.error, code: open.code, ...(open.host !== undefined ? { host: open.host } : {}) } } };
    const answerer = answererOf(who.principal);
    return answerer ? { ...who, answerer } : who;
  };
  return Object.assign(admit, { access: { open: decided.open, ...(decided.refusal ? { refusal: decided.refusal } : {}), warn: () => warnOpenAccess(opts.door) } });
}

const DOOR_GATE_NAMES = optionNames<DoorGateOptions>()(['door', 'identify', 'authorize', 'allowOpenAccess', 'allowedHosts', 'allowCrossSite', 'restMount', 'processBoundary', 'protectionsBanner', 'uncheckedWhen']);
