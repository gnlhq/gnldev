// The conversation-and-memory domain's own refusals (plan A11). Their published names are mapped in phase B; the
// store layer keeps them here, beside the domain. A purge refused for a run in flight is today's
// `ThreadRunsInFlightError` (`durable/src/errors.ts`), thrown as it is.
import { StoreValueError } from '../errors.js';

/** A write on a thread that is not `live` (C3, MB5): gone, being built, or being purged; nothing written. */
export class ThreadMissingError extends Error {
  override readonly name = 'ThreadMissingError';
  constructor(readonly threadId: string, readonly state: 'gone' | 'building' | 'deleting') {
    super(`@gnldev/memory: thread "${threadId}" does not exist${state === 'building' ? ' (it is a copy not finished yet; calling the copy again finishes it)' : state === 'deleting' ? ' (it is being deleted)' : ''}. Nothing was written.`);
  }
}

/** `assignThreadOwner` on a thread that already names a person (MB1): no path moves one person's conversation under another. */
export class ThreadAlreadyOwnedError extends Error {
  override readonly name = 'ThreadAlreadyOwnedError';
  constructor(readonly threadId: string, readonly owner: string, readonly requested: string) {
    super(`@gnldev/durable: thread "${threadId}" already belongs to an end user, so it is not assigned to "${requested}". `
      + 'assignThreadOwner names the owner of a thread that names no person (anonymous, or closed by staff). Nothing was written.');
  }
}

/** A write for an owner whose mark is set: a person being erased, or an organization being purged. Nothing written. */
export class MemoryOwnerDeletedError extends Error {
  override readonly name = 'MemoryOwnerDeletedError';
  readonly retryable = false;
  constructor(readonly orgId: string, readonly subjectId: string, readonly reason: string) {
    super(`@gnldev/memory: ${subjectId === '' ? `organization '${orgId}'` : `the end user '${subjectId}'`} is ${reason === 'erasing' ? 'being erased' : reason === 'purging' ? 'being purged' : reason}, so the memory write is refused. Nothing was written.`);
  }
}

/** P7 step 5: the working-memory merge lost its race eight times in a row. RETRYABLE. */
export class WorkingMemoryContendedError extends Error {
  override readonly name = 'WorkingMemoryContendedError';
  readonly retryable = true;
  constructor(readonly scope: { readonly kind: string; readonly id: string }, readonly tries: number) {
    super(`@gnldev/memory: the working memory of ${scope.kind} '${scope.id}' was changed by another writer on each of ${tries} tries; nothing of this update was written. Retry it.`);
  }
}

/**
 * P8: a vector id already held under other labels (`namespace`, `subject_id`, `shared`, `thread_id`): refused, never
 * relabelled (today's typed error of the label check, `postgres-storage.ts:2645-2656`).
 */
export class VectorLabelConflictError extends Error {
  override readonly name = 'VectorLabelConflictError';
  constructor(readonly vectorId: string) {
    super(`@gnldev/durable: vector "${vectorId}" already exists with other labels (namespace, owner, shared or thread); it is not relabelled. Delete it first, or write it under its own labels. Nothing was written.`);
  }
}

/** "purge a thread" refused while a run on it is held by an owner (§7, ruling D2): a job, a batch item, a trigger's fire. */
export class ThreadRunsHeldError extends Error {
  override readonly name = 'ThreadRunsHeldError';
  constructor(readonly threadId: string, readonly held: ReadonlyArray<{ readonly runId: string; readonly owner: 'job' | 'fire' | 'batch item' }>) {
    super(`@gnldev/durable: thread '${threadId}' was not deleted: ${held.length} run(s) on it are held by their owner (${held.slice(0, 3).map((h) => `${h.runId}: ${h.owner}`).join(', ')}${held.length > 3 ? ', …' : ''}). `
      + 'End or cancel the owner (cancel the job, purgeBatch, remove the trigger), then delete the thread. Nothing was deleted.');
  }
}

/**
 * A clone or an import refused at its start (P12 step 2, P13 THE START): the destination id is taken by another
 * thread (not this copy's own unfinished or finished one), or it names another owner. Nothing was written.
 */
export class ThreadCopyConflictError extends Error {
  override readonly name = 'ThreadCopyConflictError';
  constructor(readonly threadId: string, readonly reason: string) {
    super(`@gnldev/memory: thread "${threadId}" cannot be the destination of this copy: ${reason}. Nothing was written.`);
  }
}

/**
 * THE SOURCE CHECK (P12, MC2) or THE DESTINATION CHECK (P13, MD1) failed: the thread was purged, re-created under its
 * id, or claimed by another owner. The chunk wrote nothing; a clone's destination stays `building` for the cleaner
 * (it may be purged at once). A new clone, or a new import key, is the exit.
 */
export class ThreadCopyStoppedError extends Error {
  override readonly name = 'ThreadCopyStoppedError';
  constructor(readonly copy: 'clone' | 'import', readonly threadId: string, readonly other: string, readonly reason: string) {
    super(copy === 'clone'
      ? `@gnldev/memory: the clone of thread "${other}" into "${threadId}" stopped: the source ${reason}. The chunk wrote nothing; "${threadId}" stays unfinished (purge it, or clone again into a new id).`
      : `@gnldev/memory: the import "${other}" into thread "${threadId}" stopped: the thread ${reason}. The chunk wrote nothing; import again under a new key.`);
  }
}

/** P13 THE ITEMS, CHECKED BEFORE ANY WRITE (MD7), and explicit positions into an existing thread (MD4). Nothing was written. */
export class ImportItemsError extends Error {
  override readonly name = 'ImportItemsError';
  constructor(readonly threadId: string, readonly item: string, readonly reason: string) {
    super(`@gnldev/memory: the import into thread "${threadId}" was refused: ${item} ${reason}. Nothing was written.`);
  }
}

/**
 * A vector whose length is not the length of the vectors the organization's rows hold (today's `VectorDimensionError`,
 * `assertVectorDimension`): nothing of the batch is written.
 */
export class VectorDimensionMismatch extends Error {
  override readonly name = 'VectorDimensionError';
  constructor(readonly held: number, readonly got: number) {
    super(`@gnldev/durable: a ${got}-dimension vector cannot be written to a vector store that holds ${held}-dimension vectors. Nothing was written.`);
  }
}

/**
 * THE OBSERVED MARK STAYS BELOW THE THREAD'S NEXT NUMBER (§3b.4; `gnl_threads_ck4` on the SQL stores, two fields no MongoDB
 * validator compares): an observation cannot cover a message the thread does not hold. The one check of every store, under the
 * thread's lock, for a commit whose counters stand (one that lost them answers `moved`).
 */
export function refuseObservedPastEnd(th: { readonly nextSeq: number; readonly omObserveSeq: number; readonly omObservedSeq: number }, p: { readonly n: number; readonly fromSeq: number; readonly toSeq: number }): void {
  if (th.omObserveSeq !== p.n || th.omObservedSeq !== p.fromSeq - 1 || p.toSeq < th.nextSeq) return;
  throw new StoreValueError('toSeq', `is ${p.toSeq}, past the thread's last message (${th.nextSeq - 1})`);
}
