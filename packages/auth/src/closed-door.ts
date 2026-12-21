// "Who may start without a caller's identity?" — the ONE place that answers it, for every door.
//
// A door is a surface that runs agents for whoever reaches it: the REST API, the chat and AG-UI routes,
// an MCP server served over HTTP, the A2A server and Studio. Each used to answer the question on its
// own, and the answer hung on the literal string `NODE_ENV === 'production'` — so `staging`, `prod`, an
// unset or an empty NODE_ENV all started a door that served anyone, and two doors never asked at all.
//
// The rule, for all of them and in every environment:
//   • nothing says who the caller is (no auth provider / no `identify`) and `allowOpenAccess` is not the
//     literal `true`  → the door refuses to be built, with `OpenAccessNotChosenError`;
//   • `allowOpenAccess: true` is the one named choice to serve callers with no identity. It builds, and
//     says so once through `console.warn`;
//   • a provider is present but a request still carries no identity → the door answers it 401 unless it
//     also has `allowOpenAccess: true` (`signedOutRefusal`).
// `NODE_ENV` is not read here, or anywhere in this decision.

/** The refusal of a door that was given no way to tell who calls it and was not told to serve anyone. */
import type { Principal } from './types.js';
import { carriesIdentity } from './adapter.js';
import { markRefusal } from './decision.js';

export class OpenAccessNotChosenError extends Error {
  override readonly name = 'OpenAccessNotChosenError';
  constructor(message: string) {
    super(message);
  }
}

export interface DoorAccessInput {
  /** The door, as the host builds it: `'createChatRoute'`, `'createRestApi'`. */
  door: string;
  /** Is there a provider — `auth` on the REST API and Studio, `identify` on a standalone door? */
  hasProvider: boolean;
  /** The option's value as given. Only the literal `true` is an opt-in. */
  allowOpenAccess: unknown;
  /** The option that is the provider where this door is built: `'auth'` or `'identify'`. */
  providerOption: 'auth' | 'identify';
  /** A place to mount this door where it gets a provider for free, named in the refusal when it helps. */
  restMount?: string;
}

export interface DoorAccess {
  /** `allowOpenAccess: true` was given: callers with no identity are served. */
  open: boolean;
  /** Set when the door must not be built: no provider and no opt-in. */
  refusal?: OpenAccessNotChosenError;
}

/** What a door says when it is refused, the same words for every door and every environment. */
function refusalMessage(input: DoorAccessInput): string {
  const { door, providerOption, restMount } = input;
  return (
    `[gnl ${door}] refusing to start: nothing says who the caller is. ` +
    `Pass \`${providerOption}\` so each request names its caller (a provider), ` +
    `or pass \`allowOpenAccess: true\` to serve every caller with no identity — open access is one deliberate choice, never a default. ` +
    `This holds in every environment; NODE_ENV does not change it.` +
    (restMount ? ` (Mounting it on the REST API gives it a provider too: ${restMount}.)` : '')
  );
}

/** What a door prints when `allowOpenAccess: true` opened it. */
function openWarning(door: string): string {
  return (
    `[gnl ${door}] OPEN ACCESS (allowOpenAccess: true): requests that carry no identity are served, ` +
    'so anyone who can reach this door can run agents and spend your model budget. Remove the option, or add a provider, before exposing it.'
  );
}

/**
 * The decision, with no side effect: is the door open, and must it refuse to be built? A door that
 * decides WHEN to refuse itself (an MCP server is built before anyone says over which transport it is
 * served) asks this, and refuses or warns at its own moment.
 */
export function decideDoorAccess(input: DoorAccessInput): DoorAccess {
  const open = input.allowOpenAccess === true;
  if (!input.hasProvider && !open) return { open, refusal: new OpenAccessNotChosenError(refusalMessage(input)) };
  return { open };
}

/**
 * The decision for a door that is built to be reached: throws `OpenAccessNotChosenError` where it is built
 * when nothing says who the caller is, and prints the one startup warning when `allowOpenAccess: true`
 * opened it. Returns whether callers with no identity are served.
 */
export function startDoor(input: DoorAccessInput): boolean {
  const access = decideDoorAccess(input);
  if (access.refusal) throw access.refusal;
  if (access.open) console.warn(openWarning(input.door));
  return access.open;
}

/** The startup warning of an open door, for a door that prints it at its own moment (see `decideDoorAccess`). */
export function warnOpenAccess(door: string): void {
  console.warn(openWarning(door));
}

/** What a door with a provider answers (401) a request that carries no identity, unless `allowOpenAccess: true`. */
export const SIGNED_OUT_REFUSED =
  'this request carries no identity: sign in (send the credential this door reads) — or, to serve visitors who are not signed in, ' +
  'give the door `allowOpenAccess: true`.';

/**
 * The per-request half of the rule, ONE function for every door (the REST and Studio gate, the standalone doors,
 * an MCP server): a request that carries no identity is refused unless the door chose open access. With the choice
 * made the request is served, still under the host rule and the cross-site check (`openSurfaceGuard`, asked next).
 *
 * "No identity" is the caller's reading of what its provider answered: by default a principal the engine cannot
 * hold to a name (`carriesIdentity` false: none, or a nameless one). The REST and Studio gate passes
 * `namelessIsSignedOut = false`: a principal that exists but has no usable name is refused by the routes themselves
 * as a caller that "cannot be held to anything" (403), as it always was, so the gate refuses only a request its
 * provider authenticated to nobody.
 */
export function refusesSignedOut(access: { open: boolean }, principal: Principal | null | undefined, namelessIsSignedOut = true): boolean {
  if (access.open) return false;
  return namelessIsSignedOut === false ? !principal : !carriesIdentity({ principal });
}

/** Is a request with no identity served here — the door chose open access? (What an MCP server asks of an unplaced caller.) */
export function opensToSignedOut(access: { open: boolean }, principal: Principal | null | undefined): boolean {
  return access.open && !carriesIdentity({ principal });
}

/** `refusesSignedOut`, with the refusal recorded for `onDecision` and the status/body a door answers with (401). */
export function signedOutRefusal(req: Request, access: { open: boolean }, principal: Principal | null | undefined, namelessIsSignedOut = true): { status: 401; error: string } | undefined {
  if (!refusesSignedOut(access, principal, namelessIsSignedOut)) return undefined;
  markRefusal(req, 'unauthenticated', { detail: SIGNED_OUT_REFUSED });
  return { status: 401, error: SIGNED_OUT_REFUSED };
}
