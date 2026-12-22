// The events domain's typed inputs and results (plan A12, "Events (package 4)"; tables `events`, `event_topics`,
// `event_consumers`, `event_deliveries`; design §5 events, §8 the events rows, §9g.2 (8), (9)).
//
// A TOPIC IS ONE LOG FOR EVERY ORGANIZATION (design §5 `events`): numbering, a consumer's page, its deliveries, the
// release, the dead letters and the sweep are not in an organization's scope. They run on the store itself (or a port
// with no binding); a port bound to an organization or a person is refused by the operations that read or move the
// whole log, and narrows the two that show an event (`listDeadEvents`, `retryDeadEvent`) to its own events. `emit`
// takes its organization from the bound port, as every domain does (THE ORGANIZATION FROM THE BOUND PORT), and its
// person from `resourceId`.
import type { ExactTime } from '../time.js';

/** Where an emit lands: the object handed to the caller (the store when absent) and, on the raw store, the organization. */
export interface EventScoped {
  readonly via?: unknown;
  /** The event's organization; absent or `''`: none (a system event, or a person with no organization). */
  readonly orgId?: string;
}

/** "emit an event" (§5 EMIT). */
export interface EmitInput extends EventScoped {
  readonly topic: string;
  readonly payload: unknown;
  /** The event's person (`owner_key`); absent: none. */
  readonly resourceId?: string;
  /** The caller's id, a name WITHIN the owner; absent: a UUID (on every store, PL101d). */
  readonly id?: string;
  /** The organization's backlog cap on this topic (EMIT step 3); absent: no check. */
  readonly maxDepth?: number;
}

/** `id` is today's owned form, rebuilt from the key (§9g.2 THE ID REBUILD RULE); `written` false: a repeat, nothing written. */
export interface EmitResult {
  readonly id: string;
  readonly written: boolean;
}

/** A numbering step's report (§5 NUMBERING): rows numbered, and whether another holder had the counter row. */
export interface NumberingResult {
  readonly numbered: number;
  /** The counter row was taken by another holder (a numbering batch, a consumer's creation, a sweep batch). */
  readonly skipped: boolean;
}

/** One consumer of one topic. */
export interface ConsumerKey {
  readonly via?: unknown;
  readonly topic: string;
  readonly consumer: string;
}

/** "read a page of events" (§5 POLL steps 1–3): `last_polled_at`, a numbering step, the page transaction. */
export interface ReadPageInput extends ConsumerKey {
  /** Events read per page (default 50). */
  readonly pageSize?: number;
}

export type ReadPageResult =
  | {
    readonly outcome: 'read';
    /** This page transaction created the consumer (its CREATION, H7). */
    readonly created: boolean;
    /** The delivery rows the page inserted (events passed). */
    readonly read: number;
    /** The consumer's cursor after the page. */
    readonly cursor: number;
    readonly numbering: NumberingResult;
  }
  /** The consumer is `retired` (removed, its removal maybe unfinished): nothing delivered, nothing written. */
  | { readonly outcome: 'retired' };

/** A due delivery row (§5 POLL step 4), with what the take conditions on. */
export interface DueDelivery {
  readonly seq: number;
  readonly rowId: string;
  readonly attempts: number;
  readonly status: 'pending' | 'held' | 'released';
}

/** The event a holder runs, as the handler sees it (§9g.2 (8)): the rebuilt id, the owner parts ABSENT when `''`. */
export interface DeliveredEvent {
  readonly id: string;
  readonly topic: string;
  readonly payload: unknown;
  readonly orgId?: string;
  readonly resourceId?: string;
}

/** "take a delivery" (§5 POLL step 5). */
export interface TakeInput extends ConsumerKey {
  /** The due row as `dueDeliveries` read it. */
  readonly due: DueDelivery;
  /** Starts allowed in a streak (`Infinity`: never quarantined). */
  readonly maxAttempts: number;
  readonly leaseMs: number;
}

/** What a holder carries to its later writes: the row's id (the acknowledgement) and its token (hold, failure). */
export interface DeliveryHolder {
  readonly topic: string;
  readonly consumer: string;
  readonly seq: number;
  readonly rowId: string;
  readonly holdToken: string;
  /** The attempts started in this streak, this one included. */
  readonly attempts: number;
  /** The `lease_until` the take wrote, exactly as stored: a renewal's cap is computed from it by the store. */
  readonly takenLease: ExactTime;
}

export type TakeResult =
  | { readonly outcome: 'held'; readonly holder: DeliveryHolder; readonly event: DeliveredEvent }
  /** The whole budget had started and nothing quarantined it: the take quarantined it. */
  | { readonly outcome: 'quarantined' }
  /** Another taker had it, or it is no longer due: nothing written. */
  | { readonly outcome: 'lost' }
  /** The row was taken, but its event is gone (erased in between): nothing runs; the row went with the event. */
  | { readonly outcome: 'gone' };

/** "hold" (§5 POLL step 6): renew `lease_until`, capped at the attempt's start plus `maxHoldMs`. */
export interface RenewInput {
  readonly via?: unknown;
  readonly holder: DeliveryHolder;
  readonly leaseMs: number;
  /** Absent: no cap (today's default `maxHoldMs: Infinity`). */
  readonly maxHoldMs?: number;
}

/** "fail a delivery" (§5 POLL step 8). */
export interface FailInput {
  readonly via?: unknown;
  readonly holder: DeliveryHolder;
  readonly maxAttempts: number;
  /** The engine's `retryDelayMs(attempts)`, already made finite and non-negative. */
  readonly retryDelayMs: number;
  /** The handler's error text (written at a quarantine). */
  readonly error: string;
}
/** "give an attempt back" (a handler's own store write refused by an upgrade: the attempt is not spent, `events/src/index.ts:617-624`). */
export interface GiveBackInput {
  readonly via?: unknown;
  readonly holder: DeliveryHolder;
  /** How long until the row is due again (the engine's `retryDelayMs`, finite and non-negative); absent: due at once. */
  readonly retryDelayMs?: number;
}
export type FailResult = 'pending' | 'quarantined' | 'lost';

/** `retryDeadEvent` (§5 RELEASE): the event named by today's owned id. */
export interface ReleaseInput extends ConsumerKey {
  readonly eventId: string;
}

/** `listDeadEvents`' record (§9g.2 (9)): `releasedAt` and `releases` ABSENT as today. */
export interface DeadEvent {
  readonly id: string;
  readonly topic: string;
  readonly consumer: string;
  readonly payload: unknown;
  readonly resourceId?: string;
  readonly orgId?: string;
  readonly error: string;
  readonly attempts: number;
  /** `dead_at`, epoch ms, the store's clock. */
  readonly at: number;
  readonly releasedAt?: number;
  readonly releases?: number;
  readonly status: 'quarantined' | 'released' | 'delivered';
}

/** `removeConsumer` (§5 CONSUMERS; NEW API). */
export interface RemoveConsumerInput extends ConsumerKey {
  /** Delivery rows deleted per transaction (default 500). */
  readonly batchSize?: number;
}
export interface RemoveConsumerResult {
  /** A consumer row was there (active, or retired with its removal unfinished). */
  readonly removed: boolean;
  readonly deliveries: number;
}

/** "sweep events" (§5 RETENTION). Each horizon absent: nothing of its group is deleted. */
export interface SweepEventsInput {
  readonly via?: unknown;
  /** Delivered events at least this old (from `events.created_at`). */
  readonly deliveredHorizonMs?: number;
  /** Dead letters whose every dead row is at least this old (from `dead_at`, H10). */
  readonly deadHorizonMs?: number;
  /** Events per batch transaction (default 200). */
  readonly batchSize?: number;
  /** An active consumer that has not polled for this long is named in `idle` (the sweep's log line); absent: none named. */
  readonly idleAfterMs?: number;
  /** Topics walked in this pass (default all). */
  readonly topicLimit?: number;
}

/** A consumer the sweep's log line names (§5 CONSUMERS, THE SIGNALS); it decides nothing. */
export interface IdleConsumer {
  readonly topic: string;
  readonly consumer: string;
  readonly cursorSeq: number;
  readonly lastPolledAt: number;
  readonly caughtUp: boolean;
  /** The floors it holds: retention's (lowest active cursor) and `maxDepth`'s (lowest caught-up active cursor). */
  readonly holds: readonly ('retention' | 'maxDepth')[];
}

export interface SweepEventsResult {
  readonly topics: number;
  readonly deleted: number;
  /** Topics whose counter row another holder had (one sweeper per topic, OE3): left for the next pass. */
  readonly skippedTopics: readonly string[];
  /** Removals finished from a `retired` mark (a `removeConsumer` that stopped midway). */
  readonly finishedRemovals: number;
  readonly idle: readonly IdleConsumer[];
}

/** The events eraser (§5 ERASURE AND PURGE; registered for A13): a person's events, or an organization's. */
export interface EraseEventsInput {
  readonly via?: unknown;
  readonly orgId: string;
  /** The person; absent: the whole organization (its purge). */
  readonly subjectId?: string;
  readonly batchSize?: number;
}

export interface EventsOps {
  emit(i: EmitInput): Promise<EmitResult>;
  /** A NUMBERING STEP for a topic (at most K = 1 batch). */
  numberEvents(i: { readonly via?: unknown; readonly topic: string }): Promise<NumberingResult>;
  readPage(i: ReadPageInput): Promise<ReadPageResult>;
  dueDeliveries(i: ConsumerKey & { readonly limit?: number }): Promise<DueDelivery[]>;
  take(i: TakeInput): Promise<TakeResult>;
  /** True: the hold is kept; false: lost (`lease-lost`). */
  renew(i: RenewInput): Promise<boolean>;
  /** True: counted as delivered (this acknowledgement moved the row). */
  acknowledge(i: { readonly via?: unknown; readonly holder: DeliveryHolder }): Promise<boolean>;
  fail(i: FailInput): Promise<FailResult>;
  /** True: the held row went back to `pending` with one attempt fewer; false: lost (the hold moved or the row was acknowledged). */
  giveBack(i: GiveBackInput): Promise<boolean>;
  retryDeadEvent(i: ReleaseInput): Promise<boolean>;
  listDeadEvents(i: ConsumerKey): Promise<DeadEvent[]>;
  removeConsumer(i: RemoveConsumerInput): Promise<RemoveConsumerResult>;
  sweepEvents(i?: SweepEventsInput): Promise<SweepEventsResult>;
  eraseEvents(i: EraseEventsInput): Promise<{ readonly deleted: number }>;
}

/** The fixed numbers of the package (§5 NUMBERING: K = 1, OE2; B, CHOSEN BY THE WRITER at 200). */
export const NUMBERING_BATCH = 200;
export const NUMBERING_K = 1;
/** `last_polled_at` is written at most once a minute (E10). */
export const POLLED_EVERY_MS = 60_000;
