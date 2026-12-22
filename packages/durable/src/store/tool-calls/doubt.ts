// A CALL THAT AWAITS A PERSON'S ANSWER (ruling R21: one predicate). `pendingWork` lists such a call (in doubt, or
// `running` with a live holder, which only the caller's liveness tells apart), and retention keeps the run that holds
// it. Both read the same `tool_calls` facts through the rule below, so they cannot disagree:
//
//   THE LISTED ROW of a call: a call-mode row (`ord` set, no `source_*`) by its own state; a pointer
//   (`window_pointed`) by THE ROW its `source_*` names in `call_claims` (a row that is gone lists nothing); a mirror,
//   a seat and a PARK ROW list nothing. Over that row: `running`; or `failed`, side-effecting, not a plain "did not
//   run"; or `suspended` with an outcome question over its attempt (`inDoubt` status `running`/`failed`) — not answered
//   "it did not run" for its attempt, with no late report beside it (the effect happened). The run is open: retention
//   reads the arm only for a run whose outcome is `running` (a suspended run is kept by its own arm; a terminal run has
//   no open question, R21 (1)).
//
// The forms: `doubtForm` (JS facts; `pendingWork` and the MongoDB reader), `awaitsAnswerSql` (one SQL condition,
// inside the statement that reads it), `awaitsAnswerInMongo` (the same reads in the caller's session).
import type { SqlDialect } from '../sql-dialect/dialect.js';
import { readMongoWhole } from '../mongo-engine.js';

/** The facts of a listed row the rule reads. */
export interface DoubtFacts {
  readonly state: string;
  readonly attempts: number | null;
  readonly sideEffect: boolean;
  readonly didNotRun: boolean | null;
  /** The outcome question's status on a `suspended` row (`__gnl_suspend.inDoubt.status`; THE ROW's `suspend_in_doubt`). */
  readonly inDoubtStatus: unknown;
  /** Answered "it did not run" for this attempt. */
  readonly answeredNotRun: boolean;
}

/** Today's `doubtFormOf`, on a row's facts. */
export function doubtForm(f: DoubtFacts): 'running' | 'failed' | 'question' | undefined {
  if (f.state === 'running') return 'running';
  if (f.state === 'failed') return f.sideEffect && f.didNotRun !== true ? 'failed' : undefined;
  if (f.state === 'suspended' && f.attempts !== null && (f.inDoubtStatus === 'running' || f.inDoubtStatus === 'failed')) return 'question';
  return undefined;
}

/** The row awaits an answer unless a late report beside it says the effect happened (the caller reads that). */
export const awaitsAnswer = (f: DoubtFacts): boolean => doubtForm(f) !== undefined && !f.answeredNotRun;

/**
 * The rule as one SQL condition on a `runs` row (`a` qualifies its columns, e.g. `r.`): the run's outcome is `running`
 * and one of its listed rows awaits an answer. A call-mode `suspended` row's question lives in its payload, which SQL
 * does not read: such a row counts toward `suspended_count`, so its run is kept by the suspended arm (`waitsCond`).
 */
export function awaitsAnswerSql(d: SqlDialect, a: string): string {
  const t = (s: string) => d.table(s);
  const st = (x: string) => `${x}.${d.id('state')}`;
  const failed = (x: string) => `(${st(x)} = 'failed' AND ${x}.side_effect IS TRUE AND ${x}.did_not_run IS NOT TRUE)`;
  const call = `EXISTS (SELECT 1 FROM ${t('tool_calls')} c WHERE c.org_id = ${a}org_id AND c.run_id = ${a}run_id AND c.window_pointed IS NOT TRUE `
    + `AND c.ord IS NOT NULL AND c.source_scope_kind IS NULL AND (${st('c')} = 'running' OR ${failed('c')}) AND c.declared_not_done IS NULL `
    + `AND NOT EXISTS (SELECT 1 FROM ${t('tool_call_late_reports')} l WHERE l.org_id = c.org_id AND l.call_id = c.call_id))`;
  const win = `EXISTS (SELECT 1 FROM ${t('tool_calls')} c JOIN ${t('call_claims')} k ON k.org_id = c.org_id AND k.${d.id('kind')} = c.source_claim_kind `
    + `AND k.scope_kind = c.source_scope_kind AND k.scope_id = c.source_scope_id AND k.tool_name = c.source_tool_name AND k.key_hash = c.source_key_hash `
    + `WHERE c.org_id = ${a}org_id AND c.run_id = ${a}run_id AND c.window_pointed IS TRUE `
    + `AND (${st('k')} = 'running' OR ${failed('k')} OR (${st('k')} = 'suspended' AND k.attempts IS NOT NULL AND k.suspend_in_doubt IN ('running', 'failed'))) `
    + `AND NOT (k.declared_not_done IS NOT NULL AND k.declared_not_done_attempts IS NOT NULL AND k.declared_not_done_attempts = COALESCE(k.attempts, 1)) `
    + `AND NOT EXISTS (SELECT 1 FROM ${t('tool_call_late_reports')} l WHERE l.org_id = k.org_id AND l.claim_kind = 'idem' AND l.scope_kind = k.scope_kind `
    + `AND l.scope_id = k.scope_id AND l.claim_tool_name = k.tool_name AND l.claim_key_hash = k.key_hash))`;
  return `(${a}outcome = 'running' AND (${call} OR ${win}))`;
}

type Doc = Record<string, any>;
const whole = (v: unknown): number | null => (v === null || v === undefined ? null : readMongoWhole(v));

/** The rule on MongoDB, for a `runs` document `x`: the same listing and facts, read in `session` when given. */
export async function awaitsAnswerInMongo(coll: (s: string) => any, orgId: string, x: Doc, session?: unknown): Promise<boolean> {
  if ((x.outcome ?? null) !== 'running') return false;
  const ses = session ? { session } : {};
  const calls: Doc[] = await coll('tool_calls').find({ $and: [{ org_id: orgId }, { run_id: x.run_id }] }, ses).toArray();
  for (const c of calls) {
    if (c.window_pointed === true) {
      if ((c.source_scope_kind ?? null) === null) continue;
      const k: Doc | null = await coll('call_claims').findOne({ $and: [{ org_id: orgId }, { kind: c.source_claim_kind }, { scope_kind: c.source_scope_kind },
        { scope_id: c.source_scope_id }, { tool_name: c.source_tool_name }, { key_hash: c.source_key_hash }] }, ses);
      if (!k) continue;
      const attempts = whole(k.attempts);
      const declared = (k.declared_not_done ?? null) !== null && whole(k.declared_not_done_attempts) === (attempts ?? 1);
      if (!awaitsAnswer({ state: k.state, attempts, sideEffect: k.side_effect === true, didNotRun: k.did_not_run ?? null, inDoubtStatus: k.suspend_in_doubt ?? null, answeredNotRun: declared })) continue;
      const late = await coll('tool_call_late_reports').findOne({ $and: [{ org_id: orgId }, { claim_kind: 'idem' }, { scope_kind: k.scope_kind }, { scope_id: k.scope_id },
        { claim_tool_name: k.tool_name }, { claim_key_hash: k.key_hash }] }, { projection: { _id: 1 }, ...ses });
      if (!late) return true;
      continue;
    }
    if ((c.ord ?? null) === null || (c.source_scope_kind ?? null) !== null) continue;
    // A call-mode `suspended` row is kept by the suspended arm, as in SQL: its question is not read here.
    if (!awaitsAnswer({ state: c.state, attempts: whole(c.attempt), sideEffect: c.side_effect === true, didNotRun: c.did_not_run ?? null, inDoubtStatus: null, answeredNotRun: (c.declared_not_done ?? null) !== null })) continue;
    const late = await coll('tool_call_late_reports').findOne({ $and: [{ org_id: orgId }, { call_id: c.call_id }] }, { projection: { _id: 1 }, ...ses });
    if (!late) return true;
  }
  return false;
}
