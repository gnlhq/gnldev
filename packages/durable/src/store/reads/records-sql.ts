// The read side's second part on the SQL stores (plan A14b): one statement per read, each by a key or the index the
// design names: a run's facts by the key of `runs` and `run_details`; a workflow run's steps by the key of `steps`
// (`step_key` in byte order: `COLLATE "C"`, VARBINARY, SQLite's BINARY) and its last suspend by the key of `run_waits`;
// a workflow's runs by the key range `(org_id, run_id)` (§9b 4's prefix read); the jobs on `jobs_listing (org_id, seq)`.
// Times are read exactly (`exactTimeRead`); JSON through `jsonRead`. Reads only: no transaction.
import type { Row, SqlEngine } from '../sql-dialect/dialect.js';
import { displayMillis } from '../time.js';
import { WF } from '../workflow/rules.js';
import type { ReadView } from './ops.js';
import type { JobReadRow, RecordReadsImpl, WorkflowPrefixRow } from './records-ops.js';
import { outputOf } from './records-ops.js';
import { payloadOf } from '../values.js';

const parse = (s: string | null): unknown => (s === null ? null : JSON.parse(s));
// The outcome's error, a step's payload and a wait's reason are opaque payloads (PL132); the memory layout is plain JSON.
const payload = (s: string | null): unknown => (s === null ? null : payloadOf(s));

export function sqlRecordReads(engine: SqlEngine): RecordReadsImpl {
  const d = engine.dialect;
  const t = (s: string) => d.table(s);
  const kind = d.id('kind');
  const ms = (v: unknown): number | null => { const x = d.readTime(v); return x === null ? null : displayMillis(x); };
  const jobOf = (x: Row): JobReadRow => ({
    orgId: d.readText(x.org_id)!, ownerKey: d.readText(x.owner_key)!, jobId: d.readText(x.job_id)!, kind: d.readText(x.kind)!,
    status: d.readText(x.status)!, attempts: d.readInt(x.attempts)!, seq: d.readInt(x.seq)!, enqueuedAt: d.readTime(x.enqueued_at)!,
    runAtMs: ms(x.run_at), backoffUntilMs: ms(x.backoff_until),
  });
  const jobCols = `org_id, owner_key, job_id, ${kind} AS ${kind}, status, attempts, seq, ${d.exactTimeRead('enqueued_at')} AS enqueued_at, `
    + `${d.exactTimeRead('run_at')} AS run_at, ${d.exactTimeRead('backoff_until')} AS backoff_until`;
  /** A workflow step of the run `r` (the step rows' key prefix, then the kind). */
  const wfStep = (alias: string, extra = '') => `SELECT 1 FROM ${t('steps')} ${alias} WHERE ${alias}.org_id = r.org_id AND ${alias}.owner_kind = 'run' AND ${alias}.owner_id = r.run_id AND ${alias}.${kind} = 'workflow'${extra}`;
  const lastSuspend = `${t('run_waits')} w ON w.org_id = r.org_id AND w.run_id = r.run_id AND w.suspend_seq = r.suspend_seq AND w.state <> 'ahead'`;

  return {
    family: d.family,
    async runFacts(orgId, runId) {
      const r = await engine.query(
        `SELECT r.owner_kind, r.subject_id, r.owner_recorded, r.outcome, ${d.exactTimeRead('r.outcome_at')} AS outcome_at, ${d.exactTimeRead('r.outcome_attempt')} AS outcome_attempt, `
        + `${d.jsonRead('outcome_error', 'r')}, dt.run_id AS details_run_id, ${d.jsonRead('output', 'dt')}, ${d.jsonRead('memory_layout', 'dt')} `
        + `FROM ${t('runs')} r LEFT JOIN ${t('run_details')} dt ON dt.org_id = r.org_id AND dt.run_id = r.run_id WHERE r.org_id = $1 AND r.run_id = $2`,
        [orgId, runId],
      );
      const x = r.rows[0];
      if (!x) return undefined;
      return {
        ownerKind: d.readText(x.owner_kind)!, subjectId: d.readText(x.subject_id), ownerRecorded: d.readBool(x.owner_recorded) === true,
        hasDetails: d.readText(x.details_run_id) !== null, outcome: d.readText(x.outcome), outcomeAt: d.readTime(x.outcome_at), outcomeAttempt: d.readTime(x.outcome_attempt),
        outcomeError: payload(d.readText(x.outcome_error)) as Record<string, unknown> | null, memoryLayout: parse(d.readText(x.memory_layout)), output: outputOf(payload(d.readText(x.output))),
      };
    },
    async workflowRun(orgId, runId) {
      const [steps, waits] = await Promise.all([
        engine.query(`SELECT step_key, ${d.jsonRead('payload')} FROM ${t('steps')} WHERE org_id = $1 AND owner_kind = 'run' AND owner_id = $2 AND ${kind} = 'workflow' AND payload IS NOT NULL ORDER BY step_key`, [orgId, runId]),
        engine.query(`SELECT w.step_id, w.wait_key, ${d.jsonRead('reason', 'w')} FROM ${t('runs')} r JOIN ${lastSuspend} WHERE r.org_id = $1 AND r.run_id = $2 ORDER BY w.wait_key LIMIT 1`, [orgId, runId]),
      ]);
      const w = waits.rows[0];
      return {
        steps: steps.rows.map((x) => ({ stepKey: d.readText(x.step_key)!, payload: payload(d.readText(x.payload)) })),
        suspend: w ? { stepId: d.readText(w.step_id), waitKey: d.readText(w.wait_key)!, reason: payload(d.readText(w.reason)) } : null,
      };
    },
    async workflowPrefix(v: ReadView, from, below) {
      const params: unknown[] = [v.orgId, from];
      const w = ['r.org_id = $1', 'r.run_id >= $2'];
      if (below !== undefined) { params.push(below); w.push(`r.run_id < $${params.length}`); }
      if (v.person !== undefined) { params.push(v.person); w.push(`r.owner_kind = 'user'`, `r.subject_id = $${params.length}`); }
      const r = await engine.query(
        `SELECT r.run_id, (SELECT COUNT(*) FROM ${t('steps')} s WHERE s.org_id = r.org_id AND s.owner_kind = 'run' AND s.owner_id = r.run_id AND s.${kind} = 'workflow' AND s.payload IS NOT NULL) AS steps, `
        + `CASE WHEN EXISTS (${wfStep('s2')}) OR EXISTS (SELECT 1 FROM ${t('run_waits')} w2 WHERE w2.org_id = r.org_id AND w2.run_id = r.run_id AND w2.state <> 'ahead') THEN 1 ELSE 0 END AS has_wf, `
        + `w.wait_key AS suspend_wait, w.step_id AS suspend_step `
        + `FROM ${t('runs')} r LEFT JOIN ${lastSuspend} WHERE ${w.join(' AND ')} ORDER BY r.run_id`,
        params,
      );
      // THE STICKY RULE's test, one read for the page: the suspended steps (`wf:<step id>`) that have their output.
      const asked = r.rows.filter((x) => d.readText(x.suspend_step) !== null).map((x) => [d.readText(x.run_id)!, `${WF}${d.readText(x.suspend_step)}`] as const);
      const done = new Set<string>();
      if (asked.length) {
        const p: unknown[] = [v.orgId];
        const list = (xs: readonly string[]) => [...new Set(xs)].map((x) => { p.push(x); return `$${p.length}`; }).join(', ');
        const runs = list(asked.map((x) => x[0]));
        const keys = list(asked.map((x) => x[1]));
        const q = await engine.query(`SELECT owner_id, step_key FROM ${t('steps')} WHERE org_id = $1 AND owner_kind = 'run' AND owner_id IN (${runs}) AND step_key IN (${keys}) AND ${kind} = 'workflow' AND payload IS NOT NULL`, p);
        for (const x of q.rows) done.add(`${d.readText(x.owner_id)}\u0000${d.readText(x.step_key)}`);
      }
      const out = new Map<string, WorkflowPrefixRow>();
      for (const x of r.rows) {
        const runId = d.readText(x.run_id)!;
        const step = d.readText(x.suspend_step);
        const suspended = d.readText(x.suspend_wait) !== null;
        const prev = out.get(runId);
        // Two waits of one suspend: the run is suspended unless every suspended step has its output.
        out.set(runId, {
          runId, steps: d.readInt(x.steps)!, hasWorkflow: d.readInt(x.has_wf) === 1,
          suspended: suspended || (prev?.suspended ?? false),
          suspendStepDone: (prev?.suspended ? prev.suspendStepDone : true) && (!suspended || (step !== null && done.has(`${runId}\u0000${WF}${step}`))),
        });
      }
      return [...out.values()];
    },
    async jobs(lane, afterSeq, take) {
      const params: unknown[] = [lane.orgId];
      const w = ['org_id = $1'];
      if (lane.person !== undefined) { params.push(lane.person); w.push(`owner_key = $${params.length}`); }
      if (afterSeq !== undefined) { params.push(d.bindInt(afterSeq)); w.push(`seq > $${params.length}`); }
      const r = await engine.query(`SELECT ${jobCols} FROM ${t('jobs')} WHERE ${w.join(' AND ')} ORDER BY seq LIMIT ${Math.trunc(take)}`, params);
      return r.rows.map(jobOf);
    },
    async job(orgId, ownerKey, jobId) {
      const r = await engine.query(`SELECT ${jobCols} FROM ${t('jobs')} WHERE org_id = $1 AND owner_key = $2 AND job_id = $3`, [orgId, ownerKey, jobId]);
      return r.rows[0] ? jobOf(r.rows[0]) : undefined;
    },
    async laneAfter(after) {
      const r = await engine.query(`SELECT MIN(org_id) AS o FROM ${t('jobs')} WHERE org_id > $1`, [after]);
      return d.readText(r.rows[0]?.o) ?? undefined;
    },
    async storeNow() {
      const r = await engine.query(`SELECT ${d.exactTimeRead(d.storeNow)} AS t`, []);
      return d.readTime(r.rows[0]!.t)!;
    },
  };
}
