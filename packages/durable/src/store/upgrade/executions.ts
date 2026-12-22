// THE EXECUTOR'S RECORDS (plan A15c; design §4.1 the executor's record, `exec_at`, `exec_last_holder`; §4.4 UPGRADE OF A
// WINDOW'S RECORDS, the row "a run PARKED on a window key"; D:6178), the step `legacy-executions`, after `legacy-runs`
// (the record lands on its run's row) and `legacy-windows`. Today's records live in the platform journal under
// `__exec__:<scope>/<run>#` (`exec-record.ts`), read by that key's range; each one, in ONE transaction:
//   - onto its run's `runs` row, ONLY while that row carries no executor state (`exec_status IS NULL`: a replay after a
//     kill writes nothing twice): `exec_status` = `status` (`running`, `parked`, `released`); `exec_at` = `at`;
//     `events_from_seq` = `from`; a `running` record's `owner`, `hold` → `holder_process_id`, `holder_hold_id` (no
//     process of 0.18 is alive at the upgrade, so the next sweep takes it over, as today a record of a dead process);
//     a `parked` or `released` record's `owner` → `exec_last_holder` (holder columns NULL), `reason` → `parked_reason`;
//   - THE PARK (`awaits = {key, toolCallId?, asks, nextAt, person?, woken?}`, `detached.ts:983-990, 1040-1046`):
//     `awaits_call_id` = `toolCallId`, `awaits_asks`, `awaits_next_at`, `awaits_person`, `awaits_woken` as stored;
//     A PARK ROW when `awaits.key` is a window key and the run has no row of that call: C's `tool_calls` row
//     (`running` with no holder, `ord` NULL, `window_pointed = false`, `source_*` = the parsed key, `started_at` the
//     upgrade's clock); an existing row of C keeps its own `source_*`; a key of the run's own (`<run>:tool:<C>`)
//     writes no row (cell PK reads the call's own row).
//   - a record whose run was not moved (or whose key cannot be read) is not carried and is listed.
//   - a carried record's key is recorded as moved in its transaction (moved-keys.ts); an unplaced one stays.
// `meta` (an agent's name) is not kept: the run's `entity_name` names it.
import type { Engine } from '../port.js';
import type { KeyRing } from '../keys.js';
import { lockedRead, mongoValue, render } from '../sql-helpers.js';
import { STORE_NOW } from '../time.js';
import { parseWindowKey } from '../tool-calls/window-rules.js';
import { insertRowsMongo, insertRowsSql, mongoCells, sqlCells, upgradedCallId, type Cell, type PlannedRow } from './calls.js';
import { carriedTime, scopeOf } from './carry.js';
import { journalValue, readLegacyRange } from './legacy.js';
import { recordMovedMongo, recordMovedSql } from './moved-keys.js';
import { recordRunChangeIn } from '../admission/sql.js';
import { recordRunChangeInMongo } from '../admission/mongo.js';

export interface ExecutionsReport {
  readonly carried: number;
  /** Records carried before (a replay): the run already holds executor state. */
  readonly existed: number;
  readonly parkRows: number;
  /** Records whose run is not in the new store (or whose key is not an execution record's), by key. */
  readonly unplaced: readonly string[];
}

const PREFIX = '__exec__:';
const KEY = /^__exec__:([^/]*)\/([^#]*)#$/;
const STATUSES = new Set(['running', 'parked', 'released']);
const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const obj = (v: unknown): Record<string, unknown> | undefined => (v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined);
const decode = (s: string): string | undefined => { try { return decodeURIComponent(s); } catch { return undefined; } };

/** The step `legacy-executions` (see the file's head). */
export async function moveLegacyExecutions(engine: Engine, keys: KeyRing): Promise<ExecutionsReport> {
  const out = { carried: 0, existed: 0, parkRows: 0, unplaced: [] as string[] };
  const t = (ms: number | null): Cell => ['time', ms === null ? null : carriedTime(engine, ms)];
  for (const row of await readLegacyRange(engine, 'run_journal', PREFIX)) {
    const full = String(row.key);
    const m = KEY.exec(full);
    const orgId = m ? decode(m[1]!) : undefined, runId = m ? decode(m[2]!) : undefined;
    const v = obj(journalValue(row));
    const status = str(v?.status);
    if (orgId === undefined || runId === undefined || !v || !status || !STATUSES.has(status)) { out.unplaced.push(full); continue; }
    const aw = obj(v.awaits);
    const running = status === 'running';
    const cols: Record<string, Cell> = {
      exec_status: ['text', status], exec_at: t(num(v.at)), events_from_seq: ['int', num(v.from)],
      holder_process_id: ['text', running ? str(v.owner) : null], holder_hold_id: ['text', running ? str(v.hold) : null],
      exec_last_holder: ['text', running ? null : str(v.owner)], parked_reason: ['text', status === 'parked' ? str(v.reason) : null],
      awaits_call_id: ['text', aw ? str(aw.toolCallId) : null], awaits_asks: ['int', aw ? num(aw.asks) : null], awaits_next_at: t(aw ? num(aw.nextAt) : null),
      awaits_person: ['bool', aw?.person === true], awaits_woken: ['bool', aw?.woken === true],
    };
    // A PARK ROW: the awaited key is a window key and the call has no row in its run.
    const awaitedKey = aw ? str(aw.key) : null;
    const wk = awaitedKey ? parseWindowKey(scopeOf(awaitedKey).rest) : undefined;
    const c = aw ? str(aw.toolCallId) : null;
    const park: PlannedRow | undefined = wk && c ? {
      table: 'tool_calls', key: { org_id: ['text', orgId], call_id: ['text', upgradedCallId(orgId, runId, c)] },
      values: {
        run_id: ['text', runId], call_address: ['text', `${runId}:tool:${c}`], tool_call_id: ['text', c], tool_name: ['text', wk.toolName], args_hash: ['bytes', Buffer.from(wk.digest, 'hex')],
        dedupe: ['text', 'call'], state: ['text', 'running'], claim_epoch: ['int', 0], side_effect: ['bool', false], delegation: ['bool', false], seat_state: ['text', 'none'],
        started_at: ['time', STORE_NOW], window_pointed: ['bool', false], ord: ['int', null],
        source_claim_kind: ['text', 'idem'], source_scope_kind: ['text', wk.scopeKind], source_scope_id: ['text', wk.scopeId], source_tool_name: ['text', wk.toolName],
        source_key_hash: ['bytes', keys.claimDigest(wk.digest)], source_subject_id: ['text', null],
      },
    } : undefined;
    const r = engine.family === 'mongo'
      ? await engine.transaction(async (tx) => {
        const run = await tx.coll('runs').findOne({ org_id: orgId, run_id: runId }, { session: tx.session });
        if (!run) return 'absent' as const;
        if (run.exec_status !== null && run.exec_status !== undefined) return 'existed' as const;
        tx.locks.note('runs', [orgId, runId], 'exclusive');
        const set = Object.fromEntries(Object.entries(mongoCells(engine, cols)).map(([k, x]) => [k, mongoValue(x)]));
        await tx.coll('runs').updateOne({ org_id: orgId, run_id: runId, exec_status: null }, [{ $set: set }], { session: tx.session });
        let parked = 0;
        if (park && !(await tx.coll('tool_calls').findOne({ org_id: orgId, run_id: runId, tool_call_id: c }, { session: tx.session }))) {
          parked = await insertRowsMongo(tx, engine, [{ ...park, values: { ...park.values, request_root_id: ['text', run.request_root_id], subject_id: ['text', run.subject_id ?? null] } }]);
        }
        await recordMovedMongo(tx, [full]);
        // The executor's record is a shown change (a take over's): the feed last (P5-12).
        await recordRunChangeInMongo(tx, orgId, runId);
        return parked;
      }, { label: 'upgrade.executions' })
      : await engine.transaction(async (tx) => {
        const d = tx.dialect;
        const run = await lockedRead(tx, { table: 'runs', key: { org_id: orgId, run_id: runId }, mode: 'exclusive', columns: ['request_root_id', 'subject_id', 'exec_status'] });
        if (!run) return 'absent' as const;
        if (d.readText(run.exec_status) !== null) return 'existed' as const;
        const params: unknown[] = [];
        const sets = Object.entries(sqlCells(tx, cols)).map(([col, val]) => {
          if (typeof val === 'boolean') { params.push(d.bindBool(val)); return `${d.id(col)} = ${d.boolParam(`$${params.length}`)}`; }
          return `${d.id(col)} = ${render(tx, val, params)}`;
        });
        params.push(orgId, runId);
        await tx.query(`UPDATE ${d.table('runs')} SET ${sets.join(', ')} WHERE org_id = $${params.length - 1} AND run_id = $${params.length} AND exec_status IS NULL`, params);
        let parked = 0;
        if (park && (await tx.query(`SELECT 1 AS x FROM ${d.table('tool_calls')} WHERE org_id = $1 AND run_id = $2 AND tool_call_id = $3`, [orgId, runId, c])).rows.length === 0) {
          parked = await insertRowsSql(tx, [{ ...park, values: { ...park.values, request_root_id: ['text', d.readText(run.request_root_id)], subject_id: ['text', d.readText(run.subject_id)] } }]);
        }
        await recordMovedSql(tx, [full]);
        // The executor's record is a shown change (a take over's): the feed last (P5-12).
        await recordRunChangeIn(tx, orgId, runId);
        return parked;
      }, { label: 'upgrade.executions' });
    if (r === 'absent') out.unplaced.push(full);
    else if (r === 'existed') out.existed++;
    else { out.carried++; out.parkRows += r; }
  }
  return out;
}
