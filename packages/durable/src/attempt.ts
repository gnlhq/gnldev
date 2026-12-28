// THE ATTEMPT THAT OWNS A CALL — the one place a call's records are written once it is claimed.
//
// The invariant: only the attempt that still owns a call may write its record or start its effect. A
// call is owned by the attempt whose 'running' stamp its record holds; a takeover (after the stamp went
// stale), an erasure, or a late success replaces that stamp, and from then on the attempt owns nothing.
//
// It was enforced site by site. Thirteen fixes added a compare-and-set or a busy check where a bug had
// been measured, and the sites they had not reached still acted for an attempt that had lost its call
// (release audit e-exactly-once, 11 Oct 2026): the body ran after a takeover had already run it (E1),
// a duplicate question was written over the takeover's success (E3). The heartbeat noticed the loss and
// only printed it. So the rule lives here, in one object, and the call site cannot forget it:
//
//   · every write of the call's records — its terminal record, a renewal, the give-back, the duplicate
//     marker and the cross-channel id it holds in flight — is a compare-and-set over the value this
//     attempt last wrote, made through this object;
//   · `assertHeld()` immediately before the body: the attempt proves it still owns the call (below);
//   · a lost attempt (a renewal that found the stamp replaced, a write that lost its compare-and-set)
//     is marked lost, and every later write or proof through it throws `AttemptLost` — the caller
//     answers from the record as it stands, like a claim that lost.
//
// One exception, stated where it is made: a SUCCESS is a fact about the effect, not this attempt's
// account of itself. An attempt that lost its call after its body ran (a stall past the TTL inside the
// body — release audit E6, the lease's residual; a partition) still records that the effect happened,
// over a record that says otherwise ('failed', a question, a given-back claim, or the claim of a later
// attempt that is itself gone — the call waiting at its retry ceiling with its outcome unknown). Never
// over an ANSWER — another success, a person's 'denied', a 'reflected' nudge: the run was told it and
// went on from it, and a replay must tell it the same — never over a LIVE claim (that attempt is
// executing: it settles its own), never into a record that is gone. A success that finds the call
// answered or held is kept beside it as a LATE REPORT (call-outcome.ts: the one fenced writer, the one
// reader) and said aloud — never silently dropped.

import type { Journal, ToolJournalRecord } from './journal.js';
import { stableStringify } from './hash.js';
import { stampFormat } from './format.js';
import { journalNow, stampIsLive, holdHere, releaseHold } from './liveness.js';
import { procStampFor, livenessFor, giveBack, sessionBack, LivenessUnavailableError } from './process-liveness.js';
import { type PriorHolder } from './side-success.js';
import { claimXidIn, inFlightXid, type XidCell, type XidPlan, type XidRecord } from './xid.js';
import type { HeldSide, SideKey } from './store/tool-calls/side-types.js';
import { sideId, sideRowOf } from './side-rows.js';
import { markerIsMine, sameCall, stampOf, type AttemptStamp } from './call-identity.js';
import type { CallStanding, SideReadings } from './call-standing.js';

/**
 * What a claim given back leaves when there was no record before it. A row cannot be deleted
 * (`put(key, undefined)` leaves it, and `putIfAbsent` then loses — see DupMarker.released), so this
 * marker stands for "no record": the call reads it as absent and takes it over by compare-and-set.
 * Same status as `releaseFailedClaim`'s tombstone, which reads as absent too: an operator released a
 * failed claim because its effect did not happen, so the next call is a FIRST call again. Read as a
 * record, it skipped every gate that answers only a fresh call — a `confirm: true` tool ran straight
 * after the release without asking anyone (measured).
 */

export const isUnstartedRelease = (v: unknown): boolean =>
  typeof v === 'object' && v !== null && (v as { status?: unknown }).status === 'released';

/** Per-(tool,args) duplicate marker — see the duplicate guard in durable-tool.ts. */
export interface DupMarker {
  firstToolCallId: string;
  /**
   * The run that wrote the marker. A marker is shared between runs (a thread's), and a tool-call id is
   * not unique across them — "this marker is my call's" is `sameCall` (call-identity.ts), never the id
   * alone. Absent on a marker written before this field: see `ownsLegacyMarker`.
   */
  firstRunId?: string;
  /** The record of the call that completed it (X4: the call's record is the truth, the marker an index of it). */
  callKey?: string;
  at: number;
  nudged?: boolean;
  /** Set while the first caller is still executing; finalized on success, released on failure. */
  inFlight?: boolean;
  /** The claim TTL of the attempt holding an in-flight marker: its liveness is judged by it (liveness.ts). */
  ttlMs?: number;
  /** The process holding an in-flight marker (process-liveness.ts): judged by that process before the TTL. */
  proc?: string;
  /** The attempt holding an in-flight marker (liveness.ts): live in the process that holds it. */
  hold?: string;
  /**
   * The attempt that held this marker FAILED and gave the slot back. This is a real field rather
   * than a deletion because `put(key, undefined)` does not delete a row: `get` reads it as absent,
   * but `putIfAbsent` still sees the row and loses — so the "release" poisoned every later claim,
   * and a legitimate retry after a failed attempt was permanently reported as a concurrent
   * duplicate. Under `sideEffectDuplicates:'block'` that turned exactly-once into exactly-ZERO
   * (audit-measured: executions=0 with no success anywhere). A released marker is claimable.
   */
  released?: boolean;
  /**
   * A SUCCESS RECORDED BESIDE A LIVE HOLDER (K12-40). An in-flight marker can belong to a call that is running RIGHT NOW (an
   * approval took it over from a dead twin, K12-39). A success of ANOTHER call (a person's "it ran" about that dead twin, its
   * own late success) must not erase it — the next call would be told only "completed" and run beside the live one — and must
   * not be lost either. So it is recorded here, on the holder's marker, and the marker says both: this holder is in flight,
   * and that call completed the work. When the holder ends without succeeding (it dies, gives the marker back, is settled as
   * not run), the marker becomes that completion (`completionOf`): never a silent re-run. A reader older than this field
   * reads the marker as the in-flight holder, as before. `nonce`: this one writing of it (K12-41) — a writer that gives back
   * what it wrote takes off only the completion carrying its own nonce, never another writer's completion of the same call.
   */
  completedBy?: { runId?: string; toolCallId: string; key?: string; at: number; nonce?: string };
  /**
   * THE HOLDER A SUCCESS DISPLACED (K12-44): this marker is a success written over another call's in-flight claim whose holder
   * was dead or unknown (side-success.ts). The success is the marker — a reader of any version sees the work completed — and
   * that holder is kept here: its own effect may have happened too. A later answer that it did not run takes off only this.
   */
  priorHolder?: PriorHolder;
}

/** The marker without a completion recorded beside it (K12-40): what its holder wrote. */
export function withoutCompletion(m: DupMarker): DupMarker {
  const { completedBy: _c, ...rest } = m;
  return rest;
}

/** `stored` is what `wrote` wrote, but for a completion recorded beside it or taken off since (K12-40): still the writer's marker. */
export const sameHolderMarker = (stored: DupMarker | undefined, wrote: DupMarker): stored is DupMarker =>
  stored !== undefined && stableStringify(withoutCompletion(stored)) === stableStringify(withoutCompletion(wrote));

/**
 * THE IN-FLIGHT FORM of a duplicate marker: the attempt of `runId`/`toolCallId` holds these arguments, dated `at`, judged
 * by its own TTL and by `stamp` (the process and the hold of that attempt, liveness.ts). The one shape an attempt claims
 * (`Attempt.claimDup`) and the one a call answered "it did not run" is set back to while its run will attempt it again
 * (the store's `sidesAfterNotRun`).
 */
export function inFlightMarker(runId: string, toolCallId: string, at: number, ttlMs: number, stamp: AttemptStamp): DupMarker & { firstRunId: string } {
  return { firstToolCallId: toolCallId, firstRunId: runId, at, inFlight: true, ttlMs, ...(stamp.proc !== undefined ? { proc: stamp.proc } : {}), ...(stamp.hold !== undefined ? { hold: stamp.hold } : {}) };
}

/**
 * WHERE A DUPLICATE MARKER IS KEPT: its journal key (a windowed call's, until S4), or the store's side row of a call-mode
 * call (side-rows.ts, B4 S2.2 (c)). The claim's arbitration below is the same over both; only the writes differ: the
 * journal compares and sets the value the claim built, the store writes its own in-flight value for the claim's holder
 * over the row's version as read.
 */
export interface DupCell {
  get(): Promise<DupMarker | undefined>;
  /** First writer wins. */
  insert(next: DupMarker): Promise<boolean>;
  /** Over `from` exactly as read; `takeOver`: an approval's takeover (K12-39), the completion beside it goes over too. */
  replace(from: DupMarker, next: DupMarker, takeOver?: boolean): Promise<boolean>;
  /** The marker read through its call's record (side-rows.ts `rowMarkerAsItsCallSays`). */
  asItsCallSays(raw: DupMarker | undefined, seen?: SideReadings): Promise<{ marker: DupMarker | undefined; standing?: CallStanding; stored?: DupMarker }>;
}

/** The claim of a duplicate marker over its side row (`DupCell`). */
export async function claimDupIn(
  cell: DupCell,
  journal: Journal,
  next: DupMarker & { firstRunId: string },
  staleTtlMs: number,
  windowTtlMs: number | undefined,
  own: AttemptStamp | undefined,
  seen?: SideReadings,
): Promise<{ won: boolean; cur?: DupMarker; stored?: DupMarker; stale: boolean }> {
  const stored = await cell.get();
  if (stored === undefined) {
    if (await cell.insert(next)) return { won: true, stale: false };
    const now = await cell.get();
    return { won: false, ...(now !== undefined ? { cur: now, stored: now } : {}), stale: false };
  }
  // Read through its call's record (X4): a completed marker over an open call is that call's attempt in flight. The
  // gate's reading is reused only for ANOTHER call's record: this call's own record is what its claim just changed.
  const read = await cell.asItsCallSays(stored, stored.firstToolCallId === next.firstToolCallId ? undefined : seen);
  const raw = read.stored ?? stored; // what the read left in the store (a stale one given back, one completed or repaired)
  const cur = read.marker as DupMarker;
  const now = await journalNow(journal);
  // A COMPLETED marker read as in flight (its call's record is open or live) is judged by that record; one stored in
  // flight by its own stamp — the record may be a later attempt of the same call (this claim's own, live here).
  const readAsInFlight = raw.inFlight !== true && cur.inFlight === true;
  const stale = readAsInFlight ? read.standing === 'open'
    : cur.inFlight === true && !(await stampIsLive(cur.at, cur.ttlMs ?? staleTtlMs, now, cur, journal));
  // A CALL IS NEVER A DUPLICATE OF ITSELF (AC1): a completed marker that names the call now claiming it is that call's
  // own index entry, left by a writer killed before its record (the call's record decided this attempt runs).
  const ownEntry = readAsInFlight && sameCall({ ...(raw.firstRunId ? { runId: raw.firstRunId } : {}), toolCallId: raw.firstToolCallId }, { runId: next.firstRunId, toolCallId: next.firstToolCallId });
  // FAZ-3 windowTtlMs: a COMPLETED marker older than the configured dedup window is not a duplicate
  // of anything anymore — takeable like a released one. A LIVE in-flight marker is never
  // window-expired (a live executor is arbitrated by its TTL alone); a stale one ages out like a
  // completed one.
  const windowExpired = windowTtlMs !== undefined && (cur.inFlight !== true || stale) && now - cur.at > windowTtlMs;
  // A stale in-flight marker is taken over only by the call that left it. For any other call it is
  // what it says: these arguments were running when their process stopped — the effect may have
  // happened, or have SUCCEEDED (a process that died between the call's record and this marker's
  // finish left exactly that). Taking it over ran the repeat with no block and no question (measured:
  // 2 executions under 'block' and under the default 'suspend'); the call that left it resumes through
  // its own crash ladder (recover, approval), and this one is a duplicate of something that may have run.
  const mine = markerIsMine(cur, { runId: next.firstRunId, toolCallId: next.firstToolCallId }, own);
  // THE ATTEMPT THIS CLAIM REPLACED: a marker of this same call held by the very attempt whose claim this one took over
  // (its hold is the replaced claim's, `own`) is that attempt's index entry, and the call's record has already passed the
  // call on (a takeover of a dead claim, or a person's "it did not run" for that attempt). It is taken over with the call,
  // whatever its own stamp still says: read as a live twin, it stopped the attempt the answer started with "started in this
  // run and has not finished" — a question about the call itself (measured: the R29 attempt-2 cell). A marker held by any
  // other attempt or call is judged as before.
  const replaced = mine && cur.inFlight === true && typeof own?.hold === 'string' && cur.hold === own.hold;
  const takeable = cur.released === true || windowExpired || ownEntry || replaced || (stale && mine);
  if (takeable && (await cell.replace(raw, next))) return { won: true, stale };
  // `stale`: the marker's writer is gone — what stands here is what a dead attempt left, not a live twin.
  // `stored`: the value in the store as read (what a takeover's compare-and-set must match, `Attempt.takeOverDup`).
  if (takeable) {
    const moved = await cell.get();
    return { won: false, ...(moved !== undefined ? { cur: moved, stored: moved } : {}), stale };
  }
  return { won: false, cur, stored: raw, stale };
}

/**
 * Thrown by an attempt that no longer owns its call when asked to write or start anything for it. A tool call answers it from
 * the call's record (durable-tool.ts). A streamed model step cannot take back what its reader has read, so there it ends the
 * call, naming the run (`stepLost`): the run is the other attempt's to end (outcome.ts `failRunOnStore`), and the caller is
 * told `run_busy`.
 */
export class AttemptLost extends Error {
  constructor(key: string, readonly runId?: string, message = `@gnldev/durable: the claim on ${key} is no longer this attempt's`) { super(message); this.name = 'AttemptLost'; }
}

/** The model step of `runId` another call answered first, as the call that lost it is told. */
export function stepLost(runId: string, step: number): AttemptLost {
  return new AttemptLost(`${runId}:model:${step}`, runId, `@gnldev/durable: another call works on run '${runId}' and answered its model step ${step} first; this call's own answer was discarded. The run goes on there: ask with the same runId to read how it ends`);
}

type RunningStamp = { status: 'running'; startedAt: number; attempts: number; claimTtlMs: number; idempotencyKey: string; hold?: string };

/**
 * WHERE THE CLAIM LIVES, when it is not the journal's record (B4 S2.2 (a'), (c)): a call-mode call's claim is the store's
 * call row, fenced by its holder (claim epoch and hold id) in every statement; the duplicate marker and the cross-channel
 * id it holds in flight are the store's side rows (side-rows.ts), claimed under the same holder and written with the
 * claim in one transaction (renewed with it, given back with it, completed by its success). Absent: the claim is the
 * journal record at `key`, its marker and id journal records (the windowed `args` mode).
 */
export interface ClaimPort {
  /** Re-dates the claim and the side rows it holds; `lost` (with what replaced it, in words): the claim is no longer this attempt's. */
  renew(sides: readonly SideKey[]): Promise<{ renewed: true } | { renewed: false; why: string }>;
  /**
   * Writes the attempt's account of itself over its own claim (a question, a refusal, a failure, a success) with its side
   * rows in the same transaction: a success lands on every side row of its plan (THE ONE RULE), any other ending gives
   * back the ones it holds (`held`) unless `keep` (a question the body itself asked). A SUCCESS that finds the call no
   * longer its own is still written where the store allows it (over a record that is neither an answer nor live), else
   * kept as a late report: true only when it was written.
   */
  writeOwn(record: ToolJournalRecord, held: readonly HeldSide[], keep: boolean): Promise<boolean>;
  /** Gives the claim back (the record to what it was before it) with the side rows it holds. False: it was not this attempt's any more. */
  giveBack(held: readonly HeldSide[], refused?: { readonly output: unknown }): Promise<boolean>;
  /** The call's duplicate marker, as the store's row, claimed under this claim's holder. */
  dupCell(dupKey: string): DupCell & { readonly side: SideKey };
  /** The call's cross-channel id, as the store's row, claimed under this claim's holder. */
  xidCell(plan: XidPlan): XidCell & { readonly side: SideKey };
}

export class Attempt {
  /** The tool's own execute has been called: from here on its effect may have happened. */
  started = false;
  /** The body timed out and is still running: the attempt settles its own record when it ends. */
  outlived = false;
  /** The side rows this attempt holds in flight: each with the row a takeover replaced. */
  private readonly rowHeld = new Map<string, HeldSide>();
  private state: 'held' | 'lost' | 'settled' = 'held';
  /** Every write this attempt makes runs in order: a renewal never lands between a check and a write. */
  private queue: Promise<unknown> = Promise.resolve();
  private timer: ReturnType<typeof setInterval> | undefined;
  private renewing = false;
  /** This process's monotonic time taken BEFORE the shared clock dated the current stamp (see assertHeld). */
  private datedAt: number;

  constructor(
    private readonly journal: Journal,
    readonly key: string,
    /** The raw value the claim replaced; `undefined`: there was none. */
    private readonly prior: unknown,
    private stamp: RunningStamp,
    datedAt: number,
    private readonly toolName: string,
    /** The claim's own store (the call row, or the window's row). */
    private readonly port: ClaimPort,
    /**
     * This process's session signal (process-liveness.ts `sessionSignal`) as it stood BEFORE the stamp was
     * dated. Aborted by the time the body is to start: the session went unproven past half its grace since
     * then — see `assertHeld`.
     */
    private readonly session?: AbortSignal,
  ) {
    this.datedAt = datedAt;
    // From here until `end()` this process holds the claim: its stamp reads live here at any age (liveness.ts).
    holdHere(stamp.hold, journal);
  }

  /** The stamp (hold, proc) of the call's own record this claim replaced: what proves a legacy marker its own (call-identity.ts). */
  get priorStamp(): AttemptStamp | undefined { return stampOf(this.prior); }
  /** The attempt counter its stamp carries. */
  get attempts(): number { return this.stamp.attempts; }
  /** The call's idempotency key, as its claim carries it (durable-tool.ts idempotencyKeyOf). */
  get idempotencyKey(): string { return this.stamp.idempotencyKey; }
  get held(): boolean { return this.state === 'held'; }
  /** The call is another attempt's now. */
  private get lost(): boolean { return this.state === 'lost'; }
  /** Holds a duplicate marker or a cross-channel id in flight. */
  get holdsMarkers(): boolean { return this.rowHeld.size > 0; }

  /**
   * Keeps the claim (and the marker and id it holds) fresh while the attempt is alive: re-dated every
   * third of the TTL, by compare-and-set over the value last written. A renewal that finds the stamp
   * replaced (another attempt claimed it, a person answered it, it was settled or erased) means the claim is
   * not this attempt's any more: the attempt is LOST — nothing further is written or started through it. The
   * engine's "concluded dead" mark alone does not replace it (see `renew`). A storage error is retried on the
   * next beat.
   */
  hold(): void {
    const every = Math.min(2_147_483_647, Math.max(1, Math.floor(this.stamp.claimTtlMs / 3)));
    this.timer = setInterval(() => {
      if (this.renewing || this.state !== 'held') return;
      this.renewing = true;
      void this.serial(() => this.renew())
        .catch((err) => console.warn(`@gnldev/durable: '${this.toolName}' is still running and its claim (${this.key}) could not be renewed — retrying:`, err))
        .finally(() => { this.renewing = false; });
    }, every);
    // A process whose only work left is a renewal timer has nothing to keep alive for: its claim expires.
    (this.timer as { unref?: () => void }).unref?.();
  }

  /** Stops renewing (an outcome is being written, or the call is over). Does not change ownership. */
  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  /**
   * The attempt is over — its outcome written, or nothing more to write. From here its stamp, and the
   * marker and id it held, are judged as anyone's (liveness.ts): by the process, then the age. Called once
   * the call's last write is done, never before it: a stamp released while its success was still being
   * written read as a crashed attempt's to a twin in this process.
   */
  end(): void {
    this.stop();
    releaseHold(this.stamp.hold, this.journal);
  }

  /**
   * Proves the attempt still owns the call, immediately before its body. Throws `AttemptLost` if not.
   *
   * Two ways a claim is taken over, two proofs:
   *   · by its PROCESS (a stamp naming a process liveness): the others read this process as dead a whole
   *     grace after its lock went (`judgeAlive`, 5 s by default) — far sooner than the stamp's TTL. Half a
   *     grace after its last proof the session signal is aborted. So a signal taken before the stamp was
   *     dated (`session`) and aborted now means the session went unproven long enough for the others to
   *     have taken the call — or the whole run — over, even if it is back now: nothing starts, the body is
   *     refused with LivenessUnavailableError, the claim is given back and the run is released (the
   *     executor continues it from its log, here or elsewhere). Measured before (liveness-audit D4): a
   *     session back after the grace passed `sessionBack`, the young stamp skipped the CAS below, and the
   *     body started ~4 s after another process had taken the run over (6 of 20 trials).
   *   · by its AGE (no liveness answers for the store): only once stale by its own TTL on the shared
   *     clock. This process knows how old its stamp is on its OWN monotonic clock (taken before the shared
   *     clock dated the stamp, so it never under-counts): younger than half its TTL, no such takeover can
   *     have happened yet and the proof costs no I/O — the common case. Older (a slow gate, a long lookup,
   *     a stalled process), it re-dates its own stamp by compare-and-set: winning proves ownership and
   *     restarts the lease for the body; losing means it was taken over.
   */
  async assertHeld(): Promise<void> {
    await this.serial(async () => {
      if (this.state !== 'held') throw new AttemptLost(this.key);
      // The claim names this process (process-liveness.ts): it is held exactly while the process holds
      // its own lock. A process whose session is gone (a partition, a terminated backend) may already be
      // judged dead by the others, and starts nothing.
      // A stamp naming an id this process no longer holds (its session was cut and it came back under a
      // new one) is not its own any more: the others read that id as dead.
      const proc = livenessFor(this.journal);
      const stampedBy = (this.stamp as { proc?: string }).proc;
      if (proc && stampedBy !== undefined && stampedBy !== proc.id) {
        this.state = 'lost';
        throw new AttemptLost(this.key);
      }
      // A session that is gone for a moment (a proof answered late under load, a terminated backend) is not
      // a call taken over: the others read this process as dead only a whole grace after its lock went, and
      // it takes the lock back under the same id. The body waits for it. One that is not back in time starts
      // nothing, and the claim stays this attempt's — the caller gives it back (the body never started) with
      // the refusal that says why, not as a call another executor holds.
      if (proc && stampedBy !== undefined && !(await sessionBack(proc))) throw new LivenessUnavailableError();
      if (proc && stampedBy !== undefined && this.session?.aborted) throw new LivenessUnavailableError();
      if (performance.now() - this.datedAt < this.stamp.claimTtlMs / 2) return;
      if (!(await this.renew())) throw new AttemptLost(this.key);
    });
  }

  /**
   * Writes the call's record as decided by this attempt — a question, a refusal, a failure — over its
   * own stamp only. Throws `AttemptLost` when the call is no longer its own (nothing is written).
   * The marker and id it holds are given back unless `keepMarkers` (a question the body itself asked:
   * the work has not happened yet and still stands for these arguments).
   */
  async settle(record: ToolJournalRecord, opts: { keepMarkers?: boolean } = {}): Promise<void> {
    await this.serial(async () => {
      this.stop();
      if (this.state !== 'held' || !(await this.writeOwn(record, opts.keepMarkers === true))) {
        this.state = 'lost';
        throw new AttemptLost(this.key);
      }
      this.state = 'settled';
      if (!opts.keepMarkers) this.rowHeld.clear();
    });
  }

  /**
   * A failure: this attempt's account of itself, written only over its own claim. False when the call
   * was taken over meanwhile — the failure is not written over the other attempt, and the marker and
   * id stay (they may stand for that attempt's run).
   */
  async fail(record: ToolJournalRecord): Promise<boolean> {
    try {
      await this.settle(record);
      return true;
    } catch (err) {
      if (err instanceof AttemptLost) return false;
      throw err;
    }
  }

  /**
   * A success — the effect happened (the body returned, or `lookup()` found it downstream). Written over
   * the attempt's own claim; when the call was taken over meanwhile, recorded as the fact it is over a
   * record that says otherwise (see the head of this file). False when nothing was written.
   */
  async succeed(record: ToolJournalRecord): Promise<boolean> {
    return this.serial(async () => {
      this.stop();
      // The store writes the success over the holder's own claim, else over a row that is neither an answer nor live,
      // else keeps it as a late report — in the one operation (`endCall`).
      const written = await this.port.writeOwn(record, this.state === 'held' ? [...this.rowHeld.values()] : [], false);
      this.rowHeld.clear();
      this.state = written ? 'settled' : 'lost';
      return written;
    });
  }

  /**
   * The call failed after its claim and before its body: nothing ran, so the record goes back to what
   * it was before this attempt claimed it — none (a 'released' marker stands for that), or an earlier
   * failed or crashed attempt with its counter. Only over its own stamp; the marker and id go back with
   * it. A write that fails is retried by this process until it lands (process-liveness.ts `giveBack`):
   * while this process lives, the claim names it and every other process reads the call as busy. Fenced
   * by this attempt's stamp, a late retry never touches a later claim of the same call.
   */
  async giveBack(): Promise<void> {
    // Once the body started there is nothing to give back — and a timed-out body still running keeps
    // its claim fresh until it settles (`outlived`).
    if (this.started) return;
    // A claim already lost is another attempt's now: nothing of this one to give back.
    await this.release().catch((err) => { if (!(err instanceof AttemptLost)) throw err; });
  }

  /** The record before this attempt claimed it was none (a given-back claim stands for none): the claim goes back to NO record. */
  get priorIsAbsent(): boolean { return this.prior === undefined || isUnstartedRelease(this.prior); }

  /**
   * Gives the claim back as `giveBack` does — the record to what it was, the marker and id with it — for a
   * body that RAN and said nothing was done (`refused()`, call-outcome.ts): the work stays free. Throws
   * `AttemptLost` when the claim is no longer this attempt's (it was taken over: that attempt's call now).
   */
  async release(refused?: { readonly output: unknown }): Promise<void> {
    if (this.lost) throw new AttemptLost(this.key);
    await this.serial(async () => {
      this.stop();
      if (this.state !== 'held') return;
      let said = false;
      await giveBack(this.stamp.hold ?? `${this.key}#${this.stamp.attempts}`, this.journal, async () => {
        try {
          if (this.state === 'held') this.state = (await this.port.giveBack([...this.rowHeld.values()], refused)) ? 'settled' : 'lost';
          if (this.state === 'settled') this.rowHeld.clear();
        } catch (err) {
          if (!said) console.warn(`@gnldev/durable: '${this.toolName}' did nothing, and its claim (${this.key}) could not be given back yet — retried until it lands:`, err);
          said = true;
          throw err;
        }
      });
    });
    if (this.lost) throw new AttemptLost(this.key);
  }

  /**
   * Claims the duplicate marker for these arguments in flight, before the body (see the same-step race
   * in durable-tool.ts). Stamped with this attempt's TTL so every reader judges its liveness the same
   * way. Lost: `cur` is what stands there. Throws `AttemptLost` when the call is no longer its own.
   */
  async claimDup(dupKey: string, runId: string, toolCallId: string, windowTtlMs: number | undefined, seen?: SideReadings): Promise<{ won: boolean; cur?: DupMarker; stored?: DupMarker; stale: boolean }> {
    return this.serial(async () => {
      if (this.state !== 'held') throw new AttemptLost(this.key);
      const claimed = inFlightMarker(runId, toolCallId, await journalNow(this.journal), this.stamp.claimTtlMs, { ...procStampFor(this.journal), ...(this.stamp.hold ? { hold: this.stamp.hold } : {}) });
      // The store's side row, claimed under this claim's holder (renewed, given back and completed with the claim).
      const cell = this.port.dupCell(dupKey);
      const got = await claimDupIn(cell, this.journal, claimed, this.stamp.claimTtlMs, windowTtlMs, stampOf(this.prior), seen);
      if (got.won) this.rowHeld.set(sideId(cell.side), cell.side);
      return got;
    });
  }

  /** Claims the cross-channel id in flight (its side row, `claimXidIn`). Throws `AttemptLost` when the call is no longer its own. */
  async claimXid(plan: XidPlan, runId: string, toolCallId: string, windowTtlMs: number | undefined): Promise<{ won: boolean; cur?: XidRecord; stored?: XidRecord }> {
    return this.serial(async () => {
      if (this.state !== 'held') throw new AttemptLost(this.key);
      const cell = this.port.xidCell(plan);
      const got = await claimXidIn(cell, this.journal, plan, runId, toolCallId, this.stamp.claimTtlMs, windowTtlMs, this.stamp.hold);
      if (got.won) { this.rowHeld.set(sideId(cell.side), cell.side); return { won: true }; }
      return { won: false, cur: got.cur, stored: got.stored };
    });
  }

  /**
   * AN APPROVAL THAT STANDS FOR A SEEN HOLDER TAKES ITS MARKER OVER (K12-39). A claim lost to a holder the person was shown
   * (the approval's seen list names it) lets the approved call run; left with that holder, the marker went on naming it, and
   * every later call whose question listed the same holder ran too, beside this one, unseen. So the marker passes to this
   * attempt — in flight, in its name and stamp — by compare-and-set from `from`, the exact value the losing claim read (its
   * `stored`), before the body runs. False: the marker moved since (another claimant, a renewal, a reader that completed or
   * gave it back); the caller reads it again and judges what stands there now like any holder. No retry here: each move
   * needs another writer, and the caller re-reads.
   *
   * Given back (the call settles without running, or fails), the marker is set back to `from`: the holder it was taken from
   * may still have run, and a later call must still be asked about it. Throws `AttemptLost` when the call is no longer its own.
   */
  async takeOverDup(dupKey: string, runId: string, toolCallId: string, from: DupMarker): Promise<boolean> {
    return this.serial(async () => {
      if (this.state !== 'held') throw new AttemptLost(this.key);
      // A success recorded beside the holder (K12-40) goes over with the marker: taken over, it is still that call's completion.
      const claimed: DupMarker = { ...inFlightMarker(runId, toolCallId, await journalNow(this.journal), this.stamp.claimTtlMs, { ...procStampFor(this.journal), ...(this.stamp.hold ? { hold: this.stamp.hold } : {}) }), ...(from.completedBy ? { completedBy: from.completedBy } : {}) };
      // Over the row as read; given back, the row it replaced is restored (the store's give-back, K12-39).
      const cell = this.port.dupCell(dupKey);
      const prior = sideRowOf(from);
      if (!prior || !(await cell.replace(from, claimed, true))) return false;
      this.rowHeld.set(sideId(cell.side), { ...cell.side, prior });
      return true;
    });
  }

  /** The same takeover for the cross-channel id (K12-39): its owner becomes this call, in flight; given back, `from` is restored. */
  async takeOverXid(plan: XidPlan, runId: string, toolCallId: string, from: XidRecord): Promise<boolean> {
    return this.serial(async () => {
      if (this.state !== 'held') throw new AttemptLost(this.key);
      // A success recorded beside the holder (K12-43) goes over with the id: taken over, it is still that call's completion.
      const claimed: XidRecord = { ...inFlightXid(plan, runId, toolCallId, await journalNow(this.journal), this.stamp.claimTtlMs, { ...procStampFor(this.journal), ...(this.stamp.hold ? { hold: this.stamp.hold } : {}) }), ...(from.completedBy ? { completedBy: from.completedBy } : {}) };
      const cell = this.port.xidCell(plan);
      const prior = sideRowOf(from);
      if (!prior || !(await cell.replace(from, claimed, true))) return false;
      this.rowHeld.set(sideId(cell.side), { ...cell.side, prior });
      return true;
    });
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.queue.then(fn, fn);
    this.queue = next.catch(() => undefined);
    return next;
  }

  /** The attempt's own write of its record: over its own claim (the port's holder fence). */
  private async writeOwn(record: ToolJournalRecord, keep = false): Promise<boolean> {
    return this.port.writeOwn(record, [...this.rowHeld.values()], keep);
  }

  /**
   * Re-dates the claim and the side rows it holds (the port's renewal, fenced by the holder). False: lost.
   *
   * THE HOLDER'S RENEWAL OUTRANKS A READER'S CONCLUSION (AG1, Q2). The engine's "concluded dead" mark (AC7) is
   * evidence only until the holder proves it is alive: a renewal over a claim whose only change is that mark — nobody
   * answered it, took it over, settled or erased it — lands, and writes the stamp WITHOUT the mark. The call is live
   * again from that moment: no reader lists it in doubt and no question stands while its body runs (measured before:
   * a holder cut off from the store past its TTL came back, could not renew over the mark, and the call stayed listed
   * while its body ran — a person's "it did not run" then ran the work twice). Without a renewal the mark stays and
   * the call stays listed and answerable (AC7). Any other change — an answer, a takeover, a settle, an erasure — makes
   * the compare-and-set lose, and the attempt is lost as before. Costs nothing on the common path: the record is read
   * only when the compare-and-set over the stamp lost.
   */
  private async renew(): Promise<boolean> {
    if (this.state !== 'held') return false;
    const datedAt = performance.now();
    const renewed = stampFormat({ ...this.stamp, startedAt: await journalNow(this.journal) });
    // The store re-dates the claim and every side row it holds in one statement over the holder.
    const r = await this.port.renew([...this.rowHeld.values()].map(({ kind, scopeKind, scopeId, toolName, digest }) => ({ kind, scopeKind, scopeId, toolName, digest })));
    if (!r.renewed) {
      this.state = 'lost';
      this.stop();
      console.warn(`@gnldev/durable: '${this.toolName}' is still running, but its claim (${this.key}) is no longer its own — ${r.why}; this attempt writes and starts nothing further for it.`);
      return false;
    }
    this.stamp = renewed;
    this.datedAt = datedAt;
    return true;
  }
}
