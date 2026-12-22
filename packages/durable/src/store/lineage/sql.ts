// The lineage domain's statements on the SQL engines (Postgres, MySQL/MariaDB, SQLite), over the dialect layer, for
// the one path (paths.ts). A copied row is copied COLUMN TO COLUMN INSIDE THE STORE (`INSERT … SELECT … FROM <the
// source's row>`), so a stored time stays the stored value and a JSON value its stored text, never a client value.
// First wins: `ON CONFLICT DO NOTHING` on Postgres and SQLite; on MySQL/MariaDB THE FIRST-WINS INSERT ON MYSQL (the
// new key read `FOR UPDATE` first). A parameter in a SELECT list is cast to its column's type where Postgres would
// otherwise read it as text.
import type { KeyRing } from '../keys.js';
import { firstWinsInsert, lockedRead } from '../sql-helpers.js';
import type { Row, SqlDialect, SqlEngine, SqlTx } from '../sql-dialect/dialect.js';
import { STORE_NOW } from '../time.js';
import { moveRunCountIn, newRunValues, recordRunChangeIn } from '../admission/sql.js';
import { LIMIT_COLUMNS, deriveStatus } from '../admission/rules.js';
import type { RunKind } from '../../run-identity.js';
import type { StartedBy } from '../admission/types.js';
import { readOwnerMarksIn, tombstoneCheckIn } from '../owners/sql.js';
import { ROW_COLUMNS, revStart } from '../tool-calls/window-rules.js';
import type { CallState } from '../tool-calls/types.js';
import { COPIED_CALL_COLUMNS, COPIED_REQUEST_COLUMNS, COPIED_STEP_COLUMNS, addressIn } from './rules.js';
import type { LineageImpl } from './ops.js';
import type { LineageEngine, LineageTx, PlanCall, PlanStep, SourceRun } from './paths.js';
import { payloadOrAbsent, payloadText } from '../values.js';

const isMysql = (d: SqlDialect) => d.name === 'mysql' || d.name === 'mariadb';
const parse = (v: unknown): unknown => (v === null || v === undefined ? undefined : JSON.parse(Buffer.isBuffer(v) ? v.toString('utf8') : String(v)));
/** A whole-number parameter in a SELECT list. */
const intParam = (d: SqlDialect, p: string) => (d.name === 'postgres' ? `CAST(${p} AS bigint)` : p);
const hex = (b: Buffer | null) => (b ? b.toString('hex') : null);

export function sqlLineage(engine: SqlEngine, keys: KeyRing): LineageImpl {
  const d = engine.dialect;
  const t = (s: string) => d.table(s);
  const cols = (list: readonly string[]) => list.map((c) => d.id(c)).join(', ');

  /** An `INSERT … SELECT` of one row, first wins on `key` (its row count: 1 inserted, 0 existed or no source row). */
  async function insertSelect(q: SqlTx, table: string, key: Record<string, unknown>, into: string, select: string, params: unknown[]): Promise<boolean> {
    if (d.firstWins === 'on-conflict') {
      q.locks.note(table, Object.values(key), 'exclusive');
      return (await q.query(`INSERT INTO ${t(table)} (${into}) ${select} ON CONFLICT DO NOTHING`, params)).rowCount === 1;
    }
    if (await lockedRead(q, { table, key, mode: 'exclusive', columns: ['1 AS found'] })) return false;
    return (await q.query(`INSERT INTO ${t(table)} (${into}) ${select}`, params)).rowCount === 1;
  }

  return {
    engine(orgId): LineageEngine {
      const sourceIn = async (q: Pick<SqlTx, 'query'>, runId: string): Promise<SourceRun | undefined> => {
        const r = await q.query(
          `SELECT r.owner_kind, r.subject_id, r.compensated_at, r.${d.id('kind')}, r.started_by, r.parent_run_id, r.request_root_id, r.family_root_id, r.thread_id, r.entity_name, `
          + `r.rolled_over_to, r.owner_recorded, x.run_id AS has_details FROM ${t('runs')} r LEFT JOIN ${t('run_details')} x ON x.org_id = r.org_id AND x.run_id = r.run_id WHERE r.org_id = $1 AND r.run_id = $2`,
          [orgId, runId],
        );
        const x = r.rows[0];
        if (!x) return undefined;
        const txt = (k: string) => d.readText(x[k]);
        return {
          ownerKind: txt('owner_kind')!, subjectId: txt('subject_id'), compensated: x.compensated_at !== null && x.compensated_at !== undefined, kind: txt('kind') as RunKind | null,
          startedBy: txt('started_by') as StartedBy, parentRunId: txt('parent_run_id'), requestRootId: txt('request_root_id')!, familyRootId: txt('family_root_id')!,
          threadId: txt('thread_id'), entityName: txt('entity_name'), rolledOverTo: txt('rolled_over_to'), ownerRecorded: d.readBool(x.owner_recorded)!,
          hasDetails: x.has_details !== null && x.has_details !== undefined,
        };
      };
      const inputOf = async (q: Pick<SqlTx, 'query'>, runId: string): Promise<unknown> => {
        const r = await q.query(`SELECT ${d.jsonRead('input')} FROM ${t('run_details')} WHERE org_id = $1 AND run_id = $2`, [orgId, runId]);
        return payloadOrAbsent(r.rows[0]?.input); // the frozen input: an opaque payload (PL132)
      };

      const txOf = (q: SqlTx): LineageTx => ({
        marks: (subjectId) => readOwnerMarksIn(q, orgId, subjectId),
        tombstone: (runId, adopted) => tombstoneCheckIn(q, keys, orgId, runId, adopted),
        async present(runId) {
          const r = await q.query(`SELECT CASE WHEN x.input IS NULL THEN 0 ELSE 1 END AS has_input FROM ${t('runs')} r LEFT JOIN ${t('run_details')} x ON x.org_id = r.org_id AND x.run_id = r.run_id WHERE r.org_id = $1 AND r.run_id = $2`, [orgId, runId]);
          return r.rows[0] ? { hasInput: Number(r.rows[0].has_input) === 1 } : undefined;
        },
        insertBirth: (runId, b) => firstWinsInsert(q, { table: 'runs', key: { org_id: orgId, run_id: runId }, values: {
          ...newRunValues(q, {
            kind: b.kind, startedBy: b.startedBy, entityName: b.entityName, parentRunId: b.parentRunId, parentCallId: null, requestRootId: b.requestRootId,
            familyRootId: b.familyRootId, caller: b.owner, threadId: b.threadId, outcome: null, admitted: b.admitted === true, epoch: b.admitted === true ? 1 : 0,
          }),
          forked_from_run_id: b.forkedFrom ?? null, rolled_from_run_id: b.rolledFrom ?? null, owner_recorded: b.ownerRecorded,
        } }),
        async insertBirthDetails(runId, inputHash) {
          await firstWinsInsert(q, { table: 'run_details', key: { org_id: orgId, run_id: runId }, values: { input_hash: d.bindBytes(inputHash), input_hash_form: 'json', created_at: STORE_NOW } });
        },
        async owner(runId) {
          const r = await q.query(`SELECT owner_kind, subject_id FROM ${t('runs')} WHERE org_id = $1 AND run_id = $2`, [orgId, runId]);
          return { ownerKind: d.readText(r.rows[0]!.owner_kind)!, subjectId: d.readText(r.rows[0]!.subject_id) };
        },
        countBirth: (runId, admitted) => moveRunCountIn(q, orgId, runId, undefined, deriveStatus(null, 0, admitted === true)),
        async admitBirth(runId, kind) {
          q.locks.note('runs', [orgId, runId], 'exclusive');
          const u = await q.query(
            `UPDATE ${t('runs')} SET admitted_at = ${d.storeNow}, ended_at = NULL, attempt_epoch = attempt_epoch + 1, kind = COALESCE(kind, $3), last_activity_at = ${d.storeNow} `
            + `WHERE org_id = $1 AND run_id = $2 AND admitted_at IS NULL AND outcome IS NULL`,
            [orgId, runId, kind],
          );
          if (u.rowCount !== 1) return false;
          const r = await q.query(`SELECT suspended_count FROM ${t('runs')} WHERE org_id = $1 AND run_id = $2`, [orgId, runId]);
          const n = d.readInt(r.rows[0]!.suspended_count)!;
          await moveRunCountIn(q, orgId, runId, deriveStatus(null, n, false), deriveStatus(null, n, true));
          return true;
        },
        feed: (runId) => recordRunChangeIn(q, orgId, runId),
        async lockRun(runId) {
          const r = await lockedRead(q, { table: 'runs', key: { org_id: orgId, run_id: runId }, mode: 'exclusive', columns: ['next_ord', 'request_root_id', 'loop_last_tool', 'loop_last_args_hash', 'loop_repeats', 'loop_reflected'] });
          if (!r) return undefined;
          return {
            nextOrd: d.readInt(r.next_ord)!, requestRootId: d.readText(r.request_root_id)!,
            chain: { lastTool: d.readText(r.loop_last_tool), lastArgsHash: hex(d.readBytes(r.loop_last_args_hash)), repeats: d.readInt(r.loop_repeats)!, reflected: d.readBool(r.loop_reflected)! },
          };
        },
        copyStep(sourceRunId, stepKey, forkId, ord) {
          const into = `org_id, owner_id, created_at, ord, estimate_charged, ${cols(COPIED_STEP_COLUMNS)}`;
          const select = `SELECT org_id, $1, ${d.storeNow}, ${intParam(d, '$2')}, ${d.boolParam('$3')}, ${cols(COPIED_STEP_COLUMNS)} FROM ${t('steps')} `
            + `WHERE org_id = $4 AND owner_kind = 'run' AND owner_id = $5 AND step_key = $6`;
          return insertSelect(q, 'steps', { org_id: orgId, owner_kind: 'run', owner_id: forkId, step_key: stepKey }, into, select, [forkId, d.bindInt(ord), d.bindBool(true), orgId, sourceRunId, stepKey]);
        },
        copyCall(call, sourceRunId, forkId, forkCall, root, ord) {
          const into = `org_id, call_id, run_id, request_root_id, call_address, ord, seat_state, source_scope_id, ${cols(COPIED_CALL_COLUMNS)}`;
          const select = `SELECT org_id, $1, $2, $3, $4, ${intParam(d, '$5')}, 'none', CASE WHEN source_scope_kind = 'request' THEN $2 ELSE source_scope_id END, ${cols(COPIED_CALL_COLUMNS)} `
            + `FROM ${t('tool_calls')} WHERE org_id = $6 AND call_id = $7`;
          return insertSelect(q, 'tool_calls', { org_id: orgId, call_id: forkCall }, into, select,
            [forkCall, forkId, root, addressIn(sourceRunId, forkId, call.callAddress), d.bindInt(ord), orgId, call.callId]);
        },
        async copyRow(source, forkId) {
          const h = d.bindBytes(Buffer.from(source.keyHash, 'hex'));
          const from = [orgId, source.scopeId, source.toolName, h];
          const srcKey = { org_id: orgId, kind: 'idem', scope_kind: 'request', scope_id: source.scopeId, tool_name: source.toolName, key_hash: h };
          if (!(await lockedRead(q, { table: 'call_claims', key: srcKey, mode: 'shared', columns: ['rev'] }))) return false;
          const key = { org_id: orgId, kind: 'idem', scope_kind: 'request', scope_id: forkId, tool_name: source.toolName, key_hash: h };
          q.locks.note('call_claims', Object.values(key), 'exclusive');
          const row = cols(ROW_COLUMNS);
          const into = `org_id, ${d.id('kind')}, scope_kind, scope_id, tool_name, key_hash, rev, ${row}`;
          const select = `SELECT org_id, ${d.id('kind')}, scope_kind, $5 AS scope_id, tool_name, key_hash, ${intParam(d, '$6')} AS rev, ${row} FROM ${t('call_claims')} `
            + `WHERE org_id = $1 AND ${d.id('kind')} = 'idem' AND scope_kind = 'request' AND scope_id = $2 AND tool_name = $3 AND key_hash = $4`;
          // Today a plain `put` (`time-travel.ts:362`): the copy replaces a ROW the fork already has, every column, `rev + 1`.
          // SQLite reads `ON CONFLICT` after a SELECT with a WHERE clause as the upsert's (its parser needs the WHERE); MySQL
          // reads the source row through a derived table, so the update's columns name the inserted table only.
          const sql = isMysql(d)
            ? `INSERT INTO ${t('call_claims')} (${into}) SELECT * FROM (${select}) AS src ON DUPLICATE KEY UPDATE ${ROW_COLUMNS.map((c) => `${d.id(c)} = VALUES(${d.id(c)})`).join(', ')}, rev = ${t('call_claims')}.rev + 1`
            : `INSERT INTO ${t('call_claims')} (${into}) ${select} ON CONFLICT (org_id, ${d.id('kind')}, scope_kind, scope_id, tool_name, key_hash) DO UPDATE SET ${ROW_COLUMNS.map((c) => `${d.id(c)} = excluded.${d.id(c)}`).join(', ')}, rev = ${t('call_claims')}.rev + 1`;
          await q.query(sql, [...from, forkId, d.bindInt(revStart())]);
          return true;
        },
        async seed(forkId, s) {
          const set = [`next_ord = $1`, `last_activity_at = ${d.storeNow}`];
          const params: unknown[] = [d.bindInt(s.ord)];
          const p = (v: unknown) => { params.push(v); return `$${params.length}`; };
          if (s.model) {
            set.push('model_steps = model_steps + 1', `input_tokens = input_tokens + ${p(d.bindInt(s.model.inputTokens))}`, `output_tokens = output_tokens + ${p(d.bindInt(s.model.outputTokens))}`,
              `total_tokens = total_tokens + ${p(d.bindInt(s.model.totalTokens))}`, `cost_usd = cost_usd + ${d.moneyBind(p(d.bindMoney(s.model.cost)))}`);
          }
          if (s.call) {
            set.push('tool_calls = tool_calls + 1');
            if (s.call.succeeded) set.push('succeeded_tool_calls = succeeded_tool_calls + 1');
            const c = s.call.chain;
            if (c) {
              set.push(`loop_last_tool = ${p(c.lastTool)}`, `loop_last_args_hash = ${p(c.lastArgsHash === null ? null : d.bindBytes(Buffer.from(c.lastArgsHash, 'hex')))}`,
                `loop_repeats = ${p(d.bindInt(c.repeats))}`, `loop_reflected = ${d.boolParam(p(d.bindBool(c.reflected)))}`);
            }
          }
          await q.query(`UPDATE ${t('runs')} SET ${set.join(', ')} WHERE org_id = ${p(orgId)} AND run_id = ${p(forkId)}`, params);
        },
        async copyRequest(sourceRunId, forkId, src) {
          const into = `org_id, run_id, created_at, memory_layout, ${cols(COPIED_REQUEST_COLUMNS)}`;
          const select = `SELECT org_id, $1, ${d.storeNow}, CASE WHEN input IS NULL THEN NULL ELSE memory_layout END, ${cols(COPIED_REQUEST_COLUMNS)} FROM ${t('run_details')} WHERE org_id = $2 AND run_id = $3`;
          if (!(await insertSelect(q, 'run_details', { org_id: orgId, run_id: forkId }, into, select, [forkId, orgId, sourceRunId]))) return false;
          // AN UNRESUMED FORK IN A LIST (PL98e): the source's thread, agent and kind, as today's copied `:input` gives them.
          if ((await q.query(`SELECT 1 AS found FROM ${t('run_details')} WHERE org_id = $1 AND run_id = $2 AND ${d.id('input')} IS NOT NULL`, [orgId, forkId])).rows.length > 0) {
            await q.query(`UPDATE ${t('runs')} SET thread_id = COALESCE(thread_id, $1), entity_name = COALESCE(entity_name, $2), ${d.id('kind')} = COALESCE(${d.id('kind')}, $3), last_activity_at = ${d.storeNow} WHERE org_id = $4 AND run_id = $5`,
              [src.threadId, src.entityName, src.kind, orgId, forkId]);
          }
          return true;
        },
        async insertPeriodRequest(runId, sourceRunId, input, hash) {
          const limits = LIMIT_COLUMNS.map(([c]) => c);
          const r = await q.query(`SELECT work_key, work_key_hash, work_scope, work_scope_kind, actor, origin, ${limits.map((c) => (c === 'side_effect_duplicates' ? d.jsonRead(c) : d.id(c))).join(', ')} FROM ${t('run_details')} WHERE org_id = $1 AND run_id = $2`, [orgId, sourceRunId]);
          const x: Row = r.rows[0] ?? {};
          const v = (c: string) => (x[c] === undefined ? null : x[c]);
          const values: Record<string, unknown> = {
            input: payloadText(input), input_hash: d.bindBytes(typeof hash.hash === 'string' ? Buffer.from(hash.hash, 'hex') : hash.hash), input_hash_form: hash.form,
            work_key: v('work_key'), work_key_hash: v('work_key_hash'), work_scope: v('work_scope'), work_scope_kind: v('work_scope_kind'), actor: v('actor'), origin: v('origin'),
            starter: null, input_at: STORE_NOW, created_at: STORE_NOW,
          };
          for (const [c, , kind] of LIMIT_COLUMNS) {
            const raw = v(c);
            values[c] = raw === null ? null : kind === 'money' ? d.bindMoney(d.readMoney(raw)!) : kind === 'int' ? d.bindInt(d.readInt(raw)!) : kind === 'bool' ? d.readBool(raw) : d.readText(raw);
          }
          await firstWinsInsert(q, { table: 'run_details', key: { org_id: orgId, run_id: runId }, values });
        },
        async mark(sourceRunId, born) {
          return (await q.query(`UPDATE ${t('runs')} SET rolled_over_to = $1, last_activity_at = ${d.storeNow} WHERE org_id = $2 AND run_id = $3 AND rolled_over_to IS NULL`, [born, orgId, sourceRunId])).rowCount;
        },
        async markerOf(sourceRunId) {
          const r = await q.query(`SELECT rolled_over_to FROM ${t('runs')} WHERE org_id = $1 AND run_id = $2`, [orgId, sourceRunId]);
          return r.rows[0] ? d.readText(r.rows[0].rolled_over_to) : undefined;
        },
      });

      return {
        source: (runId) => sourceIn(engine, runId),
        async exists(runId) {
          return (await engine.query(`SELECT 1 AS found FROM ${t('runs')} WHERE org_id = $1 AND run_id = $2`, [orgId, runId])).rows.length > 0;
        },
        async plan(sourceRunId) {
          const s = await engine.query(`SELECT step_key, ${d.jsonRead('payload')}, ord FROM ${t('steps')} WHERE org_id = $1 AND owner_kind = 'run' AND owner_id = $2 AND ${d.id('kind')} = 'model' AND ord IS NOT NULL AND payload IS NOT NULL`, [orgId, sourceRunId]);
          const c = await engine.query(
            `SELECT call_id, tool_call_id, tool_name, call_address, dedupe, args_hash, ord, state, delegation, side_effect, source_scope_kind, source_scope_id, source_tool_name, source_key_hash `
            + `FROM ${t('tool_calls')} WHERE org_id = $1 AND run_id = $2 AND ord IS NOT NULL`, [orgId, sourceRunId]);
          const steps: PlanStep[] = s.rows.map((x) => ({ stepKey: d.readText(x.step_key)!, ord: d.readInt(x.ord)!, payload: payloadOrAbsent(x.payload) }));
          const calls: PlanCall[] = c.rows.map((x) => {
            const sk = d.readText(x.source_scope_kind);
            return {
              callId: d.readText(x.call_id)!, toolCallId: d.readText(x.tool_call_id)!, toolName: d.readText(x.tool_name)!, callAddress: d.readText(x.call_address)!,
              dedupe: d.readText(x.dedupe) as 'call' | 'args', argsHash: hex(d.readBytes(x.args_hash)), ord: d.readInt(x.ord)!, state: d.readText(x.state) as CallState,
              delegation: d.readBool(x.delegation)!, sideEffect: d.readBool(x.side_effect)!,
              source: sk === null ? null : { scopeKind: sk, scopeId: d.readText(x.source_scope_id)!, toolName: d.readText(x.source_tool_name)!, keyHash: hex(d.readBytes(x.source_key_hash)) ?? '' },
            };
          });
          return { steps, calls };
        },
        input: (runId) => inputOf(engine, runId),
        tx: (label, fn) => engine.transaction((q) => fn(txOf(q)), { label }),
      };
    },
  };
}
