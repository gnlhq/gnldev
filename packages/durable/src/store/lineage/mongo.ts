// The lineage domain's statements on MongoDB (plan A5c), for the one path (paths.ts). A copied row is the source
// document's values AS READ (BSON `Date`, `Long`, `Decimal128`, `Binary` included), written through one update
// pipeline of literals, never a client value; a read SQL takes `FOR UPDATE` writes the document's `fence`, a shared
// read writes nothing, except THE ROW's source read of W28, which T-FORK says is its fence write on MongoDB (noted
// shared in the lock record, as the SQL form takes it). Every filter ANDs each of its conditions as its own clause.
import type { KeyRing } from '../keys.js';
import { literal, mongoBytes, mongoLong, mongoMoney, readMongoBytes, readMongoWhole, type MongoEngine, type MongoTx } from '../mongo-engine.js';
import { mongoFenceUpdate, mongoFirstWins, mongoLockedRead } from '../sql-helpers.js';
import { STORE_NOW } from '../time.js';
import { moveRunCountInMongo, newRunDoc, recordRunChangeInMongo } from '../admission/mongo.js';
import { LIMIT_COLUMNS, deriveStatus, mongoStatusExpr } from '../admission/rules.js';
import { readOwnerMarksInMongo, tombstoneCheckInMongo } from '../owners/mongo.js';
import { ROW_COLUMNS, ROW_KINDS, revStart } from '../tool-calls/window-rules.js';
import { COPIED_CALL_COLUMNS, COPIED_REQUEST_COLUMNS, COPIED_STEP_COLUMNS, addressIn } from './rules.js';
import type { LineageImpl } from './ops.js';
import type { LineageEngine, LineageTx, PlanCall, PlanStep, SourceRun } from './paths.js';
import { payloadOrAbsent, payloadText } from '../values.js';

type Doc = Record<string, any>;
const lng = (n: number | bigint) => mongoLong('value', n);
const ses = (tx: MongoTx) => ({ session: tx.session });
const hex = (v: unknown) => readMongoBytes(v)?.toString('hex') ?? null;
/**
 * A copied document's columns AS READ. The driver reads a whole number (`Long`, `Int32`) back as a plain JS number, which
 * the validators refuse for a whole-number field (a double), so each whole-number column named in `whole` goes back as a Long.
 */
const pick = (x: Doc, list: readonly string[], whole: ReadonlySet<string> = NO_WHOLE): Doc =>
  Object.fromEntries(list.map((c) => [c, whole.has(c) && typeof x[c] === 'number' ? lng(x[c]) : x[c] ?? null]));
const NO_WHOLE: ReadonlySet<string> = new Set();
const WHOLE_STEP_COLUMNS: ReadonlySet<string> = new Set(['attempts', 'seq']);
const WHOLE_CALL_COLUMNS: ReadonlySet<string> = new Set(['claim_epoch', 'attempt', 'claim_ttl_ms', 'declared_not_done_attempts']);
const WHOLE_REQUEST_COLUMNS: ReadonlySet<string> = new Set(LIMIT_COLUMNS.filter(([, , kind]) => kind === 'int').map(([column]) => column));

export function mongoLineage(engine: MongoEngine, keys: KeyRing): LineageImpl {
  const c = (s: string) => engine.coll(s);
  return {
    engine(orgId): LineageEngine {
      const read = (tx: MongoTx | undefined, table: string, key: Doc): Promise<Doc | null> => (tx ? tx.coll(table) : c(table)).findOne(key, tx ? ses(tx) : {});
      const inputOf = async (tx: MongoTx | undefined, runId: string) => (await read(tx, 'run_details', { org_id: orgId, run_id: runId }))?.input ?? undefined; // the stored text; decoded by `input` below

      const txOf = (q: MongoTx): LineageTx => ({
        marks: (subjectId) => readOwnerMarksInMongo(q, orgId, subjectId),
        tombstone: (runId, adopted) => tombstoneCheckInMongo(q, keys, orgId, runId, adopted),
        async present(runId) {
          if (!(await read(q, 'runs', { org_id: orgId, run_id: runId }))) return undefined;
          const x = await read(q, 'run_details', { org_id: orgId, run_id: runId });
          return { hasInput: x?.input !== null && x?.input !== undefined };
        },
        insertBirth: (runId, b) => mongoFirstWins(q, { table: 'runs', key: { org_id: orgId, run_id: runId }, values: {
          ...newRunDoc({
            kind: b.kind, startedBy: b.startedBy, entityName: b.entityName, parentRunId: b.parentRunId, parentCallId: null, requestRootId: b.requestRootId,
            familyRootId: b.familyRootId, caller: b.owner, threadId: b.threadId, outcome: null, admitted: b.admitted === true, epoch: b.admitted === true ? 1 : 0,
          }),
          forked_from_run_id: b.forkedFrom ?? null, rolled_from_run_id: b.rolledFrom ?? null, owner_recorded: b.ownerRecorded,
        } }),
        async insertBirthDetails(runId, inputHash) {
          await mongoFirstWins(q, { table: 'run_details', key: { org_id: orgId, run_id: runId }, values: { input_hash: mongoBytes(inputHash), input_hash_form: 'json', created_at: STORE_NOW } });
        },
        async owner(runId) {
          const r = (await read(q, 'runs', { org_id: orgId, run_id: runId }))!;
          return { ownerKind: r.owner_kind, subjectId: r.subject_id ?? null };
        },
        countBirth: (runId, admitted) => moveRunCountInMongo(q, orgId, runId, undefined, deriveStatus(null, 0, admitted === true)),
        async admitBirth(runId, kind) {
          const r = (await mongoLockedRead(q, { table: 'runs', key: { org_id: orgId, run_id: runId }, mode: 'exclusive' })) as Doc | null;
          if (!r || (r.admitted_at !== null && r.admitted_at !== undefined) || (r.outcome !== null && r.outcome !== undefined)) return false;
          await q.coll('runs').updateOne({ org_id: orgId, run_id: runId }, [
            { $set: { admitted_at: '$$NOW', ended_at: null, attempt_epoch: { $add: ['$attempt_epoch', mongoLong('value', 1)] }, kind: { $ifNull: ['$kind', literal(kind)] }, last_activity_at: '$$NOW' } },
            { $set: { status: mongoStatusExpr } },
          ], { session: q.session });
          const n = readMongoWhole(r.suspended_count) ?? 0;
          await moveRunCountInMongo(q, orgId, runId, deriveStatus(null, n, false), deriveStatus(null, n, true));
          return true;
        },
        feed: (runId) => recordRunChangeInMongo(q, orgId, runId),
        async lockRun(runId) {
          const r = (await mongoLockedRead(q, { table: 'runs', key: { org_id: orgId, run_id: runId }, mode: 'exclusive' })) as Doc | null;
          if (!r) return undefined;
          return {
            nextOrd: readMongoWhole(r.next_ord)!, requestRootId: r.request_root_id,
            chain: { lastTool: r.loop_last_tool ?? null, lastArgsHash: hex(r.loop_last_args_hash), repeats: readMongoWhole(r.loop_repeats) ?? 0, reflected: r.loop_reflected === true },
          };
        },
        async copyStep(sourceRunId, stepKey, forkId, ord) {
          const src = await read(q, 'steps', { org_id: orgId, owner_kind: 'run', owner_id: sourceRunId, step_key: stepKey });
          if (!src) return false;
          const key = { org_id: orgId, owner_kind: 'run', owner_id: forkId, step_key: stepKey };
          const { owner_kind: _k, step_key: _s, ...rest } = pick(src, COPIED_STEP_COLUMNS, WHOLE_STEP_COLUMNS);
          return (await mongoFirstWins(q, { table: 'steps', key, values: { ...rest, created_at: STORE_NOW, ord: lng(ord), estimate_charged: true } })) === 'inserted';
        },
        async copyCall(call, sourceRunId, forkId, forkCall, root, ord) {
          const src = await read(q, 'tool_calls', { org_id: orgId, call_id: call.callId });
          if (!src) return false;
          return (await mongoFirstWins(q, { table: 'tool_calls', key: { org_id: orgId, call_id: forkCall }, values: {
            ...pick(src, COPIED_CALL_COLUMNS, WHOLE_CALL_COLUMNS), run_id: forkId, request_root_id: root, call_address: addressIn(sourceRunId, forkId, call.callAddress), ord: lng(ord), seat_state: 'none',
            source_scope_id: src.source_scope_kind === 'request' ? forkId : src.source_scope_id ?? null,
          } })) === 'inserted';
        },
        async copyRow(source, forkId) {
          const h = mongoBytes(Buffer.from(source.keyHash, 'hex'));
          const srcKey = { org_id: orgId, kind: 'idem', scope_kind: 'request', scope_id: source.scopeId, tool_name: source.toolName, key_hash: h };
          q.locks.note('call_claims', Object.values(srcKey), 'shared');
          const src = (await q.coll('call_claims').findOneAndUpdate(srcKey, mongoFenceUpdate(), { session: q.session, returnDocument: 'after' })) as Doc | null;
          if (!src) return false;
          const key = { ...srcKey, scope_id: forkId };
          q.locks.note('call_claims', Object.values(key), 'exclusive');
          const set: Doc = {};
          for (const col of ROW_COLUMNS) set[col] = literal(ROW_KINDS[col] === 'int' && typeof src[col] === 'number' ? lng(src[col]) : src[col] ?? null);
          await q.coll('call_claims').updateOne(key, [{ $set: { ...set, rev: { $cond: [{ $eq: [{ $type: '$rev' }, 'missing'] }, lng(revStart()), { $add: ['$rev', lng(1)] }] } } }], { upsert: true, session: q.session });
          return true;
        },
        async seed(forkId, s) {
          const set: Doc = { next_ord: lng(s.ord), last_activity_at: '$$NOW' };
          const add = (f: string, n: unknown) => { set[f] = { $add: [`$${f}`, n] }; };
          if (s.model) {
            add('model_steps', lng(1)); add('input_tokens', lng(s.model.inputTokens)); add('output_tokens', lng(s.model.outputTokens)); add('total_tokens', lng(s.model.totalTokens));
            add('cost_usd', mongoMoney(s.model.cost));
          }
          if (s.call) {
            add('tool_calls', lng(1));
            if (s.call.succeeded) add('succeeded_tool_calls', lng(1));
            const ch = s.call.chain;
            if (ch) Object.assign(set, { loop_last_tool: literal(ch.lastTool), loop_last_args_hash: literal(ch.lastArgsHash === null ? null : mongoBytes(Buffer.from(ch.lastArgsHash, 'hex'))), loop_repeats: lng(ch.repeats), loop_reflected: literal(ch.reflected) });
          }
          await q.coll('runs').updateOne({ org_id: orgId, run_id: forkId }, [{ $set: set }], ses(q));
        },
        async copyRequest(sourceRunId, forkId, src) {
          const x = await read(q, 'run_details', { org_id: orgId, run_id: sourceRunId });
          if (!x) return false;
          const hasInput = x.input !== null && x.input !== undefined;
          const won = await mongoFirstWins(q, { table: 'run_details', key: { org_id: orgId, run_id: forkId }, values: {
            ...pick(x, COPIED_REQUEST_COLUMNS, WHOLE_REQUEST_COLUMNS), memory_layout: hasInput ? x.memory_layout ?? null : null, created_at: STORE_NOW,
          } });
          if (won !== 'inserted') return false;
          if (hasInput) {
            await q.coll('runs').updateOne({ org_id: orgId, run_id: forkId }, [{ $set: {
              thread_id: { $ifNull: ['$thread_id', literal(src.threadId)] }, entity_name: { $ifNull: ['$entity_name', literal(src.entityName)] }, kind: { $ifNull: ['$kind', literal(src.kind)] },
              last_activity_at: '$$NOW',
            } }], ses(q));
          }
          return true;
        },
        async insertPeriodRequest(runId, sourceRunId, input, hash) {
          const x: Doc = (await read(q, 'run_details', { org_id: orgId, run_id: sourceRunId })) ?? {};
          await mongoFirstWins(q, { table: 'run_details', key: { org_id: orgId, run_id: runId }, values: {
            input: payloadText(input), input_hash: mongoBytes(typeof hash.hash === 'string' ? Buffer.from(hash.hash, 'hex') : hash.hash), input_hash_form: hash.form,
            ...pick(x, ['work_key', 'work_key_hash', 'work_scope', 'work_scope_kind', 'actor', 'origin']), ...pick(x, LIMIT_COLUMNS.map(([col]) => col), WHOLE_REQUEST_COLUMNS),
            starter: null, input_at: STORE_NOW, created_at: STORE_NOW,
          } });
        },
        async mark(sourceRunId, born) {
          const r = await q.coll('runs').updateOne({ org_id: orgId, run_id: sourceRunId, rolled_over_to: null }, [{ $set: { rolled_over_to: literal(born), last_activity_at: '$$NOW' } }], ses(q));
          return r.matchedCount;
        },
        async markerOf(sourceRunId) {
          const r = await read(q, 'runs', { org_id: orgId, run_id: sourceRunId });
          return r ? r.rolled_over_to ?? null : undefined;
        },
      });

      return {
        async source(runId): Promise<SourceRun | undefined> {
          const r = await read(undefined, 'runs', { org_id: orgId, run_id: runId });
          if (!r) return undefined;
          const x = await read(undefined, 'run_details', { org_id: orgId, run_id: runId });
          return {
            ownerKind: r.owner_kind, subjectId: r.subject_id ?? null, compensated: r.compensated_at !== null && r.compensated_at !== undefined, kind: r.kind ?? null,
            startedBy: r.started_by, parentRunId: r.parent_run_id ?? null, requestRootId: r.request_root_id, familyRootId: r.family_root_id, threadId: r.thread_id ?? null,
            entityName: r.entity_name ?? null, rolledOverTo: r.rolled_over_to ?? null, ownerRecorded: r.owner_recorded === true, hasDetails: x !== null,
          };
        },
        async exists(runId) {
          return (await c('runs').findOne({ org_id: orgId, run_id: runId }, { projection: { _id: 1 } })) !== null;
        },
        async plan(sourceRunId) {
          const s: Doc[] = await c('steps').find({ org_id: orgId, owner_kind: 'run', owner_id: sourceRunId, kind: 'model', ord: { $ne: null }, payload: { $ne: null } }).toArray();
          const k: Doc[] = await c('tool_calls').find({ org_id: orgId, run_id: sourceRunId, ord: { $ne: null } }).toArray();
          const steps: PlanStep[] = s.map((x) => ({ stepKey: x.step_key, ord: readMongoWhole(x.ord)!, payload: payloadOrAbsent(x.payload) }));
          const calls: PlanCall[] = k.map((x) => ({
            callId: x.call_id, toolCallId: x.tool_call_id, toolName: x.tool_name, callAddress: x.call_address, dedupe: x.dedupe, argsHash: hex(x.args_hash), ord: readMongoWhole(x.ord)!,
            state: x.state, delegation: x.delegation === true, sideEffect: x.side_effect === true,
            source: x.source_scope_kind ? { scopeKind: x.source_scope_kind, scopeId: x.source_scope_id, toolName: x.source_tool_name, keyHash: hex(x.source_key_hash) ?? '' } : null,
          }));
          return { steps, calls };
        },
        input: async (runId) => payloadOrAbsent(await inputOf(undefined, runId)), // an opaque payload (PL132)
        tx: (label, fn) => engine.transaction((q) => fn(txOf(q)), { label }),
      };
    },
  };
}
