// The records domain's statements on the SQL engines (Postgres, MySQL/MariaDB, SQLite), over the dialect layer: the
// replay read, and the FACT (the run's row `FOR SHARE`, then the step's row: a first-wins insert, or an upsert whose
// conflict replaces `payload` only: Postgres and SQLite `ON CONFLICT … DO UPDATE`, MySQL/MariaDB `ON DUPLICATE KEY
// UPDATE`). The `payload` is read through `jsonRead`.
import type { KeyRing } from '../keys.js';
import { firstWinsInsert, lockedRead } from '../sql-helpers.js';
import type { SqlEngine, SqlTx } from '../sql-dialect/dialect.js';
import { STORE_NOW } from '../time.js';
import { payloadOrAbsent, payloadText } from '../values.js';
import type { RecordKind, RecordsImpl } from './ops.js';

// A record's body is an opaque payload: the payload codec (PL132); `undefined` is encoded, so it comes back as it went in.
const parse = (v: unknown): unknown => payloadOrAbsent(v);

export function sqlRecords(engine: SqlEngine, _keys: KeyRing): RecordsImpl {
  const d = engine.dialect;
  const t = (s: string) => d.table(s);
  const newRow = (kind: RecordKind, payload: unknown) => ({
    kind, state: 'succeeded', claim_started_at: STORE_NOW, attempts: d.bindInt(0), payload: payloadText(payload), created_at: STORE_NOW, partial: false, estimate_charged: false,
  });
  const runShared = (q: SqlTx, orgId: string, runId: string) => lockedRead(q, { table: 'runs', key: { org_id: orgId, run_id: runId }, mode: 'shared', columns: ['1 AS found'] });
  return {
    async read(orgId, runId, stepKey) {
      const r = await engine.query(`SELECT ${d.jsonRead('payload')} FROM ${t('steps')} WHERE org_id = $1 AND owner_kind = 'run' AND owner_id = $2 AND step_key = $3`, [orgId, runId, stepKey]);
      return r.rows[0] ? { payload: parse(r.rows[0].payload) } : undefined;
    },
    async list(orgId, runId, kind) {
      const r = await engine.query(`SELECT step_key, ${d.jsonRead('payload')} FROM ${t('steps')} WHERE org_id = $1 AND owner_kind = 'run' AND owner_id = $2 AND ${d.id('kind')} = $3 ORDER BY step_key`, [orgId, runId, kind]);
      return r.rows.map((x) => ({ stepKey: d.readText(x.step_key)!, payload: parse(x.payload) }));
    },
    async runOwner(orgId, runId) {
      const r = await engine.query(`SELECT owner_kind, subject_id FROM ${t('runs')} WHERE org_id = $1 AND run_id = $2`, [orgId, runId]);
      const x = r.rows[0];
      return x ? { orgId, ownerKind: d.readText(x.owner_kind)!, subjectId: d.readText(x.subject_id) } : undefined;
    },
    insert: (orgId, runId, stepKey, kind, payload) => engine.transaction(async (q) => {
      if (!(await runShared(q, orgId, runId))) return 'no-run' as const;
      return firstWinsInsert(q, { table: 'steps', key: { org_id: orgId, owner_kind: 'run', owner_id: runId, step_key: stepKey }, values: newRow(kind, payload) });
    }, { label: 'records.insert' }),
    upsert: (orgId, runId, stepKey, kind, payload) => engine.transaction(async (q) => {
      if (!(await runShared(q, orgId, runId))) return 'no-run' as const;
      const key = { org_id: orgId, owner_kind: 'run', owner_id: runId, step_key: stepKey };
      if ((await firstWinsInsert(q, { table: 'steps', key, values: newRow(kind, payload) })) === 'existed') {
        // Last writer wins, as today's plain `put`: the existing row's `payload` only (the key is locked by the insert above).
        await q.query(`UPDATE ${t('steps')} SET payload = $1 WHERE org_id = $2 AND owner_kind = 'run' AND owner_id = $3 AND step_key = $4`, [payloadText(payload), orgId, runId, stepKey]);
      }
      return 'written' as const;
    }, { label: 'records.upsert' }),
    replaceUnless: (orgId, runId, stepKey, kind, payload, keeps) => engine.transaction(async (q) => {
      if (!(await runShared(q, orgId, runId))) return 'no-run' as const;
      const key = { org_id: orgId, owner_kind: 'run', owner_id: runId, step_key: stepKey };
      if ((await firstWinsInsert(q, { table: 'steps', key, values: newRow(kind, payload) })) === 'inserted') return 'written' as const;
      // The row existed: read it under its exclusive lock, then decide. The insert above noted the key's exclusive lock
      // on every dialect, but Postgres' and SQLite's `ON CONFLICT DO NOTHING` take none on an existing row: this read
      // takes it (a concurrent replacer waits here, then reads the payload the first one wrote).
      const r = await q.query(`SELECT ${d.jsonRead('payload')} FROM ${t('steps')} WHERE org_id = $1 AND owner_kind = 'run' AND owner_id = $2 AND step_key = $3${d.lockSuffix('exclusive')}`, [orgId, runId, stepKey]);
      const stored = r.rows[0] ? parse(r.rows[0].payload) : undefined;
      if (keeps(stored)) return { kept: stored };
      await q.query(`UPDATE ${t('steps')} SET payload = $1 WHERE org_id = $2 AND owner_kind = 'run' AND owner_id = $3 AND step_key = $4`, [payloadText(payload), orgId, runId, stepKey]);
      return 'written' as const;
    }, { label: 'records.replaceUnless' }),
  };
}
