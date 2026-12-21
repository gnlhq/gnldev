// The records domain's statements on MongoDB (plan A5c): the replay read, and the FACT as one multi-document
// transaction (the run's document read SHARED, which writes nothing; then the step's document: a first-wins insert,
// or an upsert whose existing document gets its `payload` only). Every filter ANDs each condition as its own clause.
import type { KeyRing } from '../keys.js';
import { literal, mongoLong, type MongoEngine, type MongoTx } from '../mongo-engine.js';
import { mongoFirstWins, mongoLockedRead } from '../sql-helpers.js';
import { STORE_NOW } from '../time.js';
import { payloadOrAbsent, payloadText } from '../values.js';
import type { RecordKind, RecordsImpl } from './ops.js';

type Doc = Record<string, any>;

export function mongoRecords(engine: MongoEngine, _keys: KeyRing): RecordsImpl {
  const c = (s: string) => engine.coll(s);
  // A record's body is the payload codec's text (PL132), as today's `mongo-storage.ts` keeps a value (`v: serialize(value)`).
  const newRow = (kind: RecordKind, payload: unknown) => ({
    kind, state: 'succeeded', claim_started_at: STORE_NOW, attempts: mongoLong('attempts', 0), payload: payloadText(payload), created_at: STORE_NOW, partial: false, estimate_charged: false,
  });
  const runShared = (q: MongoTx, orgId: string, runId: string) => mongoLockedRead(q, { table: 'runs', key: { org_id: orgId, run_id: runId }, mode: 'shared' });
  return {
    async read(orgId, runId, stepKey) {
      const x: Doc | null = await c('steps').findOne({ org_id: orgId, owner_kind: 'run', owner_id: runId, step_key: stepKey });
      return x ? { payload: payloadOrAbsent(x.payload) } : undefined;
    },
    async list(orgId, runId, kind) {
      const rows: Doc[] = await c('steps').find({ org_id: orgId, owner_kind: 'run', owner_id: runId, kind }).sort({ step_key: 1 }).toArray();
      return rows.map((x) => ({ stepKey: x.step_key, payload: payloadOrAbsent(x.payload) }));
    },
    async runOwner(orgId, runId) {
      const x: Doc | null = await c('runs').findOne({ org_id: orgId, run_id: runId });
      return x ? { orgId, ownerKind: x.owner_kind, subjectId: typeof x.subject_id === 'string' ? x.subject_id : null } : undefined;
    },
    insert: (orgId, runId, stepKey, kind, payload) => engine.transaction(async (q) => {
      if (!(await runShared(q, orgId, runId))) return 'no-run' as const;
      return mongoFirstWins(q, { table: 'steps', key: { org_id: orgId, owner_kind: 'run', owner_id: runId, step_key: stepKey }, values: newRow(kind, payload) });
    }, { label: 'records.insert' }),
    upsert: (orgId, runId, stepKey, kind, payload) => engine.transaction(async (q) => {
      if (!(await runShared(q, orgId, runId))) return 'no-run' as const;
      const key = { org_id: orgId, owner_kind: 'run', owner_id: runId, step_key: stepKey };
      if ((await mongoFirstWins(q, { table: 'steps', key, values: newRow(kind, payload) })) === 'existed') {
        await q.coll('steps').updateOne(key, [{ $set: { payload: payloadText(payload) } }], { session: q.session });
      }
      return 'written' as const;
    }, { label: 'records.upsert' }),
    replaceUnless: (orgId, runId, stepKey, kind, payload, keeps) => engine.transaction(async (q) => {
      if (!(await runShared(q, orgId, runId))) return 'no-run' as const;
      const key = { org_id: orgId, owner_kind: 'run', owner_id: runId, step_key: stepKey };
      // `mongoFirstWins` fences an existing document (MONGODB'S FOR UPDATE) before it answers 'existed'.
      if ((await mongoFirstWins(q, { table: 'steps', key, values: newRow(kind, payload) })) === 'inserted') return 'written' as const;
      const x: Doc | null = await q.coll('steps').findOne(key, { session: q.session });
      const stored = x ? payloadOrAbsent(x.payload) : undefined;
      if (keeps(stored)) return { kept: stored };
      await q.coll('steps').updateOne(key, [{ $set: { payload: payloadText(payload) } }], { session: q.session });
      return 'written' as const;
    }, { label: 'records.replaceUnless' }),
  };
}
