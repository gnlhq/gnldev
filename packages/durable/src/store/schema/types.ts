// The schema domain's typed inputs and results (A1): package-gated creation, `store_facts`, `schema_migrations`.
import type { ExactTime } from '../time.js';
import type { StorePackage } from './ddl.js';

/**
 * The store format this version writes and reads (the fact `schema_version`, a number). Format 1 was 0.19's; format 2
 * widens and adds value lists (store/upgrade/format-2.ts, the upgrade's step `format-2`).
 */
export const STORE_FORMAT = 2;

/** `fact_key`'s own limit (§7b P9-21: 255, not the default 191, so `legacy_digest_rows:<org_id>` always fits). */
export const FACT_KEY_LIMIT = 255;

export interface Fact {
  readonly key: string;
  /** A text fact's value (NULL for a numeric one). */
  readonly value: string | null;
  /** A numeric fact's value (NULL for a text one); compared as a number, never as text. */
  readonly valueNumber: number | null;
  readonly updatedAt: ExactTime;
}

/** A fact's value: text or a number, exactly one (the table's CHECK). */
export type FactValue = { readonly value: string } | { readonly valueNumber: number };

export type StepState = 'done' | 'failed' | 'blocked';

export interface SchemaStep {
  readonly step: string;
  readonly state: StepState;
  readonly attempts: number;
  readonly lastError: string | null;
  readonly blockedBy: string | null;
  readonly register: string | null;
  readonly dataVersion: string | null;
  readonly packageVersion: string | null;
  readonly detail: string | null;
  readonly startedAt: ExactTime;
  readonly finishedAt: ExactTime | null;
}

/** "a debt note": a package records that a step is owed (today's `__upgrade_due__:<step>`). */
export interface DebtNote {
  readonly step: string;
  /** The package that wrote the note, as today's note names it (`'@gnldev/queue'`). */
  readonly blockedBy: string;
  readonly register?: string;
  readonly dataVersion?: string;
  readonly packageVersion?: string;
  readonly detail?: string;
}

/** "record a schema step": `gnl upgrade` writes the step's row when it ends. */
export interface StepEnd {
  readonly step: string;
  readonly outcome: 'done' | 'failed';
  /**
   * The step ran again after it was done (the repair of `format-2`): its `done` row moves too, one more attempt, and an
   * end with no `detail` keeps the row's. Without it a `done` row is left as it is.
   */
  readonly again?: boolean;
  /** The failure's reason (kept in `last_error` after a later success). */
  readonly error?: string;
  readonly detail?: string;
  readonly register?: string;
  readonly dataVersion?: string;
  readonly packageVersion?: string;
}

/** What a step's end did to its row: the transition, or `unchanged` for a step already `done` (unless it ran `again`). */
export type StepTransition =
  | { readonly kind: 'inserted'; readonly to: 'done' | 'failed' }
  | { readonly kind: 'moved'; readonly from: StepState; readonly to: 'done' | 'failed' }
  | { readonly kind: 'unchanged'; readonly state: 'done' };

export interface SchemaCatalog { readonly tables: ReadonlySet<string>; readonly indexes: ReadonlySet<string> }

/** The schema domain's operations (`store.schema`). */
export interface SchemaOps {
  /** Package-gated creation: the tables of these packages (core always), each table and index only if absent. */
  ensurePackages(packages: readonly StorePackage[]): Promise<{ readonly created: readonly string[] }>;
  /** The store's `gnl_` tables and their indexes (`table/index`), short names. */
  catalog(): Promise<SchemaCatalog>;
  readFact(key: string): Promise<Fact | undefined>;
  /** Every fact whose key starts with `prefix`, in key order (byte order). */
  readFactsWithPrefix(prefix: string): Promise<Fact[]>;
  /** A fact written first-wins: the first writer's value stays (MySQL/MariaDB lock-first). */
  insertFactFirstWins(key: string, value: FactValue): Promise<'inserted' | 'existed'>;
  /** A fact removed; `true` when it was there. */
  deleteFact(key: string): Promise<boolean>;
  /** THE FORMAT CHECK: refuses (StoreFormatError) unless `schema_version` is STORE_FORMAT. */
  checkFormat(): Promise<void>;
  /** "a debt note": a `blocked` row, first-wins. */
  recordDebtNote(note: DebtNote): Promise<'inserted' | 'existed'>;
  /** "record a schema step": the step's row at its end (one row per step, moved by transition). */
  recordStepEnd(end: StepEnd): Promise<StepTransition>;
  readSteps(): Promise<SchemaStep[]>;
}

/** The exclusive upper bound of the keys that start with `prefix` (its last code unit plus one). */
export function prefixEnd(prefix: string): string {
  if (prefix === '') throw new TypeError('@gnldev/durable: an empty prefix names every fact');
  return prefix.slice(0, -1) + String.fromCharCode(prefix.charCodeAt(prefix.length - 1) + 1);
}
