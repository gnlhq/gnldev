// The owners domain's typed inputs and results (plan A2: owners, marks, tombstones and extension records; tables
// `organizations`, `org_settings`, `mark_intents`, `subjects`, `run_tombstones`, `ext_records`).
//
// EVERY OPERATION IN AN ORGANIZATION'S SCOPE takes `via`, the object the caller was handed (the store, one of its
// handles, or a view made from them; the store itself when absent), and reads the organization from THAT OBJECT'S
// BOUND PORT (restriction.ts): a port bound to an organization (or to the root scope) decides the organization, and
// a different `orgId` named beside it is refused, never preferred; only the raw store (no binding) takes `orgId`
// from the call. A read through a person's view reaches none of these tables (they are not reached through a
// person's runs), so it answers nothing; an operation that decides (the tombstone check) refuses a person's view.
import type { ExactTime } from '../time.js';

/** Where an operation runs: the object handed to the caller, and, on the raw store only, the organization. */
export interface Scoped {
  /** The store, a handle, or a view; the store itself when absent. */
  readonly via?: unknown;
  /** The organization (`''` is the root scope). Required on the raw store; on a bound port it must match or be absent. */
  readonly orgId?: string;
}

// ── organizations and the marks ───────────────────────────────────────────────────────────────────

export type OrganizationStatus = 'active' | 'purging' | 'purged';

/** An `organizations` row as its readers see it (§9g.4 (4)); `label`, `registeredAt`, `purgedAt` ABSENT when NULL. */
export interface OrganizationRecord {
  readonly orgId: string;
  readonly status: OrganizationStatus;
  readonly createdAt: ExactTime;
  readonly label?: string;
  readonly registeredAt?: ExactTime;
  readonly purgedAt?: ExactTime;
  readonly adoptedRoot: boolean;
}

/**
 * "register an organization" (§8; Studio `POST /organizations`): `registered` with today's response record
 * (`createdAt` = `registered_at` in epoch ms, the store's clock); `already-registered` (409, nothing written);
 * `refused` for a `purging` or `purged` organization (nothing written; a purged id is never registered again).
 */
export type RegisterResult =
  | { readonly kind: 'registered'; readonly organization: { readonly id: string; readonly label?: string; readonly createdAt: number }; readonly registeredAt: ExactTime }
  | { readonly kind: 'already-registered' }
  /** Only while a purge is in progress: a finished purge's id is registered again (`purged` → `active`, empty). */
  | { readonly kind: 'refused'; readonly status: 'purging' };

export type MarkIntentKind = 'erasing' | 'purging';

/** The owner's marks as a mark reader reads them under its share locks (R13). */
export interface OwnerMarks {
  /** The person's row (absent when no person was asked). */
  readonly person?: { readonly state: 'active' | 'erasing'; readonly erasureId?: string };
  /** The organization's row; absent for the root scope `''`, which has none (THE ROOT SCOPE). */
  readonly organization?: { readonly status: OrganizationStatus; readonly adoptedRoot: boolean };
}

/** A person's erasure's first transactions: the intent, then the mark. */
export interface PersonErasureStart extends Scoped {
  readonly subjectId: string;
  readonly erasureId: string;
  readonly erasedBy?: string;
}
/** `started`: this call set the mark; false when the person was already `erasing` (that erasure's id is returned). */
export interface ErasureStarted { readonly started: boolean; readonly erasureId: string }
/** `started`: this call moved the organization to `purging`; false when it already was `purging` or `purged`. */
export interface PurgeStarted { readonly started: boolean; readonly status: 'purging' | 'purged' }

// ── the budget ────────────────────────────────────────────────────────────────────────────────────

/** Today's record `BudgetLimit { usdLimit?, tokenLimit? }` (`budget.ts`). */
export interface BudgetLimit {
  readonly usdLimit?: number;
  readonly tokenLimit?: number;
}

/** THE BUDGET WRITE's input as Studio's PUT body gives it: each limit a number, `null`, or absent (anything else is refused). */
export interface BudgetWrite extends Scoped {
  readonly usdLimit?: unknown;
  readonly tokenLimit?: unknown;
}

// ── tombstones ────────────────────────────────────────────────────────────────────────────────────

export type TombstoneKind = 'swept' | 'erased';

/** "tombstone": the caller's rule decides the kind; the digest is keyed under THE KEY. */
export interface TombstoneWrite {
  /** The organization-local run id. */
  readonly runId: string;
  readonly kind: TombstoneKind;
  /** `tombstoneTtlMs`: the row expires that long after its time (`atMs`, else now on the store's clock); absent: never. */
  readonly ttlMs?: number;
  /** The row's time in epoch milliseconds: the instant a sweep names (its `now`), which dates the tombstone; absent: the store's clock. */
  readonly atMs?: number;
  /** `swept` only: which kind of address the work key lived in. */
  readonly workScope?: string;
  /** `swept` only: the full sha256 of the swept run's work key (raw bytes or lower-case hex). */
  readonly workKeyHash?: Uint8Array | string;
}

/** What one write did: a new row, an existing row of the id rewritten, or kept (a `swept` write never lowers an `erased` row). */
export type TombstoneWritten = 'inserted' | 'updated' | 'kept';

/** One tombstone row THE TOMBSTONE CHECK found. */
export interface TombstoneHit {
  readonly orgId: string;
  readonly kind: TombstoneKind;
  readonly digestAlg: string;
  readonly keyId: string | null;
  readonly at: ExactTime;
  readonly expiresAt: ExactTime | null;
  readonly workScope: string | null;
  readonly workKeyHash: Buffer | null;
}

/** THE TOMBSTONE CHECK's two answers (PL65h): an OWN HIT under `org_id`, a ROOT HIT under `''` (an adopting organization only). */
export interface TombstoneCheck {
  readonly own?: TombstoneHit;
  readonly root?: TombstoneHit;
}

/** Today's `RunTombstone { at, workKeyHash?, workScope? }` (`run-tombstone.ts`). */
export interface RunTombstone {
  readonly at: number;
  readonly workKeyHash?: string;
  readonly workScope?: string;
}

// ── extension records ─────────────────────────────────────────────────────────────────────────────

/** The four optional relation labels of an `ext_records` row (§7b; a person's erasure, a thread's or a run's purge reach it). */
export interface RecordLabels {
  readonly subjectId?: string;
  readonly threadId?: string;
  readonly runId?: string;
  readonly familyRootId?: string;
}

export interface RecordKey extends Scoped {
  readonly namespace: string;
  readonly key: string;
}

export interface RecordWrite extends RecordKey, RecordLabels {
  /** The record, stored WHOLE as JSON text and read back as written. */
  readonly value: unknown;
}

/** A record read by its key, whole. */
export interface StoredRecord<T = unknown> {
  readonly namespace: string;
  readonly key: string;
  readonly value: T;
  readonly rev: number;
  readonly createdAt: ExactTime;
  readonly updatedAt: ExactTime;
  readonly labels: RecordLabels;
}

// ── the domain ────────────────────────────────────────────────────────────────────────────────────

/** The owners domain's operations (`store.owners`). */
export interface OwnersOps {
  // the organization's row
  registerOrganization(i: Scoped & { readonly label?: string | null }): Promise<RegisterResult>;
  readOrganization(i: Scoped): Promise<OrganizationRecord | undefined>;
  /** `registered_at IS NOT NULL` (`requireRegistration`, `assertOrgRegistered`, `adopt-org`). */
  isOrganizationRegistered(i: Scoped): Promise<boolean>;
  /** The organizations not `purged` (a bound port: its own), in today's order (sorted in code). */
  listOrganizations(i?: { readonly via?: unknown }): Promise<OrganizationRecord[]>;
  // the marks
  /** THE MARK INTENT: the `mark_intents` row inserted or refreshed in its own transaction (`subjectId` `''`: the organization's). */
  writeMarkIntent(i: Scoped & { readonly subjectId: string; readonly kind: MarkIntentKind }): Promise<void>;
  /** "erase a person", its first two transactions: THE MARK INTENT, then the MARK UPSERT (`subjects.state = 'erasing'`). */
  beginPersonErasure(i: PersonErasureStart): Promise<ErasureStarted>;
  /** "purge an organization", its first two transactions: refused when no row; THE MARK INTENT, then `status = 'purging'`. */
  beginOrganizationPurge(i: Scoped): Promise<PurgeStarted>;
  /** The mark readers' query, in a transaction of its own (THE MARK INTENT read, the first-use inserts, the share reads). */
  readOwnerMarks(i: Scoped & { readonly subjectId?: string }): Promise<OwnerMarks>;
  /**
   * THE PURGE MARK (I:75, 0.18's `__org_purged__:<org>`): an organization's purge sets `purged_at` to the store's clock,
   * STRICTLY LATER than the row's previous `purged_at` (a second purge always changes it), before it deletes anything.
   * One transaction; the row is created (`active`, first use) when the id has none. `status`, `label` and
   * `registered_at` are not touched: the row stays in use, and an id purged before a run started is a new tenancy.
   * It lives on the organization's row, outside every table the organization's own partition delete reaches.
   * Refused for the root scope `''` and through a person's view. Returns the mark written.
   */
  writePurgeMark(i: Scoped): Promise<ExactTime>;
  /**
   * The purge mark as it is now (`undefined`: never purged, or no row). A worker compares it with the value it read at
   * its entry; an organization-scoped audit view starts after it. Names nobody, so a person's view reads it too.
   */
  readPurgeMark(i: Scoped): Promise<ExactTime | undefined>;
  // the budget
  /** "change an organization's budget": the stored limits as the PUT echoes them (`null`: no own limit). */
  setBudget(i: BudgetWrite): Promise<BudgetLimit | null>;
  /** `readBudget(journal, orgId?)`: the organization's own limits, else the platform default, else `undefined`. */
  readBudget(i: { readonly via?: unknown; readonly orgId?: string }): Promise<BudgetLimit | undefined>;
  /** The organization's own limits only (`undefined`: `inherited`). */
  readOwnBudget(i: Scoped): Promise<BudgetLimit | undefined>;
  // tombstones
  writeTombstone(i: Scoped & TombstoneWrite): Promise<TombstoneWritten>;
  checkTombstone(i: Scoped & { readonly id: string }): Promise<TombstoneCheck>;
  readRunTombstone(i: Scoped & { readonly runId: string }): Promise<RunTombstone | undefined>;
  /**
   * THE ERASURE FENCE's read (erasure-fence.ts): whether the id has an `erased` row in its organization. A plain read, no
   * transaction (a fence check takes no write lock and no transaction's connection); a person's view reads false.
   */
  readRunErased(i: Scoped & { readonly runId: string }): Promise<boolean>;
  // extension records
  /** `appendLog`'s first-wins insert: `existed` means already appended, and the caller goes on. */
  appendRecord(i: RecordWrite): Promise<'inserted' | 'existed'>;
  /** A plain put: inserted with `rev` 1, or replaced with `rev + 1` (`created_at` kept). Returns the new `rev`. */
  putRecord(i: RecordWrite): Promise<number>;
  /** The conditional put `WHERE rev = :seen`: `written` (rev + 1) or `stale` (nothing written). */
  putRecordIfRev(i: RecordWrite & { readonly seenRev: number }): Promise<{ readonly outcome: 'written'; readonly rev: number } | { readonly outcome: 'stale' }>;
  deleteRecord(i: RecordKey): Promise<boolean>;
  getRecord<T = unknown>(i: RecordKey): Promise<StoredRecord<T> | undefined>;
  /** A namespace's rows by `record_key` (byte order), optionally a key range (`keyPrefix`). */
  listRecords<T = unknown>(i: Scoped & { readonly namespace: string; readonly keyPrefix?: string }): Promise<StoredRecord<T>[]>;
  /** `listLog`: the newest `limit` lines (all without one), returned OLDEST first. */
  listLog<T = unknown>(i: Scoped & { readonly namespace: string; readonly limit?: number }): Promise<StoredRecord<T>[]>;
  countLog(i: Scoped & { readonly namespace: string }): Promise<number>;
}

/** THE INTENT'S LIFE (§3 `mark_intents`): twice the 60 s cap of a mark's wait, in the store's clock. */
export const MARK_INTENT_LIFE_MS = 120_000;

/** The tag of a run id's keyed digest (THE KEY: HMAC(K, tag || 0 || org_id || 0 || id)). */
export const RUN_DIGEST_TAG = 'run';

/** How many times a mark reader runs its first-use insert again when its share read finds no row (K1). */
export const MISSING_ROW_TRIES = 3;
