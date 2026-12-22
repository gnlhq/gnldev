// QUESTIONS AND DENIALS (plan A15c; design §4.3 `questions`, `call_denials`; §4.4 WHAT THE RUN HOLDS BESIDE THE ROW:
// `<run>:approval:<C>` → `questions` / `call_denials`), the step `legacy-questions`, after `legacy-runs` (a question
// is its run's and its call's). Each 0.18 run in the renamed `gnl_runs` (read by its key, page by page), its records
// by its key prefix, in ONE transaction per run (first wins on each row's key, so a kill resumes):
//   - A QUESTION: each `<run>:tool:<C>` record `suspended` whose `output.__gnl_suspend` is today's question (`Interrupt`,
//     `guard.ts:33-62`) becomes question 1 of its call (`call_address` = `<run>:tool:<C>`, its hash the sha256 of it):
//     `question_id` = the interrupt's `toolCallId` (`questionIdOf`), `call_id` = C, `prompt` = the interrupt whole,
//     `kind` = its `kind` (`outcome` for an outcome question, which carries `outcome: { key }` and no kind; an older
//     interrupt without a kind is its `needs`), `needs` = today's `needsOfSuspend` (`approval-authority.ts:99`), the
//     question's id today's `questionIdOf` (a re-ask's `~q<n>` id, else the call's), `twin_standing`, `in_doubt_status`,
//     `sem_prior_hash` (the prior's keyed digest, as `semantic_pairs` keys it), `asked_at` = `created_at` = the
//     record's write time, `subject_id` the run's. A NESTED suspension (`kind: 'nested'`, or an interrupt naming
//     `delegatedTo`: a sub-agent asked) is not a question of this run (U5, K4: the child's run holds and lists it): it is
//     written as the call's PROXY row, `kind = 'nested'`, never listed and never answered (an answer to the proxy is no
//     answer), so the parent's `suspended` call has its question row as every other suspension (ruling of 4 Dec 2026, S2.2 (a')).
//   - ITS ANSWER: the record `<run>:approval:<Q>` (`ApprovalRecord`, `run.ts:739-761`) of the question's id (or of
//     the call's id): `status = 'answered'`, `answer_decision` = `decision`, `answered_by`, `answered_as`,
//     `answer_grants` (absent: `approve`, as today reads it), `answer_request_hash`, `answered_at` = its `at`, `answer`
//     = `{ actor }` (the display part) when it names one. A SPENT slot (`__gnl_approval_spent`) is no answer.
//   - `listed` by LD8: `pending` or `answered` and (`kind = 'outcome'` or the run `suspended`).
//   - A "NO" WITH NO QUESTION (an approval record `decision: false` whose call has no question carried) →
//     `call_denials` (`denied_by`, `denied_as` = `answeredAs`, `actor`, `request_hash`, `at`). A BARE BOOLEAN record
//     (an approval row older than `ApprovalRecord`) is a decision as today's `decisionOf` reads it (`run.ts:771-778`).
//     A RECORD WITHOUT `answeredAs` (written before the field, or a bare boolean): no reader of today reads the field
//     back (`decisionOf` `run.ts:771-778` reads the decision, `grantOf` `run.ts:850-851` the grant; a "no" is never
//     authority-checked, "a no is everybody's", `approval-authority.ts:116`); the reader that gives such an answer its
//     standing is `grantOf`, which reads the absent field as the authorised answer's grant, `'approve'` ("it was given
//     under the rules then in force", `run.ts:750-754`), the grant `assertMayAnswer` gives only to
//     `answeredAs: 'staff'` (`approval-authority.ts:136, 146`), and an answerer nobody named is `staff`
//     (`answererOfCaller`, `approval-authority.ts:76`). So `denied_as = 'staff'` (the column is NOT NULL: an
//     "unknown" would need a nullable column, which the schema does not have). A "yes" with no question is not carried (today it releases nothing once its call moved
//     on), and is listed.
import { createHash } from 'node:crypto';
import { needsOfSuspend } from '../../approval-authority.js';
import { questionIdOf } from '../../call-identity.js';
import type { Engine } from '../port.js';
import type { KeyRing } from '../keys.js';
import { firstWinsInsert, lockedRead, mongoInsertIfAbsent } from '../sql-helpers.js';
import { mongoBytes, mongoLong } from '../mongo-engine.js';
import { carriedTime, scopeOf } from './carry.js';
import { journalValue, legacyTableExists, readLegacyPage, readLegacyRange, LEGACY_PAGE } from './legacy.js';
import type { ExactTime } from '../time.js';
import { payloadText } from '../values.js';
import { recordMovedMongo, recordMovedSql } from './moved-keys.js';

export interface QuestionsReport {
  readonly questions: number;
  readonly answered: number;
  readonly denials: number;
  /** Nested suspensions (a sub-agent's question, held by the child's run), by record key: written as `nested` proxy rows, not counted in `questions`. */
  readonly nested: readonly string[];
  /** Approval records with no question to answer that are not a "no" (a yes, a spent slot), by key. */
  readonly droppedApprovals: readonly string[];
}

const KINDS = new Set(['guard', 'confirm', 'approve', 'duplicate', 'semantic', 'taint', 'outcome']);
const TWINS = new Set(['none', 'in-flight', 'completed']);
/** A call record's states that answer the call for good: nothing asks it again. */
const SETTLED = new Set(['succeeded', 'denied', 'reflected', 'refused']);
const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const obj = (v: unknown): Record<string, unknown> | undefined => (v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined);
const sha256 = (s: string): Buffer => createHash('sha256').update(s, 'utf8').digest();

interface QuestionPlan {
  address: string; questionId: string; callId: string; kind: string; needs: string; prompt: unknown; at: number;
  twin: string | null; inDoubt: string | null; semPrior: Buffer | null; answer?: Answer;
  /** A settled call's carried answer: never listed (its call is not waiting). */
  unlisted?: true;
}
interface Answer { decision: boolean; by: string | null; as: string | null; grants: string; requestHash: Buffer | null; at: number; actor: string | null }
interface DenialPlan { address: string; by: string | null; as: string; actor: string | null; requestHash: Buffer | null; at: number }

/** The approval records this module places (they are not counted as `deferred` by `legacy-runs`). */
export const placesQuestionRecord = (rest: string): boolean => rest.startsWith('approval:');

/** The class an answer is read under when its record carries none (see the file's head: today's `grantOf`, `run.ts:850-851`). */
const ABSENT_ANSWERED_AS = 'staff';

function answerOf(v: unknown, createdAt: number): Answer | undefined {
  // A bare boolean is a decision (`decisionOf`, `run.ts:772`), with nothing else recorded.
  if (typeof v === 'boolean') return { decision: v, by: null, as: null, grants: 'approve', requestHash: null, at: createdAt, actor: null };
  const a = obj(v);
  if (!a || typeof a.decision !== 'boolean' || a.__gnl_approval_spent === true) return undefined;
  const rh = str(a.requestHash);
  return {
    decision: a.decision, by: str(a.answeredBy), as: str(a.answeredAs), grants: str(a.grants) ?? 'approve',
    requestHash: rh && /^([0-9a-f]{2})+$/.test(rh) ? Buffer.from(rh, 'hex') : null, at: num(a.at) ?? createdAt, actor: str(a.actor),
  };
}

/** The run's questions and denials planned from its records (see the file's head). */
function planRun(keys: KeyRing, runId: string, recs: Array<{ rest: string; value: unknown; createdAt: number; key: string }>, out: { nested: string[]; droppedApprovals: string[] }) {
  const approvals = new Map<string, { value: unknown; createdAt: number; key: string }>();
  for (const r of recs) if (r.rest.startsWith('approval:')) approvals.set(r.rest.slice('approval:'.length), r);
  const used = new Set<string>();
  const questions: QuestionPlan[] = [];
  // The approval records a question's answer or a denial holds (moved-keys.ts); a spent slot or a dropped "yes" stays.
  const moved: string[] = [];
  for (const r of recs) {
    if (!r.rest.startsWith('tool:')) continue;
    const c = r.rest.slice('tool:'.length);
    const v = obj(r.value);
    const q = obj(obj(v?.output)?.__gnl_suspend);
    if (v?.status !== 'suspended' || !q) continue;
    if (q.kind === 'nested' || q.delegatedTo !== undefined) {
      // The proxy row: never listed, carries no answer (an answer given to the proxy's id is no answer).
      out.nested.push(r.key);
      questions.push({ address: `${runId}:tool:${c}`, questionId: questionIdOf(c, q), callId: c, kind: 'nested', needs: needsOfSuspend(q), prompt: q, at: r.createdAt, twin: null, inDoubt: null, semPrior: null });
      continue;
    }
    const questionId = questionIdOf(c, q);
    const needs = needsOfSuspend(q);
    const kind = q.outcome !== undefined ? 'outcome' : str(q.kind) && KINDS.has(q.kind as string) ? (q.kind as string) : needs;
    const ap = approvals.get(questionId) ?? approvals.get(c);
    if (ap) used.add(ap === approvals.get(questionId) ? questionId : c);
    if (ap && answerOf(ap.value, ap.createdAt)) moved.push(ap.key);
    const prior = str(obj(q.semPair)?.priorHash);
    questions.push({
      address: `${runId}:tool:${c}`, questionId, callId: c, kind, needs, prompt: q, at: r.createdAt,
      twin: str(q.twin) && TWINS.has(q.twin as string) ? (q.twin as string) : null, inDoubt: str(obj(q.inDoubt)?.status),
      semPrior: prior && /^[0-9a-f]{16}$/.test(prior) ? keys.claimDigest(prior) : null, ...(ap ? { answer: answerOf(ap.value, ap.createdAt) } : {}),
    });
  }
  // A "YES" WHOSE CALL IS SETTLED FOR GOOD (it was asked, answered yes, and ran: its record no longer holds the question):
  // the answer is the call's settled answer, carried as its question 1, `answered` and not listed. Without it the run
  // holds no answer for the call, and the same answer sent again was compared as new content (K-7b B66/B67: an answer
  // recorded before the request fingerprint is never compared). The question's own prompt was overwritten by the call's
  // result in 0.18, so the row's prompt names only what the records still hold (the call, its tool, the kind). A call
  // still `running`, `failed` or with no record is not settled: its "yes" is not carried (it may be asked again).
  const settled = new Map<string, Record<string, unknown>>();
  for (const r of recs) {
    if (!r.rest.startsWith('tool:')) continue;
    const v = obj(r.value);
    if (v && SETTLED.has(String(v.status))) settled.set(r.rest.slice('tool:'.length), v);
  }
  for (const [id, ap] of approvals) {
    if (used.has(id)) continue;
    const a = answerOf(ap.value, ap.createdAt);
    if (!a || a.decision !== true) continue;
    const c = settled.has(id) ? id : [...settled.keys()].find((k) => questionIdOf(k, { toolCallId: id }) === id);
    if (c === undefined) continue;
    used.add(id);
    moved.push(ap.key);
    const needs = a.grants === 'confirm' ? 'confirm' : 'approve';
    const toolName = str(settled.get(c)!.toolName);
    questions.push({
      address: `${runId}:tool:${c}`, questionId: id, callId: c, kind: needs, needs, prompt: { toolCallId: id, kind: needs, needs, ...(toolName ? { toolName } : {}) },
      at: a.at, twin: null, inDoubt: null, semPrior: null, answer: a, unlisted: true,
    });
  }
  const denials: DenialPlan[] = [];
  for (const [c, ap] of approvals) {
    if (used.has(c)) continue;
    const a = answerOf(ap.value, ap.createdAt);
    if (a && a.decision === false) moved.push(ap.key);
    if (a && a.decision === false) denials.push({ address: `${runId}:tool:${c}`, by: a.by, as: a.as ?? ABSENT_ANSWERED_AS, actor: a.actor, requestHash: a.requestHash, at: a.at });
    else out.droppedApprovals.push(ap.key);
  }
  return { questions, denials, moved };
}

/** The step `legacy-questions` (see the file's head). */
export async function moveLegacyQuestions(engine: Engine, keys: KeyRing): Promise<QuestionsReport> {
  const out = { questions: 0, answered: 0, denials: 0, nested: [] as string[], droppedApprovals: [] as string[] };
  if (!(await legacyTableExists(engine, 'runs'))) return out;
  const t = (ms: number): ExactTime => carriedTime(engine, ms);
  let after: unknown[] | undefined;
  do {
    const page = await readLegacyPage(engine, 'runs', after, LEGACY_PAGE);
    for (const row of page.rows) {
      const full = String(row.run_id);
      const { orgId, rest: runId } = scopeOf(full);
      const prefix = `${full}:`;
      const recs = (await readLegacyRange(engine, 'run_journal', prefix)).map((r) => ({ key: String(r.key), rest: String(r.key).slice(prefix.length), value: journalValue(r), createdAt: Number(r.created_at ?? 0) }));
      const { questions, denials, moved } = planRun(keys, runId, recs, out);
      if (!questions.length && !denials.length) continue;
      const listed = (kind: string, suspended: boolean) => kind !== 'nested' && (kind === 'outcome' || suspended);
      const won = engine.family === 'mongo'
        ? await engine.transaction(async (tx) => {
          const run = await tx.coll('runs').findOne({ org_id: orgId, run_id: runId }, { session: tx.session });
          if (!run) return [0, 0, 0];
          let n = 0, a = 0, dn = 0;
          for (const q of questions) {
            const ans = q.answer;
            const r = await mongoInsertIfAbsent(tx, { table: 'questions', key: { org_id: orgId, run_id: runId, call_address_hash: mongoBytes(sha256(q.address)), question_no: mongoLong('question_no', 1) }, values: {
              call_address: q.address, question_id: q.questionId, call_id: q.callId, subject_id: run.subject_id ?? null, kind: q.kind, status: ans ? 'answered' : 'pending', needs: q.needs,
              prompt: payloadText(q.prompt), asked_at: t(q.at), created_at: t(q.at), listed: !q.unlisted && listed(q.kind, run.status === 'suspended'),
              sem_prior_hash: q.semPrior ? mongoBytes(q.semPrior) : null, twin_standing: q.twin, in_doubt_status: q.inDoubt,
              answer_decision: ans ? ans.decision : null, answered_by: ans?.by ?? null, answered_as: ans?.as ?? null, answer_grants: ans ? ans.grants : null,
              answer_request_hash: ans?.requestHash ? mongoBytes(ans.requestHash) : null, answered_at: ans ? t(ans.at) : null, answer: ans?.actor ? { actor: ans.actor } : null,
            } });
            if (r === 'inserted' && q.kind !== 'nested') { n++; if (ans) a++; }
          }
          for (const x of denials) {
            if ((await mongoInsertIfAbsent(tx, { table: 'call_denials', key: { org_id: orgId, run_id: runId, call_address_hash: mongoBytes(sha256(x.address)) }, values: {
              call_address: x.address, denied_by: x.by, denied_as: x.as, actor: x.actor, request_hash: x.requestHash ? mongoBytes(x.requestHash) : null, at: t(x.at),
            } })) === 'inserted') dn++;
          }
          await recordMovedMongo(tx, moved);
          return [n, a, dn];
        }, { label: 'upgrade.questions' })
        : await engine.transaction(async (tx) => {
          const d = tx.dialect;
          const run = await lockedRead(tx, { table: 'runs', key: { org_id: orgId, run_id: runId }, mode: 'shared', columns: ['subject_id', 'status'] });
          if (!run) return [0, 0, 0];
          const suspended = d.readText(run.status) === 'suspended';
          let n = 0, a = 0, dn = 0;
          for (const q of questions) {
            const ans = q.answer;
            const r = await firstWinsInsert(tx, { table: 'questions', key: { org_id: orgId, run_id: runId, call_address_hash: d.bindBytes(sha256(q.address)), question_no: d.bindInt(1) }, values: {
              call_address: q.address, question_id: q.questionId, call_id: q.callId, subject_id: d.readText(run.subject_id), kind: q.kind, status: ans ? 'answered' : 'pending', needs: q.needs,
              prompt: payloadText(q.prompt), asked_at: t(q.at), created_at: t(q.at), listed: !q.unlisted && listed(q.kind, suspended),
              sem_prior_hash: q.semPrior ? d.bindBytes(q.semPrior) : null, twin_standing: q.twin, in_doubt_status: q.inDoubt,
              answer_decision: ans ? ans.decision : null, answered_by: ans?.by ?? null, answered_as: ans?.as ?? null, answer_grants: ans ? ans.grants : null,
              answer_request_hash: ans?.requestHash ? d.bindBytes(ans.requestHash) : null, answered_at: ans ? t(ans.at) : null, answer: ans?.actor ? JSON.stringify({ actor: ans.actor }) : null,
            } });
            if (r === 'inserted' && q.kind !== 'nested') { n++; if (ans) a++; }
          }
          for (const x of denials) {
            if ((await firstWinsInsert(tx, { table: 'call_denials', key: { org_id: orgId, run_id: runId, call_address_hash: d.bindBytes(sha256(x.address)) }, values: {
              call_address: x.address, denied_by: x.by, denied_as: x.as, actor: x.actor, request_hash: x.requestHash ? d.bindBytes(x.requestHash) : null, at: t(x.at),
            } })) === 'inserted') dn++;
          }
          await recordMovedSql(tx, moved);
          return [n, a, dn];
        }, { label: 'upgrade.questions' });
      out.questions += won[0]!; out.answered += won[1]!; out.denials += won[2]!;
    }
    after = page.next;
  } while (after !== undefined);
  return out;
}
