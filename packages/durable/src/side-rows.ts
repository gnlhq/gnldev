// THE SIDE ROWS OF A CALL-MODE CALL (B4 S2.2 (c), design §4.4 `call_claims` kinds `dup`, `xid`, `sem`, and the marks):
// a call-mode call's duplicate marker, cross-channel id and semantic record are the store's side rows, never the journal
// keys `<request>:proc:dup-…`, `xthr:<thread>:dup-…`, `xid:res:…`, `xthr:<thread>:sem-…`. A windowed (`args`) call keeps
// its journal keys until S4 (one writer each, no dual write). A tool's mode is its definition's, and every side key
// names its tool, so a tool's side records are in one place.
//
// The engine's decisions are made over the side record AS TODAY'S CODE READS IT (`DupMarker`, `XidRecord`,
// `SemDupRecord`): `markerOfRow`, `xidOfRow`, `semOfRow` are the one translation, and the row a view was made from
// travels with the view (`sideRowOf`) as the operand of the store's write over the row's version as read. Each record is
// still NAMED by its journal-form key (the plan keeps it; every reader that asks "is this the same work" compares it,
// AG3), only kept in the store.
//
// Every write goes through the store's typed operations: the in-flight claim and an approval's takeover (`claimSide`),
// the reader's repair of a completion beside an ended holder (`repairSide`), the success by THE ONE RULE (`endCall`,
// `settleCall`, `settleCallDue` `sides`, in the call's own transaction), the give-back (`endCall`, `giveBack`, `askPerson`
// `sides`), the renewal (`renewClaim` `sides`), after "did not run" (`declareNotRun`, `sidesAfterNotRun`), the nudges,
// and the semantic record's provisional life (`writeSemProvisional`, `commitSemProvisional`, `removeSemProvisional`).
// The reader's other repairs of today (a stale marker given back, an in-flight one completed over a success, one set
// back after "did not run") have nothing to repair on the store: the call's write and its side rows are one transaction
// there; a row read so is READ as today's repair would leave it, and the claim takes it over by its version.
import type { Journal } from './journal.js';
import { scopeOf, type StoreScope } from './store-scope.js';
import type { Holder } from './store/tool-calls/types.js';
import type { WindowKey, WindowOwner, WindowStamp } from './store/tool-calls/window-types.js';
import type { HeldSide, SemDraftValues, SideKey, SideRow, SuccessSide } from './store/tool-calls/side-types.js';
import { planDupSide } from './store/tool-calls/side-rules.js';
import { displayMillis } from './store/time.js';
import { argsHash, stableStringify } from './hash.js';
import { stampIsLive, journalNow, CLAIM_TTL_MS } from './liveness.js';
import { readCallStanding, type CallStanding, type SideReadings } from './call-standing.js';
import { semKey, type SemDraft, type SemDupRecord, type SemSource, SEM_TEMPLATE_VERSION } from './semantic-dup.js';
import { xidKey, type XidCell, type XidPlan, type XidRecord } from './xid.js';
import type { DupCell, DupMarker } from './attempt.js';

// ── keys ───────────────────────────────────────────────────────────────────────────────────────────────────────────────

/** A duplicate marker's side row key, named whole (scope, tool, digest): never parsed out of its journal-form key. */
export type DupSide = SideKey & { readonly kind: 'dup' };
export const dupRowKeyOf = (scopeKind: 'request' | 'thread', scopeId: string, toolName: string, hash: string): DupSide =>
  ({ kind: 'dup', scopeKind, scopeId, toolName, digest: hash });

/** A cross-channel id's side row key (the person's scope; today `xidKey`, its digest the identity's `argsHash`). */
export const xidRowKey = (plan: Pick<XidPlan, 'resourceId' | 'toolName' | 'identity'>): SideKey & { readonly kind: 'xid' } =>
  ({ kind: 'xid', scopeKind: 'subject', scopeId: plan.resourceId, toolName: plan.toolName, digest: argsHash(plan.identity) });

/** A semantic record's side row key (the thread's scope; today `semKey`). */
export const semRowKey = (threadId: string, toolName: string, hash: string): SideKey & { readonly kind: 'sem' } =>
  ({ kind: 'sem', scopeKind: 'thread', scopeId: threadId, toolName, digest: hash });

/** The key a held side is told apart by (one per kind and key). */
export const sideId = (k: SideKey): string => `${k.kind}\u0000${k.scopeKind}\u0000${k.scopeId}\u0000${k.toolName}\u0000${k.digest}`;

// ── the translation ────────────────────────────────────────────────────────────────────────────────────────────────────

const rowOfView = new WeakMap<object, SideRow>();

/** The row a view (`markerOfRow`, `xidOfRow`, `semOfRow`) was made from: the operand of a write over it. */
export const sideRowOf = (view: object | undefined): SideRow | undefined => (view ? rowOfView.get(view) : undefined);

function viewOf<T extends object>(row: SideRow, v: T): T {
  rowOfView.set(v, row);
  return v;
}

const ms = (t: SideRow['at'] | null | undefined): number => (t ? displayMillis(t) : 0);

/** A row whose holder the store kept after its run was deleted (`erased`): settled, a success; else work that may have run. */
const erasedState = (row: SideRow): 'succeeded' | 'in_flight' => (row.settledAt ? 'succeeded' : 'in_flight');

/** The row as today's duplicate marker (`DupMarker`); undefined for none. */
export function markerOfRow(row: SideRow | undefined): DupMarker | undefined {
  if (!row || row.kind !== 'dup') return undefined;
  const r = row.rest ?? {};
  const first = { firstToolCallId: r.firstToolCallId ?? '', ...(r.firstRunId !== undefined ? { firstRunId: r.firstRunId } : {}) };
  const state = row.state === 'erased' ? erasedState(row) : row.state;
  if (state === 'released') return viewOf<DupMarker>(row, { ...first, at: ms(row.at), released: true });
  const named = { ...first, ...(r.callKey !== undefined ? { callKey: r.callKey } : {}), at: ms(row.at), ...(row.nudged ? { nudged: true } : {}) };
  if (state === 'in_flight') {
    const c = row.completedBy;
    return viewOf(row, {
      ...named, inFlight: true, ...(row.claimTtlMs !== null ? { ttlMs: row.claimTtlMs } : {}),
      ...(row.holderProcessId !== null ? { proc: row.holderProcessId } : {}), ...(row.holderHoldId !== null ? { hold: row.holderHoldId } : {}),
      ...(c ? { completedBy: { ...(r.completedBy?.runId !== undefined ? { runId: r.completedBy.runId } : {}), toolCallId: r.completedBy?.toolCallId ?? '', ...(r.completedBy?.key !== undefined ? { key: r.completedBy.key } : {}), at: ms(c.at), ...(c.nonce !== null ? { nonce: c.nonce } : {}) } } : {}),
    });
  }
  const p = row.priorHolder;
  return viewOf(row, {
    ...named,
    ...(p ? { priorHolder: { ...(r.priorHolder?.runId !== undefined ? { runId: r.priorHolder.runId } : {}), toolCallId: r.priorHolder?.toolCallId ?? '', ...(r.priorHolder?.key !== undefined ? { key: r.priorHolder.key } : {}), at: ms(p.at) } } : {}),
  });
}

/** The row as today's cross-channel id (`XidRecord`); undefined for none. */
export function xidOfRow(row: SideRow | undefined): XidRecord | undefined {
  if (!row || row.kind !== 'xid') return undefined;
  const r = row.rest ?? {};
  const f = r.first ?? { runId: '', toolCallId: '' };
  const state = row.state === 'erased' ? erasedState(row) : row.state;
  const first = { runId: f.runId, toolCallId: f.toolCallId, at: ms(row.at), ...(row.channel !== null ? { channel: row.channel } : {}), ...(f.callKey !== undefined ? { callKey: f.callKey } : {}) };
  const base = { v: 1 as const, toolName: row.toolName, identity: (row.identity ?? {}) as Record<string, string>, amounts: (row.amounts ?? {}) as Record<string, number>, first };
  if (state === 'released') return viewOf<XidRecord>(row, { ...base, released: true });
  if (state === 'in_flight') {
    const c = row.completedBy;
    return viewOf<XidRecord>(row, {
      ...base, inFlight: true, ...(row.claimTtlMs !== null ? { ttlMs: row.claimTtlMs } : {}),
      ...(row.holderProcessId !== null ? { proc: row.holderProcessId } : {}), ...(row.holderHoldId !== null ? { hold: row.holderHoldId } : {}),
      ...(c ? { completedBy: { runId: r.completedBy?.runId ?? '',
        toolCallId: r.completedBy?.toolCallId ?? '', ...(r.completedBy?.key !== undefined ? { key: r.completedBy.key } : {}), at: ms(c.at),
        ...(c.channel !== null ? { channel: c.channel } : {}), ...(c.amounts !== undefined && c.amounts !== null ? { amounts: c.amounts as Record<string, number> } : {}), ...(c.nonce !== null ? { nonce: c.nonce } : {}),
      } } : {}),
    });
  }
  const p = row.priorHolder;
  return viewOf(row, {
    ...base,
    ...(p ? { priorHolder: { ...(r.priorHolder?.runId !== undefined ? { runId: r.priorHolder.runId } : {}), toolCallId: r.priorHolder?.toolCallId ?? '', ...(r.priorHolder?.key !== undefined ? { key: r.priorHolder.key } : {}), at: ms(p.at) } } : {}),
  });
}

/** The row as today's semantic record (`SemDupRecord`); undefined for none or a row it cannot read. */
export function semOfRow(row: SideRow | undefined): SemDupRecord | undefined {
  if (!row || row.kind !== 'sem' || row.state === 'erased' || row.state === 'released') return undefined;
  const r = row.rest ?? {};
  if (typeof r.argsHash !== 'string' || typeof r.firstToolCallId !== 'string' || row.canonical === null) return undefined;
  const p = row.priorHolder;
  return viewOf<SemDupRecord>(row, {
    v: 1, toolName: row.toolName, argsHash: r.argsHash, embedModelId: row.embedModelId ?? '', templateVersion: row.templateVersion ?? SEM_TEMPLATE_VERSION,
    canonical: row.canonical, ...(typeof row.embedding === 'string' ? { vecB64: row.embedding } : {}),
    identity: (row.identity ?? {}) as Record<string, string>, amounts: (row.amounts ?? {}) as Record<string, number>, discriminators: (row.discriminators ?? {}) as Record<string, string>,
    firstToolCallId: r.firstToolCallId, ...(row.runId !== null ? { firstRunId: row.runId } : {}), ...(r.callKey !== undefined ? { callKey: r.callKey } : {}),
    ...(row.state === 'provisional' ? { provisional: true as const } : {}), ...(row.committed ? { committed: true as const } : {}), at: ms(row.at),
    ...(p ? { priorHolder: { ...(r.priorHolder?.runId !== undefined ? { runId: r.priorHolder.runId } : {}), toolCallId: r.priorHolder?.toolCallId ?? '', ...(r.priorHolder?.key !== undefined ? { key: r.priorHolder.key } : {}), at: ms(p.at) } } : {}),
  });
}

/** A semantic draft as the store writes it (`vecB64` is the row's `embedding`). */
export const semDraftValues = (d: SemDraft): SemDraftValues => ({
  argsHash: d.argsHash, canonical: d.canonical, ...(d.vecB64 !== undefined ? { embedding: d.vecB64 } : {}), embedModelId: d.embedModelId,
  templateVersion: SEM_TEMPLATE_VERSION, identity: d.identity, amounts: d.amounts, discriminators: d.discriminators,
});

// ── the success's sides (THE ONE RULE, in the call's own transaction) ─────────────────────────────────────────────────────

/** The plan of a call's side records (durable-tool `PlannedSideRecords`), as this module reads it. */
export interface SidePlan { readonly dupKey?: string; readonly dupSide?: DupSide; readonly xid?: XidPlan; readonly sem?: SemDraft }

/**
 * The side rows a call's ending names, in one order (the duplicate marker, the cross-channel id, the semantic record:
 * every transaction that writes several takes their locks in this order): a success lands on each by THE ONE RULE; any
 * other ending gives back the ones the call holds (`held`: what it claimed, with the row a takeover replaced).
 */
export function sidesOfPlan(plan: SidePlan | undefined, ref: { runId: string; toolCallId: string; key?: string }, held: readonly HeldSide[] = []): SuccessSide[] {
  if (!plan) return [];
  const prior = new Map(held.map((h) => [sideId(h), h.prior] as const));
  const withPrior = <K extends SideKey>(k: K) => { const p = prior.get(sideId(k)); return p ? { ...k, prior: p } : k; };
  const r = { runId: ref.runId, toolCallId: ref.toolCallId, ...(ref.key !== undefined ? { key: ref.key } : {}) };
  const out: SuccessSide[] = [];
  const dup = planDupSide(plan);
  if (dup) out.push({ ...withPrior(dup), ref: r });
  if (plan.xid) out.push({ ...withPrior(xidRowKey(plan.xid)), ref: r, xid: { identity: plan.xid.identity, amounts: plan.xid.amounts, ...(plan.xid.channel ? { channel: plan.xid.channel } : {}) } });
  if (plan.sem) out.push({ ...semRowKey(plan.sem.threadId, plan.sem.toolName, plan.sem.argsHash), ref: r, sem: { ...semDraftValues(plan.sem), threadId: plan.sem.threadId } });
  return out;
}

/** The side keys a plan names (renewal, "did not run"). */
export const sideKeysOfPlan = (plan: SidePlan | undefined): SideKey[] =>
  sidesOfPlan(plan, { runId: '-', toolCallId: '-' }).map(({ kind, scopeKind, scopeId, toolName, digest }) => ({ kind, scopeKind, scopeId, toolName, digest }));

// ── readers: a side row read through its call's record ────────────────────────────────────────────────────────────────

/** A holder's attempt judged alive by its own stamp (the process first, then the age), as the journal's marker is. */
const holderAlive = async (journal: Journal, v: { at: number; ttlMs?: number; proc?: string; hold?: string }): Promise<boolean> =>
  stampIsLive(v.at, v.ttlMs ?? CLAIM_TTL_MS, () => journalNow(journal), v, journal);

/**
 * A marker read through its call's record over the store's row: the same readings, with the store's one repair (a completion
 * beside a holder that ended, `repairSide`); every other repair of today is read, not written (the head of this file).
 * `stored`: the view whose row a claim's write is made over.
 */
export async function rowMarkerAsItsCallSays(
  s: StoreScope, journal: Journal, dupKey: string, side: DupSide, raw: DupMarker | undefined, seen?: SideReadings, depth = 0,
): Promise<{ marker: DupMarker | undefined; standing?: CallStanding; stored?: DupMarker }> {
  if (!raw || raw.released === true) return { marker: raw };
  const ref = { ...(raw.callKey ? { key: raw.callKey } : {}), ...(raw.firstRunId ? { runId: raw.firstRunId } : {}), toolCallId: raw.firstToolCallId, work: { kind: 'dup' as const, key: dupKey } };
  const rawText = stableStringify(raw);
  const memo = seen?.get(dupKey);
  const reading = memo !== undefined && memo.raw === rawText ? memo.reading : await readCallStanding(journal, ref);
  seen?.set(dupKey, { raw: rawText, reading });
  const { standing } = reading;
  // A COMPLETION RECORDED BESIDE THE HOLDER (K12-40), and the holder no longer running: the row becomes that completion.
  const row = sideRowOf(raw);
  if (row && depth < 4 && raw.inFlight === true && raw.completedBy !== undefined && standing !== 'live'
    && (standing === 'not-run' || standing === 'succeeded' || !(await holderAlive(journal, raw)))) {
    await s.store.toolCalls.repairSide({ ...s.at, side, seen: row, holderRan: standing !== 'not-run' });
    const now = markerOfRow(await s.store.toolCalls.readSide({ ...s.at, ...side }));
    const read = await rowMarkerAsItsCallSays(s, journal, dupKey, side, now, seen, depth + 1);
    return { ...read, ...(read.stored === undefined && now !== undefined ? { stored: now } : {}) };
  }
  // Its call did not run and never will again: the marker is stale, a free slot (taken over by its version).
  if (standing === 'not-run') return { marker: { firstToolCallId: raw.firstToolCallId, ...(raw.firstRunId ? { firstRunId: raw.firstRunId } : {}), at: raw.at, released: true }, standing, stored: raw };
  if (raw.inFlight === true) {
    if (standing !== 'succeeded') return { marker: raw, standing };
    // In flight over a success (only a 0.18 leftover: the store writes both in one transaction): read as that success.
    const { inFlight: _i, ttlMs: _t, proc: _p, hold: _h, completedBy: _c, ...done } = raw;
    return { marker: { ...done, ...(reading.key ? { callKey: reading.key } : {}) }, standing, stored: raw };
  }
  // Completed over a call still open (a 0.18 torn success, a call answered "it did not run" its run attempts again): that call in flight.
  if (standing === 'open' || standing === 'live') return { marker: { ...raw, inFlight: true }, standing };
  return { marker: raw, standing };
}

/** The marker at `dupKey`, read through its call's record (the gate's read). */
export async function readMarkerRow(s: StoreScope, journal: Journal, dupKey: string, side: DupSide, seen?: SideReadings): Promise<{ marker: DupMarker | undefined; standing?: CallStanding; stored?: DupMarker }> {
  const raw = markerOfRow(await s.store.toolCalls.readSide({ ...s.at, ...side }));
  return rowMarkerAsItsCallSays(s, journal, dupKey, side, raw, seen);
}

/** A cross-channel id read through its call's record over the store's row, as `rowMarkerAsItsCallSays`. */
export async function rowXidAsItsCallSays(
  s: StoreScope, journal: Journal, plan: XidPlan, rec: XidRecord | undefined, depth = 0,
): Promise<{ rec: XidRecord | undefined; standing?: CallStanding; stored?: XidRecord }> {
  if (!rec || rec.released === true || rec.first === undefined) return { rec };
  const key = xidKey(plan.resourceId, plan.toolName, plan.identity);
  const ref = { ...(rec.first.callKey ? { key: rec.first.callKey } : {}), runId: rec.first.runId, toolCallId: rec.first.toolCallId, work: { kind: 'xid' as const, key, toolName: rec.toolName } };
  const reading = await readCallStanding(journal, ref);
  const { standing } = reading;
  const row = sideRowOf(rec);
  if (row && depth < 4 && rec.inFlight === true && rec.completedBy !== undefined && standing !== 'live'
    && (standing === 'not-run' || standing === 'succeeded' || !(await holderAlive(journal, { at: rec.first.at, ...(rec.ttlMs !== undefined ? { ttlMs: rec.ttlMs } : {}), ...(rec.proc ? { proc: rec.proc } : {}), ...(rec.hold ? { hold: rec.hold } : {}) })))) {
    await s.store.toolCalls.repairSide({ ...s.at, side: xidRowKey(plan), seen: row, holderRan: standing !== 'not-run' });
    const now = xidOfRow(await s.store.toolCalls.readSide({ ...s.at, ...xidRowKey(plan) }));
    const read = await rowXidAsItsCallSays(s, journal, plan, now, depth + 1);
    return { ...read, ...(read.stored === undefined && now !== undefined ? { stored: now } : {}) };
  }
  // Its call did not run and never will again: a free slot, taken over by its version (`stored`).
  if (standing === 'not-run') return { rec: { ...rec, released: true }, standing, stored: rec };
  if (rec.inFlight === true) {
    if (standing !== 'succeeded') return { rec, standing };
    const { inFlight: _i, ttlMs: _t, proc: _p, hold: _h, completedBy: _c, ...done } = rec;
    return { rec: { ...done, first: { ...done.first, ...(reading.key ? { callKey: reading.key } : {}) } }, standing, stored: rec };
  }
  if (standing === 'open' || standing === 'live') return { rec: { ...rec, inFlight: true }, standing };
  return { rec, standing };
}

/** A cross-channel id read from the store's row: fail-open, a released one read as none. */
export async function readXidRow(s: StoreScope, journal: Journal, plan: XidPlan): Promise<XidRecord | undefined> {
  try {
    const raw = xidOfRow(await s.store.toolCalls.readSide({ ...s.at, ...xidRowKey(plan) }));
    const rec = raw && raw.released !== true ? (await rowXidAsItsCallSays(s, journal, plan, raw)).rec : undefined;
    return rec && rec.released !== true ? rec : undefined;
  } catch {
    return undefined;
  }
}

/**
 * A person's cross-channel id, for a reader that does not know the writing call's mode (the batch preflight): the store's
 * row. A journal with no store port is refused (StorePortMissingError, PL75d).
 */
export async function readXidAnywhere(journal: Journal, plan: XidPlan): Promise<XidRecord | undefined> {
  return readXidRow(await scopeOf(journal, 'readXid'), journal, plan);
}

// ── the claim's cells (attempt.ts `DupCell`, xid.ts `XidCell`) ──────────────────────────────────────────────────────────

/** What a claim of a side row names: the claiming call's holder and run, and its process. */
export interface SideClaimer {
  readonly holder: Holder;
  readonly runId: string;
  readonly toolCallId: string;
  readonly processId?: string;
  readonly claimTtlMs: number;
  readonly threadId?: string;
  /** A windowed call's THE ROW, taken under its run: the store reads the claimer's ownership there (`claimSide`'s `window`). */
  readonly window?: WindowKey;
  /** T-SA: the stand-alone helper's claim of THE ROW the side row is held under (no run: `claimSideAlone`). */
  readonly alone?: { readonly key: WindowKey; readonly stamp: () => WindowStamp; readonly owner: WindowOwner };
}

/** A side row claimed by `who`: under its call's holder (a run's call), or under the helper's claim of THE ROW (T-SA). */
async function claimSideBy(s: StoreScope, who: SideClaimer, side: SideKey & { kind: 'dup' | 'xid' }, row: SideRow | undefined, takeOver: boolean | undefined, xid?: { identity: unknown; amounts: unknown; channel?: string }): Promise<boolean> {
  if (who.alone) {
    const out = await s.store.toolCalls.claimSideAlone({
      ...s.at, key: who.alone.key, stamp: who.alone.stamp(), runId: who.runId, toolCallId: who.toolCallId, owner: who.alone.owner, side,
      ...(xid ? { xid: xid as never } : {}), ...(row ? { over: { rev: row.rev } } : {}), ...(takeOver ? { takeOver: true } : {}),
    });
    return out.outcome === 'claimed';
  }
  const out = await s.store.toolCalls.claimSide({
    ...s.at, runId: who.runId, holder: who.holder, claimTtlMs: who.claimTtlMs, side, toolCallId: who.toolCallId, ...(xid ? { xid: xid as never } : {}),
    ...(who.processId !== undefined ? { processId: who.processId } : {}), ...(who.threadId !== undefined ? { threadId: who.threadId } : {}),
    ...(who.window ? { window: who.window } : {}),
    ...(row ? { over: { rev: row.rev } } : {}), ...(takeOver ? { takeOver: true } : {}),
  });
  return out.outcome === 'claimed';
}

/** The duplicate marker at `dupKey` as the store's row, claimed by `who`. */
export function dupRowCell(s: StoreScope, journal: Journal, dupKey: string, side: DupSide, who: SideClaimer): DupCell & { readonly side: SideKey } {
  const claim = async (over?: DupMarker, takeOver?: boolean): Promise<boolean> => {
    const row = over ? sideRowOf(over) : undefined;
    if (over && !row) return false;
    return claimSideBy(s, who, side as SideKey & { kind: 'dup' }, row, takeOver);
  };
  return {
    side,
    get: async () => markerOfRow(await s.store.toolCalls.readSide({ ...s.at, ...side })),
    insert: () => claim(),
    replace: (from, _next, takeOver) => claim(from, takeOver),
    asItsCallSays: (raw, seen) => rowMarkerAsItsCallSays(s, journal, dupKey, side, raw, seen),
  };
}

/** The cross-channel id of `plan` as the store's row, claimed by `who`. */
export function xidRowCell(s: StoreScope, journal: Journal, plan: XidPlan, who: SideClaimer): XidCell & { readonly side: SideKey } {
  const side = xidRowKey(plan);
  const values = { identity: plan.identity, amounts: plan.amounts, ...(plan.channel ? { channel: plan.channel } : {}) };
  const claim = async (over?: XidRecord, takeOver?: boolean): Promise<boolean> => {
    const row = over ? sideRowOf(over) : undefined;
    if (over && !row) return false;
    return claimSideBy(s, who, side as SideKey & { kind: 'xid' }, row, takeOver, values);
  };
  return {
    side,
    key: xidKey(plan.resourceId, plan.toolName, plan.identity),
    get: async () => xidOfRow(await s.store.toolCalls.readSide({ ...s.at, ...side })),
    insert: () => claim(),
    replace: (from, _claimed, takeOver) => claim(from, takeOver),
    asItsCallSays: (raw) => rowXidAsItsCallSays(s, journal, plan, raw),
  };
}

// ── the semantic scan's source (semantic-dup.ts `SemSource`) ────────────────────────────────────────────────────────────

/** A thread's semantic rows of a tool, each named by its journal-form key (`semKey`). */
export function semRowSource(s: StoreScope): SemSource {
  const byKey = new Map<string, SemDupRecord>();
  return {
    list: async (plan) => {
      const rows = await s.store.toolCalls.listSemRows({ ...s.at, threadId: plan.threadId, toolName: plan.toolName });
      const keys: string[] = [];
      for (const row of rows) {
        const rec = semOfRow(row);
        if (!rec) continue;
        const k = semKey(plan.threadId, row.toolName, rec.argsHash);
        byKey.set(k, rec);
        keys.push(k);
      }
      return keys;
    },
    get: async (key) => byKey.get(key),
    // A provisional record of a call that did not run (a final record over such a call is only a 0.18 leftover, left).
    drop: async (_key, rec) => { await removeProvisional(s, rec); },
    afterNotRun: async (_key, rec) => { await removeProvisional(s, rec); },
    // The pair's tomb (`semantic_pairs` `kind = 'tomb'`), its digests keyed as the store keeps them (§7d).
    ruledDifferent: (plan, a, b) => s.store.toolCalls.hasSemanticTomb({ ...s.at, threadId: plan.threadId, toolName: plan.toolName, digests: [keyedDigest(s, a), keyedDigest(s, b)] }),
  };
}

/** An argument digest as the store keys a semantic pair's (§7d `semantic_pairs.prior_digest`/`new_digest`), in hex. */
export const keyedDigest = (s: StoreScope, argsHash: string): string => s.store.keys.claimDigest(argsHash).toString('hex');

async function removeProvisional(s: StoreScope, rec: SemDupRecord): Promise<void> {
  const row = sideRowOf(rec);
  if (!row || row.state !== 'provisional' || row.holderCallId === null || row.runId === null) return;
  await s.store.toolCalls.removeSemProvisional({ ...s.at, threadId: row.scopeId, toolName: row.toolName, argsHash: rec.argsHash, runId: row.runId, callId: row.holderCallId });
}
