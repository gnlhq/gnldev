// THE CALL ROW: a call-mode call's record is the store's `tool_calls` row (B4 S2.2 (a'), design §4.4), never the
// journal key `<run>:tool:<toolCallId>`. Every writer of a call-mode call's record writes the row through the store's
// typed operations (take a claim, renew it, end the call, give it back, a decision with no claim, a question, the
// ladder's settle, the engine's marks); every reader reads it here. A windowed (`args`) call's record is its window
// row (B4 S4), read here too. A journal with no store port is refused (StorePortMissingError, PL75d): no journal fallback, no dual write.
//
// The engine's decisions are made over the record AS TODAY'S CODE READS IT (`ToolJournalRecord`): `recordOfRow` is
// the one translation, and the row it was made from travels with it as the operand of the conditional write (the
// row's state and claim epoch: what today's compare-and-set compared).
import { createHash } from 'node:crypto';
import type { ToolJournalRecord } from './journal.js';
import { needsOfSuspend } from './approval-authority.js';
import { questionIdOf } from './call-identity.js';
import { scopeOf, type StoreScope } from './store-scope.js';
import { displayMillis } from './store/time.js';
import type { CallFacts, CallRow, QuestionKind, SeenRow } from './store/tool-calls/types.js';
import type { WindowRow } from './store/tool-calls/window-types.js';
import { parseWindowKey, windowKeyText } from './store/tool-calls/window-rules.js';
import { recordOfWindow } from './window-row.js';

/** The call's id in the store (`tool_calls.call_id`): one per (run, provider id), the same for every pass of it. */
export function callIdOf(runId: string, toolCallId: string): string {
  return `c-${createHash('sha256').update(`${runId}\u0000${toolCallId}`, 'utf8').digest('hex').slice(0, 32)}`;
}

/** The row the seat inserted (no claim yet): no record. */
const seatOnly = (row: CallRow): boolean => row.state === 'running' && row.holdId === null && row.claimEpoch === 0;

/** What a conditional write over the row compares: its state and claim epoch as read. */
export const seenOf = (row: CallRow): SeenRow => ({ state: row.state, claimEpoch: row.claimEpoch });

/** The attempt a person's "it did not run" on the row named (`declared_not_done_attempts`); null for none. A settle compares it (X4). */
export const declaredAttemptsOf = (row: Pick<CallRow, 'declaredNotDone' | 'declaredNotDoneAttempts'>): number | null =>
  row.declaredNotDone === null || row.declaredNotDone === undefined ? null : row.declaredNotDoneAttempts;

/** A person's "it did not run" for the attempt the row holds, in today's record form (`DeclaredNotDone`). */
function declaredOf(row: CallRow): { attempts: number; by: string; at: number; note?: string } | undefined {
  const d = row.declaredNotDone;
  if (d === null || d === undefined || typeof d !== 'object' || Array.isArray(d)) return undefined;
  return { ...(d as { by: string; at: number; note?: string }), attempts: row.declaredNotDoneAttempts ?? 1 };
}

/**
 * The row as today's record (`ToolJournalRecord`, journal.ts): the shape every decision of `durableTool` is made on.
 * No record (`undefined`) for no row, the seat's row before any claim, a claim given back before its body, and a
 * call canceled by its run's final ending (its next take answers `ended`).
 */
export function recordOfRow(row: CallRow | undefined): ToolJournalRecord | undefined {
  if (!row || seatOnly(row) || row.state === 'given_back' || row.state === 'canceled') return undefined;
  const common = {
    toolName: row.toolName,
    ...(row.idempotencyKey !== null ? { idempotencyKey: row.idempotencyKey } : {}),
    ...(row.answers ? { answers: row.answers } : {}),
    ...(row.delegation ? { delegation: true as const } : {}),
  };
  const lists = {
    ...(row.resolvedCallIds ? { resolvedToolCallIds: [...row.resolvedCallIds] } : {}),
    ...(row.resolvedBy ? { resolvedBy: row.resolvedBy.map((r) => ({ ...r })) } : {}),
  };
  const declared = declaredOf(row);
  const attempts = row.attempt ?? undefined;
  const plan = row.sideRecords !== undefined && row.sideRecords !== null ? { sideRecords: row.sideRecords as never } : {};
  switch (row.state) {
    case 'running':
      return {
        status: 'running', startedAt: displayMillis(row.renewedAt ?? row.startedAt), attempts: attempts ?? 1,
        ...(row.claimTtlMs !== null ? { claimTtlMs: row.claimTtlMs } : {}), ...common, ...plan,
        ...(declared ? { declaredNotDone: declared } : {}),
        ...(row.concludedDeadAt ? { concludedDead: { at: displayMillis(row.concludedDeadAt) } } : {}),
        // The holder's stamp (liveness.ts): its process and its hold, and that its renewal removes the dead mark.
        ...(row.processId !== null ? { proc: row.processId } : {}), ...(row.holdId !== null ? { hold: row.holdId } : {}), removesDeadMark: true,
      } as unknown as ToolJournalRecord;
    case 'succeeded':
      return {
        status: 'succeeded', output: row.result, ...(row.argsHash !== null ? { argsHash: row.argsHash } : {}), ...common, ...lists, ...plan,
        ...(row.sideRecordsDue ? { sideRecordsDue: true as const } : {}),
        ...(row.overruledAnswer !== undefined && row.overruledAnswer !== null ? { overruledAnswer: row.overruledAnswer as never } : {}),
        ...(attempts !== undefined ? { attempts } : {}),
        ...(row.priorFailure !== undefined && row.priorFailure !== null ? { priorFailure: row.priorFailure as { error: string } } : {}),
      } as ToolJournalRecord;
    case 'failed':
      return {
        status: 'failed', error: typeof row.error === 'string' ? row.error : String(row.error ?? ''), ...(attempts !== undefined ? { attempts } : {}),
        sideEffect: row.sideEffect, ...(row.didNotRun ? { didNotRun: true } : {}), ...(declared ? { declaredNotDone: declared } : {}), ...common, ...plan,
      } as ToolJournalRecord;
    case 'suspended':
      return { status: 'suspended', output: row.result, ...(attempts !== undefined ? { attempts } : {}), ...(declared ? { declaredNotDone: declared } : {}), ...common } as ToolJournalRecord;
    case 'denied':
    case 'skipped':
    case 'reflected':
    case 'refused':
      return { status: row.state, output: row.result, ...(row.argsHash !== null && row.state !== 'denied' && row.state !== 'skipped' ? { argsHash: row.argsHash } : {}), ...common, ...lists } as ToolJournalRecord;
  }
}

/** What a question's sentinel (`{ __gnl_suspend: … }`) asks, as the store keeps it (§4.3; the 0.18 upgrade reads it the same way). */
export function questionOf(toolCallId: string, sentinel: unknown): { kind: QuestionKind; needs: 'confirm' | 'approve'; questionId: string; prompt: unknown; denialReason: string } {
  const sus = ((sentinel as { __gnl_suspend?: unknown } | null | undefined)?.__gnl_suspend ?? {}) as Record<string, unknown>;
  const needs = needsOfSuspend(sus);
  const own = typeof sus.kind === 'string' ? sus.kind : undefined;
  const kind: QuestionKind = sus.outcome !== undefined ? 'outcome'
    : own === 'nested' || sus.delegatedTo !== undefined ? 'nested'
    : own !== undefined && KINDS.has(own) ? (own as QuestionKind) : needs;
  // The reason a "no" given before this question denies the call with (`call_denials`), as the gate's own refusal says it.
  const denialReason = kind === 'confirm' ? 'Confirmation denied.' : kind === 'guard' ? 'Denied by policy.' : 'Approval denied.';
  return { kind, needs, questionId: questionIdOf(toolCallId, sus), prompt: sus, denialReason };
}
const KINDS: ReadonlySet<string> = new Set(['guard', 'confirm', 'approve', 'duplicate', 'semantic', 'taint', 'outcome']);

/** The store a call-mode call is written through: the journal's port (refused by name when it has none). */
export function callStoreOf(journal: unknown, where: string): Promise<StoreScope> {
  return scopeOf(journal, where);
}

/** The run's attempt epoch as it stands (the takes' fence; see `readRunEpoch`). A run the store does not hold: 0. */
export async function runEpochOf(s: StoreScope, runId: string): Promise<number> {
  return (await s.store.toolCalls.readRunEpoch({ ...s.at, runId })) ?? 0;
}

/** A call-mode call's row by its run and provider id (`readCallOf`). */
export async function readCallRow(s: StoreScope, runId: string, toolCallId: string): Promise<CallRow | undefined> {
  return s.store.toolCalls.readCallOf({ ...s.at, runId, toolCallId });
}

/** A row's states that answer its call for good: nothing this run does later writes over them. */
const SETTLED_FOR_GOOD: ReadonlySet<string> = new Set(['succeeded', 'denied', 'skipped', 'reflected', 'refused']);

/**
 * A resumed run's call rows in ONE read (`listRunCalls`), loaded beside the replay snapshot (only when there is one: a
 * first run has no rows, an over-threshold run replays by point reads). The replay of N recorded calls then costs one
 * read, not N (journal-growth). Only rows settled for good are kept: a row another attempt may still move is read live.
 */
export async function loadReplayCalls(journal: unknown, runId: string, replayCache: Map<string, unknown> | undefined, read?: readonly CallRow[]): Promise<Map<string, CallRow> | undefined> {
  if (!replayCache) return undefined;
  try {
    const m = new Map<string, CallRow>();
    // `read`: the rows this start already read (the approvals' resolution), not read again. Only rows settled for good are
    // kept, and nothing writes over those, so an earlier read of them is the same answer; a row that settled since is read live.
    let rows = read;
    if (!rows) { const s = await scopeOf(journal, 'loadReplayCalls'); rows = await s.store.toolCalls.listRunCalls({ ...s.at, runId }); }
    for (const r of rows) if (SETTLED_FOR_GOOD.has(r.state)) m.set(r.toolCallId, r);
    return m.size ? m : undefined;
  } catch {
    return undefined; // no snapshot: each call reads its row (same answers, one read per call)
  }
}

/** A call's row for its first read on replay: the snapshot's, once (consume-once), else the store's. */
export async function readCallRowReplayed(s: StoreScope, replayCalls: Map<string, CallRow> | undefined, runId: string, toolCallId: string): Promise<CallRow | undefined> {
  const held = replayCalls?.get(toolCallId);
  if (held && held.runId === runId) {
    replayCalls!.delete(toolCallId);
    return held;
  }
  return readCallRow(s, runId, toolCallId);
}

/** A call key `<runId>:tool:<toolCallId>` parsed (a run id may hold `:`; the provider id is after the last `:tool:`). */
export function callKeyParts(key: string): { runId: string; toolCallId: string } | undefined {
  const at = key.lastIndexOf(':tool:');
  if (at <= 0) return undefined;
  const toolCallId = key.slice(at + ':tool:'.length);
  return toolCallId ? { runId: key.slice(0, at), toolCallId } : undefined;
}

/**
 * A CLAIM GIVEN BACK BEFORE ITS BODY, as a side record's reader must see it: a record that says the work did not run
 * (today's `{ status: 'released', notStarted: true }`, attempt.ts `isUnstartedRelease`), never "no record". `recordOfRow`
 * reads it as no record, which is right for the engine's own take (the call is free); but a side record judged by its
 * call reads "no record" as `'unknown'` and lets a completed marker say "already succeeded" for work never done
 * (call-standing.ts: only an absent record is unknown). It carries the row's tool, digest and plan so the AG3 rule can
 * still tell other work under the same name.
 */
function givenBackOf(row: CallRow | undefined): ToolJournalRecord | undefined {
  if (!row || row.state !== 'given_back') return undefined;
  return {
    status: 'released', notStarted: true, toolName: row.toolName,
    ...(row.argsHash !== null ? { argsHash: row.argsHash } : {}),
    ...(row.sideRecords !== undefined && row.sideRecords !== null ? { sideRecords: row.sideRecords } : {}),
  } as unknown as ToolJournalRecord;
}

/** A window given back before its body (`released`, not started), for a side record's reader: as `givenBackOf`. */
function windowGivenBackOf(row: WindowRow | undefined): ToolJournalRecord | undefined {
  if (!row || row.state !== 'released' || !row.notStarted) return undefined;
  return { status: 'released', notStarted: true, toolName: row.key.toolName, argsHash: row.key.digest } as unknown as ToolJournalRecord;
}

/**
 * THE RECORD AT A CALL'S KEY, as the store keeps it: a window key's window row, else — for a call key `<run>:tool:<id>`
 * — the call's row (a windowed call's own row carries its mirror facts). One reader for every place that judges a side
 * record or a child's call by its call's record. No journal value is read: a 0.18 record is the upgrade's to convert.
 * A call or window given back before its body is a record here (`{ status: 'released', notStarted: true }`), not none.
 */
export async function readRecordAt(journal: unknown, key: string): Promise<{ rec: ToolJournalRecord | undefined; row?: CallRow }> {
  // A WINDOWED CALL'S RECORD is its window row (B4 S4): a side row's reader judges a windowed call by it, never a journal key.
  const window = parseWindowKey(key);
  if (window) {
    const s = await scopeOf(journal, 'readCallRecord');
    const w = await s.store.toolCalls.readWindow({ ...s.at, key: window });
    return { rec: recordOfWindow(w) ?? windowGivenBackOf(w) };
  }
  const parts = callKeyParts(key);
  if (!parts) return { rec: undefined };
  const s = await scopeOf(journal, 'readCallRecord');
  const row = await readCallRow(s, parts.runId, parts.toolCallId);
  const rec = recordOfRow(row) ?? givenBackOf(row);
  // A WINDOWED CALL'S OWN ROW (its mirror): today's record names the window it is a copy of (`mirrorOf`) and the call
  // that ran it (`ranBy`), which every reader of a run's calls tells a deduplication from its own execution by.
  if (row && rec) {
    const own = await s.store.toolCalls.readWindowCall({ ...s.at, callId: row.callId });
    if (own?.source) return { rec: { ...rec, mirrorOf: windowKeyText(own.source), ...(own.ranBy ? { ranBy: { ...own.ranBy } } : {}) } as ToolJournalRecord, row };
  }
  return { rec, ...(row ? { row } : {}) };
}

/**
 * THE POINTER: the window a windowed call's own row points at (`window_pointed`, its `source`; 0.18's run-scoped
 * `__gnl_window_claim` record), as the window's key text — the key `readRecordAt` reads THE ROW at. None when the call
 * has no row or its row does not point.
 */
export async function windowPointerOf(journal: unknown, runId: string, toolCallId: string): Promise<string | undefined> {
  const s = await scopeOf(journal, 'windowPointerOf');
  const row = await readCallRow(s, runId, toolCallId);
  if (!row) return undefined;
  const own = await s.store.toolCalls.readWindowCall({ ...s.at, callId: row.callId });
  return own?.windowPointed && own.source ? windowKeyText(own.source) : undefined;
}

/** The facts a call's first write writes on its row. */
export function callFactsOf(f: {
  runId: string; toolCallId: string; toolName: string; requestRootId?: string; argsHash: string; subjectId?: string;
  sideEffect: boolean; delegation?: boolean; idempotencyKey?: string; callId?: string;
}): CallFacts {
  return {
    callId: f.callId ?? callIdOf(f.runId, f.toolCallId), toolCallId: f.toolCallId, toolName: f.toolName, callAddress: `${f.runId}:tool:${f.toolCallId}`,
    argsHash: f.argsHash, sideEffect: f.sideEffect,
    ...(f.requestRootId !== undefined ? { requestRootId: f.requestRootId } : {}), ...(f.subjectId !== undefined ? { subjectId: f.subjectId } : {}),
    ...(f.delegation ? { delegation: true } : {}), ...(f.idempotencyKey !== undefined ? { idempotencyKey: f.idempotencyKey } : {}),
  };
}
