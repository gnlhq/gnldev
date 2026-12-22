// A SUCCESS OVER A SIDE RECORD (K-12 K12-44): the ONE place that decides how a call's success lands on a side record that is
// already there — the conversation's duplicate marker (attempt.ts `DupMarker`), the cross-channel id (xid.ts `XidRecord`) and
// the semantic record (semantic-dup.ts `SemDupRecord`) alike — and the one place that builds the success those records hold.
//
// Four rounds applied "a success never loses its own completion" record by record (K12-40 → 41 → 42 → 43), and each time one
// record or one branch was missed: over a dead holder the marker was replaced while the id was left as it was, so once that
// holder was answered "did not run" the id was a free slot over completed work. So the rule is one table, used by all three
// records (`only-one-module-writes-a-success-onto-a-side-record.test.ts` fails on a success built anywhere else):
//
//   what stands there                         what the success leaves
//   ─────────────────────────────────────────  ─────────────────────────────────────────────────────────────────────────────
//   nothing, a released slot                   the success
//   this call's own claim (in flight /         the success — or a completion already recorded beside that claim, which is
//     provisional)                               the earlier success (first success wins)
//   a completed record                         it stays (first success wins); the semantic record keeps its first call and
//                                                time and takes the rest (its vector) from the newer draft
//   another call's claim, holder KNOWN ALIVE   the holder stays; the success is recorded beside it (`completedBy`): a reader
//                                                that knows nothing of the field sees a live holder and does not take over
//   another call's claim, holder DEAD or       the success is the record (a reader of any version sees the work completed,
//     UNKNOWN                                    as under K-1); the displaced holder is kept as `priorHolder` — its own
//                                                effect may have happened too. A completion already beside it is the earlier
//                                                success and is the record instead
//
// The semantic record's provisional claim carries no holder stamp: its holder's liveness is unknown, so it takes the last row.
//
// A later answer "it did not run" about the displaced holder takes off only `priorHolder` (durable-tool `takeOffMention`),
// never the success. A give-back of a success whose call's record lost is the K12-42/43 rule (durable-tool `setBackMarker`,
// `setBackSideRecord`): the call's record is read again, and a record that says `succeeded` keeps the success and its
// `priorHolder` as they are.
import { randomUUID } from 'node:crypto';
import type { Journal } from './journal.js';
import { holderIsLive } from './liveness.js';
import { stableStringify } from './hash.js';
import type { DupMarker } from './attempt.js';
import type { XidRecord } from './xid.js';
import type { SemDupRecord, SemDraft } from './semantic-dup.js';
import type { PriorHolder } from './contract/store-shapes.js';
export type { PriorHolder } from './contract/store-shapes.js';


/** The call a success names: its run, its id, the key of its record, and when it completed. */
export interface SuccessBy { runId?: string; toolCallId: string; key?: string; at: number }

// ── the successes (built here only) ─────────────────────────────────────────────────────────────────────────────────────────

/** A completed duplicate marker naming `by`. */
export function markerSuccess(by: SuccessBy & { runId: string }): DupMarker & { firstRunId: string };
export function markerSuccess(by: SuccessBy): DupMarker;
export function markerSuccess(by: SuccessBy): DupMarker {
  return { firstToolCallId: by.toolCallId, ...(by.runId !== undefined ? { firstRunId: by.runId } : {}), ...(by.key ? { callKey: by.key } : {}), at: by.at };
}

/** A completed cross-channel id naming `by`, for the work `of` names. */
export function xidSuccess(
  of: Pick<XidRecord, 'toolName' | 'identity' | 'amounts'>, by: SuccessBy & { runId: string; channel?: string },
): XidRecord {
  return {
    v: 1, toolName: of.toolName, identity: of.identity, amounts: of.amounts,
    first: { runId: by.runId, toolCallId: by.toolCallId, at: by.at, ...(by.channel ? { channel: by.channel } : {}), ...(by.key ? { callKey: by.key } : {}) },
  };
}

/** A final semantic record naming `by`, from the draft its call planned. */
export function semSuccess(draft: SemDraft, by: SuccessBy, templateVersion: string): SemDupRecord {
  return {
    v: 1, toolName: draft.toolName, argsHash: draft.argsHash, embedModelId: draft.embedModelId, templateVersion, canonical: draft.canonical,
    ...(draft.vecB64 ? { vecB64: draft.vecB64 } : {}),
    identity: draft.identity, amounts: draft.amounts, discriminators: draft.discriminators,
    firstToolCallId: by.toolCallId, ...(by.runId !== undefined ? { firstRunId: by.runId } : {}), ...(by.key ? { callKey: by.key } : {}), at: by.at,
  };
}

/** The completed marker a completion recorded beside a holder stands for (K12-40); `undefined`: none recorded. */
export function completionOf(m: DupMarker | undefined): DupMarker | undefined {
  const c = m?.completedBy;
  return c ? markerSuccess(c) : undefined;
}

/** The completed id a completion recorded beside a holder stands for (K12-43); `undefined`: none recorded. */
export function xidCompletionOf(rec: XidRecord | undefined): XidRecord | undefined {
  const c = rec?.completedBy;
  if (!rec || !c) return undefined;
  return xidSuccess({ toolName: rec.toolName, identity: rec.identity, amounts: c.amounts ?? rec.amounts }, c);
}

// ── the one rule ────────────────────────────────────────────────────────────────────────────────────────────────────────────

/** A success about to land on one side record: what stands there (`cur`, absent: nothing) and the success itself. */
export type SideSuccess =
  | { kind: 'dup'; cur: DupMarker | undefined; success: DupMarker }
  | { kind: 'xid'; cur: XidRecord | undefined; success: XidRecord }
  | { kind: 'sem'; cur: SemDupRecord | undefined; success: SemDupRecord };

type Holder = { runId?: string; toolCallId: string; key?: string; at: number };

/** How the table reads one kind of side record. */
interface Face<R> {
  holder(r: R): Holder;
  released(r: R): boolean;
  /** A claim: work in flight (dup, xid) or a provisional record (sem). */
  claim(r: R): boolean;
  /** A completion already recorded beside the claim, as the success it stands for. */
  earlier(r: R): R | undefined;
  /** The success recorded beside a live holder. */
  beside(cur: R, success: R): R;
  /** Over a completed record: `undefined` leaves it (first success wins). */
  overCompleted(cur: R, success: R): R | undefined;
  /** The holder carries a stamp its liveness can be judged by. */
  judged: boolean;
}

const nonce = (): string => randomUUID();

const DUP: Face<DupMarker> = {
  holder: (m) => ({ ...(m.firstRunId !== undefined ? { runId: m.firstRunId } : {}), toolCallId: m.firstToolCallId, ...(m.callKey ? { key: m.callKey } : {}), at: m.at }),
  released: (m) => m.released === true,
  claim: (m) => m.inFlight === true,
  earlier: (m) => completionOf(m),
  beside: (cur, s) => ({ ...cur, completedBy: { ...(s.firstRunId !== undefined ? { runId: s.firstRunId } : {}), toolCallId: s.firstToolCallId, ...(s.callKey !== undefined ? { key: s.callKey } : {}), at: s.at, nonce: nonce() } }),
  overCompleted: () => undefined,
  judged: true,
};

const XID: Face<XidRecord> = {
  holder: (x) => ({ runId: x.first.runId, toolCallId: x.first.toolCallId, ...(x.first.callKey ? { key: x.first.callKey } : {}), at: x.first.at }),
  released: (x) => x.released === true,
  claim: (x) => x.inFlight === true,
  earlier: (x) => xidCompletionOf(x),
  beside: (cur, s) => ({
    ...cur,
    completedBy: { runId: s.first.runId, toolCallId: s.first.toolCallId, ...(s.first.callKey ? { key: s.first.callKey } : {}), at: s.first.at, ...(s.first.channel ? { channel: s.first.channel } : {}), amounts: s.amounts, nonce: nonce() },
  }),
  overCompleted: () => undefined,
  judged: true,
};

const SEM: Face<SemDupRecord> = {
  holder: (r) => ({ ...(r.firstRunId !== undefined ? { runId: r.firstRunId } : {}), toolCallId: r.firstToolCallId, ...(r.callKey ? { key: r.callKey } : {}), at: r.at }),
  released: () => false,
  claim: (r) => r.provisional === true,
  earlier: () => undefined,
  beside: (cur) => cur, // never reached: a provisional record's holder is never known alive (`judged: false`)
  // First success wins for the call and the time (and the holder it displaced); the rest is the newer draft's, as before
  // K12-44: a vector the embedder gave since completes a record written without one.
  overCompleted: (cur, s) => {
    const vecB64 = s.vecB64 ?? cur.vecB64;
    const next: SemDupRecord = {
      ...cur, embedModelId: s.embedModelId, templateVersion: s.templateVersion, canonical: s.canonical,
      identity: s.identity, amounts: s.amounts, discriminators: s.discriminators, ...(vecB64 ? { vecB64 } : {}),
    };
    return stableStringify(next) === stableStringify(cur) ? undefined : next;
  },
  judged: false,
};

/** The same call: by run and id; a record from before run ids (no run named on either side) by its id alone. */
const sameHolder = (a: Holder, b: Holder): boolean =>
  a.toolCallId === b.toolCallId && (a.runId === undefined || b.runId === undefined || a.runId === b.runId);

/** `success` with the displaced holder kept beside it (K12-44). */
function withPrior<R extends object>(success: R, h: Holder): R {
  const priorHolder: PriorHolder = { ...(h.runId !== undefined ? { runId: h.runId } : {}), toolCallId: h.toolCallId, ...(h.key ? { key: h.key } : {}), at: h.at };
  return { ...success, priorHolder };
}

async function decide<R extends object>(journal: Journal, face: Face<R>, cur: R | undefined, success: R): Promise<R | undefined> {
  if (cur === undefined || face.released(cur)) return success;
  if (!face.claim(cur)) return face.overCompleted(cur, success);
  const holder = face.holder(cur);
  const earlier = face.earlier(cur);
  if (sameHolder(holder, face.holder(success))) return earlier ?? success;
  const alive = face.judged && (await holderIsLive(cur as never, journal).catch(() => undefined)) === true;
  if (alive) return earlier !== undefined ? undefined : face.beside(cur, success);
  return withPrior(earlier ?? success, holder);
}

/**
 * THE ONE RULE (the table at the head of this file): what a success leaves on the side record standing there — the value to
 * write over `cur` (by compare-and-set; `cur` absent: a first write), or `undefined` to leave it as it is.
 */
export async function successOverSideRecord(journal: Journal, side: { kind: 'dup'; cur: DupMarker | undefined; success: DupMarker }): Promise<DupMarker | undefined>;
export async function successOverSideRecord(journal: Journal, side: { kind: 'xid'; cur: XidRecord | undefined; success: XidRecord }): Promise<XidRecord | undefined>;
export async function successOverSideRecord(journal: Journal, side: { kind: 'sem'; cur: SemDupRecord | undefined; success: SemDupRecord }): Promise<SemDupRecord | undefined>;
export async function successOverSideRecord(journal: Journal, side: SideSuccess): Promise<DupMarker | XidRecord | SemDupRecord | undefined> {
  if (side.kind === 'dup') return decide(journal, DUP, side.cur, side.success);
  if (side.kind === 'xid') return decide(journal, XID, side.cur, side.success);
  return decide(journal, SEM, side.cur, side.success);
}

/**
 * A COMPLETION RECORDED BESIDE A HOLDER THAT ENDED (K12-40, K12-43): the holder is no longer running, so the completion beside
 * it is the record — the same row of the table as a success over a dead holder. The holder is kept as `priorHolder`, unless its
 * call is settled as not run (`holderRan: false`): then nothing of it may have happened.
 */
export function completionOverEndedHolder(side: { kind: 'dup'; cur: DupMarker }, holderRan: boolean): DupMarker;
export function completionOverEndedHolder(side: { kind: 'xid'; cur: XidRecord }, holderRan: boolean): XidRecord;
export function completionOverEndedHolder(side: { kind: 'dup'; cur: DupMarker } | { kind: 'xid'; cur: XidRecord }, holderRan: boolean): DupMarker | XidRecord {
  if (side.kind === 'dup') {
    const done = completionOf(side.cur)!;
    return holderRan ? withPrior(done, DUP.holder(side.cur)) : done;
  }
  const done = xidCompletionOf(side.cur)!;
  return holderRan ? withPrior(done, XID.holder(side.cur)) : done;
}

/** The record without the holder a success displaced: what a writer compares with what it wrote. */
export function withoutPriorHolder<R extends { priorHolder?: PriorHolder }>(r: R): Omit<R, 'priorHolder'> {
  const { priorHolder: _p, ...rest } = r;
  return rest;
}
