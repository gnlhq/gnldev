// The audit trail's writer and reader (B11; §7d `audit_log`, §9g.4 (3)): Studio's and the server's `audit()` write a
// line, Studio's `GET /audit` reads a page. Both go through the given journal's port to the store's audit table; a
// journal with no port is refused by name (StorePortMissingError).
//
// Through the ROOT journal (an unbound port) the caller names the line's organization: a line is filed under the
// organization it is about, the root `''` when none. Through an organization's view the line is that organization's.
import { scopeOf, type StoreScope } from './store-scope.js';
import { userIdOf } from './run-identity.js';
import type { AuditLineWrite, AuditPage, AuditTargetKind } from './store/system/types.js';

export type { AuditTargetKind, AuditPage };
export type { AuditItem } from './store/system/types.js';

/** One audit line as `appendAuditLine` takes it (`orgId`: the organization it is about, on the root's journal). */
export type AuditLine = Omit<AuditLineWrite, 'via' | 'orgId'> & { readonly orgId?: string };

/**
 * Writes one line of the audit trail; returns its id (128 random bits as hex; lines are ordered by their time).
 * @internal — plumbing for Studio's and the server's `audit()`, not a host API.
 */
export async function appendAuditLine(journal: unknown, line: AuditLine): Promise<string> {
  const s = await scopeOf(journal, 'appendAudit');
  const { orgId, ...rest } = line;
  const at = { via: s.at.via, ...(s.at.orgId !== undefined ? { orgId: orgId ?? '' } : {}) };
  const subjectId = rest.subjectId ?? (await subjectOfLine(s, at, rest.targetKind, rest.targetId));
  return s.store.system.appendAudit({ ...rest, ...at, ...(subjectId !== undefined ? { subjectId } : {}) });
}

/**
 * The person a line is ABOUT (§7d `audit_log.subject_id`, P7-16), so her erasure finds it by `(org_id, subject_id)` and
 * anonymises it: a `user` line's target is the person; a `run` line's (a run's cancel, purge, fork, approval or denial)
 * is the OWNER of the run and a `thread` line's the OWNER of the thread, each read from the store's row the line is
 * about, never from the request. A run or thread owned by nobody, or whose row is gone, names no one.
 */
async function subjectOfLine(s: StoreScope, at: { via: unknown; orgId?: string }, kind: AuditTargetKind, target: string): Promise<string | undefined> {
  if (typeof target !== 'string' || target === '') return undefined;
  if (kind === 'user') return target;
  if (kind === 'run') {
    const o = await s.store.admission.runOwnerOf({ ...at, runId: target });
    return o.state === 'owned' ? userIdOf(o.owner) : undefined;
  }
  if (kind === 'thread') return (await s.store.memory.threadOwnership({ ...at, threadId: target })).owner;
  return undefined;
}

/**
 * Studio's `GET /audit?action&org&q&limit` page: the newest `max(limit × 20, 500)` lines of the reader's scope, newest
 * first, filtered (`action` exact, `q` a case-insensitive substring of the target or the actor). On the root's journal,
 * `orgId` names one organization (its lines after its last purge); without it, every organization's and the root's.
 * @internal — plumbing for Studio's `GET /audit`, not a host API.
 */
export async function readAuditPage(journal: unknown, query: { readonly limit: number; readonly orgId?: string; readonly action?: string; readonly q?: string }): Promise<AuditPage> {
  const s = await scopeOf(journal, 'listAudit');
  return s.store.system.listAudit({ ...query, via: s.at.via });
}
