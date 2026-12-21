// The read side's second part on MongoDB (plan A14b): the same reads as records-sql.ts, each a find on the key or the
// index the design names (`steps` by its key prefix and `step_key`, `run_waits` by its key, `runs` by
// `(org_id, run_id)`, `jobs` on `jobs_listing (org_id, seq)`). Every filter ANDs its conditions as their own clauses;
// `step_key` and `org_id` sort by the simple collation (code point = UTF-8 byte order).
import { mongoLong, readMongoTime, readMongoWhole, type MongoEngine } from '../mongo-engine.js';
import { displayMillis, type ExactTime } from '../time.js';
import { WF } from '../workflow/rules.js';
import type { JobReadRow, RecordReadsImpl, WorkflowPrefixRow } from './records-ops.js';
import { outputOf } from './records-ops.js';
import { payloadOf } from '../values.js';

type Doc = Record<string, unknown>;
const and = (c: Doc[]): Doc => ({ $and: c });
const str = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));

export function mongoRecordReads(engine: MongoEngine): RecordReadsImpl {
  const c = (s: string) => engine.coll(s);
  const ms = (v: unknown): number | null => { const x = readMongoTime(v); return x === null || x === undefined ? null : displayMillis(x); };
  const jobOf = (x: Doc): JobReadRow => ({
    orgId: String(x.org_id), ownerKey: String(x.owner_key), jobId: String(x.job_id), kind: String(x.kind), status: String(x.status),
    attempts: readMongoWhole(x.attempts) ?? 0, seq: readMongoWhole(x.seq)!, enqueuedAt: readMongoTime(x.enqueued_at)!,
    runAtMs: ms(x.run_at), backoffUntilMs: ms(x.backoff_until),
  });
  const runSteps = (orgId: string, runId: string): Doc[] => [{ org_id: orgId }, { owner_kind: 'run' }, { owner_id: runId }, { kind: 'workflow' }];
  /** THE LAST SUSPEND of each run: its `run_waits` rows with `suspend_seq = runs.suspend_seq` and `state <> 'ahead'`. */
  const lastWaits = async (orgId: string, runs: Doc[]): Promise<Map<string, Doc[]>> => {
    const m = new Map<string, Doc[]>();
    if (!runs.length) return m;
    const ors = runs.map((r) => and([{ run_id: r.run_id }, { suspend_seq: r.suspend_seq ?? 0 }]));
    for (const w of await c('run_waits').find(and([{ org_id: orgId }, { state: { $ne: 'ahead' } }, { $or: ors }])).sort({ run_id: 1, wait_key: 1 }).toArray()) {
      const k = String(w.run_id);
      m.set(k, [...(m.get(k) ?? []), w]);
    }
    return m;
  };

  return {
    family: 'mongodb',
    async runFacts(orgId, runId) {
      const x = await c('runs').findOne(and([{ org_id: orgId }, { run_id: runId }]), {
        projection: { owner_kind: 1, subject_id: 1, owner_recorded: 1, outcome: 1, outcome_at: 1, outcome_attempt: 1, outcome_error: 1 },
      });
      if (!x) return undefined;
      const dt = await c('run_details').findOne(and([{ org_id: orgId }, { run_id: runId }]), { projection: { run_id: 1, memory_layout: 1, output: 1 } });
      return {
        ownerKind: String(x.owner_kind), subjectId: str(x.subject_id), ownerRecorded: x.owner_recorded === true, hasDetails: !!dt,
        outcome: str(x.outcome), outcomeAt: readMongoTime(x.outcome_at) ?? null, outcomeAttempt: readMongoTime(x.outcome_attempt) ?? null,
        outcomeError: (x.outcome_error === null || x.outcome_error === undefined ? null : payloadOf(x.outcome_error)) as Record<string, unknown> | null, memoryLayout: dt?.memory_layout ?? null, output: dt?.output === null || dt?.output === undefined ? null : outputOf(payloadOf(dt.output)),
      };
    },
    async workflowRun(orgId, runId) {
      const [steps, run] = await Promise.all([
        c('steps').find(and([...runSteps(orgId, runId), { payload: { $ne: null } }]), { projection: { step_key: 1, payload: 1 } }).sort({ step_key: 1 }).toArray(),
        c('runs').findOne(and([{ org_id: orgId }, { run_id: runId }]), { projection: { run_id: 1, suspend_seq: 1 } }),
      ]);
      const w = run ? (await lastWaits(orgId, [run])).get(runId)?.[0] : undefined;
      return {
        steps: steps.map((x: Doc) => ({ stepKey: String(x.step_key), payload: x.payload === null || x.payload === undefined ? null : payloadOf(x.payload) })),
        suspend: w ? { stepId: str(w.step_id), waitKey: String(w.wait_key), reason: w.reason === null || w.reason === undefined ? null : payloadOf(w.reason) } : null,
      };
    },
    async workflowPrefix(v, from, below) {
      const w: Doc[] = [{ org_id: v.orgId }, { run_id: { $gte: from } }];
      if (below !== undefined) w.push({ run_id: { $lt: below } });
      if (v.person !== undefined) w.push({ owner_kind: 'user' }, { subject_id: v.person });
      const runs = await c('runs').find(and(w), { projection: { run_id: 1, suspend_seq: 1 } }).sort({ run_id: 1 }).toArray();
      if (!runs.length) return [];
      const ids: string[] = runs.map((r: Doc) => String(r.run_id));
      const [steps, anyWait, waits] = await Promise.all([
        c('steps').find(and([{ org_id: v.orgId }, { owner_kind: 'run' }, { owner_id: { $in: ids } }, { kind: 'workflow' }]), { projection: { owner_id: 1, step_key: 1, payload: 1 } }).toArray(),
        c('run_waits').find(and([{ org_id: v.orgId }, { run_id: { $in: ids } }, { state: { $ne: 'ahead' } }]), { projection: { run_id: 1 } }).toArray(),
        lastWaits(v.orgId, runs),
      ]);
      const done = new Map<string, Set<string>>();
      const any = new Set<string>();
      for (const s of steps) {
        const k = String(s.owner_id);
        any.add(k);
        if (s.payload !== null && s.payload !== undefined) done.set(k, (done.get(k) ?? new Set()).add(String(s.step_key)));
      }
      for (const x of anyWait) any.add(String(x.run_id));
      return ids.map((runId): WorkflowPrefixRow => {
        const last = waits.get(runId) ?? [];
        const own = done.get(runId) ?? new Set<string>();
        return {
          runId, steps: own.size, hasWorkflow: any.has(runId), suspended: last.length > 0,
          suspendStepDone: last.length > 0 && last.every((x) => x.step_id !== null && x.step_id !== undefined && own.has(`${WF}${String(x.step_id)}`)),
        };
      });
    },
    async jobs(lane, afterSeq, take) {
      const w: Doc[] = [{ org_id: lane.orgId }];
      if (lane.person !== undefined) w.push({ owner_key: lane.person });
      if (afterSeq !== undefined) w.push({ seq: { $gt: mongoLong('seq', afterSeq) } });
      return (await c('jobs').find(and(w)).sort({ org_id: 1, seq: 1 }).limit(take).toArray()).map(jobOf);
    },
    async job(orgId, ownerKey, jobId) {
      const x = await c('jobs').findOne(and([{ org_id: orgId }, { owner_key: ownerKey }, { job_id: jobId }]));
      return x ? jobOf(x) : undefined;
    },
    async laneAfter(after) {
      const [x] = await c('jobs').find(and([{ org_id: { $gt: after } }]), { projection: { org_id: 1 } }).sort({ org_id: 1, seq: 1 }).limit(1).toArray();
      return x ? String(x.org_id) : undefined;
    },
    async storeNow(): Promise<ExactTime> {
      const [d] = await engine.db.aggregate([{ $documents: [{}] }, { $project: { _id: 0, t: '$$NOW' } }]).toArray();
      return readMongoTime(d.t)!;
    },
  };
}
