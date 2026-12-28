// THE WINDOW'S ROW AS TODAY'S RECORD (B4 S4, design §4.4 THE WINDOW'S ROW): a windowed (`args`) call's shared record is
// the store's window row (`call_claims` kind `idem`), never a journal key (`xreq:`, `xthr:`, `xrun:`). Every decision of
// `durableTool` is made over the record AS TODAY'S CODE READS IT (`ToolJournalRecord`): `recordOfWindow` is the one
// translation, and the row it was made from travels with it as the operand of the conditional write (its triple and
// version). A `released` row (a claim given back, `releaseFailedClaim`) reads as no record.
import type { Caller } from './run-identity.js';
import type { ToolJournalRecord } from './journal.js';
import { displayMillis } from './store/time.js';
import type { WindowKey, WindowOwner, WindowRow, WindowScope, WindowSeen, WindowTriple } from './store/tool-calls/window-types.js';
import { callStateOf } from './store/tool-calls/window-rules.js';

/** A window's key: the request's root run, the thread, or the organization's cross-run window. */
export function windowKeyOf(window: 'run' | 'thread' | 'cross-run', scope: { requestRootId: string; threadId?: string }, toolName: string, digest: string): WindowKey {
  const scopeKind: WindowScope = window === 'cross-run' ? 'org' : window === 'thread' ? 'thread' : 'request';
  const scopeId = window === 'cross-run' ? '' : window === 'thread' ? scope.threadId! : scope.requestRootId;
  return { scopeKind, scopeId, toolName, digest };
}

/** The window owner a caller writes (today's companion `ownerFields`): a user, staff, or unknown. */
export function windowOwnerOf(c: Caller): WindowOwner {
  if (c.kind === 'user') return { kind: 'user', subjectId: c.id, orgId: (c as { orgId?: string }).orgId ?? null };
  if (c.kind === 'staff') return { kind: 'staff', subjectId: null, orgId: (c as { orgId?: string }).orgId ?? null };
  return { kind: 'unknown', subjectId: null, orgId: null };
}

/** The row's owner columns as today's companion record (`fieldsOwner` reads it); undefined when the row names none. */
export function ownerRecordOf(row: Pick<WindowRow, 'ownerKind' | 'subjectId' | 'ownerOrgId'>): { resourceId?: string; orgId?: string; ownerKind?: string } | undefined {
  if (row.ownerKind === null || row.ownerKind === undefined) return undefined;
  const org = row.ownerOrgId !== null && row.ownerOrgId !== undefined ? { orgId: row.ownerOrgId } : {};
  if (row.ownerKind === 'user' && row.subjectId) return { resourceId: row.subjectId, ...org };
  if (row.ownerKind === 'staff') return { ownerKind: 'staff', ...org };
  return { ownerKind: row.ownerKind };
}

/** THE TRIPLE a later compare names (today's `recordId`: state, start, attempts). */
export const tripleOf = (row: WindowRow): WindowTriple => ({ state: row.state, renewedAt: row.renewedAt, attempts: row.attempts });
/** THE TRIPLE and REV. */
export const seenOfWindow = (row: WindowRow): WindowSeen => ({ ...tripleOf(row), rev: row.rev });

function declaredOf(row: WindowRow): { attempts: number; by: string; at: number; note?: string } | undefined {
  const d = row.declaredNotDone;
  if (d === null || d === undefined || typeof d !== 'object' || Array.isArray(d)) return undefined;
  return { ...(d as { by: string; at: number; note?: string }), attempts: row.declaredNotDoneAttempts ?? 1 };
}

/** The row as today's record; undefined for no row and for a `released` one. */
export function recordOfWindow(row: WindowRow | undefined): ToolJournalRecord | undefined {
  if (!row || row.state === 'released') return undefined;
  const rest = (row.rest && typeof row.rest === 'object' ? row.rest : {}) as { delegation?: boolean };
  const common = {
    toolName: row.key.toolName,
    ...(row.idempotencyKey !== null ? { idempotencyKey: row.idempotencyKey } : {}),
    ...(Array.isArray(row.answers) && row.answers.length ? { answers: row.answers } : {}),
    ...(rest.delegation === true ? { delegation: true as const } : {}),
  };
  const lists = {
    ...(row.resolvedCallIds ? { resolvedToolCallIds: [...row.resolvedCallIds] } : {}),
    ...(row.resolvedBy ? { resolvedBy: row.resolvedBy.map((r) => ({ ...r })) } : {}),
  };
  const ranBy = row.ranBy ? { ranBy: { ...row.ranBy } } : {};
  const declared = declaredOf(row);
  const attempts = row.attempts ?? undefined;
  const plan = row.sideRecords !== undefined && row.sideRecords !== null ? { sideRecords: row.sideRecords as never } : {};
  switch (row.state) {
    case 'running':
      return {
        status: 'running', startedAt: displayMillis(row.renewedAt ?? row.at), attempts: attempts ?? 1,
        ...(row.claimTtlMs !== null ? { claimTtlMs: row.claimTtlMs } : {}), ...common, ...plan,
        ...(declared ? { declaredNotDone: declared } : {}),
        ...(row.concludedDeadAt ? { concludedDead: { at: displayMillis(row.concludedDeadAt) } } : {}),
        ...(row.holderProcessId !== null ? { proc: row.holderProcessId } : {}), ...(row.holderHoldId !== null ? { hold: row.holderHoldId } : {}), removesDeadMark: true,
      } as unknown as ToolJournalRecord;
    case 'succeeded':
      return {
        status: 'succeeded', output: row.result, ...(row.argsHash !== null ? { argsHash: row.argsHash } : {}), ...common, ...lists, ...plan, ...ranBy,
        ...(row.sideRecordsDue ? { sideRecordsDue: true as const } : {}),
        ...(row.overruledAnswer !== undefined && row.overruledAnswer !== null ? { overruledAnswer: row.overruledAnswer as never } : {}),
        ...(attempts !== undefined ? { attempts } : {}),
        ...(row.priorFailure !== undefined && row.priorFailure !== null ? { priorFailure: row.priorFailure as { error: string } } : {}),
      } as ToolJournalRecord;
    case 'failed':
      return {
        status: 'failed', error: typeof row.error === 'string' ? row.error : String(row.error ?? ''), ...(attempts !== undefined ? { attempts } : {}),
        sideEffect: row.sideEffect === true, ...(row.didNotRun ? { didNotRun: true } : {}), ...(declared ? { declaredNotDone: declared } : {}), ...common, ...plan, ...ranBy,
      } as ToolJournalRecord;
    case 'suspended':
      return { status: 'suspended', output: row.result, ...(attempts !== undefined ? { attempts } : {}), ...(declared ? { declaredNotDone: declared } : {}), ...common } as ToolJournalRecord;
    case 'denied':
    case 'reflected':
    case 'refused':
      return { status: callStateOf(row.state, row.result), output: row.result, ...(row.argsHash !== null && row.state !== 'denied' ? { argsHash: row.argsHash } : {}), ...common, ...lists } as ToolJournalRecord;
  }
}

// THE ENDED SET (T-PEND, W35m): the window rows a run's calls ended in this process, kept until its pass ends. A run
// erased while it ran has them deleted with their late reports at its end (`settleErasedRun` → `endWindowPass`): a
// removed run's call leaves no record. Keyed by the store and the run (a ctx's journal is a view; its store is one).
const ENDED = new WeakMap<object, Map<string, WindowKey[]>>();

/** A window row a call of `runId` ended (its success, failure or question written on it). */
export function noteEndedWindow(store: object, orgId: string, runId: string, key: WindowKey): void {
  let byRun = ENDED.get(store);
  if (!byRun) ENDED.set(store, (byRun = new Map()));
  const id = `${orgId}\u0000${runId}`;
  const list = byRun.get(id) ?? [];
  if (!list.some((k) => k.scopeKind === key.scopeKind && k.scopeId === key.scopeId && k.toolName === key.toolName && k.digest === key.digest)) list.push(key);
  byRun.set(id, list);
}

/** The run's ended set, taken (forgotten here). */
export function takeEndedWindows(store: object, orgId: string, runId: string): WindowKey[] {
  const byRun = ENDED.get(store);
  const id = `${orgId}\u0000${runId}`;
  const list = byRun?.get(id) ?? [];
  byRun?.delete(id);
  return list;
}
