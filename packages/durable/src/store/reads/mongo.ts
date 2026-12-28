// The read side on MongoDB (plan A14): the same reads as sql.ts, each a find or an aggregate on the index the design
// names (§5 MongoDB forms of the §9b indexes; `runs_open` and `runs_open_across` are full there).
// Every filter ANDs its conditions as their own clauses. The keysets are the expanded form over the stored Date (the
// store's exact time on MongoDB: milliseconds). Whole numbers are read back with `readMongoWhole`, money with
// `readMongoMoney` (Decimal128), digests with `readMongoBytes`.
import type { KeyRing } from '../keys.js';
import { tablesOf } from '../scheduler/installed.js';
import { mongoBytes, mongoLong, mongoTime, readMongoBytes, readMongoMoney, readMongoTime, readMongoWhole, type MongoEngine } from '../mongo-engine.js';
import { moneyToNano, nanoToMoney, payloadOf, payloadOrAbsent } from '../values.js';
import type { ExactTime } from '../time.js';
import { awaitsKeyOf, byClaim, doubtfulStep, OUTCOME_WAIT, prefixUpper, STATUSES, type DoubtfulStep, type RunRow } from './rules.js';
import { doubtStepFilter } from '../tool-calls/doubt.js';
import { inboxItem } from './sql.js';
import { mongoRecordReads } from './records-mongo.js';
import type { IdRange, InboxRow, PendingRow, ExecRow, ReadsImpl, ReadView, RunAfter, RunFilter } from './ops.js';
import type { ConsumerView, ReadRunStatus } from './types.js';

type Doc = Record<string, unknown>;
const and = (c: Doc[]): Doc => ({ $and: c });
const str = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));

function runOf(x: Doc, workKey: string | null): RunRow {
  return {
    orgId: String(x.org_id ?? ''), runId: String(x.run_id), status: x.status as ReadRunStatus, modelSteps: readMongoWhole(x.model_steps) ?? 0, toolCalls: readMongoWhole(x.tool_calls) ?? 0,
    threadId: str(x.thread_id), kind: str(x.kind), entityName: str(x.entity_name), subjectId: str(x.subject_id), parentRunId: str(x.parent_run_id), familyRootId: str(x.family_root_id),
    workKey, waitingChildren: readMongoWhole(x.waiting_children) ?? 0, ownWaits: (readMongoWhole(x.suspended_count) ?? 0) - (readMongoWhole(x.waiting_children) ?? 0), createdAt: readMongoTime(x.created_at)!,
  };
}

/** The stored size of a value in bytes (`readRunStats`' `bytes`): its BSON size, wrapped so that any JSON value is measured. */
const sizeOf = (field: string): Doc => ({ $cond: [{ $eq: [{ $ifNull: [`$${field}`, null] }, null] }, 0, { $bsonSize: { v: `$${field}` } }] });

export function mongoReads(engine: MongoEngine, _keys: KeyRing): ReadsImpl {
  const c = (s: string) => engine.coll(s);
  const now = async (): Promise<ExactTime> => {
    const [d] = await engine.db.aggregate([{ $documents: [{}] }, { $project: { _id: 0, t: '$$NOW' } }]).toArray();
    return readMongoTime(d.t)!;
  };
  /** The organization term of a view: its one organization, or (across) the root's runs and the others' ranges. */
  const orgWhere = (v: ReadView): Doc => {
    if (!v.across) return { org_id: v.orgId };
    const range = (col: string, x: IdRange): Doc => ({ [col]: { $gte: x.from, ...(x.below !== undefined ? { $lt: x.below } : {}) } });
    const parts: Doc[] = [];
    const { root, orgs } = v.across;
    if (root !== false) parts.push(root === true ? { org_id: '' } : and([{ org_id: '' }, range('run_id', root)]));
    if (orgs !== false) parts.push(orgs === true ? { org_id: { $ne: '' } } : and([{ org_id: { $ne: '' } }, range('org_id', orgs)]));
    return parts.length === 0 ? { _id: { $exists: false } } : parts.length === 1 ? parts[0]! : { $or: parts };
  };
  const runWhere = (v: ReadView, f: RunFilter): Doc[] => {
    const w: Doc[] = [orgWhere(v)];
    if (v.person !== undefined) w.push({ owner_kind: 'user' }, { subject_id: v.person });
    if (f.statuses && f.statuses.length < STATUSES.length) w.push({ status: { $in: [...f.statuses] } });
    if (f.agent !== undefined) w.push({ kind: 'agent' }, { entity_name: f.agent });
    if (f.resourceId !== undefined) w.push({ subject_id: f.resourceId });
    if (f.threadId !== undefined) w.push({ thread_id: f.threadId });
    if (f.topLevel) w.push({ parent_run_id: null });
    if (f.ids) w.push({ run_id: { $in: [...f.ids] } });
    if (f.idRange) {
      w.push({ run_id: { $gte: f.idRange.from } });
      if (f.idRange.below !== undefined) w.push({ run_id: { $lt: f.idRange.below } });
    }
    return w;
  };
  /** After `after` in the page's order (`(t, org_id, run_id)` across organizations); at it when `inclusive`. MongoDB keeps milliseconds: `{ ms }` is exact. */
  const keyset = (col: string, after: RunAfter, desc: boolean, across: boolean): Doc[] => {
    const at = 'ms' in after.at ? new Date(after.at.ms) : mongoTime(after.at);
    const [lt, lte] = desc ? ['$lt', '$lte'] : ['$gt', '$gte'];
    const idCmp: Doc = { run_id: { [after.inclusive ? lte : lt]: after.runId } };
    const tie: Doc = across ? { $or: [{ org_id: { [lt]: after.orgId ?? '' } }, and([{ org_id: after.orgId ?? '' }, idCmp])] } : idCmp;
    return [{ [col]: { [lte]: at } }, { $or: [{ [col]: { [lt]: at } }, tie] }];
  };
  /** The page's `run_details.work_key`, by key, one read for the page. */
  /** The page's `run_details.work_key`, by key (`<org>\u0000<run>`), one read per organization the page names. */
  const keyOf = (x: Doc) => `${String(x.org_id ?? '')}\u0000${String(x.run_id)}`;
  const workKeys = async (docs: Doc[]): Promise<Map<string, string>> => {
    const m = new Map<string, string>();
    const byOrg = new Map<string, string[]>();
    for (const x of docs) { const o = String(x.org_id ?? ''); byOrg.set(o, [...(byOrg.get(o) ?? []), String(x.run_id)]); }
    for (const [orgId, ids] of byOrg) {
      for (const x of await c('run_details').find(and([{ org_id: orgId }, { run_id: { $in: ids } }, { work_key: { $ne: null } }]), { projection: { org_id: 1, run_id: 1, work_key: 1 } }).toArray()) m.set(keyOf(x), String(x.work_key));
    }
    return m;
  };
  const withKeys = async (docs: Doc[]): Promise<RunRow[]> => {
    const wk = await workKeys(docs);
    return docs.map((x) => runOf(x, wk.get(keyOf(x)) ?? null));
  };

  return {
    ...mongoRecordReads(engine),
    family: 'mongodb',
    async runs(v, f, page) {
      const w = runWhere(v, f);
      if (f.workKey) {
        const ids = (await c('run_details').find(and([orgWhere(v), { work_key_hash: mongoBytes(f.workKey.hash) }, { work_key: f.workKey.text }]), { projection: { org_id: 1, run_id: 1 } }).toArray());
        w.push(v.across ? { $or: [...ids.map((x: Doc) => and([{ org_id: x.org_id }, { run_id: x.run_id }])), { _id: { $exists: false } }] } : { run_id: { $in: ids.map((x: Doc) => String(x.run_id)) } });
      }
      if (page.after) w.push(...keyset('created_at', page.after, page.desc, !!v.across));
      const dir = page.desc ? -1 : 1;
      let cur = c('runs').find(and(w)).sort(v.across ? { created_at: dir, org_id: dir, run_id: dir } : { created_at: dir, run_id: dir });
      if (page.take !== undefined) cur = cur.limit(page.take);
      return withKeys(await cur.toArray());
    },
    async countRange(v, range) {
      return c('runs').countDocuments(and(runWhere(v, { topLevel: false, ...(range ? { idRange: range } : {}) })));
    },
    async counts(orgId) {
      const out: Record<string, number> = {};
      for (const x of await c('org_run_counts').aggregate([{ $match: orgId === undefined ? {} : and([{ org_id: orgId }]) }, { $group: { _id: '$status', n: { $sum: '$count' } } }]).toArray()) out[String(x._id)] = readMongoWhole(x.n) ?? 0;
      return out;
    },
    async changes(v, range, from, take) {
      const t = await now();
      const w: Doc[] = [orgWhere(v)];
      if (range) w.push({ run_id: { $gte: range.from, ...(range.below !== undefined ? { $lt: range.below } : {}) } });
      if (from.after) w.push(...keyset('changed_at', from.after, false, !!v.across));
      else if (from.sinceMs !== undefined) w.push({ changed_at: { $gte: new Date(from.sinceMs) } });
      const ch = await c('run_changes').find(and(w)).sort(v.across ? { changed_at: 1, org_id: 1, run_id: 1 } : { changed_at: 1, run_id: 1 }).limit(take).toArray();
      if (!ch.length) return { now: t, rows: [] };
      const byKey = new Map<string, Doc>();
      const byOrg = new Map<string, string[]>();
      for (const x of ch) { const o = String(x.org_id ?? ''); byOrg.set(o, [...(byOrg.get(o) ?? []), String(x.run_id)]); }
      for (const [orgId, ids] of byOrg) for (const r of await c('runs').find(and([{ org_id: orgId }, { run_id: { $in: ids } }])).toArray()) byKey.set(keyOf(r), r);
      const runs = ch.filter((x: Doc) => byKey.has(keyOf(x))).map((x: Doc) => byKey.get(keyOf(x))!);
      const wk = await workKeys(runs);
      // A change whose run is gone is not announced (the SQL form's inner join; today `server.ts:3555-3556`).
      const rows = ch.filter((x: Doc) => byKey.has(keyOf(x))).map((x: Doc) => { const r = byKey.get(keyOf(x))!; return { run: runOf(r, wk.get(keyOf(r)) ?? null), changedAt: readMongoTime(x.changed_at)! }; });
      return { now: t, rows };
    },
    async changeAt(orgId, runId) {
      const x = await c('run_changes').findOne(and([{ org_id: orgId }, { run_id: runId }]), { projection: { changed_at: 1 } });
      return x ? readMongoTime(x.changed_at) ?? undefined : undefined;
    },
    async inbox(v, after, take) {
      const w: Doc[] = [{ org_id: v.orgId }, { listed: true }];
      if (after) {
        const at = mongoTime(after.at);
        const h = mongoBytes(Buffer.from(after.addressHash, 'hex'));
        const n = mongoLong('question_no', after.questionNo);
        w.push({ created_at: { $gte: at } }, { $or: [
          { created_at: { $gt: at } },
          { run_id: { $gt: after.runId } },
          and([{ run_id: after.runId }, { call_address_hash: { $gt: h } }]),
          and([{ run_id: after.runId }, { call_address_hash: h }, { question_no: { $gt: n } }]),
        ] });
      }
      const runMatch: Doc[] = [{ $or: [{ kind: 'outcome' }, { 'run.status': 'suspended' }] }];
      if (v.person !== undefined) runMatch.push({ 'run.owner_kind': 'user' }, { 'run.subject_id': v.person });
      const docs = await c('questions').aggregate([
        { $match: and(w) },
        { $sort: { created_at: 1, run_id: 1, call_address_hash: 1, question_no: 1 } },
        { $lookup: { from: 'gnl_runs', let: { o: '$org_id', r: '$run_id' }, pipeline: [{ $match: { $expr: { $and: [{ $eq: ['$org_id', '$$o'] }, { $eq: ['$run_id', '$$r'] }] } } }, { $project: { status: 1, owner_kind: 1, subject_id: 1, last_activity_at: 1 } }], as: 'run' } },
        { $unwind: '$run' },
        { $match: and(runMatch) },
        { $limit: take },
        { $lookup: { from: 'gnl_run_details', let: { o: '$org_id', r: '$run_id' }, pipeline: [{ $match: { $expr: { $and: [{ $eq: ['$org_id', '$$o'] }, { $eq: ['$run_id', '$$r'] }] } } }, { $project: { actor: 1, work_key: 1 } }], as: 'dt' } },
        { $lookup: { from: 'gnl_tool_calls', let: { o: '$org_id', r: '$run_id', t: '$call_id' }, pipeline: [{ $match: { $expr: { $and: [{ $eq: ['$org_id', '$$o'] }, { $eq: ['$run_id', '$$r'] }, { $eq: ['$tool_call_id', '$$t'] }] } } }, { $project: { tool_name: 1, result: 1 } }], as: 'call' } },
      ]).toArray();
      return docs.map((x: Doc): InboxRow => {
        const run = x.run as Doc;
        const dt = (x.dt as Doc[])[0];
        const call = (x.call as Doc[])[0];
        const created = readMongoTime(x.created_at)!;
        return { createdAt: created, runId: String(x.run_id), addressHash: readMongoBytes(x.call_address_hash)!.toString('hex'), questionNo: readMongoWhole(x.question_no)!,
          item: inboxItem({ runId: String(x.run_id), callId: String(x.call_id), questionId: String(x.question_id), kind: String(x.kind), status: String(x.status), needs: String(x.needs),
            prompt: x.prompt === null || x.prompt === undefined ? null : payloadOf(x.prompt), alerted: x.alert_at !== null && x.alert_at !== undefined, lastActivity: readMongoTime(run.last_activity_at)!, subjectId: str(run.subject_id),
            actor: str(dt?.actor), workKey: str(dt?.work_key), toolName: str(call?.tool_name), result: call?.result === null || call?.result === undefined ? null : payloadOf(call.result) }) };
      });
    },
    async usage(orgId, live) {
      const u = await c('org_usage').findOne(and([{ org_id: orgId }]));
      let tokens = u ? readMongoWhole(u.total_tokens)! : 0;
      let cost = u ? moneyToNano(readMongoMoney(u.cost_usd)!) : 0n;
      if (live) {
        for (const r of await c('runs').find(and([{ org_id: orgId }, { ended_at: null }, { admitted_at: { $ne: null } }]), { projection: { total_tokens: 1, counted_total_tokens: 1, cost_usd: 1, counted_cost_usd: 1 } }).toArray()) {
          tokens += (readMongoWhole(r.total_tokens) ?? 0) - (readMongoWhole(r.counted_total_tokens) ?? 0);
          cost += moneyToNano(readMongoMoney(r.cost_usd) ?? nanoToMoney(0n)) - moneyToNano(readMongoMoney(r.counted_cost_usd) ?? nanoToMoney(0n));
        }
      }
      return { runsEnded: u ? readMongoWhole(u.runs)! : 0, tokens, costNano: cost };
    },
    async runOwner(orgId, runId) {
      const x = await c('runs').findOne(and([{ org_id: orgId }, { run_id: runId }]), { projection: { owner_kind: 1, subject_id: 1 } });
      return x ? { ownerKind: String(x.owner_kind), subjectId: str(x.subject_id) } : undefined;
    },
    async runStats(orgId, runId) {
      const [s] = await c('steps').aggregate([
        { $match: and([{ org_id: orgId }, { owner_kind: 'run' }, { owner_id: runId }, { kind: 'model' }, { ord: { $ne: null } }, { payload: { $ne: null } }]) },
        { $group: { _id: null, n: { $sum: 1 }, b: { $sum: sizeOf('payload') } } },
      ]).toArray();
      const [t] = await c('tool_calls').aggregate([
        { $match: and([{ org_id: orgId }, { run_id: runId }, { ord: { $ne: null } }]) },
        { $group: { _id: null, n: { $sum: 1 }, b: { $sum: { $add: [sizeOf('result'), sizeOf('error')] } } } },
      ]).toArray();
      return { entries: (readMongoWhole(s?.n) ?? 0) + (readMongoWhole(t?.n) ?? 0), bytes: (readMongoWhole(s?.b) ?? 0) + (readMongoWhole(t?.b) ?? 0) };
    },
    async metrics(v) {
      const docs = await c('runs').find(and(runWhere(v, { topLevel: false }))).sort({ created_at: 1, run_id: 1 }).toArray();
      const at = new Map<string, Doc>();
      for (const x of await c('run_details').find(and([{ org_id: v.orgId }]), { projection: { run_id: 1, work_key: 1, input_at: 1 } }).toArray()) at.set(String(x.run_id), x);
      return docs.map((x: Doc) => {
        const dt = at.get(String(x.run_id));
        return { run: runOf(x, str(dt?.work_key)), inputAt: readMongoTime(dt?.input_at), endedAt: readMongoTime(x.ended_at), costUsd: readMongoMoney(x.cost_usd)!, totalTokens: readMongoWhole(x.total_tokens)! };
      });
    },
    async stepsInDoubt(orgId, runId) {
      const of: Doc[] = [{ org_id: orgId }, ...(runId === undefined ? [] : [{ run_id: runId }]), { kind: 'workflow' }];
      const projection = { run_id: 1, status: 1, entity_name: 1, parent_run_id: 1 };
      const runs = new Map<string, Doc>();
      // As sql.ts: every workflow run that did not complete, those an older version left with no outcome too.
      for (const more of [[{ status: { $ne: 'completed' } }], [{ status: 'completed' }, { outcome: null }, { ended_at: null }, { admitted_at: { $ne: null } }]] as Doc[][]) {
        for (const x of await c('runs').find(and([...of, ...more]), { projection }).toArray()) runs.set(String(x.run_id), x);
      }
      const out: DoubtfulStep[] = [];
      const ids = [...runs.keys()];
      for (let n = 0; n < ids.length; n += 500) {
        const steps: Doc[] = await c('steps').aggregate([{ $match: doubtStepFilter(orgId, ids.slice(n, n + 500)) }, { $project: { owner_id: 1, step_key: 1, state: 1, attempts: 1, claim_ttl_ms: 1, claim_started_at: 1, now_at: '$$NOW' } }]).toArray();
        if (!steps.length) continue;
        const asked = new Map<string, unknown>();
        for (const x of await c('run_waits').find(and([{ org_id: orgId }, { run_id: { $in: [...new Set(steps.map((s) => s.owner_id))] } }, { state: 'waiting' }]), { projection: { run_id: 1, wait_key: 1, reason: 1 } }).toArray()) asked.set(JSON.stringify([x.run_id, x.wait_key]), payloadOrAbsent(x.reason) ?? null);
        for (const s of steps) {
          const r = runs.get(String(s.owner_id))!;
          out.push(doubtfulStep({
            runId: String(s.owner_id), status: r.status as ReadRunStatus, workflow: str(r.entity_name), parentRunId: str(r.parent_run_id), stepKey: String(s.step_key), state: s.state as 'running' | 'failed',
            attempts: readMongoWhole(s.attempts) ?? 0, claimTtlMs: readMongoWhole(s.claim_ttl_ms), claimedAt: (s.claim_started_at as Date).getTime(), nowMs: (s.now_at as Date).getTime(),
          }, asked));
        }
      }
      return out.sort(byClaim);
    },
    outcomeWaits: (orgId, runId) => c('run_waits').countDocuments(and([{ org_id: orgId }, { run_id: runId }, { state: 'waiting' }, { wait_key: { $gte: OUTCOME_WAIT, $lt: prefixUpper(OUTCOME_WAIT)! } }])) as Promise<number>,
    async pending(orgId) {
      const t = await now();
      const w: Doc[] = [{ exec_status: { $in: ['running', 'ending', 'parked'] } }];
      if (orgId !== undefined) w.push({ org_id: orgId });
      const docs = await c('runs').find(and(w)).sort({ org_id: 1, run_id: 1 }).toArray();
      const rows: PendingRow[] = [];
      for (const x of docs) {
        const o = String(x.org_id);
        const runId = String(x.run_id);
        const call = str(x.awaits_call_id);
        const row = call === null ? null : await c('tool_calls').findOne(and([{ org_id: o }, { run_id: runId }, { tool_call_id: call }]), { projection: { source_scope_kind: 1, source_scope_id: 1, source_tool_name: 1, args_hash: 1 } });
        const last = await c('run_events').find(and([{ org_id: o }, { run_id: runId }]), { projection: { created_at: 1 } }).sort({ seq: -1 }).limit(1).toArray();
        const hash = readMongoBytes(row?.args_hash);
        rows.push({
          orgId: o, runId, execStatus: x.exec_status as PendingRow['execStatus'], holderProcessId: str(x.holder_process_id), holderHoldId: str(x.holder_hold_id),
          lastHolder: str(x.exec_last_holder), awaitsPerson: x.awaits_person === true, awaitsAsks: readMongoWhole(x.awaits_asks), awaitsNextAt: readMongoTime(x.awaits_next_at),
          parkedReason: str(x.parked_reason),
          awaitsKey: call === null ? null : awaitsKeyOf({ runId, toolCallId: call, sourceScopeKind: str(row?.source_scope_kind), sourceScopeId: str(row?.source_scope_id), sourceToolName: str(row?.source_tool_name), argsHashHex: hash ? hash.toString('hex') : null }),
          quietFrom: readMongoTime(last[0]?.created_at ?? x.exec_at),
        });
      }
      return { now: t, rows };
    },
    async executions(orgId) {
      const w: Doc[] = [{ exec_status: { $in: ['running', 'ending', 'parked', 'released'] } }];
      if (orgId !== undefined) w.push({ org_id: orgId });
      const docs = await c('runs').find(and(w)).sort({ org_id: 1, run_id: 1 }).toArray();
      const rows: ExecRow[] = [];
      for (const x of docs) {
        const o = String(x.org_id);
        const runId = String(x.run_id);
        const call = str(x.awaits_call_id);
        const row = call === null ? null : await c('tool_calls').findOne(and([{ org_id: o }, { run_id: runId }, { tool_call_id: call }]), { projection: { source_scope_kind: 1, source_scope_id: 1, source_tool_name: 1, args_hash: 1 } });
        const last = await c('run_events').find(and([{ org_id: o }, { run_id: runId }]), { projection: { created_at: 1 } }).sort({ seq: -1 }).limit(1).toArray();
        const hash = readMongoBytes(row?.args_hash);
        rows.push({
          orgId: o, runId, execStatus: x.exec_status as ExecRow['execStatus'], holderProcessId: str(x.holder_process_id), holderHoldId: str(x.holder_hold_id),
          lastHolder: str(x.exec_last_holder), attemptEpoch: readMongoWhole(x.attempt_epoch)!, awaitsPerson: x.awaits_person === true, awaitsWoken: x.awaits_woken === true,
          awaitsAsks: readMongoWhole(x.awaits_asks), awaitsNextAt: readMongoTime(x.awaits_next_at), parkedReason: str(x.parked_reason), awaitsCallId: call,
          awaitsKey: call === null ? null : awaitsKeyOf({ runId, toolCallId: call, sourceScopeKind: str(row?.source_scope_kind), sourceScopeId: str(row?.source_scope_id), sourceToolName: str(row?.source_tool_name), argsHashHex: hash ? hash.toString('hex') : null }),
          quietFrom: readMongoTime(last[0]?.created_at ?? x.exec_at), entityName: str(x.entity_name), startedBy: str(x.started_by), eventsFromSeq: readMongoWhole(x.events_from_seq),
        });
      }
      return rows;
    },
    async consumers(orgId, cap, root) {
      if (!(await tablesOf(engine)).has('event_consumers')) return [];
      const tops = new Map<string, number>();
      for (const x of await c('event_topics').find({}).toArray()) tops.set(String(x.topic), readMongoWhole(x.last_seq) ?? 0);
      const out: ConsumerView[] = [];
      for (const x of await c('event_consumers').find({}).sort({ topic: 1, consumer: 1 }).toArray()) {
        const topic = String(x.topic); const consumer = String(x.consumer); const cursor = readMongoWhole(x.cursor_seq) ?? 0;
        const backlog = await c('events').countDocuments(and([{ org_id: orgId }, { topic }, { seq: { $gt: mongoLong('seq', cursor) } }]), { limit: cap + 1 });
        const [own] = await c('event_deliveries').aggregate([
          { $match: and([{ topic }, { consumer }, { dead_at: { $ne: null } }]) },
          { $lookup: { from: 'gnl_events', let: { t: '$topic', s: '$seq' }, pipeline: [{ $match: { $expr: { $and: [{ $eq: ['$topic', '$$t'] }, { $eq: ['$seq', '$$s'] }] } } }, { $project: { org_id: 1 } }], as: 'e' } },
          { $match: and([{ 'e.org_id': orgId }]) }, { $limit: cap + 1 }, { $count: 'n' },
        ]).toArray();
        const dead = readMongoWhole(own?.n) ?? 0;
        let global: ConsumerView['global'];
        if (root) {
          const g = await c('event_deliveries').countDocuments(and([{ topic }, { consumer }, { dead_at: { $ne: null } }]), { limit: cap + 1 });
          global = { lag: (tops.get(topic) ?? 0) - cursor, lastPolledAt: (readMongoTime(x.last_polled_at)!.raw as Date).getTime(), dead: Math.min(g, cap), deadMore: g > cap };
        }
        out.push({ topic, consumer, status: x.status as ConsumerView['status'], backlog: Math.min(backlog, cap), backlogMore: backlog > cap, dead: Math.min(dead, cap), deadMore: dead > cap, ...(global ? { global } : {}) });
      }
      return out;
    },
    async runEvents(orgId, runId, after, take, desc, before) {
      if (!(await c('runs').findOne({ org_id: orgId, run_id: runId }, { projection: { _id: 1 } }))) return []; // sql-helpers.ts `whileRunIs`
      const seq = before !== undefined ? { $gt: mongoLong('seq', after), $lt: mongoLong('seq', before) } : { $gt: mongoLong('seq', after) };
      const docs = await c('run_events').find(and([{ org_id: orgId }, { run_id: runId }, { seq }])).sort({ seq: desc ? -1 : 1 }).limit(take).toArray();
      return docs.map((x: Doc) => ({ v: readMongoWhole(x.v)!, seq: readMongoWhole(x.seq)!, payload: payloadOf(x.payload), at: readMongoTime(x.created_at)! }));
    },
    async execStatus(orgId, runId) {
      const x = await c('runs').findOne(and([{ org_id: orgId }, { run_id: runId }]), { projection: { exec_status: 1 } });
      return x ? str(x.exec_status) : undefined;
    },
    async execBegun(orgId, runId) {
      const x = await c('runs').findOne(and([{ org_id: orgId }, { run_id: runId }, { exec_at: { $ne: null } }]), { projection: { _id: 1 } });
      return x !== null;
    },
  };
}
