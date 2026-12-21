/**
 * WHAT A DELETED RUN LEAVES BEHIND, so the worker still running it cannot write it back.
 *
 * A deletion takes what is there when it runs. A worker of the run may still be alive: the erasure
 * order (cancel, wait until `subjectRuns` says nothing is in flight, erase) cannot see one that holds
 * no claim — a call answered by a record — and the deletion took the run's cancel flag with the rest.
 * Measured before this existed (k3-audit/N1): the canceled worker went on, ran the same payment a
 * second time (the window record and the duplicate marker were gone too) and wrote the run back —
 * model steps, outcome `completed`, metrics, and the mirror holding the person's IBAN. A thread
 * deletion and an organization's purge pull a run out from under its worker the same way.
 *
 * THE FENCE is the store's `erased` tombstone of the run (`run_tombstones`, run-tombstone.ts), written by the store's
 * deletion of the run IN THE SAME TRANSACTION as the deletion of its rows (store/cancel/paths.ts, THE TOMBSTONE RULE:
 * "purge a run", an erasure's run batches, a thread's purge); an organization's purge writes its purge mark before
 * its partition delete. A worker reads them:
 *  - where it already reads its cancel flag — at its entry and before every fresh model step — and
 *    before a side effect executes: it stops there (`RunErasedError`), and writes nothing more;
 *  - before the writes that land outside its own run (its turn's messages in the thread's memory);
 *    a read that FAILS there is not "not deleted": the completion is not written (run.ts);
 *  - and once more after its LAST write (`settleErasedRun`): fenced, it takes back the turn it
 *    appended to its thread (`Memory.retract`, by the run's own batch markers) and deletes its own
 *    footprint again (model.ts).
 * The tombstone commits with the deletion and is read last, so a write of the worker's either precedes the deletion
 * (and goes with it) or is followed by a read that sees the tombstone (and is taken back by the worker itself). That
 * holds on every store where a read sees every write that completed before it — all shipped here — and for every
 * write the worker can name: its own run's records, the turn it appended (named by `mem-appended:<runId>` /
 * `mem-user-appended:<runId>`), the window rows its calls ended (T-PEND).
 *
 * WHAT IT HOLDS. Nothing of anyone: a kind and a time, under a DIGEST of the run id — a run id can name its owner (an
 * owned job's is `job:~o~<org>:<user>:…`), and this record outlives the person. The digest is a pseudonym, not an
 * anonymisation: whoever already knows a run id can tell it was deleted. Under an organization it is the
 * organization's row (`org_id`).
 *
 * HOW LONG. A fenced run id stays refused (like a canceled one: a run that was deleted under a live
 * worker is not resumed). The store's retention sweep turns an `erased` row older than its `olderThanMs` — the
 * horizon after which it treats a run as abandoned — into a `swept` row (`cancel.sweepTombstones`), so the id stays
 * refused (`RunSweptError`) after, and a worker no longer reads it as a fence; `purgeOrganization` takes an
 * organization's rows with the rest of its data. Retention's own deletions write `swept`, never `erased`: they delete
 * runs idle for longer than that horizon.
 *
 * A 0.18 store's journal fence (`<scope>__run_erased__:<sha256>`) is carried onto its `erased` row by `gnl upgrade`
 * (store/upgrade/tombstones.ts); nothing reads the journal key.
 *
 * Before this the turn's messages were the exception: written in the moment between the worker's last
 * read of the fence and the deletion, they stayed in the deleted thread for good — the worker settled
 * its run away, so `subjectRuns` answered `[]` and a second erasure deleted nothing (c-erasure CE-2).
 *
 * NOT COVERED, stated: a `Memory` without `retract` (a custom one) keeps such a turn; the shared counters a
 * worker incremented before its settle (the metrics aggregates — counts, no content — are not taken back, as for
 * any deleted run; after an organization's purge they are that organization's counter rows again); and a worker
 * that dies between its write and its settle leaves that write, as it leaves any write it never got to settle.
 */
import type { Journal } from './journal.js';
import { orgScopeOf } from './organization.js';
import { scopeOf } from './store-scope.js';
import { storeRunErased, eraseRunOnStore } from './store-run-view.js';
import { displayMillis, type ExactTime } from './store/time.js';

/**
 * THE PURGE MARK (I:75): when an organization was last purged, the store's `organizations.purged_at` of the id (0.18
 * kept it as the journal key `__org_purged__:<org>`). Written by the purge FIRST, before its partition delete, which
 * does not reach it; each purge's mark is strictly later than the last. A worker of the organization that was running
 * when it changed stops; an organization-scoped audit view starts after it. Nothing of anyone: only when.
 * `journal`: the root journal (or storage handle) the purge runs over; a hand-made one is refused by name.
 */
export async function writeOrgPurgeMark(journal: unknown, orgId: string): Promise<void> {
  const s = await scopeOf(journal, 'purgeOrganization');
  await s.store.owners.writePurgeMark({ via: s.at.via, orgId });
}

/**
 * Registers `orgId` on the store, through the ROOT `journal`'s port: a new organization's row, or an organization whose
 * purge FINISHED made active again and empty. The registration is that row (its `registered_at`), and only that.
 * `registered` with the record Studio answers (`createdAt`: the registration's time, epoch ms of the store's clock);
 * `already-registered` (nothing written); `purging` while a purge is in progress (nothing written).
 * @internal — plumbing for Studio's `POST /organizations`, not a host API.
 */
export async function registerOrganizationOnStore(journal: unknown, orgId: string, label?: string): Promise<
  { readonly kind: 'registered'; readonly organization: { readonly id: string; readonly label?: string; readonly createdAt: number } } | { readonly kind: 'already-registered' } | { readonly kind: 'purging' }
> {
  const s = await scopeOf(journal, 'registerOrganization');
  const r = await s.store.owners.registerOrganization({ via: s.at.via, orgId, ...(label ? { label } : {}) });
  if (r.kind === 'refused') return { kind: 'purging' };
  return r.kind === 'registered' ? { kind: 'registered', organization: r.organization } : { kind: 'already-registered' };
}

/**
 * The organizations the store holds and has not purged (`organizations` rows: registered ones and those a run was
 * admitted under), with their label, through the ROOT `journal`'s port (an organization's view: its own).
 * @internal — plumbing for Studio's `GET /organizations`, not a host API.
 */
export async function listOrganizationsOnStore(journal: unknown): Promise<Array<{ id: string; label?: string }>> {
  const s = await scopeOf(journal, 'listOrganizations');
  return (await s.store.owners.listOrganizations({ via: s.at.via })).map((o) => ({ id: o.orgId, ...(o.label ? { label: o.label } : {}) }));
}

/** The purge mark of `orgId` as the store holds it now, through `journal`'s port (an organization's view: its own). */
async function readPurgeMark(journal: unknown, orgId: string, where: string): Promise<ExactTime | undefined> {
  const s = await scopeOf(journal, where);
  return s.store.owners.readPurgeMark({ via: s.at.via, ...(s.at.orgId !== undefined ? { orgId } : {}) });
}

/**
 * When `orgId` was last purged, epoch ms of the store's clock (`undefined`: never). Read through the ROOT journal
 * Studio's audit view reads: an organization-scoped view shows only what was logged after it.
 * @internal — plumbing for Studio's `/audit`, not a host API.
 */
export async function orgPurgedAt(journal: unknown, orgId: string): Promise<number | undefined> {
  const at = await readPurgeMark(journal, orgId, 'the audit view');
  return at === undefined ? undefined : displayMillis(at);
}

/**
 * The run was deleted: thrown by a worker whose run was deleted while it ran, and by the birth of an id a
 * deletion fenced (`claimRunOwner`, and the doors that accept work under a caller-chosen run id before
 * it is born). Not a failure of the run: nothing is recorded for it. The message holds for both — the
 * error reaches a job or a trigger that never ran again, and "while it was running" told them it had.
 */
export class RunErasedError extends Error {
  readonly code = 'run_erased';
  constructor(readonly runId: string) {
    super(`run '${runId}' was deleted — nothing more of it is written, and it cannot be started or resumed again; start the work under a new runId`);
    this.name = 'RunErasedError';
  }
}

/**
 * What a worker remembers at its entry: the purge marker of its organization as it was then. A purge
 * while it runs changes it; an organization purged BEFORE the run started is a new tenancy, and its
 * runs are not stopped by the old purge. `undefined` outside organizations.
 *
 * `lineage`: the run that made this one (its recorded `parentRunId` — a sub-agent's delegating run, a
 * background task's or continuation's turn). A run made by a deleted run is deleted with it: its
 * parent's fence fences it too. Without it a child born after the deletion planned its parent's
 * children (the plan reads the parent's tool records first, then fences) had no fence of its own and
 * ran — its effect for a person who is gone, its answer into their deleted thread.
 */
export interface ErasureBaseline { orgMark?: string; lineage?: string[] }

/** The mark compared by value: the stored time exactly as the store holds it (`''`: never purged). */
async function orgMarkOf(journal: Journal, org: string): Promise<string> {
  const at = await readPurgeMark(journal, org, 'the erasure fence');
  if (at === undefined) return '';
  return `${at.family}:${at.raw instanceof Date ? at.raw.getTime() : String(at.raw)}`;
}

/** Read once at a run's entry; carried to every later check of the same attempt. `parentRunId`: see `lineage`. */
export async function erasureBaseline(journal: Journal, parentRunId?: string): Promise<ErasureBaseline> {
  const org = orgScopeOf(journal);
  const lineage = parentRunId !== undefined ? { lineage: [parentRunId] } : {};
  if (org === undefined) return lineage;
  return { orgMark: await orgMarkOf(journal, org), ...lineage };
}

/**
 * `ownAtAdmission`: the run's OWN tombstone is not read here, because the store's admission that follows reads it in its
 * own transaction, under the run's row lock, before anything is written (store/admission `tombstoneAnswer`: an `erased`
 * id is refused there with the same `RunErasedError`). Its parent's tombstone and the organization's mark are still read.
 * Only for an entry that nothing writes under before that admission.
 */
export interface EntryFence { ownAtAdmission?: boolean }

/**
 * Why this run was deleted since the attempt started, or `undefined`: its own `erased` tombstone (`own`), its parent's
 * (`lineage`), or its organization's purge since the attempt's baseline (`org`). Read from the store; a journal with no
 * store port is refused (StorePortMissingError).
 */
export async function erasureCause(journal: Journal, runId: string, baseline: ErasureBaseline | undefined, opts?: EntryFence): Promise<'own' | 'lineage' | 'org' | undefined> {
  const org = orgScopeOf(journal);
  const marked = baseline?.orgMark !== undefined && org !== undefined;
  const [own, parents, mark] = await Promise.all([
    opts?.ownAtAdmission ? Promise.resolve(false) : storeRunErased(journal, runId),
    Promise.all((baseline?.lineage ?? []).map((id) => storeRunErased(journal, id))),
    marked ? orgMarkOf(journal, org) : Promise.resolve(undefined),
  ]);
  if (own) return 'own';
  if (parents.some(Boolean)) return 'lineage';
  return marked && mark !== baseline!.orgMark ? 'org' : undefined;
}

/** Whether this run was deleted since the attempt started: its own fence, its parent's, or its organization's purge. */
export async function runErasedSince(journal: Journal, runId: string, baseline: ErasureBaseline | undefined, opts?: EntryFence): Promise<boolean> {
  return (await erasureCause(journal, runId, baseline, opts)) !== undefined;
}

/**
 * A run deleted THROUGH its parent has no tombstone of its own: its settle erases it on the store, its tombstone in
 * the same transaction as its rows (`eraseRunOnStore`), so every other reader of the run — its executor, a follower, a
 * later admission, a sweep — refuses it by its own id.
 */
export async function fenceThroughLineage(journal: Journal, runId: string): Promise<void> {
  await eraseRunOnStore(journal, runId);
}

/** Throws `RunErasedError` when the run was deleted since the attempt started. */
export async function assertNotErased(journal: Journal, runId: string, baseline: ErasureBaseline | undefined, opts?: EntryFence): Promise<void> {
  if (await runErasedSince(journal, runId, baseline, opts)) throw new RunErasedError(runId);
}
