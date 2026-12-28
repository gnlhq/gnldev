/**
 * WHOSE IS THIS — one module, one value.
 *
 * Two questions live here, each answered once:
 *
 *  1. Who is a run acting for? Every run carries ONE `RunIdentity`, decided at the run's start from
 *     the `Caller` a door (or a direct engine call) hands over and the owner already recorded for the
 *     run. It is passed explicitly — never through ambient state — to everything that acts on the
 *     run's behalf: `DurableCtx.identity`, the workflow `StepCtx.identity`, and `options.gnl` of a
 *     tool's `execute`. A child run (agent-as-tool, network sub-agent, a run started inside a
 *     workflow step, a batch item) takes its caller from its parent's value, so the owner that is
 *     recorded and the identity a tool sees are the same value.
 *
 *  2. Does this run exist, and whose is it? `runOwnerOf` is the ONE reading, for every run kind and
 *     every door; `decideRunAccess` is the ONE rule on top of it. Every run birth writes its owner
 *     through `claimRunOwner` — ownerless too — so "no record" never means "not started" for a run
 *     that has started.
 *
 * Three callers, not two: `user` is an end user; `staff` is an EXPLICIT operator/system decision;
 * `unknown` means the identity was lost on the way (a tool called by hand without its options, a run
 * started with no caller). `unknown` is closed wherever an end user's data would be served.
 *
 * No HTTP here: the engine answers `allow | deny | missing`, and each door maps that to its own wire.
 */
import { bindOwnLiveness } from './process-liveness.js';
import { enterAsCall, takenOver, takeRunAsCall, type WorkflowCall } from './workflow-call.js';
import type { ByCall, RunCall } from './store/admission/types.js';
import type { FailedStep } from './store/steps/types.js';
import { createHash } from 'node:crypto';
import { sweptRunRefusal, type RunTombstone } from './run-tombstone.js';
import { isBookkeepingRest, isRunRecordRest, isComposedRunId, admitRunId, ENGINE_MINT, withMintOf, isDerivedRunId, callOfRunId } from './run-id-grammar.js';
import { isVersionedRecord, type Journal, type JournalBatch } from './journal.js';
import { argsHash, contentFingerprint } from './hash.js';
import { seatedExecutor } from './start-seat.js';
import { scopeOf } from './store-scope.js';
import { RunCanceledError } from './cancel.js';
import { startedByOfId } from './store/admission/rules.js';
import type { AdmitDetails, Admitted, RunLimitColumns, StartedBy, ThreadAccess } from './store/admission/types.js';
import { warnSameIdDifferentContent, workflowRunKind } from './run-input-warning.js';
import { RunOwnerMismatchError, RunTargetMismatchError, RunNotFoundError } from './errors.js';
import { orgScopeOf } from './organization.js';
import { erasureBaseline, assertNotErased, runErasedSince, RunErasedError } from './erasure-fence.js';
import { birthOnWriteView } from './store/views.js';

import type { Caller, RunIdentity, GnlToolContext, StaffCaller, UnknownCaller, UserCaller } from './identity-types.js';
export type { UserCaller, StaffCaller, UnknownCaller, Caller, RunIdentity, GnlToolContext } from './identity-types.js';
import { STAFF, UNKNOWN, user, staff } from './contract/identity.js';
export { STAFF, UNKNOWN, user, staff } from './contract/identity.js';
import type { OwnerRecord, RunKind, RunOwner, RunTarget } from './contract/store-shapes.js';
export type { OwnerRecord, RunKind, RunOwner, RunTarget } from './contract/store-shapes.js';


/** The `resourceId?: string` shorthand read as a caller. Absent is `unknown` — never staff by omission. */
export function callerFromResourceId(resourceId: string | undefined, orgId?: string): Caller {
  return resourceId !== undefined && resourceId !== '' ? user(resourceId, orgId) : UNKNOWN;
}

/** The caller half of an identity (drops the run placement fields). */
export function callerOf(c: Caller): Caller {
  if (c.kind === 'user') return user(c.id, c.orgId);
  if (c.kind === 'staff') return staff(c.orgId);
  return UNKNOWN;
}

/** The end user a caller stands for, or undefined for staff/unknown. */
export function userIdOf(c: Caller | undefined): string | undefined {
  return c?.kind === 'user' ? c.id : undefined;
}

/** The fields a server seals onto a request context (`sealRequestContext`) for this caller. */
export interface SealFields { resourceId?: string; orgId?: string; staff?: true }

/**
 * THE caller → seal mapping, for every door: a user seals its id, staff seals the staff flag, `unknown`
 * seals neither (it stays closed), and the organization is the one the door established. The REST,
 * chat, AG-UI and MCP doors each wrote this out by hand.
 */
export function sealFieldsOf(caller: Caller, orgId?: string): SealFields {
  return {
    ...(caller.kind === 'user' ? { resourceId: caller.id } : {}),
    ...(orgId !== undefined ? { orgId } : {}),
    ...(caller.kind === 'staff' ? { staff: true as const } : {}),
  };
}

/** Whether two callers are the same party: kind, user id, and organization where both name one. */
function sameParty(a: Caller, b: Caller): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === 'user' && a.id !== (b as UserCaller).id) return false;
  const ao = a.kind === 'unknown' ? undefined : a.orgId;
  const bo = b.kind === 'unknown' ? undefined : b.orgId;
  return ao === undefined || bo === undefined || ao === bo;
}

/**
 * THE caller of a call, decided once, from what the server sealed and what the call declared (`caller`,
 * or the `resourceId` shorthand). The seal is what a server verified, so it decides.
 *
 * An explicit `caller` that names somebody else is REFUSED, not overruled: `caller` is a door's own
 * decision, and the seal used to win silently — a host passing `caller: mallory` with a context sealed
 * for ayse started ayse's run and was never told. The `resourceId` shorthand keeps its documented
 * precedence (P1.7: a sealed identity overrides it): it is the field a request body reaches, and the
 * seal is there to overrule exactly that.
 * @internal — door plumbing shared by the GNL doors; gnl builds its argument, no host writes it.
 */
export function resolveCaller(seal: SealFields, declared?: { resourceId?: string; caller?: Caller }): Caller {
  let named: Caller | undefined;
  if (declared?.caller) {
    named = callerOf(declared.caller);
    if (declared.resourceId !== undefined && userIdOf(named) !== declared.resourceId) {
      throw new TypeError('@gnldev/durable: a call was given both `caller` and a different `resourceId` — one caller per call.');
    }
  }
  const sealed = seal.resourceId !== undefined ? user(seal.resourceId, seal.orgId) : seal.staff ? staff(seal.orgId) : undefined;
  if (!sealed) return named ?? callerFromResourceId(declared?.resourceId, seal.orgId);
  if (named && !sameParty(sealed, named)) {
    throw new TypeError(
      `@gnldev/durable: the request context is sealed for ${ownerLabel(sealed)} and the call names ${ownerLabel(named)} — one caller per call. ` +
        'Pass the caller the server established (or drop the declaration and let the seal speak).',
    );
  }
  return sealed;
}

/** @internal — engine plumbing shared with the GNL door, memory and rag packages; gnl builds its argument, no host writes it. */
export function runIdentity(c: Caller, runId: string, place: { threadId?: string; parentRunId?: string; requestRunId?: string } = {}): RunIdentity {
  return {
    ...callerOf(c), runId,
    ...(place.threadId ? { threadId: place.threadId } : {}),
    ...(place.parentRunId ? { parentRunId: place.parentRunId } : {}),
    ...(place.requestRunId ? { requestRunId: place.requestRunId } : {}),
  };
}

/**
 * The request a run belongs to: the run the request started (`requestRunId`), or the run itself when
 * nothing delegated it. THE one reading — the request's dedup window, duplicate markers and limits are
 * all keyed by it.
 */
export function requestOf(identity: Pick<RunIdentity, 'runId' | 'requestRunId'>): string {
  return identity.requestRunId ?? identity.runId;
}

/**
 * A child's identity: the parent's caller, the child's placement.
 * @internal — engine plumbing shared with the GNL door, memory and rag packages; gnl builds its argument, no host writes it.
 */
export function childIdentity(parent: RunIdentity, childRunId: string, threadId?: string): RunIdentity {
  const thread = threadId ?? parent.threadId;
  return runIdentity(parent, childRunId, { ...(thread ? { threadId: thread } : {}), parentRunId: parent.runId, requestRunId: requestOf(parent) });
}

/**
 * The tool-execution context the engine passes for a run (`options.gnl`).
 * @internal — engine plumbing shared with the GNL door, memory and rag packages; gnl builds its argument, no host writes it.
 */
export function toolContextFor(identity: RunIdentity, call: { approved?: boolean } = {}): GnlToolContext {
  return { identity, runId: identity.runId, ...(identity.parentRunId ? { parentRunId: identity.parentRunId } : {}), ...(call.approved === true ? { approved: true as const } : {}) };
}

/**
 * THE CALL CONTEXT OF A HOOK. A tool's `execute` gets `options.gnl` (`toolContextFor`); its hooks —
 * `idempotencyKey`, `lookup`, `recover`, `compensate` — get the SAME value the same way, next to the fields
 * each one already had, so `identityOf(opts)` reads who the call runs for in every one of them. One
 * constructor, not a field per hook: a hook added later takes the context by passing its fields here.
 * @internal — engine plumbing shared with the GNL door, memory and rag packages; gnl builds its argument, no host writes it.
 */
export function withCallContext<T extends object>(identity: RunIdentity, fields: T, call: { approved?: boolean } = {}): T & { gnl: GnlToolContext } {
  return { ...fields, gnl: toolContextFor(identity, call) };
}

/**
 * The identity a hook runs under when the call is not live in this process — an unwind (`compensateRun`) or a
 * recovered background call reading its provider long after the run: the run's RECORDED owner (who the work
 * was for), never the operator who started the unwind. A run whose record cannot be read is `unknown`, which
 * is closed.
 * @internal — engine plumbing shared with the GNL door, memory and rag packages; gnl builds its argument, no host writes it.
 */
export async function recordedIdentityOf(journal: RawJournal, runId: string): Promise<RunIdentity> {
  const owner = await runOwnerOf(journal, runId);
  return runIdentity(owner.state === 'owned' ? owner.owner : UNKNOWN, runId);
}

/**
 * THE way a tool reads who it runs for: `identityOf(options)`. A tool called without the engine's
 * options (by hand, or from another tool that did not forward them) is `unknown` — closed, not open.
 */
export function identityOf(options: unknown): RunIdentity {
  const g = (options as { gnl?: GnlToolContext } | undefined)?.gnl;
  const id = g && typeof g === 'object' ? g.identity : undefined;
  if (id && typeof id === 'object' && (id.kind === 'user' || id.kind === 'staff' || id.kind === 'unknown')) return id;
  return { kind: 'unknown', runId: '' };
}

/**
 * The old channel, closed loudly. Tools used to read the user from `options.resourceId`; that key is
 * gone, and a type error alone did not stop a tool from reading it (measured: `(options as any)
 * .resourceId` compiles and reads `undefined` — i.e. "nobody", which a rag tool served as the whole
 * index). So the engine plants a getter that THROWS. It is not enumerable: spreading or forwarding
 * the options (`{ ...options }`, `JSON.stringify`) does not trip it — only reading it does.
 */
export function closeLegacyResourceId<T extends object>(options: T): T {
  Object.defineProperty(options, 'resourceId', {
    enumerable: false,
    configurable: true,
    get() {
      throw new TypeError(
        '@gnldev/durable: `options.resourceId` was removed from tool options — read who the tool runs for with ' +
          '`identityOf(options)` (a user, staff, or `unknown`, which is closed). See the 0.7.0 CHANGELOG.',
      );
    },
  });
  return options;
}

// ─── Ownership: "does this run exist, and whose is it" ─────────────────────────────────────────




/**
 * A raw (unscoped) journal. The subject view carries the `SUBJECT_VIEW` brand, so a decision cannot
 * be computed over an end user's filtered view by mistake.
 */
export const SUBJECT_VIEW = '__gnlSubjectView' as const;
/** The brand a subject view carries (a string key, so packages without a durable dependency can refuse it too). */
export type SubjectViewBrand = { readonly __gnlSubjectView: true };
export type RawJournal = Journal & { readonly __gnlSubjectView?: never };

export function assertRaw(journal: object, fn: string): void {
  if ((journal as { __gnlSubjectView?: unknown }).__gnlSubjectView === true) {
    throw new TypeError(`@gnldev/durable: ${fn} was handed an end user's VIEW — decisions read the raw journal`);
  }
}

/**
 * Whose a stored `:input` record says the run is — the ONE reading of the owner fields.
 *
 * The `_v` rule (see `runIdOfKey` in journal.ts): only a record the journal itself stamped names an
 * owner. `appendLog(journal, ns, payload, 'input')` writes an unstamped `<ns>:input` through a public
 * API, so an unstamped record's `resourceId` is a caller's bytes, not an owner — it still proves the
 * key is taken, so it reads as staff's (closed), never as the user it names.
 */
export function recordOwner(rec: unknown): Caller | undefined {
  if (rec === undefined || rec === null || typeof rec !== 'object') return undefined;
  const r = rec as OwnerRecord;
  if (!isVersionedRecord(r)) return STAFF;
  if (typeof r.resourceId === 'string' && r.resourceId !== '') return user(r.resourceId, typeof r.orgId === 'string' ? r.orgId : undefined);
  if (r.ownerKind === 'unknown') return UNKNOWN;
  return staff(typeof r.orgId === 'string' ? r.orgId : undefined);
}

/**
 * The ONE reading of "does this run exist, and whose is it", for every run kind and every door: the store's
 * (B3, §9g.1 (2)): `owned` = the run's `runs` row exists, `missing` = it does not, `kind` = THE KIND
 * EXPRESSION, `recorded` = `runs.owner_recorded`, `record` = today's `:input` record rebuilt from the columns
 * (§9g.1 (1b)). A journal whose store cannot be reached (or that carries no port) is `unreadable`: not knowing
 * is not permission.
 */
export async function runOwnerOf(journal: RawJournal, runId: string): Promise<RunOwner> {
  assertRaw(journal, 'runOwnerOf');
  let s;
  try {
    s = await scopeOf(journal, 'runOwnerOf');
  } catch (error) {
    return { state: 'unreadable', error };
  }
  return s.store.admission.runOwnerOf({ ...s.at, runId });
}

/** The frozen request's rule fields, by the run's key (§9g.1 (2)); `undefined` when the run has no row. @internal */
export async function frozenRequestOf(journal: object, runId: string): Promise<import('./store/admission/types.js').FrozenRequest | undefined> {
  const s = await scopeOf(journal, 'the frozen request');
  return s.store.admission.readFrozenRequest({ ...s.at, runId });
}

export type RunDecision = 'allow' | 'deny' | 'missing';

/**
 * The ONE access rule over `runOwnerOf`'s answer:
 *  - unreadable → deny (not knowing is not permission);
 *  - missing → missing (the door decides whether that means "not found" or "you may start it");
 *  - staff reaches every run that exists;
 *  - an end user reaches a run whose owner IS that user — never an ownerless (staff) run;
 *  - `unknown` reaches only a run that was itself born `unknown` (a direct engine caller that never
 *    named anyone continuing its own work) — never a user's or staff's.
 * @internal — engine plumbing shared with the GNL door, memory and rag packages; gnl builds its argument, no host writes it.
 */
export function decideRunAccess(owner: RunOwner, caller: Caller): RunDecision {
  if (owner.state === 'unreadable') return 'deny';
  if (owner.state === 'missing') return 'missing';
  if (caller.kind === 'staff') return 'allow';
  if (caller.kind === 'unknown') return owner.owner.kind === 'unknown' ? 'allow' : 'deny';
  return owner.owner.kind === 'user' && owner.owner.id === caller.id ? 'allow' : 'deny';
}

/**
 * `decideRunAccess` as a DOOR asks it, for a run id a request named. One difference, and it is the
 * grammar's: an id of a family only its composer begins (the engine's `task:`, `cont:`, `agent:`, `wf:`,
 * `net:`, and `batch:`, `sched:`, `job:` — run-id-grammar.ts) is never a door caller's to start, because
 * no door holds a composer's mark. So when
 * it does not exist it is `deny`, not `missing` — the answer a foreign run gets — and a door answers the
 * two alike (`runNotFound`, errors.ts) BEFORE any other gate runs: a budget gate between them answered
 * an over-budget organization's stranger 402 for the absent id and 404 for the existing one.
 * @internal — the door packages' gate; gnl builds its argument, no host writes it.
 */
export function decideDoorRunAccess(owner: RunOwner, caller: Caller, runId: string): RunDecision {
  const d = decideRunAccess(owner, caller);
  return d === 'missing' && isComposedRunId(runId) ? 'deny' : d;
}

export async function decideRun(journal: RawJournal, runId: string, caller: Caller): Promise<RunDecision> {
  return decideRunAccess(await runOwnerOf(journal, runId), caller);
}

/**
 * Who a run acts for once it is admitted: a new run acts for its caller; an existing run ALWAYS acts
 * for its recorded owner (staff resuming a user's run runs it as that user). `undefined` when the
 * decision is not `allow`/`missing` — the caller is refused, never run as itself.
 */
export function actingCaller(owner: RunOwner, caller: Caller): Caller | undefined {
  const d = decideRunAccess(owner, caller);
  if (d === 'missing') return callerOf(caller);
  if (d === 'deny' || owner.state !== 'owned') return undefined;
  return owner.owner;
}

/** The owner fields every run kind writes into its `:input` record. */
export function ownerFields(c: Caller): { resourceId?: string; orgId?: string; ownerKind?: 'staff' | 'unknown' } {
  if (c.kind === 'user') return { resourceId: c.id, ...(c.orgId !== undefined ? { orgId: c.orgId } : {}) };
  if (c.kind === 'staff') return { ownerKind: 'staff', ...(c.orgId !== undefined ? { orgId: c.orgId } : {}) };
  return { ownerKind: 'unknown' };
}

/** An id a deletion fenced is never born again (erasure-fence.ts) — throws `RunErasedError`. @internal — also the fork's run-id gate (time-travel.ts). */
export async function refuseErasedRunId(journal: Journal, runId: string): Promise<void> {
  if (await runErasedSince(journal, runId, undefined)) throw new RunErasedError(runId);
}

/**
 * THE RUN-ID GATE of a birth the store makes without `claimRunOwner` (a fork, a rollover's next period, a stand-alone
 * workflow's entry or fork through the store port): `admitRunId` for the id, with the engine's mark `mint(id)` gives
 * when the engine picked the id, then, with `refuseErased`, the erased-id refusal. Here beside `claimRunOwner`, so every
 * birth asks the grammar's one gate from this module. @internal
 */
export function birthGate(journal: object, o: { mint?: (id: string) => unknown; refuseErased: boolean }): (id: string) => Promise<void> {
  return async (id) => {
    const mint = o.mint?.(id);
    await admitRunId(id, { journal, ...(mint !== undefined ? { mint } : {}) });
    if (o.refuseErased) await refuseErasedRunId(journal as Journal, id);
  };
}

/**
 * THE TOMBSTONE RULE of a birth, in one place (run-tombstone.ts): an id that has a tombstone is refused with `RunSweptError`
 * — asked BEFORE the ownership question wherever a door asks that question first (an agent's entry, a workflow's), and again
 * where the run is born (`claimRunOwner`), so no way in skips it. The ownership question itself is not changed. Two ways
 * past, both deliberate (rulings 4 and 5): a RAW id run again on purpose (`again`, `tombstonePolicy: 'ignore'`), and an id
 * whose own record holds a request (a live run: a stale tombstone does not outvote a record that answers). An id derived
 * from a workKey has no way past: new work is a new workKey. Returns the tombstone the id passed with, if any.
 * @internal
 */
export async function refuseSweptRunId(journal: Journal, runId: string, opts: { again?: boolean } = {}): Promise<RunTombstone | undefined> {
  // The store's tombstone and frozen request (B3): the organization's `swept` row (`readRunTombstone`), and
  // `run_details.input IS NOT NULL` for "a record that holds a request" (§9g.1 (2) `hasFrozenInput`).
  const s = await scopeOf(journal, 'refuseSweptRunId');
  // The row's `work_scope` is `resource` or `org` by its CHECK (§7d), today's `WorkScopeKind`.
  const tomb = (await s.store.owners.readRunTombstone({ ...s.at, runId })) as RunTombstone | undefined;
  if (tomb === undefined) return undefined;
  const derived = isDerivedRunId(runId);
  if (opts.again === true && !derived) return tomb;
  if ((await s.store.admission.readFrozenRequest({ ...s.at, runId }))?.hasInput) return tomb;
  throw sweptRunRefusal(runId, tomb, derived).error;
}

/**
 * Marks a birth that runs a swept id once more on purpose (`tombstonePolicy: 'ignore'` on a raw id): the
 * birth removes the id's tombstone atomically with the birth record (`claimRunOwner`). Carried on the birth
 * fields like `ENGINE_MINT`, never written.
 * @internal
 */
export const RUN_AGAIN: unique symbol = Symbol('gnl.runAgain');

/**
 * The rules `claimRunOwner` applies at a birth, asked AHEAD by a package that takes work now under a run
 * id it will begin later (a queued job at its lease, a trigger at its fire): the id's spelling and who
 * may begin it (`admitRunId` — `fields` carries the asker's `composerMark` for an id it composed), and
 * the erasure fence. So such work is refused when it is handed in, with nothing written, instead of
 * being accepted and then failing at every attempt (e2e F1; a job or trigger named `tool`). The same
 * rules, from the same functions, as the birth itself: nothing here is a second copy of them.
 */
export async function refuseRunIdThatCannotBeBorn(journal: Journal, runId: string, fields: Record<string | symbol, unknown> = {}): Promise<void> {
  await admitRunId(runId, { journal, mint: (fields as Record<symbol, unknown>)[ENGINE_MINT] });
  await refuseErasedRunId(journal, runId);
}

/**
 * THE common start point of every run birth: agent (run.ts bornAs), workflow, network, batch item,
 * MCP call, fork, rollover, replay. Writes the owner record UNCONDITIONALLY — ownerless too — first
 * write wins, and returns the owner that is recorded afterwards (the winner's, on a race).
 *
 * STAMPED (`_v`), which is not cosmetic: the readers that ENUMERATE runs (`runIdOfKey`, hence
 * `listRunsPaged`, `purgeResource`) only count a stamped `:input`, so an unstamped owner record
 * satisfied the gates that read it by key and was invisible to erasure. Not best-effort either: a
 * birth that cannot record its owner does not start.
 */
export async function claimRunOwner(journal: RawJournal, runId: string, caller: Caller, fields: Record<string | symbol, unknown> = {}, standing?: (record: OwnerRecord | undefined) => void): Promise<Caller> {
  assertRaw(journal, 'claimRunOwner');
  // THE run-id gate, at the one place a run is born (run-id-grammar.ts): its spelling, and — for an id
  // only its composer begins — the composer's mark, which the birth record carries (`withMintOf`,
  // `composerMark`) and which is not written.
  const { [ENGINE_MINT]: mint, [RUN_AGAIN]: again, ...record } = fields as Record<string | symbol, unknown>;
  const as = birthKindOf(record);
  const details = detailsOfBirth(record);
  let recorded: Caller;
  if (as === undefined && Object.keys(details).length === 0) {
    // A birth that names no kind and carries nothing (a queue's job, a trigger's fire, a primitive's first write):
    // a BIRTH RECORD the store admits later (§8 "a primitive's first write under an id nobody began"), whose
    // `kind` the run's own admission sets once.
    recorded = await birthRecordIn(journal, runId, caller, mint);
  } else {
    // Every other birth is an admission (§8 "admit a run"): the run's row, its details and THE TOMBSTONE CHECK
    // in one transaction, a raw swept id run again under `tombstonePolicy: 'ignore'` (`RUN_AGAIN`), the loser of
    // a race held to the winner (a caller who may not act on its run is refused, nothing written).
    const parent = typeof record.parentRunId === 'string' ? record.parentRunId : undefined;
    const a = await admitIn(journal, {
      runId, caller, kind: as?.kind ?? 'other', ...(as?.name ? { entityName: as.name } : {}), ...(parent ? { parentRunId: parent } : {}),
      details, again: again === true, mint, newRun: true,
    });
    recorded = a.acting;
  }
  if (standing) {
    const o = await runOwnerOf(journal, runId);
    standing(o.state === 'owned' ? o.record : undefined);
  }
  return recorded;
}

/** What a birth record's fields say the run is (today `kindOf` over the record): a workflow, network, batch or agent run, or nothing. */
function birthKindOf(r: Record<string, unknown>): { kind: RunKind; name?: string } | undefined {
  for (const kind of ['workflow', 'network', 'batch'] as const) if (typeof r[kind] === 'string') return { kind, ...(r[kind] !== '' ? { name: r[kind] as string } : {}) };
  if (typeof r.agent === 'string' || r.prompt !== undefined || r.messages !== undefined) return { kind: 'agent', ...(typeof r.agent === 'string' && r.agent !== '' ? { name: r.agent } : {}) };
  return undefined;
}

/** A work key's digest, as admission's index keeps it (`work_key_hash`, §4.2: its sha256). */
const workKeyHashOf = (workKey: string): string => createHash('sha256').update(workKey).digest('hex');

/**
 * The admission's details from a birth record's fields (§9g.1 (1)): the frozen request's rule fields (`actor`,
 * `startedBy` → `starter`), the work key and scope, a workflow's birth digest (`inputHash` → form `json`,
 * `inputArgsHash` → form `args`), and the run's protections (the limit columns, `limits_source = 'birth'`).
 * A field with no column is not kept (§9g.1 (1b): its readers read only the named fields).
 */
function detailsOfBirth(r: Record<string, unknown>): AdmitDetails {
  const d: { -readonly [K in keyof AdmitDetails]: AdmitDetails[K] } = {};
  if (typeof r.actor === 'string') d.actor = r.actor;
  if (typeof r.startedBy === 'string') d.starter = r.startedBy;
  if (typeof r.workKey === 'string') { d.workKey = r.workKey; d.workKeyHash = workKeyHashOf(r.workKey); }
  const ws = r.workScope as { kind?: unknown; value?: unknown } | undefined;
  if (ws && typeof ws.value === 'string') { d.workScope = ws.value; if (ws.kind === 'resource' || ws.kind === 'org') d.workScopeKind = ws.kind; }
  if (typeof r.inputArgsHash === 'string') d.inputHash = { hash: r.inputArgsHash, form: 'args' };
  else if (typeof r.inputHash === 'string') d.inputHash = { hash: r.inputHash, form: 'json' };
  if ('limits' in r) d.limits = { ...limitColumnsOf(r as never), limitsSource: 'birth' };
  return d;
}

/**
 * A run's protections (today's record fields `limits`, `toolPolicy`, `exclusiveModelStep`, `replayDisclosure`,
 * `maxSteps`, `run.ts` protectionFields) as the limit columns of `run_details` (§4.2), the inverse of the
 * store's `protectionsRecordOf`. @internal
 */
export function limitColumnsOf(p: { limits?: Record<string, unknown>; toolPolicy?: unknown; exclusiveModelStep?: unknown; replayDisclosure?: unknown; maxSteps?: unknown }): Omit<RunLimitColumns, 'limitsSource' | 'limitsVersion'> {
  const l = (p.limits ?? {}) as Record<string, any>;
  const c: Record<string, unknown> = {};
  for (const k of ['maxCostUsd', 'maxTokens', 'maxToolCalls', 'maxConcurrency', 'taintedSideEffects', 'taintScope', 'taintLifetime', 'strict', 'sideEffectDuplicates'] as const) if (l[k] !== undefined) c[k] = l[k];
  if (l.loopDetection?.maxRepeats !== undefined) c.loopMaxRepeats = l.loopDetection.maxRepeats;
  if (l.loopDetection?.onRepeat !== undefined) c.loopOnRepeat = l.loopDetection.onRepeat;
  if (p.toolPolicy !== undefined) c.toolPolicy = p.toolPolicy;
  if (p.exclusiveModelStep && typeof p.exclusiveModelStep === 'object') {
    c.exclusiveModelStep = true;
    const ttl = (p.exclusiveModelStep as { ttlMs?: unknown }).ttlMs;
    if (ttl !== undefined) c.exclusiveModelStepTtlMs = ttl;
  }
  if (p.replayDisclosure !== undefined) c.replayDisclosure = p.replayDisclosure;
  if (p.maxSteps !== undefined) c.maxSteps = p.maxSteps;
  return c as Omit<RunLimitColumns, 'limitsSource' | 'limitsVersion'>;
}

/** What the engine hands the store's "admit a run" (§8), with the engine's own gates around it. @internal */
export interface EngineAdmission {
  readonly runId: string;
  readonly caller: Caller;
  readonly kind: RunKind;
  readonly startedBy?: StartedBy;
  readonly entityName?: string;
  readonly parentRunId?: string;
  readonly requestRootId?: string;
  readonly threadId?: string;
  readonly threadAccess?: ThreadAccess;
  readonly details?: AdmitDetails;
  readonly writesOutcome?: boolean;
  /** `tombstonePolicy: 'ignore'` asked (the store honours it for an agent run on a raw id only). */
  readonly again?: boolean;
  /** The composer's mark the birth carries (`withMintOf`). */
  readonly mint?: unknown;
  /** The run read as missing before this call: THE run-id gate and the erasure fence of a birth are asked first. */
  readonly newRun: boolean;
  /** A workflow run's: the call that executes it from this entry (workflow-call.ts). */
  readonly call?: RunCall;
}

/**
 * "admit a run" (§8) through the journal's store: for a run read as missing, THE run-id gate of a birth first
 * (`admitRunId`), then the store's one transaction: the owner's marks, THE TOMBSTONE CHECK (an erased id refused with
 * `RunErasedError`, the erasure fence; a raw swept id run again under `again`), the run's row (born, admitted or entered: a caller
 * who may not act on an existing run is refused), the thread's owner rule, the details and the limits.
 * @internal
 */
export async function admitIn(journal: object, a: EngineAdmission): Promise<Admitted> {
  // The erasure fence is not asked here: an `erased` tombstone is THE TOMBSTONE CHECK's own refusal (`RunErasedError`),
  // read once, in the admission's transaction, before anything of the run is written.
  if (a.newRun) await admitRunId(a.runId, { journal: journal as Journal, mint: a.mint });
  const s = await scopeOf(journal, 'admitRun');
  const startedBy = a.startedBy ?? startedByOfId(a.runId);
  // A TASK names its launcher's call (`task:<parent>:<toolCallId>`): the store refuses its birth under a condemned launcher
  // run or call (THE TASK'S ADMISSION, store/admission), in the birth's own transaction.
  const parentCallId = startedBy === 'task' && a.parentRunId !== undefined ? callOfRunId(a.runId, 'task', a.parentRunId) : undefined;
  const admitted = await s.store.admission.admit({
    ...s.at, runId: a.runId, caller: callerOf(a.caller), kind: a.kind, startedBy,
    ...(a.entityName !== undefined ? { entityName: a.entityName } : {}), ...(a.parentRunId !== undefined ? { parentRunId: a.parentRunId } : {}),
    ...(parentCallId !== undefined ? { parentCallId } : {}),
    ...(a.requestRootId !== undefined ? { requestRootId: a.requestRootId } : {}),
    ...(a.threadId !== undefined ? { threadId: a.threadId, ...(a.threadAccess ? { threadAccess: a.threadAccess } : {}) } : {}),
    ...(a.details ? { details: a.details } : {}), ...(a.writesOutcome === false ? { writesOutcome: false } : {}),
    ...(a.again ? { tombstonePolicy: 'ignore' as const } : {}), ...(a.call ? { call: a.call } : {}), ...seatedExecutor(s, a.runId),
  });
  // A CANCELED RUN IS NEVER ENTERED AGAIN: the admission wrote nothing (`final`), and every door gets the one refusal, a
  // workflow's too. A completed workflow run is `final` as well: it is entered, and answers its recorded result.
  if (admitted.outcome === 'final' && admitted.status !== 'completed') {
    throw new RunCanceledError(a.runId, (await s.store.reads.agentRunCanceled({ ...s.at, runId: a.runId }))?.reason);
  }
  return admitted;
}

/**
 * A BIRTH RECORD (§8 "a primitive's first write under an id nobody began"): the store's plain read (present: nothing
 * written), then THE run-id gate, then its one transaction (the owner's marks, THE TOMBSTONE CHECK — an erased id is
 * refused there, the erasure fence —, the first-wins insert for `caller`). A run that was there, or a lost race, answers its recorded owner, and a
 * caller who may not act on it is refused. @internal
 */
async function birthRecordIn(journal: Journal, runId: string, caller: Caller, mint: unknown): Promise<Caller> {
  const s = await scopeOf(journal, 'birthIfMissing');
  const b = await s.store.admission.birthIfMissing({
    ...s.at, runId, caller: callerOf(caller), ...seatedExecutor(s, runId),
    // The erasure fence is THE TOMBSTONE CHECK's `erased` refusal in the birth's transaction (one read of the tombstone).
    gate: async (id) => { await admitRunId(id, { journal, mint }); },
  });
  if (b.outcome !== 'existed') return b.owner;
  const o = await s.store.admission.runOwnerOf({ ...s.at, runId });
  if (o.state === 'unreadable') throw o.error;
  if (o.state !== 'owned') return callerOf(caller);
  if (decideRunAccess(o, caller) === 'deny') throw runOwnerRefusal(runId, o.owner, caller);
  return o.owner;
}

/**
 * The run a primitive writes under, born before its first row. `durableTool`, `withDurableModel` and
 * the tools `withIdempotency` wraps can be handed any `{ journal, runId }` — a host's own loop, a door's
 * test run — and their rows used to land under an id nobody had begun: rows without an owner record
 * read as a run that exists (`runOwnerOf`: staff's), so the id was taken from whoever it belonged to.
 *
 * Now the ctx's journal births the run at the first write of one of ITS records (`<runId>:<family>…`;
 * a primitive that writes nothing under the id — `withIdempotency`'s cross-run window — begins no
 * run): a run that exists is continued as it is (its entry judged who may act); one that does not is
 * born through the one birth, for the ctx's identity, and an id that may not be born (its spelling, an
 * composed family without its composer's mark) is refused before anything is written. The write is
 * judged where it happens, so no write site in a primitive has to remember to ask. A ctx the engine
 * built after its own admission is marked born and left as it is.
 */
const bornCtx = new WeakSet<object>();
const BIRTH_ON_WRITE = Symbol('gnl.birthOnWrite');
/** The view's birth itself, for a record of the run the store writes past the journal (`birthBeforeStoreWrite`). */
const BIRTH_NOW = Symbol('gnl.birthNow');
/**
 * A record of run `runId` that the STORE writes (not a journal write the view sees), handed the ctx's journal: on a
 * primitive's view of that run, the run is born first, as its first journal write would have born it. The store keeps
 * a run's record only under a run it holds (R13): without this, a primitive's first record of a run not yet born
 * (an untrusted tool's taint mark at its invocation, an incident) would be lost. Any other journal: nothing.
 * @internal — taint.ts, incidents.ts.
 */
export async function birthBeforeStoreWrite(journal: unknown, runId: string): Promise<void> {
  const j = journal as Record<symbol, unknown> | null;
  if (j === null || typeof j !== 'object' || j[BIRTH_ON_WRITE] !== runId) return;
  const birth = j[BIRTH_NOW];
  if (typeof birth === 'function') await (birth as () => Promise<void>)();
}
/** storage.ts JOURNAL_SOURCE (not imported: storage.ts imports this module). */
const JOURNAL_SOURCE = Symbol.for('@gnldev/durable.journalSource');
/** Marks a ctx the engine built for a run it has just admitted (and so born). @internal */
export function engineBorn<T extends object>(ctx: T): T {
  bornCtx.add(ctx);
  return ctx;
}
/** @internal — what a primitive does to the ctx it is handed, before it uses it. */
export function bornOnFirstWrite(ctx: { journal: Journal; runId: string; identity?: Caller | RunIdentity }): void {
  if (bornCtx.has(ctx) || (ctx.journal as unknown as Record<symbol, unknown>)[BIRTH_ON_WRITE] === ctx.runId) return;
  const journal = ctx.journal;
  const runId = ctx.runId;
  const head = `${runId}:`;
  const ofRun = (key: unknown) => typeof key === 'string' && key.startsWith(head) && isRunRecordRest(key.slice(head.length)) && !isBookkeepingRest(key.slice(head.length));
  let born: Promise<void> | undefined;
  const birth = (): Promise<void> => (born ??= birthIfMissing(journal, runId, ctx.identity ? callerOf(ctx.identity) : UNKNOWN, ctx).catch((e) => { born = undefined; throw e; }));
  // A view the store makes over the ctx's journal (store/views.ts `birthOnWriteView`), with its source's port: every
  // member is the source's, except the writes below.
  ctx.journal = birthOnWriteView(journal, (prop) => {
    if (prop === BIRTH_ON_WRITE) return { value: runId };
    if (prop === BIRTH_NOW) return { value: birth };
    // The view is the same store: a claim written through it names this process (the store's liveness
    // is looked up by the store, process-liveness.ts), or a holder that stalls past its TTL is judged by
    // its age and run beside (a-primitive-keeps-its-stores-liveness.test.ts).
    if (prop === JOURNAL_SOURCE) return { value: Reflect.get(journal, prop, journal) ?? journal };
    const v = Reflect.get(journal, prop, journal);
    if (typeof v !== 'function') return undefined;
    if (prop === 'put' || prop === 'putIfAbsent' || prop === 'putIfMatch' || prop === 'incrBy') {
      return { value: async (key: string, ...rest: unknown[]) => { if (ofRun(key)) await birth(); return (v as (...a: unknown[]) => unknown).call(journal, key, ...rest); } };
    }
    if (prop === 'applyBatch') {
      return {
        value: async (batch: JournalBatch) => {
          const keys = [batch.claim?.key, ...(batch.puts ?? []).map((p) => p.key), ...(batch.incrs ?? []).map((p) => p.key)];
          if (keys.some(ofRun)) await birth();
          return (v as (b: JournalBatch) => unknown).call(journal, batch);
        },
      };
    }
    return undefined;
  });
}
/** A run that does not exist is born for `caller` (the engine's mark read off `marked`); one that does is left as it is. @internal */
export async function birthIfMissing(journal: Journal, runId: string, caller: Caller, marked: unknown): Promise<void> {
  // The store's birth (§8 "a primitive's first write under an id nobody began", D:6111): its plain read first (a
  // run that exists is left as it is: its entry judged who may act), THE run-id gate handed in (`admitRunId`).
  const s = await scopeOf(journal, 'birthIfMissing');
  const mint = (withMintOf({}, marked) as Record<symbol, unknown>)[ENGINE_MINT];
  await s.store.admission.birthIfMissing({
    ...s.at, runId, caller: callerOf(caller), ...seatedExecutor(s, runId),
    // The erasure fence is THE TOMBSTONE CHECK's `erased` refusal in the birth's transaction (one read of the tombstone).
    gate: async (id) => { await admitRunId(id, { journal, mint }); },
  });
}

/**
 * What a journal offers a package that cannot depend on this one (@gnldev/workflow): the ENTRY of a
 * run, through the same rules every other run kind meets. `beginRun(runId, ctx)` before the caller's
 * first write under the id:
 *  - who may act: `admitRun`, the one rule the agent door uses — a run that does not exist is born for
 *    `ctx.identity` (`claimRunOwner`, which holds the run-id gate and refuses a deleted id), the loser
 *    of a birth race is held to the winner, and a run the identity may not act on is refused
 *    (`RunOwnerMismatchError`, which a door answers as `run_not_found`); a fork (`from`) is born for its
 *    source's owner; a run another target began is refused;
 *  - whether it still exists: the lease it returns. `live()` at every step boundary refuses a run
 *    deleted since it began (`RunErasedError`); `settle()` after the attempt's last write takes back
 *    what it wrote if the run was deleted meanwhile, and refuses — the fence is written first and read
 *    last, as for an agent run (erasure-fence.ts).
 * A store without it keeps no owners and no fences, as before.
 */
export interface RunBirth {
  beginRun(runId: string, ctx?: BeginRunCtx): Promise<RunLease>;
}
/**
 * What a run's entry is told. `input` and `resuming` are for the "same id, different input" warning only
 * (run-input-warning.ts): the input is fingerprinted ONCE (`workflowInputFingerprint`) — into the birth record of a
 * new run (the write the entry already makes), or to compare with the record of one started earlier. A call that
 * brings no input is neither fingerprinted nor compared (K-7b B36); a resume that brings input is (B77), so
 * `resuming` is not read.
 * `nested`: the entry of a workflow nested in this run (@gnldev/workflow `asStep`): a part of a run already accepted, never a start of it.
 */
export type BeginRunCtx = { identity?: Caller | RunIdentity; from?: string; input?: unknown; resuming?: boolean; nested?: boolean; /** The answers this call brings to the run's waits: kept when another call executes the run (workflow-call.ts). */ answers?: Readonly<Record<string, unknown>> };

/**
 * A workflow call's input fingerprint, or none: a call without input brings no content (B36), and an
 * input with no JSON form (a cycle, a function) has none (B38) — it starts as it always did and is never compared.
 * The fingerprint is of the serialised form (`contentFingerprint`, B39). Computed once per start (B37). @internal
 */
export function workflowInputFingerprint(input: unknown): string | undefined {
  // A resume that brings input carries content and is compared like any other call (K-7b B77); one without brings none.
  return input === undefined ? undefined : contentFingerprint(input);
}

/**
 * Whether a run started EARLIER carries an input fingerprint other than this call's. A record with none (written
 * before this, or by a profile that fingerprints elsewhere) and a call with none are never compared. Reads nothing:
 * the record is the one the entry already read. @internal
 */
export function workflowInputChanged(owner: RunOwner, fingerprint: string | undefined): boolean {
  if (fingerprint === undefined || owner.state !== 'owned') return false;
  const recorded = owner.record?.inputHash;
  return typeof recorded === 'string' && recorded !== fingerprint;
}

/**
 * What a `critical` / `workKey` workflow start puts on the run's birth record to compare a later resume with, from the
 * ONE digest that start already takes for its `run_input_mismatch` guard (`argsHash`, K-7b B101): an input that is PLAIN
 * (no tagged type) keeps that digest as `inputArgsHash`; one that is not keeps the fingerprint of its JSON form
 * (`inputHash`, as the raw-id path does), the second digest being taken only then. A call without input brings no content.
 * @internal
 */
export function workflowStartRecord(input: unknown, digest: string, plain: boolean): Record<string, string> {
  if (input === undefined) return {};
  if (plain) return { inputArgsHash: digest };
  const fp = workflowInputFingerprint(input);
  return fp === undefined ? {} : { inputHash: fp };
}

/**
 * Whether a resume's `input` differs from the content its `critical` / `workKey` run STARTED with, in the form the birth
 * record keeps (`workflowStartRecord`) — and `false` whenever that cannot be told for certain: a record with neither
 * field (written before this, or by a start that has none) and a plain record against an input that is not plain
 * (a Date and its ISO text are the same content, and the two digests are of different forms). Refuses only what the base's
 * digest refuses (B110); never reads. @internal
 */
export function workflowResumeChanged(owner: RunOwner, input: unknown): boolean {
  if (input === undefined) return false;
  // The base's digest of the new input, taken as the base takes it FIRST: an input the base refuses (a `toJSON` that returns
  // itself, nesting deeper than it goes, any digest error) is refused with the same error, before any step (B110).
  const form: { plain?: boolean } = {};
  const digest = argsHash(input, form);
  if (owner.state !== 'owned') return false;
  const rec = owner.record;
  // A run started with a non-plain input keeps the fingerprint of its JSON form: the one case that takes a second digest.
  if (typeof rec?.inputHash === 'string') {
    const fp = workflowInputFingerprint(input);
    return fp !== undefined && fp !== rec.inputHash;
  }
  if (typeof rec?.inputArgsHash === 'string') return form.plain === true && digest !== rec.inputArgsHash;
  return false;
}

/**
 * What is certain about a workflow run when it is called again with other input (K-7b B75/B82/B86/B88/B89), from
 * reads the engine makes anyway: `'canceled'` — its cancel flag was there at the call's first step boundary, so no step
 * ran: a cancel that landed between the call's entry and that boundary (one canceled before the call is refused at its
 * entry, `RunCanceledError`, and nothing is said about its input); `'open'` — the
 * engine's own workflow, nothing more certain; `'called'` — a workflow whose step records the engine does not own
 * (anything but the engine's own workflow): it receives the input and decides itself.
 */
export type WorkflowCallDid = 'canceled' | 'open' | 'called';

/** The B75/B82/B89 wording — what is certain, never which steps did what. @internal */
export function workflowHappened(did: WorkflowCallDid): { sentence: string; usedNew: boolean; fix: string } {
  if (did === 'called') return { sentence: 'This workflow receives the new input and decides itself what to do with it.', usedNew: true, fix: 'To start fresh, use a new runId' };
  if (did === 'canceled') return { sentence: 'The run was canceled; no step runs for the new input.', usedNew: false, fix: 'To start fresh with new input, use a new runId' };
  return {
    sentence: 'A workflow continues from its recorded steps: steps already recorded keep their results, and steps that had not completed may run with the new input.',
    usedNew: true,
    fix: 'To start fresh with new input, use a new runId',
  };
}

/** The warning, given once the call has settled (K-7b B75/B82). @internal */
export function warnWorkflowInputChanged(journal: Journal, runId: string, did: WorkflowCallDid): void {
  warnSameIdDifferentContent(journal, workflowRunKind, runId, runId, { happened: workflowHappened(did) });
}

/** A run's entry, as `beginRun` hands it back. @see RunBirth */
export interface RunLease {
  /** Who the run acts for: its caller for a new run, its recorded owner for one that exists. */
  readonly acting: Caller;
  /** Throws `RunErasedError` when the run was deleted since it began. */
  live(): Promise<void>;
  /** Runs the attempt as part of this call, the one that executes the run. */
  within<T>(work: () => Promise<T>): Promise<T>;
  /** The call this attempt is, for the run's own writes; `takenOver`: what it throws once another call has the run. */
  readonly by?: ByCall;
  takenOver(cause?: unknown): Error;
  /** `written`: the run's ending, wait or pause was written by this attempt. After the attempt's last write: a run deleted meanwhile has that write taken back, and this throws `RunErasedError`. */
  settle(written?: boolean): Promise<void>;
  /**
   * THE RUN FAILED with `error`, thrown by this attempt (whether it was recorded): recorded by the rule of every run kind (outcome.ts `failRunOnStore`), so not
   * while another call works on the run, and not for an error that is not the run's failure.
   */
  fail(error: unknown, failedSteps?: readonly FailedStep[]): Promise<boolean | 'taken'>;
  /**
   * After the call has settled, told what it did: present only when this call brought other input than the run's
   * recorded one, and then it says so (the "same id, different input" warning). Advice: it never throws.
   */
  ended?(known: 'canceled' | 'open'): void;
}
/** Gives `journal` its `beginRun` (not enumerable: a spread copy of a view must not carry the view's birth). */
export function withBirth<J extends Journal>(journal: J): J & RunBirth {
  const beginRun = (runId: string, ctx?: BeginRunCtx) => beginRunIn(journal, runId, ctx);
  Object.defineProperty(journal, 'beginRun', { value: beginRun, enumerable: false, configurable: true, writable: true });
  return journal as J & RunBirth;
}

/** THE `beginRun`, through `journal` (a view passes itself, so the owner record lands in its scope). @internal */
export async function beginRunIn(journal: Journal, runId: string, ctx?: BeginRunCtx): Promise<RunLease> {
  const fingerprint = workflowInputFingerprint(ctx?.input);
  const birth = withMintOf({ workflow: '', ...(fingerprint !== undefined ? { inputHash: fingerprint } : {}) }, ctx);
  const parent = (ctx?.identity as { parentRunId?: unknown } | undefined)?.parentRunId;
  const erasure = await erasureBaseline(journal, typeof parent === 'string' ? parent : undefined);
  // A fork is born to its source's owner, like every run born from another; every other entry is the
  // one the agent door makes (`admitRun`).
  let acting: Caller;
  let changed = false;
  let executing: WorkflowCall | undefined;
  if (ctx?.from !== undefined) acting = await inheritRunOwner(journal as RawJournal, ctx.from, runId, birth);
  else {
    // A record opened ahead of this run (a trigger's fire) is admitted by this start: the run has begun. A workflow NESTED
    // in it (`nested`) starts nothing: its run was accepted, and a cancel since is answered by that run's own boundaries.
    // ONE CALL EXECUTES THE RUN (a nested workflow is part of the call that executes its run): another one is refused as busy.
    const enter = (call?: RunCall) => admitRun(journal as RawJournal, runId, ctx?.identity ? callerOf(ctx.identity) : UNKNOWN, birth, { startsBirth: ctx?.nested !== true, ...(call ? { call } : {}) });
    const admitted = ctx?.nested === true ? await enter() : await enterAsCall(journal, runId, ctx?.answers, async (c) => { const entered = await enter(c); return { held: entered.held === true, entered }; }).then((x) => { executing = x.call; return x.entered; });
    acting = admitted.acting;
    changed = workflowInputChanged(admitted.owner, fingerprint);
  }
  const live = () => assertNotErased(journal, runId, erasure);
  try { await live(); } catch (e) { await executing?.leave(false); throw e; }
  // (A workflow NESTED in the run is a step of it, not a call of its own.)
  const own = ctx?.nested === true ? undefined : (await import('./outcome.js')).callOnRun(journal, runId, executing?.by);
  return {
    acting,
    live,
    within: (work) => (executing ? executing.within(work) : work()),
    ...(executing?.by ? { by: executing.by } : {}),
    takenOver: (cause) => takenOver(runId, cause),
    fail: async (error, failedSteps) => (await own?.fail(error, failedSteps)) ?? false,
    ...(changed ? { ended: (known: 'canceled' | 'open') => warnWorkflowInputChanged(journal, runId, known) } : {}),
    settle: async (written = false) => {
      own?.leave();
      await executing?.leave(written);
      if (!(await runErasedSince(journal, runId, erasure))) return;
      // Read here, not imported: the deletion plan sits above the journals that hand out this lease.
      const { settleErasedRun } = await import('./model.js');
      await settleErasedRun(journal, runId, erasure);
      throw new RunErasedError(runId);
    },
  };
}

/**
 * An operation on a run that is not its birth — a cancel, an unwind, a score — needs the run. Absent, it
 * is refused as `RunNotFoundError` and writes nothing: its rows would have made the id read as a run that
 * exists (staff's), lost to whoever could still begin it.
 */
export async function existingRun(journal: Journal, runId: string): Promise<Extract<RunOwner, { state: 'owned' }>> {
  const owner = await runOwnerOf(journal as RawJournal, runId);
  if (owner.state === 'unreadable') throw owner.error;
  if (owner.state === 'missing') throw new RunNotFoundError(runId, { orgScoped: orgScopeOf(journal) !== undefined });
  return owner;
}

/**
 * A run born FROM another (fork, rollover, replay) belongs to the source's owner. Written FIRST — before
 * a single row is copied — so a crash half-way leaves a fork its owner can finish and nobody else can
 * take. A source that does not exist (or cannot be read) gives the new run nothing to inherit: refused.
 */
export async function inheritRunOwner(journal: RawJournal, srcRunId: string, dstRunId: string, fields: Record<string, unknown> = {}): Promise<Caller> {
  const src = await runOwnerOf(journal, srcRunId);
  if (src.state === 'unreadable') throw src.error;
  if (src.state === 'missing') throw new Error(`@gnldev/durable: run '${srcRunId}' does not exist — nothing to derive '${dstRunId}' from.`);
  return claimRunOwner(journal, dstRunId, src.owner, fields);
}

/**
 * The owner of a record that is NOT a run's `:input` (e.g. a cross-run idempotency window's owner
 * record): the same fields, no `_v` rule. A record with no owner fields — or none at all — was made
 * before owners were recorded, and is read as `unknown`'s: reachable by staff and by `unknown` only.
 */
export function fieldsOwner(rec: unknown): Caller {
  const r = (rec && typeof rec === 'object' ? rec : {}) as OwnerRecord;
  if (typeof r.resourceId === 'string' && r.resourceId !== '') return user(r.resourceId);
  return r.ownerKind === 'staff' ? STAFF : UNKNOWN;
}

/** How a refusal names an owner in its `detail` (never in the sentence — see RunOwnerMismatchError). */
export function ownerLabel(c: Caller): string {
  return c.kind === 'user' ? c.id : `(${c.kind})`;
}


/**
 * The target an owner record names, or `undefined` when it names none — a record written before
 * targets were recorded. Absence is not evidence: such a run is not refused to anyone. An agent's
 * record is its frozen request (`prompt`/`messages`), named by `agent` when the door knew the name.
 */
export function runTargetOf(rec: unknown): RunTarget | undefined {
  if (rec === null || typeof rec !== 'object') return undefined;
  const r = rec as Record<string, unknown>;
  for (const kind of ['workflow', 'network', 'batch'] as const) {
    const name = r[kind];
    if (typeof name === 'string') return { kind, ...(name !== '' ? { name } : {}) };
  }
  if (typeof r.agent === 'string' && r.agent !== '') return { kind: 'agent', name: r.agent };
  if (r.prompt !== undefined || r.messages !== undefined || r.system !== undefined) return { kind: 'agent' };
  return undefined;
}

/** Whether a run recorded for `recorded` may be driven as `requested`: same kind, and the same name when both are known. */
function sameTarget(recorded: RunTarget, requested: RunTarget): boolean {
  return recorded.kind === requested.kind && (recorded.name === undefined || requested.name === undefined || recorded.name === requested.name);
}

/**
 * THE rule "a runId belongs to the target that started it", for every run kind and every door.
 * `stranger` is the refusal for a caller who may not act on the run: a mismatched target is refused
 * to them as THAT, so the target is named only to someone who may act on the run.
 */
export function assertRunTarget(record: unknown, requested: RunTarget, runId: string, stranger?: Error): void {
  const recorded = runTargetOf(record);
  if (recorded === undefined || sameTarget(recorded, requested)) return;
  if (stranger) throw stranger;
  const label = (t: RunTarget) => (t.name !== undefined ? `${t.kind} '${t.name}'` : `a ${t.kind}`);
  throw new RunTargetMismatchError(
    `@gnldev/durable: runId "${runId}" was started for ${label(recorded)} and is now being run for ${label(requested)}. ` +
      `A runId belongs to one target: its journal holds that target's steps and result. Give each target its own runId.`,
    { runId, startedFor: recorded, requested },
  );
}

/**
 * THE refusal for a caller who may not act on a run: names nobody in the sentence (the owner is in
 * `detail`), and — only when the call named nobody at all — says how to name someone. A host resuming
 * a user's run from its own backend (an approval button) without a `caller` met this sentence and no
 * way through; measured on the support-desk example, whose approval never refunded.
 */
export function runOwnerRefusal(runId: string, recorded: Caller, requested: Caller): RunOwnerMismatchError {
  const hint = requested.kind === 'unknown'
    ? ' This call named nobody: pass `caller` — `STAFF` when your own backend acts as an operator (an approval, a resume), or the user it acts for.'
    : '';
  return new RunOwnerMismatchError(
    `@gnldev/durable: run '${runId}' belongs to a different subject. A run acts for the owner recorded at its start.${hint}`,
    { runId, owner: ownerLabel(recorded), requested: ownerLabel(requested) },
  );
}

/**
 * THE ENTRY of a run, for every kind: read the owner once, decide, and — for a run that does not exist
 * yet, when `birth` is given — record the owner at once (`claimRunOwner`). Returns who the run acts
 * for (`actingCaller`). Refuses with the store's own error when the owner cannot be read, and with
 * `RunOwnerMismatchError` when the caller may not act on the run; the refusal names nobody.
 *
 * An agent run passes no `birth`: its record is its frozen input, written later by `persistInput`
 * through the same `claimRunOwner`.
 *
 * @internal — engine plumbing shared with the MCP door (@gnldev/mcp): every run kind's entry calls it with options gnl
 * builds itself; a host starts a run through its kind's own API (runAgent, a workflow, a batch), which checks its options.
 */
export async function admitRun(
  journal: RawJournal,
  runId: string,
  caller: Caller,
  birth?: Record<string, unknown>,
  /**
   * The run's thread (its owner rule is the admission's, §8 "admit a run": one transaction with the run's row) and
   * whether the run writes its write-ahead `outcome` (default true: every door records `running`). With a thread, a run that
   * exists is entered through the admission too, so the thread's owner rule is applied on every entry, as today.
   * `wfInputHash` (B8): a workflow START's input fingerprint, decided inside the admission (filled where none is
   * stored, else compared: another one refuses the whole entry with `RunInputMismatchError`).
   * `enters` (B8, the workflow door): a run that exists is ENTERED through the admission on every call, so the call is
   * an attempt of its own (`attempt_epoch + 1`) that its ending is fenced by, a run born by another (a trigger's fire)
   * included; a run with a final ending is entered without a write.
   * `startsBirth` (an entry that STARTS the run: a stand-alone workflow's `beginRun`, a network's start): a run that
   * exists as a record opened ahead of its work (a fire, a fork, a queued job: never admitted, no outcome) is ADMITTED
   * by this start — a workflow through the store's workflow begin, any other kind through the admission (its row
   * admitted, its kind set, its write-ahead `running`); an admitted run is entered as it is, with no write.
   * `call` (a workflow run's entry): the call that executes the run from here, written with the entry's own write, or alone where
   * the entry makes none; `held` says whether it was (not on a run with a final ending: it only replays).
   */
  opts: { threadId?: string; writesOutcome?: boolean; enters?: boolean; wfInputHash?: string; startsBirth?: boolean; call?: RunCall } = {},
): Promise<{ acting: Caller; owner: RunOwner; attemptEpoch?: number; held?: boolean }> {
  // THE RUN'S HOLD NAMES THIS PROCESS, whichever door the run comes in by (process-liveness.ts `bindOwnLiveness`): bound before the
  // run's row is written, so the first run of a process is seen held by every other one, as the later ones are. A network started
  // directly and a batch's first item had no `host` row, and a sweep in another process deleted the run at work.
  await bindOwnLiveness(journal);
  const owner = await runOwnerOf(journal, runId);
  if (owner.state === 'unreadable') throw owner.error;
  // THE TOMBSTONE is read ONCE at a birth, by the admission below in its own transaction (THE TOMBSTONE CHECK, the
  // authoritative one): a new id goes there. A run's BIRTH RECORD (owned, not yet recorded) is the one case it does not
  // cover — with the run's row there the admission passes a `swept` row — so that case alone is asked here (`refuseSweptRunId`).
  if (birth && owner.state === 'owned' && !owner.recorded) await refuseSweptRunId(journal, runId);
  const refuse = (recorded: Caller) => runOwnerRefusal(runId, recorded, caller);
  const acting = actingCaller(owner, caller);
  if (!acting) throw refuse(owner.state === 'owned' ? owner.owner : UNKNOWN);
  const requested = runTargetOf(birth);
  if (requested && owner.state === 'owned') assertRunTarget(owner.record, requested, runId);
  const { [ENGINE_MINT]: mint, [RUN_AGAIN]: _again, ...record } = (birth ?? {}) as Record<string | symbol, unknown>;
  const threadId = opts.threadId ?? (typeof record.threadId === 'string' ? record.threadId : undefined);
  const as = birthKindOf(record);
  // A start on a record opened ahead of its work: it is admitted now (the run has begun), never left `pending`.
  const startsRecord = opts.startsBirth === true && owner.state === 'owned' && owner.admitted === false;
  // A START OF A RUN CARRIED FROM 0.18 (attempt 0: the upgrade gave it no attempt of this version) is entered through the
  // admission, so it holds an attempt its ending is fenced by, as a run born by this version does (a stand-alone
  // workflow's `failed` included). The owner read already holds it (`RunOwner.carried`): no read of its own.
  // A START OF A FAILED RUN (its recorded outcome `failed`: an ending that may be entered again on purpose) is a NEW
  // ATTEMPT, entered through the admission as the agent door enters one: `attempt_epoch + 1`, `running` again in the
  // same statement, an owed ending settled — so the run never reads as ended while it executes. The outcome rides on
  // the owner read already made; a healthy start or a resume of a waiting run is entered as it is, with no write.
  // A START OF A PAUSED WORKFLOW RUN (`paused`: its last call stopped at its step limit) goes on, so it is entered the same way
  // and reads `running` from here.
  // A START OF A CANCELED RUN is put to the admission too, which decides it under the row's lock (`entersFinal`) and writes
  // nothing: a door that read no cancel of its own (a network's) ran it again. A completed run is never one of them (a flag
  // written after its ending is stray: its records answer).
  const canceled = owner.state === 'owned' && owner.outcome !== 'completed' && (owner.canceled === true || owner.outcome === 'canceled');
  const enters = opts.enters === true || (opts.startsBirth === true && owner.state === 'owned' && (owner.carried === true || canceled || owner.paused === true || (owner.admitted === true && owner.outcome === 'failed')));
  if (birth && (owner.state === 'missing' || threadId !== undefined || enters || (startsRecord && as?.kind !== 'workflow'))) {
    // ONE admission (§8): the run's row and its thread's owner in one transaction. Two births racing for one id: the
    // insert has one winner, and the loser is held to it (a caller who may not act on its run is refused).
    const parent = typeof record.parentRunId === 'string' ? record.parentRunId : undefined;
    const a = await admitIn(journal, {
      runId, caller: acting, kind: as?.kind ?? 'other', ...(as?.name ? { entityName: as.name } : {}), ...(parent ? { parentRunId: parent } : {}),
      ...(threadId !== undefined ? { threadId } : {}), ...(opts.writesOutcome === false ? { writesOutcome: false } : {}),
      details: { ...(owner.state === 'missing' ? detailsOfBirth(record) : {}), ...(opts.wfInputHash !== undefined ? { wfInputHash: opts.wfInputHash } : {}) }, mint, newRun: owner.state === 'missing', ...(opts.call ? { call: opts.call } : {}),
    });
    const held = opts.call !== undefined && a.outcome !== 'final';
    // `attemptEpoch`: the attempt this admission gave the run, what its ending is fenced by.
    if (owner.state !== 'missing') return { acting, owner, attemptEpoch: a.attemptEpoch, held };
    const born: RunOwner = { state: 'owned', owner: a.acting, kind: 'other', recorded: true };
    return { acting: actingCaller(born, caller)!, owner: born, attemptEpoch: a.attemptEpoch, held };
  }
  if (startsRecord) {
    const s = await scopeOf(journal, 'admitRun');
    await s.store.workflow.beginRun({ ...s.at, runId, caller: acting });
  }
  return { acting, owner, ...(opts.call ? { held: await takeRunAsCall(journal as unknown as Journal, runId, opts.call) } : {}) };
}
