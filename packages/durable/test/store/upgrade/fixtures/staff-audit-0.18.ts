// FROZEN COPY of packages/auth-ee/src/audit.ts as it was before B10 (commit 69a94ac5^): the 0.18 journal audit sink and reader
// that the upgrade test writes its 0.18 world with (the live module now runs on the new store). Not for use outside this test.
// Audit log. Writes the OUTCOME of every request a host reports (see @gnldev/auth `onDecision`) to a
// sink (compliance/security), and FGA's resource decisions next to it.
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { AccessDecision, PrincipalKind, RefusalReason } from '@gnldev/auth';
// To avoid coupling to @gnldev/durable, the minimal JournalLike type from user-store.ts is used.
import type { JournalLike } from './staff-user-store-0.18.js';
import { refuseUnknownNames } from '@gnldev/options';
import { AUDIT_SECRET_NAMES } from '../../../../../auth-ee/src/option-names.js';

export interface AuditEvent {
  ts: number;
  principalId?: string;
  /**
   * WHAT the caller was (@gnldev/auth `callerKind`). An end user named `ops` and the operator `ops`
   * carry the same `principalId`; without this the two wrote identical rows.
   */
  kind: PrincipalKind | 'unnamed';
  /**
   * The principal's organization (see `Principal.orgId`). This event is written to the journal
   * under the `orgId` name (createJournalAuditSink).
   */
  orgId?: string;
  path: string;
  method: string;
  action: 'read' | 'write';
  /** The fine-grained permission the host asked, when it asked one. */
  permission?: string;
  /** What the caller GOT — false for every refusal, including one answered as a 404. */
  allowed: boolean;
  /** Why it was refused (see @gnldev/auth `RefusalReason`). Absent when allowed. */
  reason?: RefusalReason;
  /** The refusing rule's own words, when it gave any. */
  detail?: string;
  /** The HTTP status the caller got. Absent on an FGA row, which is a check, not an answer. */
  status?: number;
  /** Which sink instance wrote this row (random per `createJournalAuditSink` call). Stamped by the sink. */
  writer?: string;
  /** This row's position in its writer's sequence, from 0. Stamped by the sink. */
  seq?: number;
  /**
   * Tamper-evidence MAC, present only when the sink has a `secret`. It covers every field above AND
   * the row's journal id, so a row that was edited, forged, copied to another key or moved between keys
   * fails verification. See `verifyJournalAudit` for what a MAC cannot detect.
   */
  mac?: string;
  /** Read-time only (never persisted): set by readJournalAudit when a `secret` is supplied. */
  integrity?: 'ok' | 'tampered';
}

/**
 * The shortest MAC secret accepted, in bytes — the same floor as the SSO/subject-token secrets
 * (@gnldev/auth `MIN_SUBJECT_SECRET_BYTES`). An empty secret used to switch the MAC off without a word,
 * and a one-character one was accepted.
 */
export const MIN_AUDIT_SECRET_BYTES = 32;

function assertAuditSecret(secret: unknown): asserts secret is string {
  if (typeof secret !== 'string' || Buffer.byteLength(secret, 'utf8') < MIN_AUDIT_SECRET_BYTES) {
    throw new Error(
      `@gnldev/auth-ee: the audit MAC secret must be at least ${MIN_AUDIT_SECRET_BYTES} bytes ` +
      '(an empty or short secret would make the trail forgeable). Omit `secret` for an unsigned trail.',
    );
  }
}

/** Canonical serialization of what the MAC covers: the row's id, then its fields (stable order). */
function canonicalAudit(e: AuditEvent, id: string): string {
  return JSON.stringify([
    'gnl-audit-v2', id, e.writer ?? null, e.seq ?? null, e.ts, e.principalId ?? null, e.kind ?? null, e.orgId ?? null,
    e.path, e.method, e.action, e.permission ?? null, e.allowed, e.reason ?? null, e.detail ?? null, e.status ?? null,
  ]);
}

/** The tamper-evidence MAC for the row stored under `id` (HMAC-SHA256; the id is the key without `AUDIT_PRE`). */
export function auditMac(event: AuditEvent, secret: string, id: string): string {
  assertAuditSecret(secret);
  return createHmac('sha256', secret).update(canonicalAudit(event, id)).digest('hex');
}

/** True iff `event.mac` is present and matches the row stored under `id` (constant-time). */
export function verifyAuditEvent(event: AuditEvent, secret: string, id: string): boolean {
  if (!event.mac) return false;
  const expected = auditMac(event, secret, id);
  const a = Buffer.from(event.mac, 'hex');
  const b = Buffer.from(expected, 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
}

export interface AuditSink {
  write(event: AuditEvent): void | Promise<void>;
}

/** Simple sink that writes to the console (in a real product it would go to DB/file/SIEM). */
export function consoleAuditSink(): AuditSink {
  return {
    write(event) {
      // eslint-disable-next-line no-console
      console.log(
        `[audit] ${event.allowed ? 'ALLOW' : 'DENY '} ${event.method} ${event.path}` +
        `${event.status !== undefined ? ` ${event.status}` : ''}${event.reason ? ` reason=${event.reason}` : ''} ` +
        `${event.kind}=${event.principalId ?? '-'} org=${event.orgId ?? '-'}`,
      );
    },
  };
}

/** Key prefix for every audit event in the journal (same USER_PRE/TOKEN_PRE pattern as user-store.ts). */
export const AUDIT_PRE = '__eeaudit__:';

/**
 * Journal-backed PERSISTENT sink: writes each event under `__eeaudit__:<ts>-<writer>-<seq>`.
 *
 * `writer` is random per sink and `seq` counts from 0, so rows from many workers never collide and
 * need no coordination — which is why this is a per-writer sequence and not a hash chain (a chain
 * needs one global "previous row", and many workers write at once). With a `secret`, each row's MAC
 * binds its id, writer and seq; `verifyJournalAudit` reads the gaps.
 */
export function createJournalAuditSink(journal: JournalLike, opts: { secret?: string } = {}): AuditSink {
  refuseUnknownNames('createJournalAuditSink', opts, AUDIT_SECRET_NAMES);
  if (opts.secret !== undefined) assertAuditSecret(opts.secret);
  const writer = randomBytes(6).toString('hex');
  let seq = 0;
  return {
    async write(event) {
      const n = seq++;
      const id = `${event.ts.toString(36)}-${writer}-${n.toString(36)}`;
      const row: AuditEvent = { ...event, writer, seq: n };
      const record: AuditEvent = opts.secret ? { ...row, mac: auditMac(row, opts.secret, id) } : row;
      await journal.put(AUDIT_PRE + id, record);
    },
  };
}

async function readRows(journal: JournalLike): Promise<Array<{ id: string; ev: AuditEvent }>> {
  if (typeof journal.listKeys !== 'function') return [];
  const keys = await journal.listKeys(AUDIT_PRE).catch(() => [] as string[]);
  const out: Array<{ id: string; ev: AuditEvent }> = [];
  for (const k of keys) {
    const ev = (await journal.get<AuditEvent>(k).catch(() => null)) ?? null;
    if (ev && typeof ev === 'object' && typeof ev.ts === 'number') out.push({ id: k.slice(AUDIT_PRE.length), ev });
  }
  return out;
}

/**
 * Reads all events written with `createJournalAuditSink` (newest first). Requires `listKeys`.
 * If `orgId` is given, only that organization's events are returned (to prevent one organization
 * from seeing another's audit trail — organization-less/operator events, e.g. when principal.orgId
 * is absent, are excluded).
 */
export async function readJournalAudit(journal: JournalLike, orgId?: string, opts: { secret?: string } = {}): Promise<AuditEvent[]> {
  refuseUnknownNames('readJournalAudit', opts, AUDIT_SECRET_NAMES);
  if (opts.secret !== undefined) assertAuditSecret(opts.secret);
  const out: AuditEvent[] = [];
  for (const { id, ev } of await readRows(journal)) {
    if (orgId != null && ev.orgId !== orgId) continue;
    // When a secret is supplied, MARK (never silently drop) integrity — a tampered/forged record stays
    // visible to the auditor flagged as such. A COPY, so the flag never mutates the stored record.
    out.push(opts.secret ? { ...ev, integrity: verifyAuditEvent(ev, opts.secret, id) ? 'ok' : 'tampered' } : ev);
  }
  return out.sort((a, b) => b.ts - a.ts);
}

export interface AuditVerification {
  /** Rows read. */
  total: number;
  /** Rows whose MAC verified. */
  ok: number;
  /** Ids (keys without `AUDIT_PRE`) of rows that failed: edited, forged, unsigned, copied or moved. */
  tampered: string[];
  /** Per writer, the sequence numbers missing BETWEEN verified rows: a row deleted from the middle. */
  gaps: Array<{ writer: string; missing: number[] }>;
}

/**
 * Checks the whole trail with the MAC secret.
 *
 * DETECTED: a row edited or forged (MAC), a row copied or moved to another key (the MAC binds the id),
 * a row deleted from the middle of a writer's sequence (a gap).
 *
 * NOT DETECTED, and no MAC can: the LAST rows of a writer deleted (nothing comes after them to show the
 * gap), or every row of a writer deleted. That needs an anchor outside the journal — e.g. shipping each
 * writer's latest `seq` to a separate log. A write that failed also leaves a gap, so a gap is evidence
 * to investigate, not proof of deletion.
 */
export async function verifyJournalAudit(journal: JournalLike, secret: string): Promise<AuditVerification> {
  assertAuditSecret(secret);
  const rows = await readRows(journal);
  const tampered: string[] = [];
  const seqs = new Map<string, Set<number>>();
  for (const { id, ev } of rows) {
    if (!verifyAuditEvent(ev, secret, id)) { tampered.push(id); continue; }
    if (typeof ev.writer === 'string' && typeof ev.seq === 'number') {
      let set = seqs.get(ev.writer);
      if (!set) seqs.set(ev.writer, (set = new Set()));
      set.add(ev.seq);
    }
  }
  const gaps: AuditVerification['gaps'] = [];
  for (const [writer, set] of seqs) {
    const max = Math.max(...set);
    const missing: number[] = [];
    for (let i = 0; i < max; i++) if (!set.has(i)) missing.push(i);
    if (missing.length) gaps.push({ writer, missing });
  }
  return { total: rows.length, ok: rows.length - tampered.length, tampered, gaps };
}

/** Writes a request's outcome to the sink — what `createEnterpriseAuth`'s `onDecision` calls. */
export function recordDecision(sink: AuditSink, decision: AccessDecision): void | Promise<void> {
  const { principal } = decision;
  return sink.write({
    ts: Date.now(),
    ...(principal?.id !== undefined ? { principalId: principal.id } : {}),
    kind: decision.kind,
    ...(decision.orgId !== undefined ? { orgId: decision.orgId } : {}),
    path: decision.path,
    method: decision.method,
    action: decision.action,
    ...(decision.permission !== undefined ? { permission: decision.permission } : {}),
    allowed: decision.allowed,
    ...(decision.reason !== undefined ? { reason: decision.reason } : {}),
    ...(decision.detail !== undefined ? { detail: decision.detail } : {}),
    status: decision.status,
  });
}
