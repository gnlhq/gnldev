// The system domain's rules that hold on every store, decided once: the `ext_records` namespace registry and the
// sweep's namespace map (THE SWEEP BY AGE), the engine-family refusal of a developer's counter, the audit line's id
// and its anonymised form, the lesson keys, and the split of a kept person record.
import { createHash, randomBytes } from 'node:crypto';
import type { KeyRing } from '../keys.js';

// ── the `ext_records` namespace registry (§7b; THE NAMESPACE TEST, P37) ──────────────────────────────

/** The documented namespaces of `ext_records` (§7b), and the `log:` family of every other `appendLog` namespace. */
export const EXT_NAMESPACES: readonly string[] = Object.freeze([
  'registry:pricing', 'registry:policy', 'registry:agent', 'studio:workflow', 'studio:agent', 'studio:alert',
  'lab:scenario', 'lab:exp', 'optimizer:exp', 'evals:dataset', 'evals:experiment', 'evals:memo', 'idem:conflict',
  'lesson', 'meta', 'legacy-working-memory',
]);

/** Whether a namespace is in the registry (a `log:<ns>` namespace is, for every non-empty `<ns>`). */
export function isRegisteredNamespace(ns: string): boolean {
  return EXT_NAMESPACES.includes(ns) || (ns.startsWith('log:') && ns.length > 4);
}

/** Where a sweep by age of today's namespace `ns` reads: the audit table, or `ext_records` rows (namespace and key prefix). */
export type SweepPlace =
  | { readonly table: 'audit_log' }
  | { readonly table: 'ext_records'; readonly parts: ReadonlyArray<{ readonly namespace: string; readonly keyPrefix: string }> };

/**
 * Today's namespaces whose records a registry namespace holds (§7b's list): `<today's ns>:<keyPrefix><record_key>`
 * is today's key, so the LogItem's `key` (`<ns>:<id>`) is rebuilt from the row.
 */
const REGISTRY_LOGS: Readonly<Record<string, ReadonlyArray<{ namespace: string; keyPrefix: string }>>> = Object.freeze({
  __alert__: [{ namespace: 'studio:alert', keyPrefix: '' }],
  __lab__: [{ namespace: 'lab:scenario', keyPrefix: 'scenario:' }, { namespace: 'lab:exp', keyPrefix: 'exp:' }],
  __optimizer__: [{ namespace: 'optimizer:exp', keyPrefix: 'exp:' }],
  'idem:conflict': [{ namespace: 'idem:conflict', keyPrefix: '' }],
  __agent_registry__: [{ namespace: 'registry:agent', keyPrefix: '' }],
  __studio_agent__: [{ namespace: 'studio:agent', keyPrefix: '' }],
});

/**
 * Today's namespaces whose records 0.19 keeps in a typed table of its own, each with the sweep that serves it
 * (§8 THE SWEEP BY AGE (4); CHANGELOG: `sweepLog` over such a namespace is refused). A run's own `<runId>:` keys are
 * told by a read of the run (ops.ts).
 */
const TYPED_LOGS: ReadonlyArray<readonly [RegExp, string]> = [
  [/^mem(?::|$)/, 'sweepThreads'],
  [/^(?:thread|resource|res|om|xthr)(?::|$)/, 'sweepThreads'],
  [/^__exec__(?::|$)/, 'sweepRuns'],
  [/^(?:qjob|qlane|qslot|qready|qdepth|qtype|__qworkers__)(?::|$)/, "the queue's sweep (`sweepJobs`)"],
  [/^sched(?::|$)/, "the scheduler's sweep (`sweepTriggers`)"],
  [/^(?:evt|evtdepth)(?::|$)/, "the events' sweep (`sweepEvents`)"],
  [/^(?:sugg|suggstats|lesson:res|kept:res|xid:res)(?::|$)/, 'the person and suggestion tables (an erasure, `decide`)'],
];

/** The typed table's sweep a namespace belongs to, or undefined. */
export function typedSweepOf(ns: string): string | undefined {
  for (const [re, sweep] of TYPED_LOGS) if (re.test(ns)) return sweep;
  return undefined;
}

/** Where today's namespace `ns` is swept (THE SWEEP BY AGE (1)–(3)); a typed namespace is refused before (ops.ts). */
export function sweepPlaceOf(ns: string): SweepPlace {
  if (ns === '__audit__') return { table: 'audit_log' };
  const reg = REGISTRY_LOGS[ns];
  if (reg) return { table: 'ext_records', parts: reg };
  return { table: 'ext_records', parts: [{ namespace: `log:${ns}`, keyPrefix: '' }] };
}

/** The sweep's batch (§8: batches of 1,000). */
export const SWEEP_BATCH = 1_000;

// ── a developer's counter: the engine families it refuses (§9f item 4) ─────────────────────────────

/**
 * The engine family a counter key names, or undefined (a developer's key). THE FAMILY MAP (`families.json`, built in
 * A0 from the inventory) is the source the plan names; until it is checked in, these are the families today's
 * `incrBy` callers write (`budget.ts:25` `__usage__`; `limits.ts:435,851` `<runId>:proc:__gnl_limits_…`;
 * `workflow.ts:1602` `<runId>:wf:…:attempts`; `suggestions.ts:335` `suggstats:`). The judge wires the map in its place.
 */
export function engineCounterFamily(key: string): string | undefined {
  if (key === '__usage__') return 'usage';
  if (key.startsWith('suggstats:')) return 'suggstats';
  if (/^[^:]+:proc:__gnl_/.test(key)) return 'limits';
  if (/^[^:]+:wf:.*:attempts$/.test(key)) return 'workflow attempts';
  return undefined;
}

/** The namespaces of `counters` (§7b). */
export const COUNTER_USER = 'user';
export const COUNTER_SUGGSTATS = 'suggstats';
export const INJECTED_FIELD = 'injected';

/** The plain sha256 of a text's UTF-8 bytes, raw (the counter's `key_hash`, `field_hash`). */
export const sha256 = (text: string): Buffer => createHash('sha256').update(text, 'utf8').digest();

// ── the audit trail ──────────────────────────────────────────────────────────────────────────────

/** An audit line's id: 128 random bits as hex (§7d). */
export const newAuditId = (): string => randomBytes(16).toString('hex');

/** The reason's limit, in characters (today the `x-gnl-reason` header, §7d). */
export const REASON_LIMIT = 300;

/** Studio's window (SU:2689): the newest `max(limit × 20, 500)` lines of the reader's scope. */
export const auditScan = (limit: number): number => Math.max(limit * 20, 500);

/** The tag of a person's id under THE KEY (`subject_hmac` of `erasures`, an anonymised `subject_id`). CHOSEN BY THE WRITER; the erasure package uses the same. */
export const SUBJECT_DIGEST_TAG = 'subject';
/** The tag of a person's thread or run id in an anonymised `target_id` (§7d, CHOSEN BY THE WRITER). */
export const TARGET_DIGEST_TAG = 'target';

/** `hmac:<key_id>:<digest>` of `id` under the current key (§7d). */
export function anonymised(keys: KeyRing, tag: string, orgId: string, id: string): string {
  const d = keys.digest(tag, orgId, id);
  return `hmac:${d.keyId}:${d.digest.toString('hex')}`;
}

/** The columns of an audit line the anonymisation rewrites (§7d). */
export interface AuditLineIds {
  readonly actor: string;
  readonly actingAs: string | null;
  readonly targetKind: string;
  readonly targetId: string;
  readonly subjectId: string | null;
  readonly reason: string | null;
  readonly detail: string | null;
}

/** An id already anonymised (`hmac:<key_id>:<digest>`): it is never digested twice. */
export const isAnonymised = (v: string | null): boolean => v !== null && v.startsWith('hmac:');

/**
 * THE ANONYMISED LINE (§7d, P7-6, P7-16, P7-19): every id of `subjectId` in `actor`, `acting_as`, `target_id` and
 * `subject_id` becomes its keyed digest (tag `subject`, `subject_id` holds the digest, not NULL), a thread or run
 * target its own (tag `target`), and `reason` and `detail` are scrubbed. `subjectId` absent (an organization's purge):
 * the line's own person, when it names one in clear, is the person. The one rule of the writer and of the erasure pass.
 */
export function anonymisedAuditLine<T extends AuditLineIds>(keys: KeyRing, orgId: string, subjectId: string | null, line: T): T {
  const who = subjectId ?? (line.subjectId !== null && !isAnonymised(line.subjectId) ? line.subjectId : null);
  const hid = who === null ? null : anonymised(keys, SUBJECT_DIGEST_TAG, orgId, who);
  const swap = (v: string | null) => (who !== null && v === who ? hid : v);
  const target = who !== null && line.targetId === who ? hid!
    : (line.targetKind === 'thread' || line.targetKind === 'run') && !isAnonymised(line.targetId) ? anonymised(keys, TARGET_DIGEST_TAG, orgId, line.targetId) : line.targetId;
  return { ...line, actor: swap(line.actor)!, actingAs: swap(line.actingAs), targetId: target, subjectId: hid ?? line.subjectId, reason: null, detail: null };
}

/**
 * THE ANONYMISED LINE OF A PURGED ORGANIZATION (§7 "purge an organization", P7-19): every id of one of the
 * organization's persons (`persons`, read before its rows go) in `actor`, `acting_as`, `target_id` and `subject_id`
 * becomes its own keyed digest, a thread or run target its digest, `reason` and `detail` scrubbed.
 */
export function anonymisedOrgAuditLine<T extends AuditLineIds>(keys: KeyRing, orgId: string, persons: ReadonlySet<string>, line: T): T {
  const swap = (v: string | null) => (v !== null && persons.has(v) && !isAnonymised(v) ? anonymised(keys, SUBJECT_DIGEST_TAG, orgId, v) : v);
  const target = persons.has(line.targetId) ? swap(line.targetId)!
    : (line.targetKind === 'thread' || line.targetKind === 'run') && !isAnonymised(line.targetId) ? anonymised(keys, TARGET_DIGEST_TAG, orgId, line.targetId) : line.targetId;
  const subject = line.subjectId !== null && !isAnonymised(line.subjectId) ? anonymised(keys, SUBJECT_DIGEST_TAG, orgId, line.subjectId) : line.subjectId;
  return { ...line, actor: swap(line.actor)!, actingAs: swap(line.actingAs), targetId: target, subjectId: subject, reason: null, detail: null };
}

// ── lessons (§9g.3 (6)) ──────────────────────────────────────────────────────────────────────────

/** The `ext_records` / `person_records` namespace of a lesson. */
export const LESSON_NAMESPACE = 'lesson';
export const personalLessonKey = (subjectId: string, suggId: string): string => `lesson:res:${subjectId}:${suggId}`;
export const orgLessonKey = (suggId: string): string => `lesson:org:${suggId}`;

// ── a kept person record (IN2) ───────────────────────────────────────────────────────────────────

/** Where today's `kept:res:<len>.<id>:<rest>` record lands: `lab:scenario:<agent>:<id>` splits, any other `<rest>` stays whole. */
export function personRecordPlace(rest: string): { readonly namespace: string; readonly key: string } {
  const LAB = 'lab:scenario:';
  if (rest.startsWith(LAB) && rest.length > LAB.length) return { namespace: 'lab:scenario', key: rest.slice(LAB.length) };
  return { namespace: '', key: rest };
}
