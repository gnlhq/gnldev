// A CALL THAT AWAITS A PERSON'S ANSWER (ruling R21: one predicate). `pendingWork` lists such a call (in doubt, or
// `running` with a live holder, which only the caller's liveness tells apart), and retention keeps the run that holds
// it. Both read the same `tool_calls` facts through the rule below, so they cannot disagree:
//
//   THE LISTED ROW of a call: a call-mode row (`ord` set, no `source_*`) by its own state; a pointer
//   (`window_pointed`) by THE ROW its `source_*` names in `call_claims` (a row that is gone lists nothing); a mirror,
//   a seat and a PARK ROW list nothing. Over that row: `running`; or `failed`, side-effecting, not a plain "did not
//   run"; or `suspended` with an outcome question over its attempt (`inDoubt` status `running`/`failed`) — not answered
//   "it did not run" for its attempt, with no late report beside it (the effect happened). `pendingWork` reads an open
//   run alone (R21 (1)). A DELETION NOBODY ASKED FOR READS EVERY RUN BUT A COMPLETED ONE (`ended`; the owner's ruling of
//   27 Dec 2026, later than R21): a cancel or a failure does not tell what a call left in the middle did, and the run's rows
//   are what is left to tell it by. A run that COMPLETED gave its answer with that call's error in view: nobody is owed one.
//
//   A WORKFLOW STEP IN DOUBT, by the same rule (28 Dec 2026): a workflow run's `steps` row of kind `workflow` with no output
//   whose claim is `running` or `failed`. Only a step marked `sideEffect` ever has such a row (a plain step's row is its
//   output; a retry's counter is `released`), and a person's verdict leaves neither: "it happened" writes the output, "it
//   did not happen" `released`. Whether a `running` claim is a body still at work is its reader's to ask, as for a call.
//
// The forms: `doubtForm` (JS facts; `pendingWork` and the MongoDB reader), `awaitsAnswerSql` (one SQL condition,
// inside the statement that reads it), `awaitsAnswerInMongo` (the same reads in the caller's session); and the calls and
// steps themselves, for one run (`doubtCallsSql` with `doubtStepsSql`, `doubtCallsInMongo`), which a refused deletion counts.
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
 * (`ended`: anything but `completed`) and one of its listed rows, or a step of a workflow, awaits an answer. A call-mode `suspended` row's question lives in its payload, which SQL
 * does not read: such a row counts toward `suspended_count`, so its run is kept by the suspended arm (`waitsCond`).
 */
export function awaitsAnswerSql(d: SqlDialect, a: string, ended = false): string {
  const { call, win } = doubtRows(d, `${a}org_id`, `${a}run_id`);
  return `(${holds(a, ended)} AND (EXISTS (SELECT 1 ${call}) OR EXISTS (SELECT 1 ${win}) OR (${a}${d.id('kind')} = 'workflow' AND EXISTS (SELECT 1 ${doubtStepRows(d, `${a}org_id`, `${a}run_id`)}))))`;
}

/** The states of a workflow step's claim that say its body may have reached the effect, over a row with no output. */
export const STEP_IN_DOUBT = ['running', 'failed'] as const;

/** A workflow run's steps in doubt (`org` and `run` as the statement names them), read through the run's own key range. */
export function doubtStepRows(d: SqlDialect, org: string, run: string): string {
  return `FROM ${d.table('steps')} s WHERE s.org_id = ${org} AND s.owner_kind = 'run' AND s.owner_id = ${run} AND ${stepInDoubt(d)}`;
}
/** The rule on one `steps` row `s`. */
export const stepInDoubt = (d: SqlDialect): string => `s.${d.id('kind')} = 'workflow' AND s.payload IS NULL AND s.${d.id('state')} IN (${STEP_IN_DOUBT.map((x) => `'${x}'`).join(', ')})`;
/** How long a step's claim is presumed in flight when its row names no life of its own (@gnldev/workflow's `claimTtlMs`). */
export const STEP_CLAIM_TTL_MS = 60_000;

/** The same rows of `runIds` on MongoDB. */
export const doubtStepFilter = (orgId: string, runIds: readonly string[]): Doc => ({
  $and: [{ org_id: orgId }, { owner_kind: 'run' }, { owner_id: { $in: [...runIds] } }, { kind: 'workflow' }, { payload: null }, { state: { $in: [...STEP_IN_DOUBT] } }],
});

/** The runs whose calls are read: the open ones, or (`ended`) every one that did not complete. */
const holds = (a: string, ended: boolean): string => (ended ? `(${a}outcome IS NULL OR ${a}outcome <> 'completed')` : `${a}outcome = 'running'`);

/** The `call_id`s of one run (`$1` its organization, `$2` its id) that await an answer, by the same rule. */
export function doubtCallsSql(d: SqlDialect, ended = false): string {
  const { call, win } = doubtRows(d, '$1', '$2');
  const running = `EXISTS (SELECT 1 FROM ${d.table('runs')} r WHERE r.org_id = $1 AND r.run_id = $2 AND ${holds('r.', ended)})`;
  return `SELECT c.call_id ${call} AND ${running} UNION SELECT c.call_id ${win} AND ${running}`;
}

/** The `step_key`s of one workflow run (`$1`, `$2` as above) that await an answer, by the same rule. A statement of its own: the two keys are of different types. */
export function doubtStepsSql(d: SqlDialect, ended = false): string {
  return `SELECT s.step_key ${doubtStepRows(d, '$1', '$2')} AND EXISTS (SELECT 1 FROM ${d.table('runs')} r WHERE r.org_id = $1 AND r.run_id = $2 AND r.${d.id('kind')} = 'workflow' AND ${holds('r.', ended)})`;
}

/** The rule's two row sets of a run (`org` and `run` as the statement names them): its call-mode rows, and its pointers by THE ROW each names. */
function doubtRows(d: SqlDialect, org: string, run: string): { call: string; win: string } {
  const t = (s: string) => d.table(s);
  const st = (x: string) => `${x}.${d.id('state')}`;
  const failed = (x: string) => `(${st(x)} = 'failed' AND ${x}.side_effect IS TRUE AND ${x}.did_not_run IS NOT TRUE)`;
  const call = `FROM ${t('tool_calls')} c WHERE c.org_id = ${org} AND c.run_id = ${run} AND c.window_pointed IS NOT TRUE `
    + `AND c.ord IS NOT NULL AND c.source_scope_kind IS NULL AND (${st('c')} = 'running' OR ${failed('c')}) AND c.declared_not_done IS NULL `
    + `AND NOT EXISTS (SELECT 1 FROM ${t('tool_call_late_reports')} l WHERE l.org_id = c.org_id AND l.call_id = c.call_id)`;
  const win = `FROM ${t('tool_calls')} c JOIN ${t('call_claims')} k ON k.org_id = c.org_id AND k.${d.id('kind')} = c.source_claim_kind `
    + `AND k.scope_kind = c.source_scope_kind AND k.scope_id = c.source_scope_id AND k.tool_name = c.source_tool_name AND k.key_hash = c.source_key_hash `
    + `WHERE c.org_id = ${org} AND c.run_id = ${run} AND c.window_pointed IS TRUE `
    + `AND (${st('k')} = 'running' OR ${failed('k')} OR (${st('k')} = 'suspended' AND k.attempts IS NOT NULL AND k.suspend_in_doubt IN ('running', 'failed'))) `
    + `AND NOT (k.declared_not_done IS NOT NULL AND k.declared_not_done_attempts IS NOT NULL AND k.declared_not_done_attempts = COALESCE(k.attempts, 1)) `
    + `AND NOT EXISTS (SELECT 1 FROM ${t('tool_call_late_reports')} l WHERE l.org_id = k.org_id AND l.claim_kind = 'idem' AND l.scope_kind = k.scope_kind `
    + `AND l.scope_id = k.scope_id AND l.claim_tool_name = k.tool_name AND l.claim_key_hash = k.key_hash)`;
  return { call, win };
}

type Doc = Record<string, any>;
const whole = (v: unknown): number | null => (v === null || v === undefined ? null : readMongoWhole(v));

/** The rule on MongoDB, for a `runs` document `x`: the same listing and facts, read in `session` when given. */
export async function awaitsAnswerInMongo(coll: (s: string) => any, orgId: string, x: Doc, session?: unknown, ended = false): Promise<boolean> {
  return (await doubtCallsInMongo(coll, orgId, x, session, true, ended)).length > 0;
}

/** The `call_id`s of the run's calls, and the `step_key`s of a workflow's steps, that await an answer (`first`: at most one). */
export async function doubtCallsInMongo(coll: (s: string) => any, orgId: string, x: Doc, session?: unknown, first = false, ended = false): Promise<string[]> {
  if (ended ? x.outcome === 'completed' : (x.outcome ?? null) !== 'running') return [];
  const out: string[] = [];
  const ses = session ? { session } : {};
  if (x.kind === 'workflow') {
    const steps: Doc[] = await coll('steps').find(doubtStepFilter(orgId, [x.run_id]), { projection: { step_key: 1 }, ...(first ? { limit: 1 } : {}), ...ses }).toArray();
    out.push(...steps.map((s) => s.step_key as string));
    if (first && out.length) return out;
  }
  const calls: Doc[] = await coll('tool_calls').find({ $and: [{ org_id: orgId }, { run_id: x.run_id }] }, ses).toArray();
  for (const c of calls) {
    if (first && out.length) return out;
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
      if (!late) out.push(c.call_id as string);
      continue;
    }
    if ((c.ord ?? null) === null || (c.source_scope_kind ?? null) !== null) continue;
    // A call-mode `suspended` row is kept by the suspended arm, as in SQL: its question is not read here.
    if (!awaitsAnswer({ state: c.state, attempts: whole(c.attempt), sideEffect: c.side_effect === true, didNotRun: c.did_not_run ?? null, inDoubtStatus: null, answeredNotRun: (c.declared_not_done ?? null) !== null })) continue;
    const late = await coll('tool_call_late_reports').findOne({ $and: [{ org_id: orgId }, { call_id: c.call_id }] }, { projection: { _id: 1 }, ...ses });
    if (!late) out.push(c.call_id as string);
  }
  return out;
}
