// The system domain's typed inputs and results (plan A10: the small system tables and the audit writer, the lessons
// freeze and the suggestion memo; tables `cache`, `mcp_pins`, `person_records`, `suggestions`, `suggestion_evidence`,
// `audit_log` (its writer and its reads), `counters`, and the freeze's `run_details.lessons` and the memo's
// `runs.sugg_*` columns).
//
// Every operation in an organization's scope takes `via` and, on the raw store only, `orgId` (owners/types.ts
// `Scoped`; THE ORGANIZATION FROM THE BOUND PORT, landing.ts). A read through a person's view reaches none of these
// tables (none is reached through a person's runs) and answers nothing, except a developer's counter, which answers
// by today's key rule (restriction.ts `counterAnswered`).
import type { Scoped } from '../owners/types.js';

export type { Scoped };

// ── the audit trail (§7d `audit_log`, §9g.4 (3)) ─────────────────────────────────────────────────

/** The writer's classification of a line's target (never returned; §9g.4 (3), CHOSEN BY THE WRITER). */
export type AuditTargetKind = 'user' | 'org' | 'thread' | 'run' | 'job' | 'agent' | 'mcp_tool' | 'erasure' | 'other';

/** One audit line as its writer gives it. The line is filed under the call's organization (a line ABOUT A PERSON: the person's). */
export interface AuditLineWrite extends Scoped {
  readonly actor: string;
  readonly action: string;
  readonly targetKind: AuditTargetKind;
  /** Today's target string, whole. */
  readonly targetId: string;
  /** At most 300 characters (today the `x-gnl-reason` header). */
  readonly reason?: string;
  readonly actingAs?: string;
  /** The person the line is about (the erasure finds the line by it). */
  readonly subjectId?: string;
  /** Any JSON, display only. */
  readonly detail?: unknown;
}

/** `GET /audit`'s item (§9g.4 (3)); each optional field ABSENT when NULL (`org` when `''`). */
export interface AuditItem {
  readonly id: string;
  readonly at: number;
  readonly actor: string;
  readonly action: string;
  readonly target: string;
  readonly org?: string;
  readonly actingAs?: string;
  readonly reason?: string;
  readonly detail?: unknown;
}

/** Studio's `GET /audit?action&org&q&limit` (SU:2676-2714). */
export interface AuditQuery {
  readonly via?: unknown;
  /** `?org`: on an unbound port, that organization's lines; a bound port's own organization otherwise. */
  readonly orgId?: string;
  readonly action?: string;
  readonly q?: string;
  readonly limit: number;
}

export interface AuditPage {
  readonly items: AuditItem[];
  readonly scanned: number;
  readonly total: number;
  readonly truncated: boolean;
}

// ── the sweep by age (§8 "sweep old log lines", THE SWEEP BY AGE) ──────────────────────────────────

/** Today's `LogItem` (`durable-log.ts`), handed to `markerFor` for each deleted line. */
export interface SweptLogItem {
  readonly id: string;
  readonly key: string;
  readonly payload: unknown;
  readonly at?: number;
}

/** Today's `LogSweepResult` (`retention.ts`). */
export interface LogSweepResult {
  scanned: number;
  deleted: number;
  keptNoTs: number;
  deletedMarkers: number;
}

export interface LogSweepInput {
  readonly via?: unknown;
  /** The organization, on the raw store only (absent: over `__audit__` every organization and the root; else the root). */
  readonly orgId?: string;
  /** Today's namespace (`__audit__`, `__alert__`, an `appendLog` namespace). */
  readonly ns: string;
  readonly olderThanMs: number;
  /** Epoch ms; absent: over `ext_records` this process's `Date.now()`, over `audit_log` the store's clock. */
  readonly now?: number;
  readonly markerFor?: (item: SweptLogItem) => string | string[] | undefined | null | void;
  /**
   * How a marker key `markerFor` returns is deleted (as `journal.deletePrefix(key)` deletes it, §9f): the journal
   * facade's, which knows every key family; the count it returns is added to `deletedMarkers`. Required with `markerFor`.
   */
  readonly deleteMarker?: (key: string) => Promise<number>;
}

// ── a developer's counter (§8 "a developer's counter", §7b `counters`) ────────────────────────────

export interface CounterAdd {
  readonly via?: unknown;
  readonly key: string;
  readonly fields: Readonly<Record<string, number>>;
}

export interface CounterRead {
  readonly via?: unknown;
  readonly key: string;
}

// ── MCP pins (§7b `mcp_pins`, §9g.4 (6)) ─────────────────────────────────────────────────────────

export interface PinInput extends Scoped {
  readonly server: string;
  readonly tool: string;
  /** The FULL sha256 of `argsHash`'s un-cut input (64 lower-case hex). */
  readonly descriptionHash: string;
}

/**
 * The firewall's pin test: `pinned` (this call pinned it), `match` (the standing pin is this hash; `widened` when an
 * old 16-hex pin was widened to the full hash), `changed` (another hash stands: `require-approval`, `pinned` the
 * standing value's FIRST 16 hex for the reason), `unparsed` (a carried pin the upgrade could not split: fails closed),
 * `refused-name` (a server or tool name the table cannot hold: fails closed, never thrown past the guard).
 */
export type PinOutcome =
  | { readonly outcome: 'pinned' }
  | { readonly outcome: 'match'; readonly widened: boolean }
  | { readonly outcome: 'changed'; readonly pinned: string }
  | { readonly outcome: 'unparsed' }
  | { readonly outcome: 'refused-name' };

export interface RepinInput extends Scoped {
  readonly server: string;
  readonly tool: string;
  /** The standing hash the operator was shown (16 or 64 hex). */
  readonly shownHash: string;
  /** The new full hash the operator was shown (64 hex). */
  readonly newHash: string;
  /** `--actor`, written in clear. */
  readonly actor: string;
}

/** `repinned`; `same` (nothing written, no audit line); `absent` (nothing is pinned yet); `stale` (another hash stands now). */
export type RepinOutcome = 'repinned' | 'same' | 'absent' | 'stale';

// ── the cache (§7b `cache`) ──────────────────────────────────────────────────────────────────────

export interface CacheKey extends Scoped { readonly key: string }
export interface CacheWrite extends CacheKey {
  /** Serialized text, returned as given. */
  readonly value: string;
  /** Absent: no lifetime. */
  readonly ttlMs?: number;
}

// ── person records (§7d `person_records`) ────────────────────────────────────────────────────────

export interface PersonRecordKey extends Scoped {
  readonly subjectId: string;
  readonly namespace: string;
  readonly key: string;
}
export interface PersonRecordWrite extends PersonRecordKey { readonly value: unknown }
export interface PersonRecord<T = unknown> {
  readonly subjectId: string;
  readonly namespace: string;
  readonly key: string;
  readonly value: T;
}

// ── suggestions, lessons (§7b, §9g.3 (6)) ────────────────────────────────────────────────────────

export type SuggestionStatus = 'pending' | 'approved' | 'rejected';
export type SuggestionScope = 'personal' | 'org';

/** One testimony: a run's (`runId`) or, on an organization-scope one, a supporting suggestion's (`sourceSuggestionId`). */
export interface EvidenceWrite {
  readonly runId?: string;
  readonly sourceSuggestionId?: string;
  readonly subjectId?: string;
  readonly threadId?: string;
  readonly tainted?: boolean;
}

export interface SuggestionWrite extends Scoped {
  readonly suggId: string;
  readonly scope: SuggestionScope;
  /** Required for `personal`, absent for `org`. */
  readonly ownerSubjectId?: string;
  readonly rule: string;
  readonly mechanism: string;
  readonly vector?: Uint8Array;
  readonly embedModelId?: string;
  /** The first evidence, written in the same transaction. */
  readonly evidence?: EvidenceWrite;
}

/** Today's `SuggestionEvidence` as §9g.3 (6) rebuilds it. */
export interface SuggestionEvidenceRecord {
  readonly runId: string;
  readonly sourceSuggestionId?: string;
  readonly resourceId?: string;
  readonly threadId?: string;
  readonly at: number;
  readonly tainted?: boolean;
}

/** Today's `SuggestionRecord` as §9g.3 (6) rebuilds it (`vecB64` from the stored bytes). */
export interface SuggestionRecordRead {
  readonly v: 1;
  readonly id: string;
  readonly type: 'memory-lesson';
  readonly scope: SuggestionScope;
  readonly resourceId?: string;
  readonly status: SuggestionStatus;
  readonly rule: string;
  readonly mechanism: string;
  readonly vecB64?: string;
  readonly embedModelId?: string;
  readonly evidence: SuggestionEvidenceRecord[];
  readonly at: number;
  readonly decidedAt?: number;
  readonly decidedBy?: string;
}

export interface DecideInput extends Scoped {
  readonly suggId: string;
  readonly approve: boolean;
  readonly by?: string;
}

/** A lesson read back (today's `LessonRecord & { key, injected? }`). */
export type LessonRead = Record<string, unknown> & { readonly key: string; readonly at: number; readonly injected?: number };

// ── the lessons freeze and the suggestion memo (§8, revision 6) ──────────────────────────────────

/** Today's frozen block `{ ids, text }` (`<runId>:cfg:lessons`). */
export interface FrozenLessons {
  readonly ids: string[];
  readonly text: string;
}

export interface FreezeInput extends Scoped {
  readonly runId: string;
  /** The person whose lessons step (2) reads (a person's lesson's `suggstats` row is labelled with this id). */
  readonly subjectId?: string;
  /** Step (2): the lessons chosen and the block built (EMPTY INCLUDED); called only when nothing is frozen yet. */
  readonly choose: () => Promise<FrozenLessons>;
}

/** The memo's columns (`runs.sugg_state`, `sugg_id`, `sugg_merged`). */
export type SuggestionMemo =
  | { readonly state: 'pending' }
  | { readonly state: 'none' }
  | { readonly state: 'found'; readonly suggId: string; readonly merged: boolean };

/** The claim before the model call: `claimed`, the standing memo, or `gone` (no run). */
export type MemoClaim = { readonly outcome: 'claimed' } | { readonly outcome: 'memo'; readonly memo: SuggestionMemo } | { readonly outcome: 'gone' };

// ── whole records in ext_records (§9g.4 (5)) ─────────────────────────────────────────────────────

export interface ScenarioQuery extends Scoped { readonly agent: string }
export type { SystemOps, SystemImpl } from './ops.js';
