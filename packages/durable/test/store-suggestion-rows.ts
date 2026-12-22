// Suggestions, lessons and lesson counters as the STORE holds them (B5-S4): seeded through the system ops (the same
// writes the engine makes), read back from them, the counter rows from the store's `counters` table (invisible to
// every operation once their lesson is gone).
import { scopeOf } from '../src/store-scope.js';
import { engineOf } from '../src/store/port.js';
import type { SqlEngine } from '../src/store/sql-dialect/dialect.js';
import type { EvidenceWrite } from '../src/store/system/types.js';
import { user } from '../src/contract/identity.js';

export async function sysOf(given: unknown) {
  const s = await scopeOf(given, 'suggestion-rows');
  return { sys: s.store.system, at: s.at, store: s.store, orgId: s.at.orgId ?? '' };
}

/** A run born through the store's admission (the evidence of a suggestion names a run that exists). */
export async function bornRun(given: unknown, runId: string, subject: string): Promise<void> {
  const s = await scopeOf(given, 'suggestion-rows');
  await s.store.admission.birthIfMissing({ ...s.at, runId, caller: user(subject) });
}

/** A personal suggestion, born with one evidence and (when `status` is not pending) decided as the engine decides it. */
export async function seedPersonal(
  given: unknown, suggId: string, subject: string, status: 'pending' | 'approved' | 'rejected' = 'pending',
  o: { evidence?: EvidenceWrite; rule?: string } = {},
): Promise<void> {
  const { sys, at } = await sysOf(given);
  const evidence = o.evidence ?? { runId: `r-${suggId}`, subjectId: subject };
  if (evidence.runId !== undefined) await bornRun(given, evidence.runId, subject);
  await sys.addSuggestion({
    ...at, suggId, scope: 'personal', ownerSubjectId: subject, rule: o.rule ?? `${subject} lives at 5 Elm St`, mechanism: 'm',
    evidence,
  });
  if (status !== 'pending') await sys.decideSuggestion({ ...at, suggId, approve: status === 'approved', by: 'op' });
}

/** An organization suggestion promoted from the personal suggestions of `supporters` (one citation each). */
export async function seedOrg(given: unknown, suggId: string, supporters: string[], status: 'pending' | 'approved' = 'pending', rule = 'org rule'): Promise<void> {
  const { sys, at } = await sysOf(given);
  const [first, ...rest] = supporters.map((subject, i) => ({ sourceSuggestionId: `src-${suggId}-${i}`, subjectId: subject }));
  await sys.addSuggestion({ ...at, suggId, scope: 'org', rule, mechanism: 'm', evidence: first! });
  for (const e of rest) await sys.addEvidence({ ...at, suggId, evidence: e });
  if (status === 'approved') await sys.decideSuggestion({ ...at, suggId, approve: true, by: 'op' });
}

/** Counts a lesson's injection the way a run's freeze does (`suggstats` counter of the lesson's key). */
export async function injectInto(given: unknown, runId: string, subject: string, lessonKeys: string[]): Promise<void> {
  const { sys, at } = await sysOf(given);
  await sys.freezeLessons({ ...at, runId, subjectId: subject, choose: async () => ({ ids: lessonKeys, text: 'block' }) });
}

/** The `counters` rows of a namespace: counter key, field, value (SQL stores). */
export async function counterRows(given: unknown, namespace: string): Promise<Array<{ key: string; field: string; value: number }>> {
  const { store, orgId } = await sysOf(given);
  const e = engineOf(store) as SqlEngine;
  if (e.family === 'mongo' as string) throw new Error('counterRows reads SQL stores');
  const d = e.dialect;
  const r = await e.query(`SELECT counter_key, field, ${d.id('value')} AS v FROM ${d.table('counters')} WHERE org_id = $1 AND namespace = $2 ORDER BY counter_key, field`, [orgId, namespace]);
  return (r.rows as Array<Record<string, unknown>>).map((x) => ({ key: String(x.counter_key), field: String(x.field), value: Number(x.v) }));
}
