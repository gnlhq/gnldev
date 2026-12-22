// When a claim is LIVE — one rule, read by every place that asks.
//
// "Is this 'running' a live attempt or a corpse?" was answered in four places with the READER's own
// threshold (durable-tool's busy check, its claim loop, its takeover re-read, and run.ts's approval
// probe), and the claim formula `claimTtlMs ?? timeoutMs-derived` was recomputed four more times. The
// claim has carried its own threshold since 77bae1c5 (`claimTtlMs` on the stamp), but only the probe
// read it: a worker configured with a shorter TTL (a rolling deploy, a different run-level
// `timeouts.claimTtlMs`) took a live, renewed claim over and ran the effect beside it (release audit
// E4: 2 landings). The holder's threshold is the one that counts — it is the holder that renews at a
// third of it — so the stamp's own value is read first, everywhere, through this module.
import { randomUUID } from 'node:crypto';
import type { Journal } from './journal.js';
import { judgeAlive, livenessFor, storeOf } from './process-liveness.js';
import { scopeOf } from './store-scope.js';
import { unlessPortMissing } from './store/errors.js';
import type { ProcessLiveness } from './process-liveness.js';

/** A stale 'running' claim (after a crash) can be taken over once it is older than this. */
export const CLAIM_TTL_MS = 30_000;

/**
 * The claim TTL a call stamps on its claim: an explicit `claimTtlMs` (tool, then run), otherwise long
 * enough for the work the tool declares it may take (`timeoutMs`), never under the 30 s default.
 */
export function claimTtlFor(
  tool: { claimTtlMs?: number; timeoutMs?: number },
  ctx: { claimTtlMs?: number; toolTimeoutMs?: number },
): number {
  return tool.claimTtlMs ?? ctx.claimTtlMs ?? Math.max(CLAIM_TTL_MS, tool.timeoutMs ?? ctx.toolTimeoutMs ?? 0);
}

/**
 * THE STORE'S CLOCK behind a journal, a storage or a view (`system.now`, STORE_NOW()), or undefined for one with no store
 * port (a hand-built journal). Every kept `now` member of a bundled store reads it, so the clock is the store's, never a
 * worker's.
 */
export async function storeClockOf(given: unknown): Promise<number | undefined> {
  const s = await scopeOf(given, 'now').catch(unlessPortMissing(undefined));
  return s ? s.store.system.now({ via: s.at.via }) : undefined;
}

/**
 * The storage's clock. `startedAt`/`at` stamps are written by whichever worker claimed, so staleness is
 * measured on the shared clock, never a local one (clock skew would decide it otherwise): the store's (`storeClockOf`);
 * a journal with no store port answers with its own `now`, else this process's clock.
 */
export async function journalNow(journal: Pick<Journal, 'now'>): Promise<number> {
  const at = await storeClockOf(journal);
  if (at !== undefined) return at;
  return journal.now ? journal.now() : Date.now();
}

/**
 * A stamp dated `at` with threshold `ttlMs` is live at `now`: while it is younger than the TTL. At an age
 * equal to the TTL it is no longer live — the store's rule (`renewed_at + claim_ttl_ms > now`), so the
 * engine and every store draw one boundary. An undated stamp is never live.
 */
export function isLiveStamp(at: unknown, ttlMs: number, now: number): boolean {
  return typeof at === 'number' && now - at < ttlMs;
}

/**
 * A record is a LIVE claim: 'running', dated, and younger than ITS OWN `claimTtlMs` — `fallbackTtlMs`
 * (the reader's) only for a claim written before claims carried their threshold.
 */
export function isLiveClaim(rec: { status?: unknown; startedAt?: unknown; claimTtlMs?: unknown } | undefined, now: number, fallbackTtlMs: number): boolean {
  if (rec?.status !== 'running') return false;
  return isLiveStamp(rec.startedAt, ownTtl(rec, fallbackTtlMs), now);
}

/** How long a live claim has left at `now` (0 when it is not live). */
export function claimTimeLeft(rec: { startedAt?: unknown; claimTtlMs?: unknown }, now: number, fallbackTtlMs: number): number {
  return typeof rec.startedAt === 'number' ? Math.max(0, ownTtl(rec, fallbackTtlMs) - (now - rec.startedAt)) : 0;
}

function ownTtl(rec: { claimTtlMs?: unknown }, fallbackTtlMs: number): number {
  return typeof rec.claimTtlMs === 'number' ? rec.claimTtlMs : fallbackTtlMs;
}

// ── The claims this process holds ──────────────────────────────────────────────────────────────────
//
// A stamp this process wrote for an attempt it still holds is live, whatever its age: the attempt is here,
// in its body or settling it. Its age decided before when no liveness answered for the store (an
// in-memory or Sqlite :memory: store, a primitive called directly): a holder whose event loop stalled
// past the TTL (a GC pause, a synchronous burst) could not renew it, and a twin of the call in the same
// process judged it crashed and ran the effect beside it (audit 2026-10-16, a-stalled-holder-keeps-its-
// claim.test.ts). So a holder stamp carries the id of the attempt that holds it (`hold`), and this
// process keeps the ids it holds until the attempt ends. An id is never reused and never known to another
// process, which reads it as nothing and asks the holder's process liveness, then the age.
//
// Besides, the process keeps every id it holds in any store (`heldAnywhere`): an id held nowhere in this
// process names an attempt that has ENDED here — its outcome written, or its last write failed — and its
// stamp is over, whatever its process (`holderIsLive` rule 2). One held through another object for the
// store (a wrapper, a proxy) is not over: it is judged as before.

/** Names this process lifetime in the attempt ids it gives out: an id of another process says nothing about an ending here. */
const THIS_PROCESS = randomUUID();
const heldHere = new WeakMap<object, Set<string>>();
const heldAnywhere = new Set<string>();

/** A new hold id, for the stamp of a claim this process is about to write. Held from `holdHere`. */
export function newHoldId(): string {
  // Not ended from the moment it exists: a reader in this process may see its stamp written before the
  // writer is back to `holdHere` it. Whoever takes an id and does not write it gives it back (`releaseHold`).
  const id = `${THIS_PROCESS}.${randomUUID()}`;
  heldAnywhere.add(id);
  return id;
}

/** This process holds the claim stamped `hold` in `journal`'s store: every reader of that store here reads it live. */
export function holdHere(hold: unknown, journal: unknown): void {
  const store = storeOf(journal);
  if (typeof hold !== 'string' || !store) return;
  let ids = heldHere.get(store);
  if (!ids) heldHere.set(store, (ids = new Set()));
  ids.add(hold);
  heldAnywhere.add(hold);
}

/** The attempt that held `hold` has ended: its stamp is judged as any other's from here on. */
export function releaseHold(hold: unknown, journal: unknown): void {
  const store = storeOf(journal);
  if (typeof hold === 'string' && store) heldHere.get(store)?.delete(hold);
  if (typeof hold === 'string') heldAnywhere.delete(hold);
}

/** An attempt id this process gave out (`newHoldId`) and no longer holds anywhere: the attempt is over. */
const endedHere = (hold: unknown): boolean => typeof hold === 'string' && hold.startsWith(`${THIS_PROCESS}.`) && !heldAnywhere.has(hold);

/** Who a holder stamp names: the attempt (`hold`, this process's) and the process (`proc`, the store's liveness). */
export interface StampHolder { proc?: unknown; hold?: unknown }

/**
 * WHETHER THE HOLDER OF A STAMP STILL HOLDS IT — asked of who wrote it, never of the stamp's age:
 *
 *   1. a stamp whose attempt this process holds in that store (`hold`) is held;
 *   2. a stamp naming an attempt THIS process started and has ended (`endedHere`) is not: being the
 *      writer's process is not proof that the attempt is in flight. Its outcome was written, or its last
 *      write failed — only this process can know it. Read as live because the process is, it stayed held
 *      for the life of the process: a call answered busy forever, a lock never taken again (k3, A7);
 *   3. a stamp another process wrote is held exactly while that process is alive: a frozen process —
 *      past its TTL by any clock — still holds what it holds, a dead one holds nothing (process-liveness.ts).
 *
 * `undefined`: nobody can answer (no liveness for the store, no process on the stamp) — the caller
 * judges the stamp by its age on the store's clock.
 *
 * `l`: the liveness that answers for the store, when the caller holds its own (an executor).
 * `onWait`: called once when the answer has to wait out the reconnect grace of a holder whose lock is gone.
 */
export async function holderIsLive(holder: StampHolder, journal: unknown, l: ProcessLiveness | undefined = livenessFor(journal), onWait?: () => void): Promise<boolean | undefined> {
  if (typeof holder.hold === 'string' && heldHere.get(storeOf(journal) ?? {})?.has(holder.hold)) return true;
  if (endedHere(holder.hold)) return false;
  if (!l || typeof holder.proc !== 'string') return undefined;
  if (holder.proc === l.id) return true;
  return judgeAlive(l, holder.proc, onWait);
}

/**
 * THE LIVENESS OF A HOLDER STAMP — the one rule: its holder's answer (`holderIsLive`), and only when
 * nobody can answer, its age (`isLiveStamp`). Every reader asks through here or `claimIsLive`.
 */
export async function stampIsLive(at: unknown, ttlMs: number, now: number | (() => Promise<number>), holder: StampHolder, journal: unknown): Promise<boolean> {
  const alive = await holderIsLive(holder, journal);
  if (alive !== undefined) return alive;
  // `now` as a function: the store's clock is read only when the age decides (no holder answered) — one read saved
  // where a liveness answers (AG5).
  return isLiveStamp(at, ttlMs, typeof now === 'function' ? await now() : now);
}

/**
 * A CLAIM WHOSE WRITER REMOVES THE ENGINE'S "CONCLUDED DEAD" MARK ON RENEWAL (AL1). A rolling upgrade runs older
 * processes on the same store: an older holder renews only over its stamp exactly as it wrote it, so a mark written over
 * its claim made it lose while its body still ran, and a person's "it did not run" then ran the work twice (measured;
 * the published version wrote no mark and gave one effect). So a claim says what its writer can do, and the engine marks
 * only a claim that says it. The ABSENCE of the field is the safe default: a claim without it — written by an older
 * version, or by any other writer — is judged as the published version judges it (its TTL, or its holder's process
 * liveness), never by a mark. A reader that judges it dead refuses the call with the outcome-unknown error (durable-tool
 * `outcomeQuestion`), the call is listed in `pendingWork` and a person's answer is taken like any other (AQ1).
 * A capability, not a version: nothing is compared as text.
 */
export function removesDeadMark(rec: unknown): boolean {
  return typeof rec === 'object' && rec !== null && (rec as { removesDeadMark?: unknown }).removesDeadMark === true;
}

/**
 * `isLiveClaim`, asked of the holder first (see `stampIsLive`); `journal` is the store the claim was read from.
 * A claim the engine CONCLUDED DEAD (`concludedDead`: it refused the call with the outcome-unknown error, having
 * judged its attempts gone — durable-tool `concludeDead`) is not live for any reader: the engine and `pendingWork`
 * judge "this attempt is dead" by this one predicate, whether or not the reader can ask the holder (AC7, R20). The mark
 * is evidence only until the holder proves it is alive: its renewal writes the stamp without it (attempt.ts `renew`, AG1).
 * Only a claim that carries `removesDeadMark` is read by its mark (AL1); any other is judged by its TTL or its holder's
 * liveness, as the published version judged it — a mark another writer left on it included.
 */
export async function claimIsLive(
  rec: { status?: unknown; startedAt?: unknown; claimTtlMs?: unknown; proc?: unknown; hold?: unknown; concludedDead?: unknown } | undefined,
  now: number | (() => Promise<number>),
  fallbackTtlMs: number,
  journal: unknown,
): Promise<boolean> {
  if (rec?.status !== 'running') return false;
  if (rec.concludedDead !== undefined && removesDeadMark(rec)) return false;
  return stampIsLive(rec.startedAt, ownTtl(rec, fallbackTtlMs), now, rec, journal);
}
