// The erasure domain's typed inputs and results (plan A13: "erase a person" and "purge an organization" whole, after
// their first transactions (A2's marks); the receipt `erasures`; the anonymised audit lines; the copies' step; the
// developer's setting `deleteCrossRunCalls`; the read behind `gnl erasures find`; THE KEY's boot check).
//
// Both removals run on the RAW STORE, or on a port bound to the root scope or to the organization itself: an
// erasure decides, so a person's view is refused (`landing`), and an organization's port reaches its own
// organization only.
import type { Scoped } from '../owners/types.js';
import type { SidesByRun } from '../cancel/types.js';

/**
 * A store outside this store's tables (the staff package's eraser, a developer's own store): a person's share and an
 * organization's. `anonymisedId` is THE KEY's digest of the person's id (`hmac:<key_id>:<64 hex>`, tag `subject`), the
 * value that replaces it in an audit trail (§7d).
 */
export interface StoreEraser {
  readonly name: string;
  erase(p: { readonly orgId: string; readonly subjectId: string; readonly erasureId: string; readonly anonymisedId: string }): Promise<number>;
  /** Everything this eraser holds of an organization; `purgeOrganization` refuses, writing nothing, an eraser without it (today's rule). */
  eraseOrganization?(p: { readonly orgId: string; readonly erasureId: string; readonly anonymise: (id: string) => string }): Promise<number>;
}

/** "erase a person" (§7; today `eraseSubject(storage, resourceId, opts)`, `erase.ts:298`). */
export interface EraseSubjectInput extends Scoped {
  readonly subjectId: string;
  /** The receipt's id (128 random bits as hex when absent). A resumed erasure reuses the id the mark holds. */
  readonly erasureId?: string;
  /** Who asked (the receipt's `erased_by`): the operator's identity. */
  readonly erasedBy?: string;
  /**
   * THE DEVELOPER'S SETTING (§7 THE WINDOW'S ROW AT A REMOVAL; PL109, PL110c), default `false`. On: after her threads
   * and runs, her own cross-run ROWS are deleted with their late reports, except a ROW `running` or IN DOUBT, which
   * stays and is counted in `keptCrossRunCalls`; the copies of the deleted ROWS are blanked (THE COPIES' STEP).
   */
  readonly deleteCrossRunCalls?: boolean;
  /** The packages' and the developer's erasers outside this store's tables (the staff eraser among them). */
  readonly erasers?: readonly StoreEraser[];
  readonly sides?: SidesByRun;
  readonly tombstoneTtlMs?: number;
  /** Rows per batch transaction of the table-by-table pass (default 500); runs per run batch (default 50). */
  readonly batchSize?: number;
  readonly runBatchSize?: number;
}

/**
 * Today's `EraseReport` (`erase.ts:77-99`), its fields kept, with what the new store adds (§9g.4 (9); PL105c, PL108e;
 * CHANGELOG I13–I16). A resumed erasure's counts are a FLOOR: each pass counts its own deletes (§7d).
 */
export interface EraseReport {
  /** The rows deleted from the tables that hold what the run journal held (runs and their rows, threads and theirs, the person's records). */
  journalRows: number;
  /** `counts.jobs + counts.events` (CHANGELOG I14). */
  workRecords: number;
  /** Threads purged whole (the built-in basic memory's threads included, CHANGELOG I15). */
  memoryThreads: number;
  /** The person's subject-scope working memory rows. */
  workingMemory: number;
  /** Today: threads no store this erasure reached held. The new store holds every thread itself, so always empty. */
  unreachedThreads: string[];
  byEraser: Record<string, number>;
  /** Set only with `deleteCrossRunCalls` on: the person's cross-run ROWS kept because `running` or IN DOUBT (W34). */
  keptCrossRunCalls?: number;
  /** The receipt's id. */
  erasureId: string;
  /** Per table, what this pass deleted, blanked or anonymised (the receipt's `counts`; no id). */
  counts: Record<string, number>;
}

/** "purge an organization" (§7; today `purgeOrganization`, `retention.ts:448`). */
export interface PurgeOrganizationInput extends Scoped {
  readonly erasers?: readonly StoreEraser[];
  readonly sides?: SidesByRun;
  readonly tombstoneTtlMs?: number;
  readonly batchSize?: number;
  readonly runBatchSize?: number;
}
export interface PurgeOrganizationReport {
  /** `false`: the organization was already `purged` (nothing left to do). */
  readonly purged: boolean;
  readonly counts: Record<string, number>;
  readonly byEraser: Record<string, number>;
}

/** A receipt as `gnl erasures find` prints it (§7d): never the person's id. */
export interface ErasureReceipt {
  readonly orgId: string;
  readonly erasureId: string;
  readonly keyId: string;
  /** The receipt's `key_id` is one this process knows (the boot check normally refuses to start otherwise). */
  readonly keyKnown: boolean;
  readonly requestedAt: number;
  readonly finishedAt: number;
  readonly erasedBy: string;
  readonly counts: Record<string, number>;
}

/** One row naming a key id this process does not know (THE KEY's boot check). */
export interface UnknownKeyRow { readonly table: 'run_tombstones' | 'batch_tombstones' | 'erasures'; readonly keyId: string }

/** The erasure domain's operations (`store.erasure`). */
export interface ErasureOps {
  /** "erase a person", whole: the marks (A2), then every table of every installed package, the receipt last. */
  eraseSubject(i: EraseSubjectInput): Promise<EraseReport>;
  /** "purge an organization", whole: refused with no `organizations` row; its rows by `org_id`, its audit lines anonymised, `purged` last. */
  purgeOrganization(i: PurgeOrganizationInput): Promise<PurgeOrganizationReport>;
  /**
   * A person's own-scope side rows (today's `purgeResource`, `retention.ts:248`, the prefix `xid:res:<person>:`): every
   * duplicate marker, cross-channel id and semantic record of the scope `('subject', <person>)`, whatever its state,
   * deleted in batches (one transaction each). No mark, no receipt: "erase a person" is `eraseSubject`.
   */
  purgeSubjectSides(i: Scoped & { readonly subjectId: string; readonly batchSize?: number }): Promise<{ readonly deleted: number }>;
  /** The read behind `gnl erasures find <id> [--org]`: the receipts of the id under every known key; in an adopting organization the root's too (AD5). */
  findErasures(i: Scoped & { readonly subjectId: string }): Promise<ErasureReceipt[]>;
  /** THE KEY's boot check (§7d, TC26): the key ids the stored digests name that this process does not know. */
  unknownKeyIds(): Promise<UnknownKeyRow[]>;
}
