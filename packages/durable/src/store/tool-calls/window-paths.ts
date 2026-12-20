// THE WINDOW'S WRITES (design §8.1), ONCE for every store: each write W1–W27 of A4 with its COMPARE and its GONE
// clause, in §8.1's lock order (`runs` → own `tool_calls` → own `questions` → THE ROW → side and mark rows →
// `tool_call_late_reports` → `request_totals` → `request_slots`), over the in-transaction statements of one engine
// family (`WindowTx`: window-sql.ts for Postgres, MySQL, MariaDB and SQLite; window-mongo.ts for MongoDB). The engine
// family binds the logical values (window-rules.ts: THE ROW's columns by kind, REPLACE, THE TRIPLE, OSF, REV); the
// path decides nothing the design does not state, and nothing today's code does not do.
//
// THE ONLY FENCE OF A WINDOWED HOLDER (PL118b): OSF fences THE ROW for the holder's renewal and every ending; the
// call's mirror, seat, slot and pass columns are written in the same transaction after THE ROW matched, by C's own
// key, with no pass fence of their own. THE RUN'S OWN FENCE (PL125e) stays on the run's `runs` statements: a decision,
// a consume and a take refuse a stale `attempt_epoch` whole. A windowed take is NOT refused by a final ending (O11 (a)).
import { stableStringify } from '../../hash.js';
import { STORE_NOW, type ExactTime } from '../time.js';
import { deriveStatus } from '../admission/rules.js';
import type { RunStatus } from '../admission/types.js';
import type { LockMode } from '../lock-record.js';
import type { SideOwner } from './side-sql.js';
import type { HeldSide, SideKey, SideOutcome, SideRow, SuccessSide } from './side-types.js';
import type { Holder } from './types.js';
import { inFlightValue } from './side-rules.js';
import {
  KEEP, WINDOW_ANSWERS, coalesce, insertCols, mirrorCols, osfCond, ownerInsert, ownerSet, priorCols, recordAsRow, recordCols, releasedAfterFailure, replace,
  sentinelFor, siblingText, stampCols, tripleCond, windowKeyText, type Cond,
} from './window-rules.js';
import type {
  AdoptWindowInput, AloneCall, ClaimSideAloneAnswer, ClaimSideAloneInput, ReleaseSidesAloneInput, ConsumeAloneAnswer, ConsumeAloneInput, DecideAloneAnswer, DecideAloneInput, EndAloneInput, GiveBackAloneInput, TakeAloneAnswer, TakeAloneInput, WindowOwner, WindowRecord, WindowTriple,
  ConsumeWindowAnswer, ConsumeWindowInput, DecideWindowAnswer, DecideWindowInput, EndPassInput, EndWindowAnswer, EndWindowInput, GiveBackWindowAnswer,
  GiveBackWindowInput, LadderAnswer, MarkWindowInput, NotRunSidesWindowInput, ParkOnWindowInput, PendingWindowAnswer, PendingWindowInput, PointWindowInput,
  ReleaseWindowAnswer, ReleaseWindowInput, RenewWindowAnswer, RenewWindowInput, SettleDueInput, SettleWithInput, TakeWindowAnswer, TakeWindowInput, WindowCall,
  WindowCallRow, WindowKey, WindowLateReport, WindowQuestion, WindowRow, WindowStamp,
} from './window-types.js';

/** The run's row as a windowed call's writes read it. */
export interface WindowRun {
  readonly epoch: number;
  readonly requestRootId: string;
  readonly final: boolean;
  readonly nextOrd: number;
  readonly suspended: number;
  readonly outcome: string | null;
  readonly admitted: boolean;
  readonly status: RunStatus;
  readonly owner: SideOwner;
  /** CONDEMNED (B4 S6): the run's `compensated_at`, or — a task (`task:` id) — its launcher's `task_condemned_at`. */
  readonly compensated: boolean;
}

/** A read of THE ROW `FOR SHARE` that, on MongoDB, writes the document's `fence` (A SHARED READ ON MONGODB). */
export type RowMode = LockMode | 'shared-fenced';

/** The in-transaction statements of one engine family, each noted in the lock record in the place it locks. */
export interface WindowTx {
  run(runId: string, mode: LockMode): Promise<WindowRun | undefined>;
  call(callId: string, mode: LockMode): Promise<WindowCallRow | undefined>;
  insertCall(callId: string, cols: Record<string, unknown>): Promise<'inserted' | 'existed'>;
  setCall(callId: string, set: Record<string, unknown>): Promise<number>;
  /** The run's `next_ord` taken by a first write, and its record count (§4.1). */
  takeOrd(runId: string, ord: number): Promise<void>;
  /** "record a run's change for Studio's live feed" (the `run_changes` upsert). */
  feed(runId: string): Promise<void>;
  enterSuspended(runId: string, run: WindowRun): Promise<void>;
  leaveSuspended(runId: string, run: WindowRun, toolCallId: string, wake: boolean): Promise<void>;
  closeQuestions(runId: string, toolCallId: string): Promise<void>;
  /** The call's next question number (its address's questions locked first). */
  questionNo(runId: string, callAddress: string): Promise<number>;
  insertQuestion(runId: string, no: number, call: { toolCallId: string; callAddress: string; subjectId: string | null }, q: WindowQuestion, listed: boolean): Promise<void>;
  hasDenial(runId: string, callAddress: string): Promise<boolean>;
  flipSeat(row: WindowCallRow & { requestRootId: string }, counts: boolean): Promise<boolean>;
  deleteSlot(root: string, callId: string): Promise<void>;
  renewSlot(root: string, callId: string, runId: string, ttlMs: number): Promise<void>;
  wake(runId: string): Promise<void>;
  /** A run parked on THIS call woken (`awaits_woken`, its next look `now`): `wakeParkedOnCallIn`, the `runs` row already held exclusive. */
  wakeParkedOn(runId: string, toolCallId: string): Promise<void>;
  keyHash(digest: string): Buffer;
  row(key: WindowKey, mode: RowMode): Promise<WindowRow | undefined>;
  insertRow(key: WindowKey, cols: Record<string, unknown>): Promise<'inserted' | 'existed'>;
  /** An UPDATE of THE ROW by its key and `cond`, `rev = rev + 1` with it; the matched row count. */
  writeRow(key: WindowKey, set: Record<string, unknown>, cond: Cond): Promise<number>;
  /** THE ROW's `rev` and `renewed_at` as the store wrote them (read under the lock the write took). */
  rowVersion(key: WindowKey): Promise<{ rev: bigint; renewedAt: ExactTime | null }>;
  deleteRow(key: WindowKey): Promise<number>;
  deleteLate(key: WindowKey): Promise<number>;
  insertLate(key: WindowKey, v: { attempt: number; result: unknown; sameAsSettled: boolean | null }): Promise<string>;
  legacyArgs(runId: string, toolName: string, digest: string): Promise<Record<string, unknown> | undefined>;
  siblings(toolName: string, notDigest: string, limit: number): Promise<Array<{ state: string; argsHash: string | null }>>;
  storeMillis(): Promise<number>;
  /** Whether a run of this lineage has its `erased` tombstone (FENCED). */
  fenced(runIds: readonly string[]): Promise<boolean>;
  insertMark(kind: 'declined' | 'dup_nudge' | 'taint_nudge', scopeKind: 'request' | 'run', scopeId: string, toolName: string, digest: string, callId: string, toolCallId: string, owner: SideOwner): Promise<'inserted' | 'existed'>;
  setSide(side: SideKey, set: Record<string, unknown>, cond: { rev: bigint }): Promise<number>;
  successSides(callId: string, sides: readonly SuccessSide[], owner: SideOwner, isLive: (row: SideRow) => boolean | Promise<boolean>): Promise<SideOutcome[]>;
  giveBackSides(holder: Holder, runId: string, held: readonly HeldSide[]): Promise<SideOutcome[]>;
  renewSides(holder: Holder, sides: readonly SideKey[]): Promise<void>;
  /** A side row read in the transaction (T-SA's claim; `claimSide`'s read). */
  side(k: SideKey, mode: LockMode): Promise<SideRow | undefined>;
  /** A side row inserted first-wins (T-SA's claim; `claimSide`'s insert). */
  insertSide(k: SideKey, cols: Record<string, unknown>, owner: SideOwner, threadId: string | null): Promise<'inserted' | 'existed'>;
  notRunSides(callId: string, sides: readonly SideKey[], notAgain: boolean): Promise<void>;
}

/** One engine family: its transactions, and its plain reads. */
export interface WindowEngine {
  tx<T>(label: string, fn: (w: WindowTx) => Promise<T>): Promise<T>;
  readRow(key: WindowKey): Promise<WindowRow | undefined>;
  readLate(key: WindowKey): Promise<WindowLateReport[]>;
  readCall(callId: string): Promise<WindowCallRow | undefined>;
}

/** What sql.ts and mongo.ts add to the domain's implementation, with the organization resolved. */
export interface WindowImpl {
  window(orgId: string): WindowPaths;
}

/** Thrown inside a transaction to roll it back whole with an answer (caught by the engine family's `tx`). */
export class WindowRollback<T> { constructor(readonly answer: T) {} }

const NO_OWNER: SideOwner = { ownerKind: 'unknown', subjectId: null };
const holderOf = (s: WindowStamp): Holder => ({ callId: s.callId, claimEpoch: s.claimEpoch, holdId: s.holdId, attempt: s.attempts });
const byAge = (r: { liveByAge: boolean }) => r.liveByAge;
/** A stand-alone call in the shape the shared statements read (only its ids and names: no run's columns are written). */
const asCall = (c: AloneCall): WindowCall => ({ runId: c.runId, toolCallId: c.toolCallId, callId: c.callId, toolName: c.toolName, attemptEpoch: 0, delegation: false } as unknown as WindowCall);
const listedOf = (c: { runId: string; toolCallId: string }) => ({ resolvedCallIds: [c.toolCallId], resolvedBy: [{ runId: c.runId, toolCallId: c.toolCallId }] });

/** THE WINDOW REFERENCE (`source_*`) of a windowed call's row: THE ROW's key (`source_subject_id` the cross-run owner's person). */
function sourceCols(w: WindowTx, k: WindowKey, subjectId: string | null): Record<string, unknown> {
  return { source_claim_kind: 'idem', source_scope_kind: k.scopeKind, source_scope_id: k.scopeId, source_tool_name: k.toolName, source_key_hash: w.keyHash(k.digest), source_subject_id: k.scopeKind === 'org' ? subjectId : null };
}

/**
 * A windowed call's own row inserted with no record (A POINTER ROW's columns, §8.1 "the pointer", PL124f): `running`
 * with no holder, `ord` NULL, `dedupe = 'call'`, `args_hash` the window key's hash part (PL85a).
 */
function bareCall(w: WindowTx, run: WindowRun, call: WindowCall, k: WindowKey, extra: Record<string, unknown>): Record<string, unknown> {
  return {
    run_id: call.runId, request_root_id: run.requestRootId, call_address: call.callAddress, tool_call_id: call.toolCallId, subject_id: call.subjectId ?? null, tool_name: call.toolName,
    args_hash: k.digest, dedupe: 'call', idempotency_key: null, state: 'running', claim_epoch: 0, side_effect: call.sideEffect, delegation: call.delegation === true,
    seat_state: 'none', started_at: STORE_NOW, window_pointed: false, ...sourceCols(w, k, call.subjectId ?? null), ...extra,
  };
}

/**
 * Mirror(C): the call's own row written with `cols` (§4.4 THE MIRROR), its first write taking `ord`; the run's
 * `suspended_count` moved by the row's own move into or out of `suspended` (its question closed when it leaves).
 */
async function mirrorIn(w: WindowTx, run: WindowRun, call: WindowCall, k: WindowKey, own: WindowCallRow | undefined, cols: Record<string, unknown>): Promise<number> {
  const ord = own?.ord ?? run.nextOrd + 1;
  if (!own) await w.insertCall(call.callId, bareCall(w, run, call, k, { ...cols, ord }));
  else await w.setCall(call.callId, own.ord === null ? { ...cols, ord } : cols);
  const counted = !own || own.ord === null;
  if (counted) await w.takeOrd(call.runId, ord);
  const was = own?.state === 'suspended';
  const now = cols.state === 'suspended';
  // The feed (P5-12): a move of the suspended count writes it; else the first write's `tool_calls` (a shown column) does.
  if (was && !now) await w.leaveSuspended(call.runId, run, call.toolCallId, true);
  else if (!was && now) await w.enterSuspended(call.runId, run);
  else if (counted) await w.feed(call.runId);
  return ord;
}

/** The call's question (§8 "ask a person"): a re-ask closes the open one; listed by LD8. */
async function askIn(w: WindowTx, run: WindowRun, call: WindowCall, own: WindowCallRow | undefined, no: number, q: WindowQuestion): Promise<void> {
  const again = own?.state === 'suspended';
  if (again) await w.closeQuestions(call.runId, call.toolCallId);
  const to = again ? run.status : deriveStatus(run.outcome, run.suspended + 1, run.admitted);
  await w.insertQuestion(call.runId, no, { toolCallId: call.toolCallId, callAddress: call.callAddress, subjectId: call.subjectId ?? null }, q, q.kind === 'outcome' || to === 'suspended');
}

/** The pass's seat and slot after an ending (§8 "end a tool call"): the seat flip by the outcome, the slot deleted. */
async function seatAfter(w: WindowTx, own: WindowCallRow | undefined, call: WindowCall, run: WindowRun | undefined, counts: boolean): Promise<boolean> {
  const root = run?.requestRootId ?? call.requestRootId ?? call.runId;
  const counted = own ? await w.flipSeat({ ...own, requestRootId: root }, counts) : false;
  await w.deleteSlot(root, call.callId);
  return counted;
}

/** The paths of one organization. */
export interface WindowPaths {
  readRow(key: WindowKey): Promise<WindowRow | undefined>;
  readLate(key: WindowKey): Promise<WindowLateReport[]>;
  readCall(callId: string): Promise<WindowCallRow | undefined>;
  point(i: PointWindowInput): Promise<'pointed' | 'no-run'>;
  park(i: ParkOnWindowInput): Promise<{ outcome: 'parked'; row: WindowRow | undefined } | { outcome: 'no-run' }>;
  adopt(i: AdoptWindowInput): Promise<'adopted' | 'present' | 'none'>;
  decide(i: DecideWindowInput): Promise<DecideWindowAnswer>;
  consume(i: ConsumeWindowInput): Promise<ConsumeWindowAnswer>;
  take(i: TakeWindowInput): Promise<TakeWindowAnswer>;
  renew(i: RenewWindowInput): Promise<RenewWindowAnswer>;
  end(i: EndWindowInput): Promise<EndWindowAnswer>;
  giveBack(i: GiveBackWindowInput): Promise<GiveBackWindowAnswer>;
  settleDue(i: SettleDueInput): Promise<LadderAnswer>;
  settleWith(i: SettleWithInput): Promise<LadderAnswer>;
  markDead(i: MarkWindowInput): Promise<LadderAnswer>;
  markNotRun(i: MarkWindowInput): Promise<LadderAnswer>;
  sidesNotRun(i: NotRunSidesWindowInput): Promise<{ outcome: 'written'; present: boolean } | { outcome: 'no-run' }>;
  pending(i: PendingWindowInput): Promise<PendingWindowAnswer>;
  release(i: ReleaseWindowInput): Promise<ReleaseWindowAnswer>;
  takeAlone(i: TakeAloneInput): Promise<TakeAloneAnswer>;
  decideAlone(i: DecideAloneInput): Promise<DecideAloneAnswer>;
  consumeAlone(i: ConsumeAloneInput): Promise<ConsumeAloneAnswer>;
  endAlone(i: EndAloneInput): Promise<EndWindowAnswer>;
  giveBackAlone(i: GiveBackAloneInput): Promise<GiveBackWindowAnswer>;
  claimSideAlone(i: ClaimSideAloneInput): Promise<ClaimSideAloneAnswer>;
  releaseSidesAlone(i: ReleaseSidesAloneInput): Promise<{ outcome: 'released'; sides: SideOutcome[] }>;
  claimOwner(i: { call: WindowCall; key: WindowKey; owner: import('./window-types.js').WindowOwner }): Promise<'claimed' | 'not-proved' | 'condemned'>;
  endPass(i: EndPassInput): Promise<{ deleted: number; fenced: number }>;
}

/** THE ROWS of a set deleted with their late reports, in primary-key order (T-PEND; the removal packages' T-DEL, T-PUR, T-ERA). */
export async function deleteWindowRowsIn(w: WindowTx, keys: readonly WindowKey[]): Promise<number> {
  const order = [...keys].map((k) => ({ k, h: w.keyHash(k.digest) }))
    .sort((a, b) => cmp(a.k.scopeKind, b.k.scopeKind) || cmp(a.k.scopeId, b.k.scopeId) || cmp(a.k.toolName, b.k.toolName) || Buffer.compare(a.h, b.h));
  const found: WindowKey[] = [];
  for (const { k } of order) if (await w.row(k, 'exclusive')) found.push(k);
  let n = 0;
  for (const k of found) { n += await w.deleteRow(k); await w.deleteLate(k); }
  return n;
}
const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

export function windowPaths(e: WindowEngine): WindowPaths {
  const tx = e.tx.bind(e);

  /** W21 (T-LATE, or T-OUT without its run): a late SUCCESS keyed by THE ROW, THE ROW read shared; none kept when fenced. */
  const late = (i: EndWindowInput, output: unknown, alone: boolean): Promise<EndWindowAnswer> => tx(alone ? 'toolCalls.endWindowAlone' : 'toolCalls.endWindow', async (w): Promise<EndWindowAnswer> => {
    // T-SA: the stand-alone helper has no run; nothing of `runs` is read.
    const run = alone ? undefined : await w.run(i.call.runId, 'exclusive');
    const own = run ? await w.call(i.call.callId, 'exclusive') : undefined;
    const row = await w.row(i.key, 'shared-fenced');
    // GONE: a report never lands after its record is gone (`recordGone`, `call-outcome.ts:159-163`).
    if (!row) return { outcome: 'lost' };
    // THE ERASURE FENCE before the insert: a fenced writer keeps nothing (`call-outcome.ts:160-173`).
    // T-SA: no run, so no lineage an erasure could have fenced.
    if (!alone && await w.fenced(run ? (i.lineage ?? []) : [i.call.runId, ...(i.lineage ?? [])])) return { outcome: 'late', reportId: null, counted: false };
    const same = row.state === 'succeeded' ? stableStringify(output) === stableStringify(row.result) : null;
    const reportId = await w.insertLate(i.key, { attempt: i.stamp.attempts, result: output, sameAsSettled: same });
    // THE COUNT on C's seat (no seat count without the run: the seat is the run's).
    const counted = own && own.seatState !== 'counted' ? await w.flipSeat({ ...own, requestRootId: run!.requestRootId }, true) : false;
    return { outcome: 'late', reportId, counted };
  });

  /** The columns of a holder's ending by OSF (W12, W13, W16, W17, W19, W20). */
  const endingCols = (i: EndWindowInput): Record<string, unknown> => {
    const e = i.ending;
    const owner = ownerSet(i.key, i.owner);
    const ranBy = { ran_by_run_id: i.call.runId, ran_by_tool_call_id: i.call.toolCallId };
    switch (e.state) {
      case 'suspended':
        return { state: 'suspended', result: e.result, suspend_kind: e.suspendKind, suspend_call_id: e.suspendCallId, suspend_in_doubt: e.suspendInDoubt ?? null, idempotency_key: KEEP, answers: KEEP, ...owner };
      case 'denied':
        return { state: 'denied', result: e.result, resolved_call_ids: [i.call.toolCallId], resolved_by: [{ runId: i.call.runId, toolCallId: i.call.toolCallId }], ...owner };
      case 'succeeded':
        return {
          state: 'succeeded', result: e.result, args_hash: e.argsHash, attempts: i.stamp.attempts, ...ranBy, resolved_call_ids: [i.call.toolCallId],
          resolved_by: [{ runId: i.call.runId, toolCallId: i.call.toolCallId }], idempotency_key: i.stamp.idempotencyKey, side_records: e.sideRecords ?? null, answers: KEEP,
          record_rest: e.delegation ? { delegation: true } : null, ...owner,
        };
      case 'failed':
        return {
          state: 'failed', error: e.error, attempts: e.attempts, side_effect: e.sideEffect, did_not_run: e.didNotRun ? true : null, side_records: e.sideRecords ?? null, ...ranBy,
          answers: KEEP, idempotency_key: i.stamp.idempotencyKey, ...owner,
        };
    }
  };

  /** The mirror's columns of a holder's ending (the record as stamped; `attempt` the record's count). */
  const endingMirror = (i: EndWindowInput): Record<string, unknown> => {
    const e = i.ending;
    const base = { ranBy: e.state === 'succeeded' || e.state === 'failed' ? { runId: i.call.runId, toolCallId: i.call.toolCallId } : null, idempotencyKey: i.stamp.idempotencyKey };
    if (e.state === 'suspended') return mirrorCols({ ...recordAsRow({ state: 'suspended', result: e.result }), attempts: null });
    if (e.state === 'denied') return mirrorCols(recordAsRow({ state: 'denied', result: e.result, ...listedOf(i.call) }));
    if (e.state === 'succeeded') return mirrorCols(recordAsRow({ state: 'succeeded', result: e.result, attempts: i.stamp.attempts, ...base, ...listedOf(i.call) }));
    return mirrorCols(recordAsRow({ state: 'failed', error: e.error, attempts: e.attempts, sideEffect: e.sideEffect, didNotRun: e.didNotRun ? true : null, ...base }));
  };

  /** The holder's ending in its transaction (T-FACT; T-OUT when its run is gone), by `cond` (OSF, or W18's REV). */
  const endIn = async (w: WindowTx, i: EndWindowInput, cond: Cond | ((row: WindowRow | undefined) => Cond | undefined), extra: Record<string, unknown>, alone: boolean): Promise<EndWindowAnswer | 'miss'> => {
    const e = i.ending;
    const run = alone ? undefined : await w.run(i.call.runId, 'exclusive');
    const own = run ? await w.call(i.call.callId, 'exclusive') : undefined;
    const no = run && e.state === 'suspended' ? await w.questionNo(i.call.runId, i.call.callAddress) : 0;
    const row = await w.row(i.key, 'exclusive');
    const c = typeof cond === 'function' ? cond(row) : cond;
    if (!c) return 'miss';
    // THE ONE RULE: the side rows FIRST, before THE ROW's `succeeded` (rolled back with it on a miss).
    let sides: SideOutcome[] | undefined;
    if (e.state === 'succeeded' && i.sides?.length) sides = await w.successSides(i.call.callId, i.sides, run?.owner ?? (alone ? { ownerKind: i.owner.kind, subjectId: i.owner.subjectId ?? null } : NO_OWNER), i.isLiveSide ?? byAge);
    const n = await w.writeRow(i.key, replace({ ...endingCols(i), ...extra }), c);
    if (n !== 1) throw new WindowRollback('miss');
    // Any other ending gives back the markers the call holds, unless the body asked a question that keeps them.
    const keep = e.state === 'suspended' && e.keepMarkers === true;
    if (e.state !== 'succeeded' && !keep && i.held?.length) sides = await w.giveBackSides(holderOf(i.stamp), i.call.runId, i.held);
    let counted = false;
    if (run) {
      // Mirror(C), written after THE ROW matched, with no pass fence of its own.
      await mirrorIn(w, run, i.call, i.key, own, endingMirror(i));
      if (e.state === 'suspended') await askIn(w, run, i.call, own, no, e.question);
      const counts = e.state === 'succeeded' ? !i.call.delegation : e.state === 'failed' ? e.sideEffect : false;
      counted = await seatAfter(w, own, i.call, run, counts);
    } else if (!alone) {
      // T-OUT: nothing of the run's own rows (N1); the request's slot when it still exists.
      await w.deleteSlot(i.call.requestRootId ?? i.call.runId, i.call.callId);
    }
    // T-SA writes THE ROW only: no slot, and no ENDED SET (no run a removal could have fenced).
    const ended = !run && !alone && i.key.scopeKind === 'request' && (e.state === 'succeeded' || e.state === 'failed') ? i.key : undefined;
    return { outcome: 'written', outOfRun: !run, counted, ...(ended ? { ended } : {}), ...(sides ? { sides } : {}), ...(e.state === 'suspended' && run ? { questionNo: no } : {}) };
  };

  /** W8 and W10 on THE ROW (T-TAKE's statement; T-SA's whole write): the take's stamp, or LOST with the row read. */
  const takeRow = async (w: WindowTx, i: TakeWindowInput, row: WindowRow | undefined, epoch: number):
    Promise<{ stamp: WindowStamp; attempt: number; epoch: number } | { outcome: 'lost'; row: WindowRow | undefined }> => {
    const takeover = i.over?.takeover === true;
    const attempt = takeover ? (i.over!.attempts ?? 0) + 1 : 1;
    const base = { holdId: i.holdId, processId: i.processId ?? null, attempts: attempt, claimTtlMs: i.claimTtlMs, callId: i.call.callId, claimEpoch: epoch };
    let stampOf: Omit<WindowStamp, 'renewedAt'>;
    if (!i.over) {
      if (row) return { outcome: 'lost', row };
      stampOf = { ...base, idempotencyKey: i.idempotencyKey ?? null, ...(i.sideRecords !== undefined ? { sideRecords: i.sideRecords } : {}) };
      if ((await w.insertRow(i.key, insertCols(i.key, ownerInsert(i.key, i.owner), stampCols(stampOf)))) !== 'inserted') return { outcome: 'lost', row: undefined };
    } else {
      // GONE: the row read is gone → lost; the loop re-reads absent and INSERTS (`dt:3184-3199, 3385-3390`).
      if (!row) return { outcome: 'lost', row: undefined };
      if (row.rev !== i.over.rev) return { outcome: 'lost', row };
      if (!takeover && row.state !== 'released') return { outcome: 'lost', row };
      // An answer is consumed, never taken over (`dt:3348`); a `refused` ROW (W1 only) is taken over like any non-answer.
      if (takeover && WINDOW_ANSWERS.has(row.state)) return { outcome: 'lost', row };
      stampOf = {
        ...base, idempotencyKey: takeover ? row.idempotencyKey ?? i.idempotencyKey ?? null : i.idempotencyKey ?? null,
        ...(i.sideRecords !== undefined ? { sideRecords: i.sideRecords } : {}), ...(takeover && row.answers !== undefined && row.answers !== null ? { answers: row.answers } : {}),
      };
      const set = replace({ ...stampCols(stampOf), ...(takeover ? {} : ownerSet(i.key, i.owner)) });
      const cond: Cond = takeover ? [['rev', 'eq', i.over.rev]] : [['state', 'eq', 'released'], ['rev', 'eq', i.over.rev]];
      if ((await w.writeRow(i.key, set, cond)) !== 1) return { outcome: 'lost', row };
    }
    const v = await w.rowVersion(i.key);
    return { stamp: { ...stampOf, renewedAt: v.renewedAt! }, attempt, epoch };
  };

  /** W2's statement on THE ROW (T-DEC; T-SA's whole write): the INSERT first-wins, or the REPLACE over THE TRIPLE read. */
  const decideRow = async (w: WindowTx, i: { key: WindowKey; owner: WindowOwner; seen: WindowTriple | null }, row: WindowRow | undefined, record: WindowRecord):
    Promise<'written' | { outcome: 'moved'; row: WindowRow } | { outcome: 'busy' }> => {
    const set = recordCols(record);
    if (!row) {
      // GONE (PL125a): the gates read a row and the re-read finds none: BUSY, nothing written.
      if (i.seen !== null) return { outcome: 'busy' };
      await w.insertRow(i.key, insertCols(i.key, ownerInsert(i.key, i.owner), set));
      return 'written';
    }
    const cond: Cond | undefined = i.seen === null ? (row.state === 'released' ? [['state', 'eq', 'released']] : undefined) : tripleCond(i.seen);
    if (!cond) return { outcome: 'moved', row };
    const n = await w.writeRow(i.key, replace({
      ...set, ...ownerSet(i.key, i.owner), answers: KEEP, ...(record.idempotencyKey !== undefined ? { idempotency_key: coalesce(record.idempotencyKey) } : {}),
    }), cond);
    return n === 1 ? 'written' : { outcome: 'moved', row };
  };

  /** W7's statement: the consumer appended to THE ROW's lists under its lock (REV of the locked read); the row after, or none when listed. */
  const appendIn = async (w: WindowTx, key: WindowKey, row: WindowRow, call: { runId: string; toolCallId: string }): Promise<WindowRow | undefined> => {
    const by = row.resolvedBy ?? [];
    if (by.some((b) => b.runId === call.runId && b.toolCallId === call.toolCallId)) return undefined;
    const ids = row.resolvedCallIds ?? [];
    const n = await w.writeRow(key, { resolved_by: [...by, { runId: call.runId, toolCallId: call.toolCallId }], resolved_call_ids: ids.includes(call.toolCallId) ? ids : [...ids, call.toolCallId] },
      [['rev', 'eq', row.rev]]);
    if (n !== 1) throw new Error('@gnldev/durable: THE ROW moved under its own lock');
    return (await w.row(key, 'exclusive'))!;
  };

  /** The holder's ending (W12–W20), its lost branch (W18) and late report (W21); `alone`: T-SA, THE ROW only. */
  const endPath = async (i: EndWindowInput, alone: boolean): Promise<EndWindowAnswer> => {
      const label = alone ? 'toolCalls.endWindowAlone' : 'toolCalls.endWindow';
      const fact = await tx(label, (w) => endIn(w, i, osfCond(i.stamp), {}, alone));
      if (fact !== 'miss') return fact;
      // A lost failure, question or refusal writes nothing (a window gets late reports for successes only, PL124e).
      if (i.ending.state !== 'succeeded') return { outcome: 'lost' };
      const output = i.ending.result;
      // W18: up to three rounds, each a fresh read and judgement (LIVENESS FIRST), the write by REV.
      for (let round = 0; round < 3; round++) {
        const seen = await e.readRow(i.key);
        if (!seen) return { outcome: 'lost' };
        if (WINDOW_ANSWERS.has(seen.state) || seen.state === 'refused') return late(i, output, alone);
        if (seen.state === 'running' && (i.isLive ? await i.isLive(seen) : seen.liveByAge)) return late(i, output, alone);
        const over = await tx(label, (w) => endIn(w, i, (row) => (row && row.rev === seen.rev ? [['rev', 'eq', seen.rev]] : undefined),
          { overruled_answer: seen.declaredNotDone ?? null }, alone));
        if (over !== 'miss') return over.outcome === 'written' ? { outcome: 'written-over', outOfRun: over.outOfRun, ...(over.ended ? { ended: over.ended } : {}), ...(over.sides ? { sides: over.sides } : {}) } : over;
      }
      return { outcome: 'lost' };
    };

  /** W14 and W15; `alone`: T-SA, THE ROW only (no run, no mirror, no seat, no slot). */
  const giveBackPath = (i: GiveBackWindowInput, alone: boolean): Promise<GiveBackWindowAnswer> => tx(alone ? 'toolCalls.giveBackWindowAlone' : 'toolCalls.giveBackWindow', async (w): Promise<GiveBackWindowAnswer> => {
      const run = alone ? undefined : await w.run(i.call.runId, 'exclusive');
      const own = run ? await w.call(i.call.callId, 'exclusive') : undefined;
      await w.row(i.key, 'exclusive');
      // W15 (1): over a work key that was free before the claim, the owner cleared when it is C's (all three, NULL-safe).
      const free = i.prior === undefined || (i.prior.state === 'released' && i.prior.notStarted);
      if (i.refused && i.key.scopeKind === 'org' && free) {
        const o = i.refused.owner;
        await w.writeRow(i.key, { owner_kind: null, subject_id: null, owner_org_id: null }, [['owner_kind', 'eq', o.kind], ['subject_id', 'eq', o.subjectId ?? null], ['owner_org_id', 'eq', o.orgId ?? null]]);
      }
      const back = i.prior
        ? priorCols(i.prior)
        : { state: 'released', not_started: true, holder_call_id: null, record_rest: { releasedAt: await w.storeMillis(), toolName: i.key.toolName } };
      // (2) W14's statement by OSF; 0 rows: LOST, and (1) is rolled back with it (CHANGELOG B47).
      if ((await w.writeRow(i.key, replace(back), osfCond(i.stamp))) !== 1) throw new WindowRollback({ outcome: 'lost' });
      if (i.held?.length) await w.giveBackSides(holderOf(i.stamp), i.call.runId, i.held);
      if (run && own) {
        await w.setCall(i.call.callId, { holder_hold_id: null, holder_process_id: null });
        if (i.refused) {
          // (3) C's own row `refused` (it stops being A MIRROR by its state); `source_*` kept.
          await mirrorIn(w, run, i.call, i.key, own, mirrorCols(recordAsRow({ state: 'refused', result: i.refused.result, ...listedOf(i.call) })));
        }
        await seatAfter(w, own, i.call, run, false);
      } else if (!run && !alone) {
        await w.deleteSlot(i.call.requestRootId ?? i.call.runId, i.call.callId);
      }
      return { outcome: i.refused ? 'refused' : 'given-back', outOfRun: !run };
    });

  return {
    readRow: (k) => e.readRow(k),
    readLate: (k) => e.readLate(k),
    readCall: (c) => e.readCall(c),

    // THE POINTER (gate 4; T-PTR): `window_pointed`, the row inserted as A POINTER ROW when absent; over A PARK ROW the
    // two columns the park could not know set to the call's own values. No statement on THE ROW.
    point: (i) => tx('toolCalls.pointWindow', async (w) => {
      const run = await w.run(i.call.runId, 'shared');
      if (!run) return 'no-run';
      const own = await w.call(i.call.callId, 'exclusive');
      if (!own) { await w.insertCall(i.call.callId, bareCall(w, run, i.call, i.key, { window_pointed: true })); return 'pointed'; }
      const isPark = !own.windowPointed && own.ord === null && own.seatState === 'none' && own.claimEpoch === 0 && own.source !== null;
      await w.setCall(i.call.callId, { window_pointed: true, ...(isPark ? { side_effect: i.call.sideEffect, delegation: i.call.delegation === true } : {}), ...(own.source === null ? sourceCols(w, i.key, i.call.subjectId ?? null) : {}) });
      return 'pointed';
    }),

    // THE PARK (T-PARK): A PARK ROW when the call has none; THE ROW read shared for the after-check (cell PK).
    park: (i) => tx('toolCalls.parkOnWindow', async (w) => {
      const run = await w.run(i.runId, 'exclusive');
      if (!run) return { outcome: 'no-run' as const };
      const own = await w.call(i.callId, 'exclusive');
      if (!own) {
        await w.insertCall(i.callId, {
          run_id: i.runId, request_root_id: run.requestRootId, call_address: i.toolCallId, tool_call_id: i.toolCallId, subject_id: null, tool_name: i.key.toolName,
          args_hash: i.key.digest, dedupe: 'call', idempotency_key: null, state: 'running', claim_epoch: 0, side_effect: false, delegation: false, seat_state: 'none',
          started_at: STORE_NOW, window_pointed: false, ...sourceCols(w, i.key, null),
        });
      }
      return { outcome: 'parked' as const, row: await w.row(i.key, 'shared-fenced') };
    }),

    // W1 (T-ADOPT): the run's legacy `'args'` row copied whole as the request window's ROW, first wins; never INSERT IGNORE.
    adopt: (i) => tx('toolCalls.adoptLegacyWindow', async (w) => {
      const run = await w.run(i.runId, 'shared');
      if (!run) return 'none';
      const t = await w.legacyArgs(i.runId, i.key.toolName, i.key.digest);
      if (!t) return 'none';
      const st = t.state as string;
      if (st === 'canceled') return 'none';
      const state = st === 'given_back' ? 'released' : st;
      const suspend = state === 'suspended' ? (t.result as { __gnl_suspend?: Record<string, unknown> } | null)?.__gnl_suspend : undefined;
      const running = state === 'running';
      const set: Record<string, unknown> = {
        state, holder_process_id: running ? t.holder_process_id : null, holder_hold_id: running ? t.holder_hold_id : null, claim_ttl_ms: running ? t.claim_ttl_ms : null,
        renewed_at: running ? t.renewed_at : null, not_started: st === 'given_back', resolved_call_ids: t.resolved_call_ids ?? null, resolved_by: t.resolved_by ?? null,
        attempts: t.attempt ?? null, result: t.result ?? null, error: t.error ?? null, args_hash: ['succeeded', 'reflected', 'refused'].includes(state) ? t.args_hash : null,
        idempotency_key: t.idempotency_key ?? null, ran_by_run_id: t.ran_by_run_id ?? null, ran_by_tool_call_id: t.ran_by_tool_call_id ?? null,
        side_effect: state === 'failed' ? t.side_effect : null, did_not_run: t.did_not_run ?? null, concluded_dead_at: t.concluded_dead_at ?? null,
        declared_not_done: t.declared_not_done ?? null, declared_not_done_attempts: t.declared_not_done_attempts ?? null, declared_by: t.declared_by ?? null,
        declared_at: t.declared_at ?? null, declared_note: t.declared_note ?? null, answers: t.answers ?? null, overruled_answer: t.overruled_answer ?? null,
        prior_failure: t.prior_failure ?? null, side_records_due: t.side_records_due ?? null,
        suspend_kind: suspend?.kind ?? null, suspend_call_id: suspend?.toolCallId ?? null, suspend_in_doubt: (suspend?.inDoubt as { status?: string } | undefined)?.status ?? null,
        record_rest: st === 'given_back' ? { toolName: i.key.toolName, ...(t.delegation ? { delegation: true } : {}) } : t.delegation ? { delegation: true } : null,
      };
      const key = { ...i.key, scopeKind: 'request' as const, scopeId: t.request_root_id as string };
      return (await w.insertRow(key, insertCols(key, { owner_kind: run.owner.ownerKind, subject_id: null, owner_org_id: null }, set))) === 'inserted' ? 'adopted' : 'present';
    }),

    // W2, W2a–W2s, W9 (T-DEC): a decision before the claim, THE ROW, the call's mirror and its question in one transaction.
    decide: (i) => tx('toolCalls.decideWindow', async (w): Promise<DecideWindowAnswer> => {
      const run = await w.run(i.call.runId, 'exclusive');
      if (!run) return { outcome: 'no-run' };
      if (run.epoch !== i.call.attemptEpoch) return { outcome: 'stale' };
      const own = await w.call(i.call.callId, 'exclusive');
      let record = i.record;
      // Gate 3's standing "no": a question over it is the `denied` record, nobody asked (§8.1 A PERSON'S DECISIONS).
      if (record.state === 'suspended' && i.standingNo && (await w.hasDenial(i.call.runId, i.call.callAddress))) record = i.standingNo;
      const asks = record.state === 'suspended' && i.question !== undefined;
      const no = asks ? await w.questionNo(i.call.runId, i.call.callAddress) : 0;
      const row = await w.row(i.key, 'exclusive');
      // W2n / W2r: the nudge mark after THE ROW; `nudged` on the marker whether the insert won or lost.
      let nudge: 'won' | 'lost' | undefined;
      if (i.nudge) {
        const digest = i.key.digest;
        nudge = (await w.insertMark(i.nudge.kind, 'run', i.call.runId, i.call.toolName, digest, i.call.callId, i.call.toolCallId, run.owner)) === 'inserted' ? 'won' : 'lost';
        if (i.nudge.marker) await w.setSide(i.nudge.marker.side, { nudged: true }, { rev: i.nudge.marker.seen.rev });
        if (nudge === 'lost') {
          if (!i.nudge.lost) return { outcome: 'nudge-lost' };
          record = i.nudge.lost;
        }
      }
      const tag = nudge ? { nudge } : {};
      const wrote = await decideRow(w, i, row, record);
      if (wrote !== 'written') return { ...wrote, ...tag };
      const ord = await mirrorIn(w, run, i.call, i.key, own, mirrorCols(recordAsRow(record)));
      if (asks) await askIn(w, run, i.call, own, no, i.question!);
      if (i.declined && record.state === 'denied') await w.insertMark('declined', 'request', run.requestRootId, i.call.toolName, i.declined.digest, i.call.callId, i.call.toolCallId, run.owner);
      return { outcome: 'written', ord, state: record.state, ...(asks ? { questionNo: no } : {}), ...tag };
    }),

    // W7 and every consume (T-CON, THE CONSUMER'S ORDER): the append under THE ROW's lock, the mirror after it, whole.
    consume: (i) => tx('toolCalls.consumeWindow', async (w): Promise<ConsumeWindowAnswer> => {
      const run = await w.run(i.call.runId, 'exclusive');
      if (!run) return { outcome: 'no-run' };
      if (run.epoch !== i.call.attemptEpoch) return { outcome: 'stale' };
      const own = await w.call(i.call.callId, 'exclusive');
      const no = i.question ? await w.questionNo(i.call.runId, i.call.callAddress) : 0;
      let row = await w.row(i.key, 'exclusive');
      // GONE: a record that is no longer there is not written back (`dt:1087-1088`); the caller mirrors the answer it read.
      if (!row) {
        if (!i.read || !WINDOW_ANSWERS.has(i.read.state)) return { outcome: 'gone' };
        return { outcome: 'gone', ord: await mirrorIn(w, run, i.call, i.key, own, mirrorCols(i.read)) };
      }
      if (WINDOW_ANSWERS.has(row.state)) {
        const appended = await appendIn(w, i.key, row, i.call);
        if (appended) row = appended;
        const ord = await mirrorIn(w, run, i.call, i.key, own, mirrorCols({ ...row, sideEffect: row.sideEffect }));
        return { outcome: 'consumed', row, ord, appended: appended !== undefined };
      }
      if (row.state === 'suspended') {
        // A later call of any run of the window: its own `suspended` row, its sentinel naming its own id, no lists, its OWN question.
        const result = sentinelFor(row.result, i.call.toolCallId, row.suspendCallId);
        const ord = await mirrorIn(w, run, i.call, i.key, own, { ...mirrorCols({ ...row, resolvedCallIds: null, resolvedBy: null }), result });
        const asks = i.question !== undefined && own?.state !== 'suspended';
        if (asks) await askIn(w, run, i.call, own, no, i.question!);
        return { outcome: 'consumed', row, ord, appended: false, ...(asks ? { questionNo: no } : {}) };
      }
      return { outcome: 'not-an-answer', row };
    }),

    // W8 (the take) and W10 (the takeover; W23 goes round the ladder to it) (T-TAKE).
    take: (i) => tx('toolCalls.takeWindow', async (w): Promise<TakeWindowAnswer> => {
      const run = await w.run(i.call.runId, 'exclusive');
      // N3: no `runs` row → nothing written, no claim, no body. THE RUN'S OWN FENCE refuses a stale pass whole.
      if (!run) return { outcome: 'no-run' };
      if (run.epoch !== i.call.attemptEpoch) return { outcome: 'stale' };
      // A CONDEMNED RUN takes no claim (B4 S6): read under the run's exclusive lock (MongoDB: its fence) the condemnation
      // writes `compensated_at` under; nothing written, no body.
      if (run.compensated) return { outcome: 'condemned' };
      const own = await w.call(i.call.callId, 'exclusive');
      const row = await w.row(i.key, 'exclusive');
      const got = await takeRow(w, i, row, (own?.claimEpoch ?? 0) + 1);
      if (!('stamp' in got)) return got;
      const { stamp, attempt, epoch } = got;
      // C's pass columns on its own row; NOT its state, result, lists or `ord` (§4.4 THE MIRROR).
      const pass = { claim_epoch: epoch, holder_hold_id: i.holdId, holder_process_id: i.processId ?? null, claim_ttl_ms: i.claimTtlMs, renewed_at: STORE_NOW };
      if (!own) await w.insertCall(i.call.callId, bareCall(w, run, i.call, i.key, pass));
      else await w.setCall(i.call.callId, pass);
      return { outcome: 'taken', stamp, prior: i.over ? row : undefined, attempt };
    }),

    // W11 (T-REN; T-OUT without its run): THE ROW by OSF only, the new `renewed_at` returned in THE EXACT TIME form.
    renew: (i) => tx('toolCalls.renewWindow', async (w): Promise<RenewWindowAnswer> => {
      const run = i.runId !== undefined ? await w.run(i.runId, 'shared') : undefined;
      const own = run ? await w.call(i.stamp.callId, 'exclusive') : undefined;
      const n = await w.writeRow(i.key, { renewed_at: STORE_NOW, concluded_dead_at: null }, osfCond(i.stamp));
      // GONE or not its own: LOST, nothing written (`attempt.ts:666-677`).
      if (n !== 1) return { outcome: 'lost' };
      const v = await w.rowVersion(i.key);
      if (own) await w.setCall(i.stamp.callId, { renewed_at: STORE_NOW });
      if (i.sides?.length) await w.renewSides(holderOf(i.stamp), i.sides);
      if (i.slotRequestRootId !== undefined && i.runId !== undefined) await w.renewSlot(i.slotRequestRootId, i.stamp.callId, i.runId, i.stamp.claimTtlMs);
      return { outcome: 'renewed', stamp: { ...i.stamp, renewedAt: v.renewedAt! }, outOfRun: !run };
    }),

    // W12, W13, W16, W17, W19, W20 (T-FACT; T-OUT without its run); the miss: W18 (T-LOST) and W21 (T-LATE).
    end: (i) => endPath(i, false),

    // W14 (the give-back) and W15 (`refused()`), T-FACT: the prior VERBATIM by OSF, or the released form.
    giveBack: (i) => giveBackPath(i, false),

    // T-SA (the stand-alone helper, design §2.1): THE ROW only — no `runs` read, no mirror, no pointer, no seat or slot.
    takeAlone: (i) => tx('toolCalls.takeWindowAlone', async (w): Promise<TakeAloneAnswer> => {
      const row = await w.row(i.key, 'exclusive');
      const got = await takeRow(w, { ...i, call: asCall(i.call) }, row, (row?.holderClaimEpoch ?? 0) + 1);
      if (!('stamp' in got)) return got;
      return { outcome: 'taken', stamp: got.stamp, prior: i.over ? row : undefined, attempt: got.attempt };
    }),
    decideAlone: (i) => tx('toolCalls.decideWindowAlone', async (w): Promise<DecideAloneAnswer> => {
      const row = await w.row(i.key, 'exclusive');
      const out = await decideRow(w, i, row, i.record);
      return out === 'written' ? { outcome: 'written', state: i.record.state } : out;
    }),
    consumeAlone: (i) => tx('toolCalls.consumeWindowAlone', async (w): Promise<ConsumeAloneAnswer> => {
      const row = await w.row(i.key, 'exclusive');
      // GONE: a record that is no longer there is not written back; the caller keeps the answer it read.
      if (!row) return { outcome: 'gone' };
      if (WINDOW_ANSWERS.has(row.state)) {
        const appended = await appendIn(w, i.key, row, i.call);
        return { outcome: 'consumed', row: appended ?? row, appended: appended !== undefined };
      }
      if (row.state === 'suspended') return { outcome: 'suspended', row };
      return { outcome: 'not-an-answer', row };
    }),
    endAlone: (i) => endPath({ ...i, call: asCall(i.call) }, true),
    giveBackAlone: (i) => giveBackPath({ ...i, call: asCall(i.call) }, true),
    // The helper's side rows (0.18's journal claims of the same scope), `claimSide`'s rules with THE ROW for the run:
    // a claim only while THE ROW is this stamp's, read FOR UPDATE before the side row; the insert first-wins, the
    // replace over the row as read; the owner is the helper's caller.
    claimSideAlone: (i) => tx('toolCalls.claimSideAlone', async (w): Promise<ClaimSideAloneAnswer> => {
      const row = await w.row(i.key, 'exclusive');
      if (!row || row.state !== 'running' || row.holderHoldId !== i.stamp.holdId || row.holderCallId !== i.stamp.callId) return { outcome: 'lost' };
      const h = holderOf(i.stamp);
      const cur = await w.side(i.side, 'exclusive');
      const values = (from?: SideRow) => inFlightValue(i.side.kind, h, {
        runId: i.runId, toolCallId: i.toolCallId, processId: i.stamp.processId, claimTtlMs: i.stamp.claimTtlMs, ...(i.xid ? { xid: i.xid } : {}), windowed: true,
      }, from);
      if (!cur) {
        if ((await w.insertSide(i.side, values(), { ownerKind: i.owner.kind, subjectId: i.owner.subjectId ?? null }, null)) === 'inserted') return { outcome: 'claimed' };
        return { outcome: 'busy', row: (await w.side(i.side, 'exclusive'))! };
      }
      if (i.over && i.over.rev === cur.rev && (await w.setSide(i.side, values(i.takeOver ? cur : undefined), { rev: cur.rev })) === 1) return { outcome: 'claimed' };
      return { outcome: 'busy', row: cur };
    }),
    releaseSidesAlone: (i) => tx('toolCalls.releaseSidesAlone', async (w) => ({ outcome: 'released' as const, sides: await w.giveBackSides(holderOf(i.stamp), i.runId, i.sides) })),

    // W3 (T-LAD): `succeeded` with `side_records_due`: the side rows first, then the flag cleared (REV of the locked read).
    settleDue: (i) => tx('toolCalls.settleWindowDue', async (w): Promise<LadderAnswer> => {
      const run = i.alone ? undefined : await w.run(i.runId, 'exclusive');
      const row = await w.row(i.key, 'exclusive');
      if (i.sides?.length) await w.successSides(i.settler, i.sides, run?.owner ?? (i.alone ? { ownerKind: i.alone.owner.kind, subjectId: i.alone.owner.subjectId ?? null } : NO_OWNER), i.isLiveSide ?? byAge);
      // GONE: 0 rows, the side rows written first stay committed; the call answers with the row it already read.
      if (!row) return { outcome: 'gone' };
      if (row.state !== 'succeeded' || row.sideRecordsDue !== true) return { outcome: 'moved', row };
      const n = await w.writeRow(i.key, { side_records_due: null }, [['state', 'eq', 'succeeded'], ['side_records_due', 'true'], ['rev', 'eq', row.rev]]);
      return n === 1 ? { outcome: 'written' } : { outcome: 'moved', row };
    }),

    // W4 (T-LAD with own `tool_calls`): `settleWith`, THE TRIPLE and REV of `rawJudged`; the mirror stamped.
    settleWith: (i) => tx('toolCalls.settleWindowWith', async (w): Promise<LadderAnswer> => {
      const run = i.alone ? undefined : await w.run(i.call.runId, 'exclusive');
      const own = run ? await w.call(i.call.callId, 'exclusive') : undefined;
      const row = await w.row(i.key, 'exclusive');
      if (!row) return { outcome: 'gone' };
      if (i.sides?.length) await w.successSides(i.call.callId, i.sides, run?.owner ?? (i.alone ? { ownerKind: i.alone.owner.kind, subjectId: i.alone.owner.subjectId ?? null } : NO_OWNER), i.isLiveSide ?? byAge);
      const set = replace({
        ...recordCols(i.record), ...ownerSet(i.key, i.owner), ...(i.record.answers === undefined ? { answers: KEEP } : {}),
        ...(i.record.idempotencyKey === undefined ? { idempotency_key: KEEP } : {}),
      });
      if ((await w.writeRow(i.key, set, [...tripleCond(i.judged), ['rev', 'eq', i.judged.rev]])) !== 1) throw new WindowRollback<LadderAnswer>({ outcome: 'moved', row });
      const ord = run ? await mirrorIn(w, run, i.call, i.key, own, mirrorCols(recordAsRow(i.record))) : undefined;
      return { outcome: 'written', ...(ord !== undefined ? { ord } : {}) };
    }),

    // W5 (`concludeDead`): MERGE by THE TRIPLE, `concluded_dead_at IS NULL`.
    markDead: (i) => tx('toolCalls.markWindowDead', async (w): Promise<LadderAnswer> => {
      if (!i.alone) await w.run(i.runId, 'shared');
      const row = await w.row(i.key, 'exclusive');
      if (!row) return { outcome: 'gone' };
      const n = await w.writeRow(i.key, { concluded_dead_at: STORE_NOW, ...(i.idempotencyKey !== undefined ? { idempotency_key: coalesce(i.idempotencyKey) } : {}) },
        [['state', 'eq', 'running'], ...tripleCond(i.judged), ['concluded_dead_at', 'eq', null]]);
      return n === 1 ? { outcome: 'written' } : { outcome: 'moved', row };
    }),

    // W6 (`plainFailure`): MERGE by THE TRIPLE, `did_not_run IS NOT TRUE`.
    markNotRun: (i) => tx('toolCalls.markWindowNotRun', async (w): Promise<LadderAnswer> => {
      if (!i.alone) await w.run(i.runId, 'shared');
      const row = await w.row(i.key, 'exclusive');
      if (!row) return { outcome: 'gone' };
      const n = await w.writeRow(i.key, { did_not_run: true }, [['state', 'eq', 'failed'], ...tripleCond(i.judged), ['did_not_run', 'notTrue']]);
      return n === 1 ? { outcome: 'written' } : { outcome: 'moved', row };
    }),

    // W6′: THE ROW untouched (read shared), the side rows by AFTER "DID NOT RUN".
    sidesNotRun: (i) => tx('toolCalls.windowSidesNotRun', async (w) => {
      if (!i.alone) await w.run(i.runId, 'exclusive');
      const row = await w.row(i.key, 'shared-fenced');
      await w.notRunSides(i.callId, i.sides, i.notAgain);
      return { outcome: 'written' as const, present: row !== undefined };
    }),

    // W24–W26 (T-PER): LIVENESS FIRST (the caller judged the re-read), THE TRIPLE = listed AND REV = the re-read.
    pending: (i) => tx('toolCalls.answerWindowPending', async (w): Promise<PendingWindowAnswer> => {
      const run = await w.run(i.runId, 'exclusive');
      const row = await w.row(i.key, 'exclusive');
      // GONE: "moved", nothing written (`overTheSame` over an absent record, `pw:387-396`).
      if (!row) return { outcome: 'moved' };
      const cond: Cond = [...tripleCond(i.listed), ['rev', 'eq', i.reread]];
      const a = i.answer;
      if (a.kind === 'happened') {
        if (a.sides?.length) await w.successSides(a.settler, a.sides, run?.owner ?? NO_OWNER, a.isLiveSide ?? byAge);
        const set = replace({ ...recordCols(a.record), answers: KEEP, idempotency_key: KEEP });
        if ((await w.writeRow(i.key, set, cond)) !== 1) throw new WindowRollback<PendingWindowAnswer>({ outcome: 'moved' });
      } else {
        // W26: the LISTED value plus the answer; `answers` and the key from the re-read; the lease as stored.
        const listed = priorCols(a.listedRow);
        const set = replace({ ...listed, renewed_at: KEEP, answers: KEEP, idempotency_key: KEEP, declared_not_done: a.declared, declared_not_done_attempts: a.listedRow.attempts });
        if ((await w.writeRow(i.key, set, cond)) !== 1) return { outcome: 'moved' };
        if (a.sides?.length && a.callId) await w.notRunSides(a.callId, a.sides, true);
      }
      if (run) {
        await w.wake(i.runId);
        // EVERY ANSWER WAKES: a run parked on the listed call is woken in the answer's own transaction, as a call-mode answer wakes it.
        if (i.toolCallId !== undefined) await w.wakeParkedOn(i.runId, i.toolCallId);
      }
      return { outcome: 'written', woke: run !== undefined };
    }),

    // W27 (T-REL): RELEASE A FAILED CLAIM, the siblings by exact tool name (CHANGELOG B51, line (7)).
    release: (i) => tx('toolCalls.releaseFailedWindow', async (w): Promise<ReleaseWindowAnswer> => {
      const key: WindowKey = { scopeKind: i.scopeKind, scopeId: i.scopeKind === 'org' ? '' : i.scopeId, toolName: i.toolName, digest: i.digest };
      const row = await w.row(key, 'exclusive');
      if (!row) {
        const sib = await w.siblings(i.toolName, i.digest, 6);
        return { outcome: 'absent', lookedFor: windowKeyText(key), siblings: sib.slice(0, 5).map((s) => siblingText(i.toolName, s.argsHash, s.state)), more: sib.length > 5 };
      }
      if (row.state !== 'failed') return { outcome: 'not-failed', state: row.state };
      const n = await w.writeRow(key, replace(releasedAfterFailure(i.toolName, i.releasedAt)), [['state', 'eq', 'failed'], ['rev', 'eq', row.rev]]);
      return n === 1 ? { outcome: 'released' } : { outcome: 'changed' };
    }),

    // Cell A0's proof (`dt:1440-1443`): the caller's own row is A MIRROR (`ord` set, not `refused`) naming THIS ROW; a
    // pointer or park row proves nothing. The owner then set `WHERE owner_kind IS NULL` on a `suspended` ROW.
    claimOwner: (i) => tx('toolCalls.claimWindowOwner', async (w): Promise<'claimed' | 'not-proved' | 'condemned'> => {
      // The run's row EXCLUSIVE (MongoDB: its fence), so a condemnation and this claim are ordered; a condemned run claims nothing.
      const run = await w.run(i.call.runId, 'exclusive');
      if (!run) return 'not-proved';
      if (run.compensated) return 'condemned';
      const own = await w.call(i.call.callId, 'shared');
      const s = own?.source;
      const mirrors = own !== undefined && own.ord !== null && own.state !== 'refused' && s !== null && s !== undefined
        && s.scopeKind === i.key.scopeKind && s.scopeId === i.key.scopeId && s.toolName === i.key.toolName && s.digest === i.key.digest;
      if (!mirrors || i.key.scopeKind !== 'org') return 'not-proved';
      const row = await w.row(i.key, 'exclusive');
      if (!row) return 'not-proved';
      const n = await w.writeRow(i.key, { subject_id: i.owner.subjectId ?? null, owner_org_id: i.owner.orgId ?? null, owner_kind: i.owner.kind }, [['owner_kind', 'eq', null], ['state', 'eq', 'suspended']]);
      return n === 1 ? 'claimed' : 'not-proved';
    }),

    // THE PASS'S END (T-PEND, W35m): the tombstone read plain AT THAT MOMENT; the FENCED keys' ROWS deleted whatever they hold.
    async endPass(i) {
      const keys: WindowKey[] = [];
      for (const x of i.ended) {
        if (await tx('toolCalls.endWindowPass', (w) => w.fenced([x.runId, ...(x.lineage ?? [])]))) keys.push(x.key);
      }
      if (keys.length === 0) return { deleted: 0, fenced: 0 };
      const deleted = await tx('toolCalls.endWindowPass', (w) => deleteWindowRowsIn(w, keys));
      return { deleted, fenced: keys.length };
    },
  };
}
