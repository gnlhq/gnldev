// THE WINDOWS' RECORDS (plan A15, U-8; design §4.4 UPGRADE OF A WINDOW'S RECORDS, its table, THE KEY AND THE OWNER, THE
// COMPANION AT THE UPGRADE), the step `legacy-windows`, after `legacy-runs` (a window's owner and holder are read from
// the moved runs and calls). The journal is read whole, in key order, page by page (its primary key); then:
//   - each window record `xreq:<root>:args-<tool>-<d>`, `xthr:<thread>:args-…`, `xrun:args-…` (in its organization's
//     space) → THE ROW (`call_claims` kind `idem`, scope `request` / `thread` / `org`, `key_hash` = HMAC(K, d), Z11),
//     its state's columns by the table: `running` written stale (`renewed_at` = `startedAt`, no holder, the stamp's
//     `claimTtlMs`, `concluded_dead_at`, `declared_not_done*`, `side_records`, `answers`); `suspended` (the sentinel
//     whole in `result`, `suspend_kind`/`suspend_call_id`/`suspend_in_doubt` from `output.__gnl_suspend`); `succeeded`
//     (lists, `ran_by_*` text, `side_records(_due)`, `overruled_answer`, `prior_failure`, `declared_*`); `failed`
//     (`holder_call_id` = the call of `ranBy` when its `tool_calls` row exists, else NULL); `denied` / `reflected`;
//     `released` either form (`not_started` from the give-back form, `record_rest` `{releasedAt, previous?, toolName}`);
//     `record_rest.delegation` where the record carries it; `at` = the record's write time; `rev` a random start;
//   - THE OWNER: a cross-run ROW's from its companion `xrun:owner-<tool>-<d>` (`user` from `resourceId`, `staff` from
//     `kind: 'staff'`, `unknown` for a present but empty companion; `owner_org_id` from its `orgId`), NULL with none; a
//     request ROW's the request root's `runs.owner_kind`; a thread ROW's the executing run's (`ranBy`), else `unknown`;
//     A COMPANION WHOSE RECORD IS ABSENT is not carried and is listed (PL121e);
//   - a window's late reports `…:late-<tool>-<d>` → `tool_call_late_reports` rows of THE ROW (`claim_*` = its key,
//     `call_id`, `run_id`, `subject_id` NULL, `outcome = 'succeeded'`, `report_id` kept or minted);
//   - THE LEGACY ARGS RECORD `<run>:tool:args-<tool>-<d>` (W1, Y15): THE ROW in its run's request window (scope
//     `request`, the run's request root), as W1 adopts it, ONLY where that window has no ROW of that tool and digest.
// Every write is first wins on THE ROW's key (or the report's), one transaction each, so a kill resumes.
import { createHash } from 'node:crypto';
import type { Engine } from '../port.js';
import type { KeyRing } from '../keys.js';
import { revStart } from '../tool-calls/side-rules.js';
import { parseWindowKey } from '../tool-calls/window-rules.js';
import type { WindowKey } from '../tool-calls/window-types.js';
import { insertRowsMongo, insertRowsSql, parseArgsSuffix, upgradedCallId, type Cell, type PlannedRow } from './calls.js';
import { carriedTime, scopeOf, scopedKey } from './carry.js';
import { journalValue, legacyRows, readLegacyRange } from './legacy.js';
import { recordMovedMongo, recordMovedSql } from './moved-keys.js';
import { upgradeFormat } from '../../format.js';

export interface WindowsReport {
  readonly rows: number;
  readonly byState: Readonly<Record<string, number>>;
  readonly lateReports: number;
  /** Legacy args records adopted into their request window (none stood there). */
  readonly adopted: number;
  /** Owner companions whose window record is absent: not carried (PL121e, CHANGELOG B50). */
  readonly orphanOwners: readonly string[];
}

const sha = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex');
const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const obj = (v: unknown): Record<string, unknown> | undefined => (v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined);
const STATES = new Set(['running', 'suspended', 'succeeded', 'failed', 'denied', 'reflected', 'released', 'refused']);
const LATE = /^(?:xreq:([^:]+):|xthr:([^:]+):|xrun:)late-(.+)-([0-9a-f]{16})$/;
const OWNER = /^xrun:owner-(.+)-([0-9a-f]{16})$/;

/** A window's key columns (THE ROW's primary key beside `org_id` and `kind`). */
const keyCells = (orgId: string, k: WindowKey, keys: KeyRing): Record<string, Cell> => ({
  org_id: ['text', orgId], kind: ['text', 'idem'], scope_kind: ['text', k.scopeKind], scope_id: ['text', k.scopeId], tool_name: ['text', k.toolName], key_hash: ['bytes', keys.claimDigest(k.digest)],
});

interface Lookup {
  /** `runs.owner_kind` of a moved run, or undefined. */
  ownerKindOf(orgId: string, runId: string): Promise<string | undefined>;
  /** Whether the call row of the pair was moved. */
  callExists(orgId: string, runId: string, toolCallId: string): Promise<boolean>;
  /** A moved run's request root. */
  rootOf(orgId: string, runId: string): Promise<string | undefined>;
}

/** THE ROW's columns from today's record (the table of §4.4), the owner aside. */
async function rowCells(engine: Engine, orgId: string, v: Record<string, unknown>, at: number, look: Lookup): Promise<Record<string, Cell> | undefined> {
  const state = str(v.status);
  if (!state || !STATES.has(state)) return undefined;
  const t = (ms: number | null): Cell => ['time', ms === null ? null : carriedTime(engine, ms)];
  const ranBy = obj(v.ranBy);
  const ranRun = str(ranBy?.runId), ranCall = str(ranBy?.toolCallId);
  const dnd = obj(v.declaredNotDone);
  const { attempts: dndAttempts, ...dndRest } = dnd ?? {};
  const declared = obj(v.declaredBy);
  const sus = obj(obj(v.output)?.__gnl_suspend);
  const rest: Record<string, unknown> = {};
  if (v.delegation === true) rest.delegation = true;
  if (state === 'released') { if (num(v.releasedAt) !== null) rest.releasedAt = v.releasedAt; if (v.previous !== undefined) rest.previous = v.previous; if (str(v.toolName)) rest.toolName = v.toolName; }
  const failedHolder = state === 'failed' && ranRun && ranCall && (await look.callExists(orgId, ranRun, ranCall)) ? upgradedCallId(orgId, ranRun, ranCall) : null;
  return {
    state: ['text', state], holder_call_id: ['text', failedHolder], claim_ttl_ms: ['int', state === 'running' ? num(v.claimTtlMs) : null],
    renewed_at: t(state === 'running' ? (num(v.startedAt) ?? at) : null), at: t(at), committed: ['bool', false], nudged: ['bool', false],
    not_started: ['bool', state === 'released' && v.notStarted === true], digest_alg: ['text', 'hmac-sha256'],
    resolved_call_ids: ['json', Array.isArray(v.resolvedToolCallIds) ? v.resolvedToolCallIds : null], resolved_by: ['json', Array.isArray(v.resolvedBy) ? v.resolvedBy : null],
    attempts: ['int', num(v.attempts)], result: 'output' in v ? ['value', v.output] : ['payload', null], error: ['payload', state === 'failed' ? (v.error ?? null) : null],
    args_hash: ['bytes', typeof v.argsHash === 'string' && /^[0-9a-f]{16}$/.test(v.argsHash) ? Buffer.from(v.argsHash, 'hex') : null], idempotency_key: ['text', str(v.idempotencyKey)],
    ran_by_run_id: ['text', ranRun && ranCall ? ranRun : null], ran_by_tool_call_id: ['text', ranRun && ranCall ? ranCall : null],
    side_effect: ['bool', state === 'failed' ? v.sideEffect === true : null], did_not_run: ['bool', v.didNotRun === true ? true : null],
    concluded_dead_at: t(state === 'running' ? num(obj(v.concludedDead)?.at) : null),
    declared_not_done: ['json', dnd ? dndRest : null], declared_not_done_attempts: ['int', num(dndAttempts)],
    declared_by: ['text', str(declared?.by)], declared_at: t(num(declared?.at)), declared_note: ['text', str(declared?.note)],
    answers: ['json', Array.isArray(v.answers) ? v.answers : null], overruled_answer: ['json', v.overruledAnswer ?? null], prior_failure: ['json', v.priorFailure ?? null],
    side_records: ['json', v.sideRecords ?? null], side_records_due: ['bool', v.sideRecordsDue === true ? true : null],
    suspend_kind: ['text', state === 'suspended' ? str(sus?.kind) : null], suspend_call_id: ['text', state === 'suspended' ? str(sus?.toolCallId) : null],
    suspend_in_doubt: ['text', state === 'suspended' ? str(obj(sus?.inDoubt)?.status) : null],
    record_rest: ['json', Object.keys(rest).length ? rest : null], rev: ['int', revStart()],
  };
}

/** The cross-run owner from its companion (m1): `user` from `resourceId`, `staff`, `unknown` for an empty one. */
function companionOwner(v: unknown): Record<string, Cell> {
  const o = obj(v) ?? {};
  const kind = str(o.resourceId) ? 'user' : o.kind === 'staff' || o.staff === true ? 'staff' : 'unknown';
  return { owner_kind: ['text', kind], subject_id: ['text', kind === 'user' ? str(o.resourceId) : null], owner_org_id: ['text', str(o.orgId)] };
}

/** Rows in one transaction, each first wins, with the journal keys they were placed from recorded as moved (moved-keys.ts); how many were inserted. */
function write(engine: Engine, rows: PlannedRow[], from: readonly string[]): Promise<number> {
  return engine.family === 'mongo'
    ? engine.transaction(async (tx) => { const n = await insertRowsMongo(tx, engine, rows); await recordMovedMongo(tx, from); return n; }, { label: 'upgrade.windows' })
    : engine.transaction(async (tx) => { const n = await insertRowsSql(tx, rows); await recordMovedSql(tx, from); return n; }, { label: 'upgrade.windows' });
}

function lookupOf(engine: Engine): Lookup {
  if (engine.family === 'mongo') {
    const c = (n: string) => engine.db.collection(`gnl_${n}`);
    return {
      ownerKindOf: async (o, r) => (await c('runs').findOne({ org_id: o, run_id: r }))?.owner_kind,
      callExists: async (o, r, id) => (await c('tool_calls').findOne({ org_id: o, run_id: r, tool_call_id: id })) !== null,
      rootOf: async (o, r) => (await c('runs').findOne({ org_id: o, run_id: r }))?.request_root_id,
    };
  }
  const d = engine.dialect;
  const one = async (sql: string, p: unknown[]) => (await engine.query(sql, p)).rows[0];
  return {
    ownerKindOf: async (o, r) => { const x = await one(`SELECT owner_kind FROM ${d.table('runs')} WHERE org_id = $1 AND run_id = $2`, [o, r]); return x ? d.readText(x.owner_kind) ?? undefined : undefined; },
    callExists: async (o, r, id) => (await one(`SELECT 1 AS x FROM ${d.table('tool_calls')} WHERE org_id = $1 AND run_id = $2 AND tool_call_id = $3`, [o, r, id])) !== undefined,
    rootOf: async (o, r) => { const x = await one(`SELECT request_root_id FROM ${d.table('runs')} WHERE org_id = $1 AND run_id = $2`, [o, r]); return x ? d.readText(x.request_root_id) ?? undefined : undefined; },
  };
}

/** The step `legacy-windows` (see the file's head). */
export async function moveLegacyWindows(engine: Engine, keys: KeyRing): Promise<WindowsReport> {
  const out = { rows: 0, byState: {} as Record<string, number>, lateReports: 0, adopted: 0, orphanOwners: [] as string[] };
  const look = lookupOf(engine);
  const legacyArgs: Array<{ orgId: string; runId: string; toolName: string; hash: string; value: Record<string, unknown>; at: number }> = [];
  for await (const row of legacyRows(engine, 'run_journal')) {
    const full = String(row.key);
    const { orgId, rest } = scopeOf(full);
    const at = Number(row.created_at ?? 0);
    const k = parseWindowKey(rest);
    if (k) {
      const v = obj(upgradeFormat(journalValue(row), full));
      const cells = v ? await rowCells(engine, orgId, v, at, look) : undefined;
      if (!cells) continue;
      let owner: Record<string, Cell>;
      // THE ROW's record, and its companion when it gives the owner (moved with it).
      const from = [full];
      if (k.scopeKind === 'org') {
        const [c] = await readLegacyRange(engine, 'run_journal', scopedKey(orgId, `xrun:owner-${k.toolName}-${k.digest}`), true);
        if (c) from.push(String(c.key));
        owner = c ? companionOwner(journalValue(c)) : { owner_kind: ['text', null], subject_id: ['text', null], owner_org_id: ['text', null] };
      } else {
        const by = k.scopeKind === 'request' ? k.scopeId : str(obj(v!.ranBy)?.runId);
        owner = { owner_kind: ['text', (by ? await look.ownerKindOf(orgId, by) : undefined) ?? 'unknown'], subject_id: ['text', null], owner_org_id: ['text', null] };
      }
      out.rows += await write(engine, [{ table: 'call_claims', key: keyCells(orgId, k, keys), values: { ...cells, ...owner } }], from);
      out.byState[v!.status as string] = (out.byState[v!.status as string] ?? 0) + 1;
      continue;
    }
    const o = OWNER.exec(rest);
    if (o) {
      const [rec] = await readLegacyRange(engine, 'run_journal', scopedKey(orgId, `xrun:args-${o[1]}-${o[2]}`), true);
      if (!rec) out.orphanOwners.push(full);
      continue;
    }
    const l = LATE.exec(rest);
    if (l) {
      const wk: WindowKey = { scopeKind: l[1] !== undefined ? 'request' : l[2] !== undefined ? 'thread' : 'org', scopeId: l[1] ?? l[2] ?? '', toolName: l[3]!, digest: l[4]! };
      const list = (obj(journalValue(row))?.late as unknown[] | undefined) ?? [];
      const rows: PlannedRow[] = list.map((x, n) => {
        const r = obj(x) ?? {};
        return {
          table: 'tool_call_late_reports', key: { org_id: ['text', orgId], report_id: ['text', str(r.id) ?? `u18-${sha(`${full}\u0000${n}`).slice(0, 32)}`] },
          values: {
            call_id: ['text', null], attempt: ['int', num(r.attempt)], outcome: ['text', 'succeeded'], result: r.output === undefined ? ['payload', null] : ['value', r.output],
            same_as_settled: ['bool', typeof r.sameAsSettled === 'boolean' ? r.sameAsSettled : null], reported_at: ['time', carriedTime(engine, num(r.at) ?? at)],
            run_id: ['text', null], claim_kind: ['text', 'idem'], scope_kind: ['text', wk.scopeKind], scope_id: ['text', wk.scopeId], claim_tool_name: ['text', wk.toolName],
            claim_key_hash: ['bytes', keys.claimDigest(wk.digest)], subject_id: ['text', null],
          },
        };
      });
      if (rows.length) { await write(engine, rows, [full]); out.lateReports += rows.length; }
      continue;
    }
    const t = rest.indexOf(':tool:args-');
    if (t > 0) {
      const a = parseArgsSuffix(rest.slice(t + ':tool:'.length));
      const v = obj(upgradeFormat(journalValue(row), full));
      if (a && v) legacyArgs.push({ orgId, runId: rest.slice(0, t), toolName: a.toolName, hash: a.hash, value: v, at });
    }
  }
  // W1's adoption: THE ROW in the run's request window, first wins (a window record already there stays).
  for (const x of legacyArgs) {
    const root = await look.rootOf(x.orgId, x.runId);
    if (root === undefined) continue;
    const k: WindowKey = { scopeKind: 'request', scopeId: root, toolName: x.toolName, digest: x.hash };
    const cells = await rowCells(engine, x.orgId, x.value, x.at, look);
    if (!cells) continue;
    const owner: Record<string, Cell> = { owner_kind: ['text', (await look.ownerKindOf(x.orgId, root)) ?? 'unknown'], subject_id: ['text', null], owner_org_id: ['text', null] };
    // The legacy args record is `<run>:tool:args-…`: `legacy-runs` placed it as its run's args row and recorded it.
    out.adopted += await write(engine, [{ table: 'call_claims', key: keyCells(x.orgId, k, keys), values: { ...cells, ...owner } }], []);
  }
  return out;
}
