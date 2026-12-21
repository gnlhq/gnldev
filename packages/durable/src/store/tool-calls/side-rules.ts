// The side rows' rules, decided once for every store (side-sql.ts and side-mongo.ts render them). Each value is a
// LOGICAL column map: a column name to its value (STORE_NOW, an ExactTime, a boolean, a whole number, or a JSON value
// in a JSON column, `SIDE_JSON`); the engines bind it.
import { randomBytes, randomUUID } from 'node:crypto';
import { STORE_NOW } from '../time.js';
import { argsHash } from '../../hash.js';
import type { CallRef, SideKey, SideKind, SideRest, SideRow, SuccessSide, XidValues } from './side-types.js';
import type { Holder } from './types.js';

/** The JSON columns of a side row. */
export const SIDE_JSON: ReadonlySet<string> = new Set(['identity', 'amounts', 'discriminators', 'embedding', 'record_rest', 'completed_by_amounts']);
/** The whole-number columns of a side row (`rev` is bound by each engine's own statement). */
export const SIDE_INTS: ReadonlySet<string> = new Set(['holder_claim_epoch', 'claim_ttl_ms']);

/** A row's version at its insert: a random positive 62-bit start (§4.4 `rev`, PL114c), never a fixed 1. */
export function revStart(): bigint {
  const n = randomBytes(8).readBigUInt64BE() & ((1n << 62n) - 1n);
  return n === 0n ? 1n : n;
}

/** A call key is a window's (`xreq:`, `xthr:`, `xrun:`), or a run's own (`<run>:tool:<C>`). */
export const isWindowKey = (key: string): boolean => /^x(req|thr|run):/.test(key);

/**
 * WHETHER ITS CALL IS WINDOWED (PL128d) for a row that now names another call (a completion that becomes the row):
 * that call's own mode, told by its stored call key; with no key stored, the row's value is kept.
 */
export const modeOfRef = (ref: CallRef | undefined, row: Pick<SideRow, 'windowedCall'>): boolean => (ref?.key !== undefined ? isWindowKey(ref.key) : row.windowedCall ?? false);

/** Every column a REPLACE of a side row does not name, blank (NOT NULL flags `false`). The kept set (key, `digest_alg`, owner, `thread_id`) is not here. */
const BLANK: Record<string, unknown> = {
  holder_call_id: null, holder_claim_epoch: null, holder_process_id: null, holder_hold_id: null, claim_ttl_ms: null, renewed_at: null, settled_at: null, expires_at: null,
  committed: false, nudged: false, not_started: false, completed_by_call_id: null, completed_by_at: null, completed_by_nonce: null, completed_by_amounts: null,
  completed_by_channel: null, prior_holder_call_id: null, prior_holder_at: null, run_id: null, channel: null, identity: null, amounts: null, discriminators: null,
  canonical: null, embedding: null, embed_model_id: null, template_version: null, record_rest: null,
};

/** A ref as a plain value, its absent members left out. */
const plain = (r: CallRef): CallRef => ({ ...(r.runId !== undefined ? { runId: r.runId } : {}), toolCallId: r.toolCallId, ...(r.key !== undefined ? { key: r.key } : {}) });

/** The call a row names first (`dup`, `sem`: `firstToolCallId`; `xid`: `first`), as a ref. */
export function firstOf(row: Pick<SideRow, 'kind' | 'rest' | 'runId'>): CallRef | undefined {
  const r = row.rest;
  if (!r) return undefined;
  if (row.kind === 'xid') return r.first ? plain({ runId: r.first.runId, toolCallId: r.first.toolCallId, ...(r.first.callKey !== undefined ? { key: r.first.callKey } : {}) }) : undefined;
  if (r.firstToolCallId === undefined) return undefined;
  const runId = row.kind === 'sem' ? row.runId ?? undefined : r.firstRunId;
  return plain({ ...(runId !== undefined && runId !== null ? { runId } : {}), toolCallId: r.firstToolCallId, ...(r.callKey !== undefined ? { key: r.callKey } : {}) });
}

/** The plain values naming `ref` as the row's call (today's shapes; `sem` keeps `argsHash`, its run is the column `run_id`). */
function restNaming(kind: SideKind, ref: CallRef, extra: { argsHash?: string } = {}): SideRest {
  if (kind === 'xid') return { first: { runId: ref.runId ?? '', toolCallId: ref.toolCallId, ...(ref.key !== undefined ? { callKey: ref.key } : {}) } };
  if (kind === 'sem') return { firstToolCallId: ref.toolCallId, ...(ref.key !== undefined ? { callKey: ref.key } : {}), ...(extra.argsHash !== undefined ? { argsHash: extra.argsHash } : {}) };
  return { firstToolCallId: ref.toolCallId, ...(ref.runId !== undefined ? { firstRunId: ref.runId } : {}), ...(ref.key !== undefined ? { callKey: ref.key } : {}) };
}

/** THE IN-FLIGHT CLAIM (today `inFlightMarker`, `inFlightXid`): a REPLACE by the new value; a takeover keeps the completion beside the row read. */
export function inFlightValue(kind: 'dup' | 'xid', h: Holder, i: { runId: string; toolCallId: string; processId: string | null; claimTtlMs: number; xid?: XidValues; windowed?: boolean }, from?: SideRow): Record<string, unknown> {
  const rest: SideRest = { ...restNaming(kind, { runId: i.runId, toolCallId: i.toolCallId }), ...(from?.completedBy && from.rest?.completedBy ? { completedBy: from.rest.completedBy } : {}) };
  return {
    ...BLANK, state: 'in_flight', holder_call_id: h.callId, holder_claim_epoch: h.claimEpoch, holder_process_id: i.processId, holder_hold_id: h.holdId, claim_ttl_ms: i.claimTtlMs,
    renewed_at: STORE_NOW, at: STORE_NOW, windowed_call: i.windowed === true, record_rest: rest,
    ...(kind === 'xid' ? { identity: i.xid?.identity ?? {}, amounts: i.xid?.amounts ?? {}, channel: i.xid?.channel ?? null } : {}),
    ...(from?.completedBy ? {
      completed_by_call_id: from.completedBy.callId, completed_by_at: from.completedBy.at, completed_by_nonce: from.completedBy.nonce,
      completed_by_amounts: from.completedBy.amounts ?? null, completed_by_channel: from.completedBy.channel,
    } : {}),
  };
}

/**
 * THE RELEASED FORM (§4.4, PL128a; today `releasedFormOf`, the holder's released marker): `released`, naming the call the
 * value names, dated now; only the first call in the plain values; `xid` with `identity` and `amounts` `{}` and no channel.
 */
export function releasedValue(row: SideRow, callId: string): Record<string, unknown> {
  const f = firstOf(row);
  const rest: SideRest = row.kind === 'xid'
    ? { first: { runId: f?.runId ?? '', toolCallId: f?.toolCallId ?? '' } }
    : { firstToolCallId: f?.toolCallId ?? '', ...(f?.runId !== undefined ? { firstRunId: f.runId } : {}) };
  return { ...BLANK, state: 'released', holder_call_id: callId, at: STORE_NOW, windowed_call: row.windowedCall ?? false, record_rest: rest, ...(row.kind === 'xid' ? { identity: {}, amounts: {} } : {}) };
}

/** The displaced holder kept beside a success (K12-44): its call, its claim's time, its plain values. */
function priorOf(row: SideRow): { cols: Record<string, unknown>; rest: SideRest } {
  const f = firstOf(row);
  return { cols: { prior_holder_call_id: row.holderCallId, prior_holder_at: row.at }, rest: f ? { priorHolder: f } : {} };
}

/** THE COMPLETION BESIDE THE ROW becomes the row (first success wins; today `completionOf`, `xidCompletionOf`), its holder kept or not. */
export function completionValue(row: SideRow, keepHolder: boolean): Record<string, unknown> {
  const c = row.completedBy!;
  const ref = row.rest?.completedBy ?? { toolCallId: '' };
  const p = keepHolder ? priorOf(row) : { cols: {}, rest: {} };
  return {
    ...BLANK, state: 'succeeded', holder_call_id: c.callId, at: c.at ?? STORE_NOW, settled_at: c.at ?? STORE_NOW, windowed_call: modeOfRef(ref, row),
    record_rest: { ...restNaming(row.kind, ref, row.rest?.argsHash !== undefined ? { argsHash: row.rest.argsHash } : {}), ...p.rest },
    ...(row.kind === 'xid' ? { identity: row.identity ?? {}, amounts: c.amounts ?? row.amounts ?? {}, channel: c.channel } : {}),
    ...(row.kind === 'sem' ? semKept(row) : {}),
    ...p.cols,
  };
}

const semKept = (row: SideRow): Record<string, unknown> => ({
  run_id: row.runId, canonical: row.canonical, embedding: row.embedding ?? null, embed_model_id: row.embedModelId, template_version: row.templateVersion,
  identity: row.identity ?? null, amounts: row.amounts ?? null, discriminators: row.discriminators ?? null, committed: row.committed,
});

/** THE SUCCESS of a call on a side row ((a), (b), (e)): the row names the succeeding call, settled now; (e) keeps the displaced holder. */
export function successValue(s: SuccessSide, callId: string, displaced?: SideRow): Record<string, unknown> {
  const p = displaced ? priorOf(displaced) : { cols: {}, rest: {} };
  return {
    ...BLANK, state: 'succeeded', holder_call_id: callId, at: STORE_NOW, settled_at: STORE_NOW, windowed_call: s.ref.key !== undefined && isWindowKey(s.ref.key),
    record_rest: { ...restNaming(s.kind, s.ref, s.sem ? { argsHash: s.sem.argsHash } : {}), ...p.rest },
    ...(s.kind === 'xid' ? { identity: s.xid?.identity ?? {}, amounts: s.xid?.amounts ?? {}, channel: s.xid?.channel ?? null } : {}),
    ...(s.kind === 'sem' && s.sem ? semDraftCols(s.sem, s.ref.runId) : {}),
    ...p.cols,
  };
}

/** A semantic draft's columns. */
export function semDraftCols(d: import('./side-types.js').SemDraftValues, runId: string): Record<string, unknown> {
  return {
    run_id: runId, canonical: d.canonical, embedding: d.embedding ?? null, embed_model_id: d.embedModelId, template_version: d.templateVersion,
    identity: d.identity ?? null, amounts: d.amounts ?? null, discriminators: d.discriminators ?? null,
  };
}

/** THE PROVISIONAL semantic record ("the semantic record of a call" (1); today `writeSemProvisional`): a REPLACE by the new value. */
export function semProvisionalValue(i: { runId: string; callId: string; toolCallId: string; callKey: string | null; draft: NonNullable<SuccessSide['sem']> | import('./side-types.js').SemDraftValues }): Record<string, unknown> {
  return {
    ...BLANK, state: 'provisional', holder_call_id: i.callId, at: STORE_NOW, windowed_call: i.callKey !== null && isWindowKey(i.callKey),
    record_rest: { firstToolCallId: i.toolCallId, ...(i.callKey !== null ? { callKey: i.callKey } : {}), argsHash: i.draft.argsHash },
    ...semDraftCols(i.draft, i.runId),
  };
}

/** (d) The success recorded BESIDE a live holder (K12-40): a MERGE, a fresh nonce for this one writing (K12-41). */
export function besideValue(row: SideRow, s: SuccessSide, callId: string): Record<string, unknown> {
  return {
    completed_by_call_id: callId, completed_by_at: STORE_NOW, completed_by_nonce: randomUUID(),
    ...(s.kind === 'xid' ? { completed_by_channel: s.xid?.channel ?? null, completed_by_amounts: s.xid?.amounts ?? {} } : {}),
    record_rest: { ...(row.rest ?? {}), completedBy: plain(s.ref) },
  };
}

/** (c) A completed `sem` row takes the newer draft (`side-success.ts:126-137`); undefined: nothing changed. */
export function semOverCompleted(row: SideRow, s: SuccessSide): Record<string, unknown> | undefined {
  const d = s.sem;
  if (!d) return undefined;
  const next = { embed_model_id: d.embedModelId, template_version: d.templateVersion, canonical: d.canonical, identity: d.identity ?? null, amounts: d.amounts ?? null, discriminators: d.discriminators ?? null, embedding: d.embedding ?? row.embedding ?? null };
  const same = next.embed_model_id === row.embedModelId && next.template_version === row.templateVersion && next.canonical === row.canonical
    && JSON.stringify(next.identity) === JSON.stringify(row.identity ?? null) && JSON.stringify(next.amounts) === JSON.stringify(row.amounts ?? null)
    && JSON.stringify(next.discriminators) === JSON.stringify(row.discriminators ?? null) && JSON.stringify(next.embedding) === JSON.stringify(row.embedding ?? null);
  return same ? undefined : next;
}

/** What THE ONE RULE does with a side row as locked (today `successOverSideRecord`'s `decide`). */
export type SuccessStep =
  | { readonly do: 'insert' | 'success' }
  | { readonly do: 'completion' }
  | { readonly do: 'success-over' | 'completion-over' }
  | { readonly do: 'beside' }
  | { readonly do: 'sem-update'; readonly set: Record<string, unknown> }
  | { readonly do: 'keep' };

export function successStep(cur: SideRow | undefined, s: SuccessSide, callId: string, holderAlive: boolean): SuccessStep {
  if (cur === undefined) return { do: 'insert' };
  if (cur.state === 'released') return { do: 'success' };
  // A row kept `erased` by its run's deletion is read by its own rules (READING AN `erased` ROW): a success of another call leaves it.
  if (cur.state === 'erased') return { do: 'keep' };
  if (cur.state === 'succeeded') {
    const set = cur.kind === 'sem' ? semOverCompleted(cur, s) : undefined;
    return set ? { do: 'sem-update', set } : { do: 'keep' };
  }
  // A claim (`in_flight`; `sem` `provisional`).
  const earlier = cur.completedBy !== null && cur.kind !== 'sem';
  if (cur.holderCallId === callId) return earlier ? { do: 'completion' } : { do: 'success' };
  // A `sem` row's provisional holder is never judged alive; a NULL holder is "another call's claim, holder unknown" (PL123b).
  const alive = cur.kind !== 'sem' && cur.holderCallId !== null && holderAlive;
  if (alive) return earlier ? { do: 'keep' } : { do: 'beside' };
  return earlier ? { do: 'completion-over' } : { do: 'success-over' };
}

/** The holder's give-back of a `dup` / `xid` row (PL128a): the completion beside it, else the prior row, else THE RELEASED FORM. */
export type GiveBackStep = { readonly do: 'completion' } | { readonly do: 'prior'; readonly prior: SideRow } | { readonly do: 'released' } | { readonly do: 'delete' };
export function giveBackStep(row: SideRow, prior: SideRow | undefined): GiveBackStep {
  if (row.kind === 'sem') return { do: 'delete' };
  if (row.completedBy !== null) return { do: 'completion' };
  if (prior !== undefined) return { do: 'prior', prior };
  return { do: 'released' };
}

/** The whole value of a row as read, restored verbatim (a give-back to the prior holder, K12-39). */
export function rowValue(r: SideRow): Record<string, unknown> {
  return {
    state: r.state, holder_call_id: r.holderCallId, holder_claim_epoch: r.holderClaimEpoch, holder_process_id: r.holderProcessId, holder_hold_id: r.holderHoldId,
    claim_ttl_ms: r.claimTtlMs, renewed_at: r.renewedAt, at: r.at, settled_at: r.settledAt, expires_at: null, committed: r.committed, nudged: r.nudged, not_started: false,
    windowed_call: r.windowedCall, completed_by_call_id: r.completedBy?.callId ?? null, completed_by_at: r.completedBy?.at ?? null, completed_by_nonce: r.completedBy?.nonce ?? null,
    completed_by_amounts: r.completedBy?.amounts ?? null, completed_by_channel: r.completedBy?.channel ?? null, prior_holder_call_id: r.priorHolder?.callId ?? null,
    prior_holder_at: r.priorHolder?.at ?? null, run_id: r.runId, channel: r.channel, identity: r.identity ?? null, amounts: r.amounts ?? null,
    discriminators: r.discriminators ?? null, canonical: r.canonical, embedding: r.embedding ?? null, embed_model_id: r.embedModelId, template_version: r.templateVersion,
    record_rest: r.rest ?? null,
  };
}

/** THE TAKE-OFFS (`takeOffMention`): a completion naming the call taken off (the claim stays), or the call as a displaced holder (the success stays). */
export function takeOffValue(row: SideRow, callId: string): Record<string, unknown> | undefined {
  if (row.completedBy?.callId === callId) {
    const { completedBy: _c, ...rest } = row.rest ?? {};
    return { completed_by_call_id: null, completed_by_at: null, completed_by_nonce: null, completed_by_amounts: null, completed_by_channel: null, record_rest: Object.keys(rest).length ? rest : null };
  }
  if (row.priorHolder?.callId === callId) {
    const { priorHolder: _p, ...rest } = row.rest ?? {};
    return { prior_holder_call_id: null, prior_holder_at: null, record_rest: Object.keys(rest).length ? rest : null };
  }
  return undefined;
}

/** AFTER "DID NOT RUN" (ii): the call will not run again — its run has an ending, or a later model step was recorded. */
export const willNotRunAgain = (run: { outcome: string | null; canceled: boolean }, laterStep: boolean): boolean =>
  laterStep || run.canceled || run.outcome === 'completed' || run.outcome === 'failed' || run.outcome === 'canceled';

/** The tool_calls in-doubt rule (§4.4 `tool_calls`; today `doubtFormOf`): the forms "did not run" answers. */
export const inDoubt = (row: { state: string; sideEffect: boolean; didNotRun: boolean | null; attempt: number | null }): boolean =>
  row.state === 'running' || (row.state === 'failed' && row.sideEffect && row.didNotRun !== true) || (row.state === 'suspended' && row.attempt !== null);

/** Today's output of a declined repeat (`declinedRepeat`, `durable-tool.ts:329-332`). */
export const declinedRepeatOutput = (toolName: string) => ({
  __denied: true,
  reason: `A human already refused repeating this identical '${toolName}' call in this request — it did NOT run, and was not asked about again.`,
});

/**
 * THE SIDE ROWS A CALL-MODE ATTEMPT PLANNED, from the plan its row keeps (`tool_calls.side_records`; today's
 * `PlannedSideRecords`, `durable-tool.ts:567-574`): the duplicate marker (`dupKey`, today `<request>:proc:dup-<tool>-<hash>`,
 * `durable-tool.ts:344-346`) in the request's scope; the cross-channel id (`xid`, today `xidKey`, `xid.ts:104-105`) in
 * the person's scope; the semantic record (`sem`, today `semKey`, `semantic-dup.ts:124`) in the thread's. The rows
 * `gnl pending`'s "it did not run" sets back (today `sideRecordsOfACallThatDidNotRun` over `sideRecordsDueOver`,
 * `pending-work.ts:534-543`). A plan it cannot read names nothing (today `plannedSideRecordsOf`: undefined).
 */
/**
 * A plan's duplicate marker as its side row's key. A plan the engine writes names it whole (`dupSide`: scope, tool and
 * digest), never parsed out of a key (a thread id and a tool name may both hold any text). A plan written before that
 * (0.18, moved by the upgrade) names only `dupKey`: read exactly as the upgrade read it (upgrade/sides.ts DUP_REQ,
 * DUP_THR), so the plan and the row the upgrade moved agree.
 */
export function planDupSide(plan: { dupKey?: unknown; dupSide?: unknown }): (SideKey & { readonly kind: 'dup' }) | undefined {
  const d = plan.dupSide as { scopeKind?: unknown; scopeId?: unknown; toolName?: unknown; digest?: unknown } | null | undefined;
  if (d && typeof d === 'object' && (d.scopeKind === 'request' || d.scopeKind === 'thread') && typeof d.scopeId === 'string' && typeof d.toolName === 'string'
    && typeof d.digest === 'string' && /^[0-9a-f]{16}$/.test(d.digest)) {
    return { kind: 'dup', scopeKind: d.scopeKind, scopeId: d.scopeId, toolName: d.toolName, digest: d.digest };
  }
  if (typeof plan.dupKey !== 'string') return undefined;
  const t = /^xthr:([^:]+):dup-(.+)-([0-9a-f]{16})$/.exec(plan.dupKey);
  if (t) return { kind: 'dup', scopeKind: 'thread', scopeId: t[1]!, toolName: t[2]!, digest: t[3]! };
  const m = /^(.+):proc:dup-(.+)-([0-9a-f]{16})$/.exec(plan.dupKey);
  return m ? { kind: 'dup', scopeKind: 'request', scopeId: m[1]!, toolName: m[2]!, digest: m[3]! } : undefined;
}

/** The side rows a plan names (see above). */
export function plannedSideKeys(plan: unknown): SideKey[] {
  if (plan === null || typeof plan !== 'object' || Array.isArray(plan)) return [];
  const p = plan as { dupKey?: unknown; dupSide?: unknown; xid?: unknown; sem?: unknown };
  const out: SideKey[] = [];
  const dk = planDupSide(p);
  if (dk) out.push(dk);
  const x = p.xid as { resourceId?: unknown; toolName?: unknown; identity?: unknown } | undefined;
  if (x && typeof x === 'object' && typeof x.resourceId === 'string' && typeof x.toolName === 'string' && x.identity && typeof x.identity === 'object') {
    out.push({ kind: 'xid', scopeKind: 'subject', scopeId: x.resourceId, toolName: x.toolName, digest: argsHash(x.identity) });
  }
  const sm = p.sem as { threadId?: unknown; toolName?: unknown; argsHash?: unknown } | undefined;
  if (sm && typeof sm === 'object' && typeof sm.threadId === 'string' && typeof sm.toolName === 'string' && typeof sm.argsHash === 'string') {
    out.push({ kind: 'sem', scopeKind: 'thread', scopeId: sm.threadId, toolName: sm.toolName, digest: sm.argsHash });
  }
  return out;
}
