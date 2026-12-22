// Test helper: a windowed (`mode: 'args'`) call's shared record on the STORE (the window row, `call_claims` kind
// `idem`), read through the store's own readers. Engine tests read the facts the journal's window keys used to hold
// (request `xreq:<root>:args-...`, thread `xthr:<thread>:args-...`, cross-run `xrun:args-...`, `xrun:owner-...`) from here.
import { scopeOf } from '../src/store-scope.js';
import { engineOf, type Store } from '../src/store/port.js';
import type { MongoEngine } from '../src/store/mongo-engine.js';
import type { WindowKey, WindowRow, WindowScope } from '../src/store/tool-calls/window-types.js';

async function storeOf(given: unknown): Promise<{ store: Store; at: { via: unknown; orgId?: string }; orgId: string }> {
  const s = await scopeOf(given, 'test');
  return { ...s, orgId: s.at.orgId ?? '' };
}

export const requestWindow = (root: string, toolName: string, digest: string): WindowKey => ({ scopeKind: 'request', scopeId: root, toolName, digest });
export const threadWindow = (thread: string, toolName: string, digest: string): WindowKey => ({ scopeKind: 'thread', scopeId: thread, toolName, digest });
export const crossRunWindow = (toolName: string, digest: string): WindowKey => ({ scopeKind: 'org', scopeId: '', toolName, digest });

/** One window's row by its key, as the store's reader gives it; undefined when there is none. */
export async function windowOnStore(given: unknown, key: WindowKey): Promise<WindowRow | undefined> {
  const s = await storeOf(given);
  return s.store.toolCalls.readWindow({ ...s.at, key } as never) as Promise<WindowRow | undefined>;
}

/** What names a set of window rows: any of the scope kind, scope id and tool. */
export interface WindowWhere { readonly scopeKind?: WindowScope; readonly scopeId?: string; readonly toolName?: string }

/** The window rows of the organization matching `w` (every window when none given): scope and tool, in a stable order. */
export async function windowScopesOnStore(given: unknown, w: WindowWhere = {}): Promise<Array<Omit<WindowKey, 'digest'>>> {
  const s = await storeOf(given);
  const e = engineOf(s.store);
  const f: Record<string, unknown> = { org_id: s.orgId, ...(w.scopeKind ? { scope_kind: w.scopeKind } : {}), ...(w.scopeId !== undefined ? { scope_id: w.scopeId } : {}), ...(w.toolName ? { tool_name: w.toolName } : {}) };
  let rows: Array<{ scope_kind: string; scope_id: string; tool_name: string }> = [];
  if (e.family === 'sql') {
    const d = e.dialect;
    const cols = Object.keys(f);
    const r = await e.query(`SELECT ${d.id('scope_kind')}, ${d.id('scope_id')}, ${d.id('tool_name')} FROM ${d.table('call_claims')} WHERE ${cols.map((c, i) => `${d.id(c)} = $${i + 1}`).join(' AND ')} AND ${d.id('kind')} = 'idem'`, Object.values(f));
    rows = (r.rows as any[]).map((x) => ({ scope_kind: String(d.readText(x.scope_kind)), scope_id: String(d.readText(x.scope_id) ?? ''), tool_name: String(d.readText(x.tool_name)) }));
  } else {
    rows = (await (e as MongoEngine).coll('call_claims').find({ ...f, kind: 'idem' }).toArray()).map((x: any) => ({ scope_kind: x.scope_kind, scope_id: x.scope_id ?? '', tool_name: x.tool_name }));
  }
  return rows.map((x) => ({ scopeKind: x.scope_kind as WindowScope, scopeId: x.scope_id, toolName: x.tool_name }))
    .sort((a, b) => `${a.scopeKind}:${a.scopeId}:${a.toolName}`.localeCompare(`${b.scopeKind}:${b.scopeId}:${b.toolName}`));
}

/** How many window rows of the organization match `w`. */
export async function windowCountOnStore(given: unknown, w: WindowWhere = {}): Promise<number> {
  return (await windowScopesOnStore(given, w)).length;
}

/**
 * A window row left `failed` (a claim an earlier call took and whose body threw), written through the store's own
 * operations: the run `runId` is admitted, takes the window, and ends it failed. `sideEffect` as the failed call had it.
 */
export async function seedFailedWindow(given: unknown, key: WindowKey, opts: { runId?: string; toolCallId?: string; sideEffect?: boolean } = {}): Promise<void> {
  const { seedRun } = await import('./store-seed.js');
  const { wcall } = await import('./store/tool-calls/window-fixture.js');
  const s = await storeOf(given);
  const runId = opts.runId ?? 'seed-window-run';
  const epoch = await seedRun(given as object, runId);
  const owner = { kind: 'system' as const, subjectId: null, orgId: null };
  const call = wcall(runId, epoch, opts.toolCallId ?? 'seed-1', { toolName: key.toolName, argsHash: key.digest as never, sideEffect: opts.sideEffect ?? true });
  const taken = await s.store.toolCalls.takeWindow({ ...s.at, call, key, owner, holdId: `h-${call.callId}`, claimTtlMs: 60_000 } as never);
  if (taken.outcome !== 'taken') throw new Error(`the window was not taken: ${JSON.stringify(taken, (_k, v) => (typeof v === 'bigint' ? String(v) : v))}`);
  await s.store.toolCalls.endWindow({ ...s.at, call, key, owner, stamp: taken.stamp, ending: { state: 'failed', error: 'seeded failure', attempts: 1, sideEffect: opts.sideEffect ?? true } } as never);
}

/**
 * The window rows of the organization named the way the journal's window keys were, for tests that compare WHICH
 * dedup records two worlds hold: `xreq:<root>:args-<tool>-row`, `xthr:<thread>:args-<tool>-row`, `xrun:args-<tool>-row`.
 * (The digest is a hash of the row's key on the store, so the label ends `-row`, one per row.)
 */
export async function windowLabelsOnStore(given: unknown): Promise<string[]> {
  return (await windowScopesOnStore(given)).map((w) =>
    w.scopeKind === 'org' ? `xrun:args-${w.toolName}-row` : `${w.scopeKind === 'request' ? 'xreq' : 'xthr'}:${w.scopeId}:args-${w.toolName}-row`).sort();
}

/**
 * The window rows of the organization any of whose stored columns names `needle` (a secret, a person's value), as the
 * labels `windowLabelsOnStore` gives: the store form of "which journal keys or values hold it" for a window's record.
 */
export async function windowRowsHolding(given: unknown, needle: string): Promise<string[]> {
  const s = await storeOf(given);
  const e = engineOf(s.store);
  const text = (r: Record<string, unknown>) => JSON.stringify(r, (_k, v) => (typeof v === 'bigint' ? String(v) : Buffer.isBuffer(v) ? v.toString('utf8') : v));
  let rows: Array<Record<string, unknown>> = [];
  if (e.family === 'sql') {
    const d = e.dialect;
    rows = (await e.query(`SELECT * FROM ${d.table('call_claims')} WHERE ${d.id('org_id')} = $1 AND ${d.id('kind')} = 'idem'`, [s.orgId])).rows as Array<Record<string, unknown>>;
  } else {
    rows = (await (e as MongoEngine).coll('call_claims').find({ org_id: s.orgId, kind: 'idem' }).toArray()) as Array<Record<string, unknown>>;
  }
  return rows.filter((r) => text(r).includes(needle)).map((r) => `${String(r.scope_kind)}:${String(r.scope_id ?? '')}:${String(r.tool_name)}`).sort();
}

/** A window row left `succeeded` with `result` (the call of `runId` took the window and its body returned), written through the store's own operations. */
export async function seedSucceededWindow(given: unknown, key: WindowKey, result: unknown, opts: { runId: string; toolCallId?: string; sideEffect?: boolean }): Promise<void> {
  const { seedRun } = await import('./store-seed.js');
  const { wcall } = await import('./store/tool-calls/window-fixture.js');
  const s = await storeOf(given);
  const epoch = await seedRun(given as object, opts.runId);
  const owner = { kind: 'system' as const, subjectId: null, orgId: null };
  const call = wcall(opts.runId, epoch, opts.toolCallId ?? 'seed-1', { toolName: key.toolName, argsHash: key.digest as never, sideEffect: opts.sideEffect ?? true });
  const taken = await s.store.toolCalls.takeWindow({ ...s.at, call, key, owner, holdId: `h-${call.callId}`, claimTtlMs: 60_000 } as never);
  if (taken.outcome !== 'taken') throw new Error(`the window was not taken: ${JSON.stringify(taken, (_k, v) => (typeof v === 'bigint' ? String(v) : v))}`);
  await s.store.toolCalls.endWindow({ ...s.at, call, key, owner, stamp: taken.stamp, ending: { state: 'succeeded', result, argsHash: key.digest } } as never);
}
