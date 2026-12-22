// @gnldev/events — durable event/notification bus on the store's events domain (B13: `store/events`, the tables `events`,
// `event_topics`, `event_consumers`, `event_deliveries`). emit writes one event row; each consumer reads the log into its own delivery
// rows and processes an event under a HOLD (a token and a lease on its delivery row): exactly-once MARKING + at-least-once DELIVERY.
// The acknowledgement is written AFTER the handler SUCCEEDS → if the handler throws/the process dies, the event isn't lost — a later
// poll retries it, spaced out by `retryDelayMs` (default exponential 60s→1h) so a short downstream outage can't burn the whole
// attempt budget in a second.
// Cost: a crash between handler success and the acknowledgement (or a concurrent poll race) → redelivery is possible. Write the
// handler idempotently, or use durable (runDurable/claim) inside the handler. Fan-out: N consumers → each gets every event at least once.
// A handler that keeps throwing does NOT hold the topic hostage: other events keep being delivered
// in the same pass, and after `maxAttempts` the event is QUARANTINED (dead-letter) rather than
// retried forever — listDeadEvents() shows it, retryDeadEvent() hands it back. Quarantine is not an
// ack: a quarantined event is never counted as delivered, because the consumer never saw it.
import { createPollLoop, executionGrant } from '@gnldev/durable';
import { eventsOf, EventBacklogRefusedError, ownStoreFormatOf, isStoreUpgradeRefusal } from '@gnldev/durable/events-store';
import type { DeliveryHolder } from '@gnldev/durable/events-store';
import { orgPrefix } from '@gnldev/durable/contract';
import type { WorkStore, UnheededText } from '@gnldev/durable/contract';
import { assertSystemName } from '@gnldev/durable/contract';
import { refuseUnknownNames } from '@gnldev/options';
import { EMIT_OPTS_NAMES, CREATE_CONSUMER_OPTS_NAMES } from './option-names.js';

/** Whose an event is. Delivered to the handler, so the run it starts belongs to that user and organization. */
export interface EventOwner {
  resourceId?: string;
  orgId?: string;
}

export interface EventMeta extends EventOwner {
  id: string;
  topic: string;
  /**
   * Aborted when this attempt's hold on the event ends, with an `ExecutionRevokedError` saying why
   * (`reason.why`): `timeout` (`maxHoldMs` — the event is due again and that start counts), `lease-lost`
   * (its hold was taken: a release, or another poll after an expiry). A handler that stops on it has
   * failed this attempt. The framework cannot stop a handler that ignores the signal; one still running
   * `leaseMs` after a `lease-lost` or `timeout` is warned about once (`console.warn`).
   */
  signal: AbortSignal;
}

export type EventHandler = (payload: any, meta: EventMeta) => Promise<void> | void;

/**
 * What a handler that ignores `meta.signal` costs, for the warning `executionGrant` says (@gnldev/durable
 * `UnheededText`). There is no `ctx.run` here: delivery is at-least-once, so the handler is the one to make
 * its effects safe to repeat.
 */
const UNHEEDED: UnheededText = {
  body: 'the handler',
  signal: 'meta.signal',
  lost: 'The event may be delivered again beside it: its side effects must be idempotent (delivery is at-least-once).',
  timeout: 'The event is due again and may be delivered beside it: its side effects must be idempotent (delivery is at-least-once).',
};

export interface ConsumerOptions {
  /** Consumer identity — delivery rows are separated by this (fan-out). */
  name: string;
  /** start() poll interval (also the base for backoff growth on an empty queue). */
  pollMs?: number;
  /**
   * Empty-poll exponential backoff (default ON): if poll() delivers 0 events, the next poll
   * interval grows ×2 (ceiling: `maxPollMs ?? pollMs*32`) → prevents tens of thousands of empty
   * queries per second on an empty topic with many consumers (poll storm, audit finding). Once
   * something is delivered, the interval resets to `pollMs`. `false` → old behavior (fixed `pollMs` interval).
   */
  backoff?: boolean;
  /** Backoff ceiling (default `pollMs*32`). Only meaningful when `backoff !== false`. */
  maxPollMs?: number;
  /**
   * How many started delivery attempts before an event is quarantined (dead-lettered) for THIS
   * consumer. Default 8, spread over ~2 hours by `retryDelayMs`. `Infinity` = never quarantine (retry forever): delivery of
   * OTHER events is still not blocked, this one is retried on its schedule. Opt into that knowingly.
   */
  maxAttempts?: number;
  /**
   * How long to WAIT after a failed attempt before the event may be handed to the handler again.
   * Default: exponential from 60s, ×2 per attempt, capped at 1h — the same
   * `Math.min(base * 2 ** (attempt - 1), cap)` shape @gnldev/scheduler uses for its retries, with an
   * events-sized base/cap. A number = fixed spacing; `0` = retry on the very next poll.
   *
   * `maxAttempts` counts POLLS, not time, so a retry budget is only a real budget if the attempts are spread over the kind of
   * outage it is meant to survive: 8 attempts × this schedule = ~2h (60+120+240+480+960+1920+3600 seconds of waiting).
   *
   * CONTRACT for the function form: it must return a FINITE number of milliseconds. If it throws, or
   * returns Infinity/NaN/a non-number, the default schedule is used for that attempt and a warning is
   * logged — the delivery of every OTHER event on the topic is not the place to pay for a broken
   * schedule, and Infinity is not storable. "Retry forever" is `maxAttempts: Infinity`, not a delay of Infinity.
   */
  retryDelayMs?: number | ((attempt: number) => number);
  /**
   * How long a started attempt holds the event before it must be renewed (default 5 minutes). When an
   * attempt starts it is counted and the delivery row is held until start + `leaseMs`, so no
   * other poll of this consumer name — in this process or another — hands the
   * event out while it runs. A heartbeat renews the hold every `leaseMs / 3` while the handler runs, so a
   * slow handler is not taken for a dead one. If the process dies, the event is due again once the hold
   * runs out, and that next start counts: an event whose handler takes its process down is quarantined
   * after `maxAttempts` starts, not started forever. The cost of a dead process is this wait.
   */
  leaseMs?: number;
  /**
   * The longest a started attempt is held, counted from its start (default: no limit). After it the
   * heartbeat stops renewing, the event is due again, and that start counts — so a handler that hangs in
   * a live process is eventually quarantined. A handler that legitimately runs longer than this is
   * started again while it runs: set it well above the slowest handler.
   */
  maxHoldMs?: number;
}

/** A delivery that reached `maxAttempts` failures for one consumer — the operator-facing view of a dead letter. */
interface StoredDead {
  error: string;
  attempts: number;
  at: number;
  /** Set by `retryDeadEvent` — released back for delivery, not yet succeeded. */
  releasedAt?: number;
  /** How many times it has been released (quarantine → release → quarantine again). */
  releases?: number;
}

/** An event that has been quarantined for a consumer at least once — the operator-facing view. */
export interface DeadEvent extends StoredDead {
  id: string;
  topic: string;
  consumer: string;
  payload: unknown;
  /** Whose the event is, when it has an owner. */
  resourceId?: string;
  orgId?: string;
  /**
   * `quarantined` = parked, will NOT be delivered until released. `released` = `retryDeadEvent` has
   * handed it back, awaiting the next poll. `delivered` = it eventually succeeded; the record is kept
   * as history (same choice as queue's qfail: an append-only log, dead-letter history is permanent for audit).
   */
  status: 'quarantined' | 'released' | 'delivered';
}

export interface Consumer {
  /**
   * Deliver this consumer's not-yet-acknowledged events to the handler. Returns the count of
   * successfully acknowledged deliveries. Delivery is at-least-once: if the handler
   * throws, the event is not acknowledged and retried on a later poll, once its
   * `retryDelayMs` backoff has elapsed → the handler should be idempotent.
   * After `maxAttempts` failures an event is QUARANTINED (visible via `listDeadEvents`) and stops being redelivered until
   * `retryDeadEvent` releases it.
   */
  poll(): Promise<number>;
  start(): void;
  stop(): void;
}

/**
 * Phase 8 (audit finding: unbounded accumulation): if `maxDepth` is given — throws if, before
 * publishing, the organization's backlog on the topic (the events the slowest caught-up consumer has not passed, and the
 * ones not numbered yet; the store's count, §5 EMIT step 3) has reached/exceeded `maxDepth`.
 */
export class EventDepthExceededError extends Error {
  constructor(
    message: string,
    public readonly detail: { topic: string; depth: number; maxDepth: number },
  ) {
    super(message);
    this.name = 'EventDepthExceededError';
  }
}

/** A topic is a system name: it may not wear the owned-name marker. */
function assertTopic(topic: string): void {
  if (typeof topic !== 'string' || topic === '') throw new TypeError('@gnldev/events: a topic must be a non-empty string');
  assertSystemName(topic);
}

/**
 * Publish an event to a topic (idempotent: same id → a single event again). Returns the stored id.
 *
 * `resourceId`/`orgId` say whose the event is — the handler gets them in `meta`. An explicit `id` is a
 * name within that owner (`ownedName`), as a queued job's is: the log is one for every organization.
 * The handle is the work store's (`storage.work`) or the store itself; an object the store did not make is refused with the
 * store layer's no-port error.
 */
export async function emit(
  workArg: WorkStore,
  topic: string,
  payload: unknown,
  opts: { id?: string; maxDepth?: number } & EventOwner = {},
): Promise<string> {
  refuseUnknownNames('emit', opts, EMIT_OPTS_NAMES);
  const ops = eventsOf(workArg, 'emit');
  assertTopic(topic);
  if (opts.orgId !== undefined) orgPrefix(opts.orgId);
  if (opts.resourceId !== undefined && (typeof opts.resourceId !== 'string' || opts.resourceId === '')) {
    throw new Error(`@gnldev/events: invalid resourceId '${String(opts.resourceId)}' — must be a non-empty string, or omitted for a system event`);
  }
  try {
    const r = await ops.emit({
      via: workArg,
      topic,
      payload,
      ...(opts.resourceId !== undefined ? { resourceId: opts.resourceId } : {}),
      ...(opts.orgId !== undefined ? { orgId: opts.orgId } : {}),
      ...(opts.id !== undefined ? { id: opts.id } : {}),
      ...(opts.maxDepth != null ? { maxDepth: opts.maxDepth } : {}),
    });
    return r.id;
  } catch (err) {
    if (err instanceof EventBacklogRefusedError) {
      // The store counts the event it just inserted; the refusal says how deep the backlog was BEFORE it.
      throw new EventDepthExceededError(err.message, { topic, depth: err.detail.depth - 1, maxDepth: err.detail.maxDepth });
    }
    throw err;
  }
}

/** The default retry schedule: @gnldev/scheduler's backoff shape (src/index.ts:104), events-sized. */
const defaultRetryDelay = (attempt: number) => Math.min(60_000 * 2 ** (attempt - 1), 3_600_000);

const PAGE = 50;

export function createConsumer(
  workArg: WorkStore,
  topic: string,
  handler: EventHandler,
  opts: ConsumerOptions,
): Consumer {
  refuseUnknownNames('createConsumer', opts, CREATE_CONSUMER_OPTS_NAMES);
  const ops = eventsOf(workArg, 'createConsumer');
  assertTopic(topic);
  const pollMs = opts.pollMs ?? 200;
  const backoffOn = opts.backoff ?? true;
  const maxPollMs = opts.maxPollMs ?? pollMs * 32;
  const maxAttempts = opts.maxAttempts ?? 8;
  const leaseMs = opts.leaseMs ?? 300_000;
  const maxHoldMs = opts.maxHoldMs ?? Infinity;
  for (const [k, v] of [['leaseMs', leaseMs], ['maxHoldMs', maxHoldMs]] as const) {
    if (!(typeof v === 'number' && v > 0)) throw new TypeError(`@gnldev/events: createConsumer — ${k} must be a positive number of milliseconds (or Infinity for maxHoldMs), got ${String(v)}.`);
  }
  if (leaseMs === Infinity) throw new TypeError('@gnldev/events: createConsumer — leaseMs must be finite: it is how long a dead process holds an event.');
  const retryDelay: (attempt: number) => number =
    typeof opts.retryDelayMs === 'function' ? opts.retryDelayMs
      : opts.retryDelayMs != null ? () => opts.retryDelayMs as number
        : defaultRetryDelay;

  /**
   * `retryDelayMs` is CALLER CODE called from inside the catch block, where nothing was catching it: a throwing schedule may cost
   * the caller its schedule; it may not cost the topic its delivery. Non-finite is rejected because it is not STORABLE (a
   * SQLite/Postgres store round-trips it through JSON to `null` → `0` → due immediately).
   */
  function delayFor(attempt: number, eventId: string): number {
    let raw: unknown;
    try {
      raw = retryDelay(attempt);
    } catch (e) {
      console.warn(`@gnldev/events: retryDelayMs threw (topic=${topic}, consumer=${opts.name}, event=${eventId}, attempt=${attempt}) — falling back to the default 60s→1h schedule:`, e);
      return defaultRetryDelay(attempt);
    }
    if (typeof raw !== 'number' || !Number.isFinite(raw)) {
      console.warn(`@gnldev/events: retryDelayMs returned ${String(raw)} (topic=${topic}, consumer=${opts.name}, event=${eventId}, attempt=${attempt}) — a delay must be a finite number of milliseconds (it has to survive the store's JSON round-trip); falling back to the default 60s→1h schedule.`);
      return defaultRetryDelay(attempt);
    }
    return Math.max(0, raw);
  }

  // A refused pass is said once per run of refused passes; a served pass clears it, so a later one is said again.
  let saidRefused = false;

  async function poll(): Promise<number> {
    // A store that is not upgraded delivers nothing: it refuses to open (`StoreFormatError`) at the pass's first read, before
    // anything is read for delivery or written — no handler entered, no attempt spent, nothing quarantined; after `gnl upgrade`
    // every waiting event is delivered as usual, in order. Said once per run of refused passes.
    try {
      const n = await pass();
      saidRefused = false;
      return n;
    } catch (err) {
      if (!isStoreUpgradeRefusal(err)) throw err;
      if (!saidRefused) { saidRefused = true; console.warn(`@gnldev/events: the store is not upgraded (topic=${topic}, consumer=${opts.name}) — nothing is delivered until \`gnl upgrade\` has run; every waiting event is then delivered as usual, in order.`); }
      return 0;
    }
  }

  async function pass(): Promise<number> {
    // READ THE LOG INTO THIS CONSUMER'S DELIVERY ROWS: pages until a page reads nothing and numbers nothing (the store numbers new
    // events and moves the consumer's cursor forward in the same transaction as the rows; a consumer created by this read starts at the
    // beginning of the log). A consumer removed (`retired`) is delivered nothing.
    for (;;) {
      const page = await ops.readPage({ via: workArg, topic, consumer: opts.name, pageSize: PAGE });
      if (page.outcome === 'retired') return 0;
      if (page.read === 0 && page.numbering.numbered === 0) break;
    }
    let delivered = 0;
    // A row is taken once per pass: a failure with no delay is due again at once, and the pass must end.
    const seen = new Set<number>();
    for (;;) {
      const due = (await ops.dueDeliveries({ via: workArg, topic, consumer: opts.name, limit: 100 + seen.size })).filter((d) => !seen.has(d.seq));
      if (due.length === 0) return delivered;
      for (const d of due) {
        seen.add(d.seq);
        const taken = await ops.take({ via: workArg, topic, consumer: opts.name, due: d, maxAttempts, leaseMs });
        if (taken.outcome === 'quarantined') {
          console.error(`@gnldev/events: event QUARANTINED — the event did not finish in ${d.attempts} attempts (the process stopped while the handler ran) (topic=${topic}, consumer=${opts.name}, delivery=${d.seq}); inspect with listDeadEvents().`);
          continue;
        }
        if (taken.outcome !== 'held') continue; // lost: another taker has it; gone: the event was erased in between
        const { holder, event: e } = taken;
        // While the handler runs, the hold is renewed (every leaseMs/3) so a slow handler is not taken for a dead process. A lost
        // renewal (a release, or another poll after an expiry) stops it. The hold is this attempt's RIGHT TO RUN (@gnldev/durable
        // executionGrant): the handler's signal aborts when it ends — at maxHoldMs (`timeout`), or when a renewal finds the hold taken
        // (`lease-lost`). Past maxHoldMs the renewal writes no later lease (capped): the hold runs out while the handler is told.
        const grant = executionGrant(`@gnldev/events: event ${e.id} (topic ${topic}, consumer ${opts.name})`, { unheededAfterMs: leaseMs, unheeded: UNHEEDED, ...(maxHoldMs === Infinity ? {} : { maxHoldMs }) });
        grant.keep(
          () => ops.renew({ via: workArg, holder, leaseMs, ...(maxHoldMs === Infinity ? {} : { maxHoldMs }) }),
          { everyMs: leaseMs / 3 },
        );
        const stopBeat = () => grant.dispose();
        try {
          await handler(e.payload, { id: e.id, topic, ...(e.orgId !== undefined ? { orgId: e.orgId } : {}), ...(e.resourceId !== undefined ? { resourceId: e.resourceId } : {}), signal: grant.signal });
          await stopBeat();
        } catch (err) {
          await stopBeat();
          delivered += await failed(holder, e.id, err);
          continue;
        }
        // Handler SUCCEEDED → acknowledge it now. false = the hold was taken (a release, or another poll after an expiry): that
        // holder's outcome stands; the handler may have run twice (idempotency is the handler's job); don't double-COUNT.
        if (await ops.acknowledge({ via: workArg, holder })) delivered++;
      }
    }
  }

  /** The handler threw: the attempt was counted when it started; the store decides pending / quarantined / lost by the hold's token. */
  async function failed(holder: DeliveryHolder, eventId: string, err: unknown): Promise<number> {
    const n = holder.attempts;
    // A STORE THAT IS NOT UPGRADED is not a failed attempt and never quarantines when it is the consumer's OWN store (ruling S2:
    // its format check is asked; a question that fails spends nothing either): the delivery row goes back (one attempt fewer),
    // due again after the normal retry delay, and after `gnl upgrade` the event is delivered once with no operator action.
    // When the own store serves, the refusal came from another store the handler wrote to: an ordinary failed attempt (below).
    if (isStoreUpgradeRefusal(err) && (await ownStoreFormatOf(workArg, 'createConsumer')).answer !== 'serves') {
      const back = await ops.giveBack({ via: workArg, holder, retryDelayMs: delayFor(n, eventId) });
      console.warn(`@gnldev/events: the store is not upgraded (topic=${topic}, consumer=${opts.name}, event=${eventId}) — no attempt spent, the event waits for \`gnl upgrade\`${back ? '' : ' (the delivery changed concurrently; theirs stands)'}:`, err);
      return 0;
    }
    const delay = delayFor(n, eventId); // called ONCE per failure; caller code, may throw (see delayFor)
    const r = await ops.fail({ via: workArg, holder, maxAttempts, retryDelayMs: delay, error: String((err as any)?.message ?? err) });
    if (r === 'lost') {
      // The hold was taken while the handler ran (a release, or another poll after an expiry), or the event was acknowledged: this
      // attempt belongs to a previous hold and may not touch the new one at all. Nothing is quarantined off it.
      console.warn(`@gnldev/events: handler errored (topic=${topic}, consumer=${opts.name}, event=${eventId}) but its hold was lost while it ran (released, taken by another poll, or already delivered) — this attempt is discarded, the other stands:`, err);
    } else if (r === 'quarantined') {
      console.error(`@gnldev/events: event QUARANTINED after ${n} failed attempts (topic=${topic}, consumer=${opts.name}, event=${eventId}) — it will NOT be redelivered until retryDeadEvent(); inspect with listDeadEvents():`, err);
    } else {
      console.warn(`@gnldev/events: handler errored (topic=${topic}, consumer=${opts.name}, event=${eventId}, attempt=${n}/${maxAttempts}) — retrying in ${delay}ms:`, err);
    }
    return 0;
  }

  // Phase 8.1: the tick/backoff/"polling" flag loop lives in @gnldev/durable's shared createPollLoop: if poll() delivers 0 events,
  // the interval grows ×2 while backoffOn (ceiling maxPollMs); it resets to pollMs once something is delivered. poll() catches
  // handler errors internally (above); remaining errors (store I/O etc.) are logged and swallowed by createPollLoop.
  const loop = createPollLoop(async () => (await poll()) > 0, { pollMs, backoff: backoffOn, maxPollMs });

  return {
    poll,
    start: loop.start,
    stop: loop.stop,
  };
}

// ── Dead-letter (quarantine) inspection + release ─────────────────────────────
// A poison event no longer blocks the topic, but "doesn't block" is only acceptable if "what happened to it" is answerable. These
// two functions are that answer, the same pair @gnldev/queue exposes for jobs (listJobs / retryJob).

/**
 * Every event that has been quarantined for `consumer` on `topic` — including ones later released
 * and delivered (`status`), because dead-letter history is permanent for audit.
 * MANAGEMENT function: do NOT call it from a poll loop.
 */
export async function listDeadEvents(workArg: WorkStore, topic: string, consumer: string): Promise<DeadEvent[]> {
  const ops = eventsOf(workArg, 'listDeadEvents');
  return (await ops.listDeadEvents({ via: workArg, topic, consumer })) as DeadEvent[];
}

/**
 * Releases a quarantined event back for delivery to `consumer` (attempt count reset to 0, due immediately). The next `poll()`
 * hands it to the handler again. Returns `false` (no-op) if the event was never quarantined or has since been DELIVERED,
 * mirroring `retryJob`, which only acts on jobs that actually reached the dead-letter state.
 *
 * Release is per-consumer (a topic is FAN-OUT: a re-emitted copy would force redelivery on healthy consumers). The store does it
 * in one transaction on the delivery row, so a release that lands while an attempt runs makes that attempt's hold lost.
 */
export async function retryDeadEvent(workArg: WorkStore, topic: string, consumer: string, eventId: string): Promise<boolean> {
  const ops = eventsOf(workArg, 'retryDeadEvent');
  return ops.retryDeadEvent({ via: workArg, topic, consumer, eventId });
}

// ─── Erasure ───────────────────────────────────────────────────────────────────────────────────

/** What `eraseSubject` and `purgeOrganization` (in `@gnldev/durable`) call to erase a person's, or a whole organization's, share of a package. */
export interface SubjectEraser {
  name: string;
  erase(owner: { resourceId: string; orgId?: string }): Promise<number>;
  eraseOrganization?(orgId: string): Promise<number>;
}

/**
 * Erase one person's events on every topic: the events and their delivery rows (a dead-letter record holds the handler's error text,
 * and goes with its event). Found by the owner columns the engine wrote, never by payload, and without knowing a single topic or
 * consumer name. Handed an organization (`{ orgId }`, by `purgeOrganization`), it erases every event owned under it. The store
 * refuses a handle of an organization's own storage.
 */
export function eventEraser(workArg: WorkStore): SubjectEraser {
  const ops = eventsOf(workArg, 'eventEraser');
  return {
    name: 'events',
    erase: async (owner) => (await ops.eraseEvents({ via: workArg, orgId: owner.orgId ?? '', subjectId: owner.resourceId })).deleted,
    eraseOrganization: async (orgId) => (await ops.eraseEvents({ via: workArg, orgId })).deleted,
  };
}

