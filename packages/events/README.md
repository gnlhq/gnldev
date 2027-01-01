# @gnldev/events

> Part of [GNL](https://github.com/gnlhq/gnldev), a full agent framework for TypeScript — works with the rest of it, or on its own.

A **durable event/notification bus** on top of the store. `emit` writes an event row; each consumer reads the
topic into its own delivery rows and acknowledges each event **after** its handler succeeds: **exactly-once marking +
at-least-once delivery**. If the handler throws or the process dies, the event isn't lost — a later poll retries it (on the
backoff schedule below, until `maxAttempts`). The cost: between handler success and the acknowledgement, a crash (or a
concurrent poll race) can cause redelivery → **write the handler as idempotent**, or use something durable
inside it (`runDurable`/`claim`). Fan-out: N consumers → each gets every event at least once, through its own delivery rows.

## When to use it

Use events when something **happened** and several independent parts of your app should react, each at its own pace:
a refund was issued (send the email, update the ledger, tell the analytics), an order shipped, a document was indexed.
The emitter does not know who listens; a consumer that fails does not affect the others; a new consumer can be added later.

## When you do not need it

| You need | Use instead |
|---|---|
| One piece of work done by exactly one worker, with retries, delays, cancel and a per-job status | [@gnldev/queue](../queue/README.md) |
| Something that starts on a calendar | [@gnldev/scheduler](../scheduler/README.md) |
| A multi-step procedure with waits, where finished steps must not re-run | [@gnldev/workflow](../workflow/README.md) |
| An agent run started by a request, that outlives it | `createGnl`'s own runs (`gnl.run`), see [A run outlives its caller](../durable/README.md#a-run-outlives-its-caller-creategnl) |

An event handler has **no durable run around it**: there is no `ctx.run`, and delivery is at-least-once, so the handler itself must be safe to
repeat. If you need "once, durably" for one consumer's work, have the handler `enqueue` a job (with an id taken from the event's `meta.id`).

> Install: `pnpm add @gnldev/events` — or use it from a [repo clone](https://github.com/gnlhq/gnldev): `pnpm install && pnpm -r build`.

```bash
npm i @gnldev/events   # peer: @gnldev/durable
```

```ts
import { emit, createConsumer } from '@gnldev/events';
import { SqliteStorage } from '@gnldev/durable/sqlite';

const storage = new SqliteStorage('runs.db');   // emit/createConsumer take the WORK store

// Publish (idempotent: same id → a single event).
await emit(storage.work, 'refunds', { orderId: 'o1', amount: 50 }, { id: 'refund-o1' });

// Consume (each consumer name gets its own delivery rows; the handler must be idempotent).
const consumer = createConsumer(storage.work, 'refunds', (payload, meta) => notify(payload), { name: 'emailer' });
await consumer.poll();   // or consumer.start()
```

## API

### What your app calls

- `emit(work, topic, payload, { id?, maxDepth?, resourceId?, orgId? }) → eventId` — `work` is `storage.work`. Idempotent: the same `id` is one event.
  With an owner, the handler's `meta` carries `resourceId`/`orgId`, so the run it starts is that user's.
  An explicit `id` is then a name within that owner (the returned id is the stored one), and an organization-scoped work store
  is refused (no consumer polls it). A system event (no owner) is stored and delivered exactly as before.
  `maxDepth` is counted per organization and topic: if the backlog (the events the slowest caught-up consumer has not passed, plus the ones
  not numbered yet) has reached `maxDepth`, `emit` throws `EventDepthExceededError` (`detail: { topic, depth, maxDepth }`).
  **The owner never travels in the payload.** It is stored in the event's owner columns, and `meta` is read from them. A payload that carries its own "owner" field — a forwarded webhook,
  say — is delivered as bytes, never read as someone's. A system `id` or a topic cannot start with the
  owned-name marker (`~o~`), so no caller can spell one either. A topic must be a non-empty string.
- `createConsumer(work, topic, handler, opts) → { poll, start, stop }` — `handler(payload, meta)` may be async; `meta` is `{ id, topic, resourceId?, orgId?, signal }`
  (`EventMeta`). `poll()` delivers what is due and returns how many events were acknowledged; `start()` polls in a loop; `stop()` ends the loop.
  `opts` (`ConsumerOptions`):

  | Option | Default | What it does |
  |---|---|---|
  | `name` | required | the consumer's identity; delivery rows are separated by it (fan-out) |
  | `pollMs` | 200 | poll interval of `start()` |
  | `backoff`, `maxPollMs` | `true`, `pollMs*32` | an empty poll doubles the interval up to the cap; an event delivered resets it |
  | `maxAttempts` | 8 | attempts started before the event is quarantined for this consumer; `Infinity` never quarantines |
  | `retryDelayMs` | exponential, 60 s doubling to 1 h | wait before an event is handed out again: a number, or `(attempt) => ms` |
  | `leaseMs` | 300 000 | how long a started attempt holds the event before it must be renewed (renewed every `leaseMs / 3`); finite |
  | `maxHoldMs` | no limit | the longest one attempt may be held; then `meta.signal` aborts (`timeout`) and the event is due again |

  A **new consumer name starts at the beginning of the topic**: it is delivered every event the topic still holds, not only new ones.
  `meta.signal` aborts when the attempt's hold ends (`ExecutionRevokedError`, `reason.why`: `timeout` or `lease-lost`); the framework cannot stop a handler that ignores it.
- `listDeadEvents(work, topic, consumer) → DeadEvent[]` — everything quarantined for that consumer,
  with `status` (`quarantined` | `released` | `delivered`), `attempts`, `error`, `at`, `releases`, `releasedAt`, the owner (`resourceId`/`orgId`) and the
  original `payload`. A management call: don't put it in a poll loop.
- `retryDeadEvent(work, topic, consumer, eventId) → boolean` — hands a quarantined event back for
  delivery to that one consumer (fresh attempt budget, due at once). It returns `true` once. It returns `false` (nothing written) when the
  event was never quarantined for that consumer, when it is not `quarantined` now (already released and waiting for a poll, or already delivered),
  or when there is no such event.
- `eventEraser(work)` erases one person's events on every topic, with their delivery rows (a dead-letter record holds the handler's error
  text and goes with its event), without knowing a topic or consumer name. Pass it to `eraseSubject` from
  `@gnldev/durable` with the queue's and the scheduler's erasers
  ([example](../queue/README.md#erasing-a-person)). Given an organization (`purgeOrganization`), it erases every event owned under it. The store
  refuses a handle of an organization's own storage.
- `EventDepthExceededError` and the types `EventOwner`, `EventMeta`, `EventHandler`, `ConsumerOptions`, `Consumer`, `DeadEvent`.

### For the author of another package

| Export | What it does | Who needs it |
|---|---|---|
| `SubjectEraser` | the shape `eraseSubject` calls: `{ name, erase(owner), eraseOrganization?(orgId) }` | the author of another package's eraser |

There are no internal-only exports in this package.

## How it works
An event is a row in the store's `events` table, numbered per topic; a consumer (`event_consumers`) reads the new events into its own delivery
rows (`event_deliveries`), one per event. The same event flows to several consumers because each consumer name has its own rows. The
acknowledgement is written after handler success, conditioned on the attempt's hold, so the delivery guarantee is at-least-once; the
marking itself happens once.

A delivery is **taken** before its handler runs: the attempt is counted, and the row is held for `leaseMs`. One failing event does **not** hold back the ones behind it: the pass keeps going
through the rest, and the failing event waits in its own row for its next time. That is also why retries are finite — see the dead-letter below.

## Retries + dead-letter (`maxAttempts`, `retryDelayMs`)
A handler that keeps throwing is retried on a spaced-out schedule, and after `maxAttempts` attempts the
event is **quarantined** (dead-lettered) for that consumer instead of retried forever.

**An attempt is counted when it starts**, so one the process died in counts too: a handler that takes its
process down every time (an out-of-memory, a kill) is quarantined after `maxAttempts` starts with "the
event did not finish in N attempts", not started forever. `attempts` in `listDeadEvents` counts attempts
started. While a handler runs, the event is **held** for `leaseMs` (default 5 minutes) and a heartbeat
renews the hold every `leaseMs / 3`: no other poll under the same consumer name — another process, for
instance — hands it out meanwhile, and a slow handler is not taken for a dead one. When a
process dies the event waits out the hold, then its next start counts. `maxHoldMs` (default: no limit)
caps how long one attempt may be held, so a handler that hangs in a live process is eventually
quarantined; a handler that legitimately runs longer than it is started again — set it well above the
slowest handler.

- `maxAttempts` (default **8**) — the same idea as [@gnldev/queue](../queue/README.md)'s `maxAttempts`: after that many
  started attempts the event is dead-lettered. `Infinity` disables
  quarantine (retry forever) — delivery of other events is still not held back.
- `retryDelayMs` (default: exponential, 60s doubling to a 1h cap; a number = fixed spacing; `0` =
  retry on the very next poll) — the wait before an event may be handed to the handler again. Without
  it `maxAttempts` would count polls rather than time: at `pollMs: 200` the whole budget burns in about
  a second, so a one-second downstream blip would dead-letter everything in flight. With the defaults
  a failing event is given up on after **~2 hours**, not one second. A waiting event is skipped, never
  lost.
  The function form must return a finite number of milliseconds; if it throws or returns
  `Infinity`/`NaN`/a non-number, that attempt falls back to the default schedule and logs a warning
  (one consumer's broken schedule must not stop the topic's other deliveries). "Retry forever" is
  `maxAttempts: Infinity`, not a delay of `Infinity`.
- A quarantined event is **not** acknowledged — quarantine records that the consumer never saw it. It is
  logged at `console.error` when it happens, listed by `listDeadEvents`, and comes back only through
  `retryDeadEvent`, which is per-consumer (re-emitting would fan out to healthy consumers too).
  The dead-letter record is kept as history after a successful retry (`status: 'delivered'`).
- A store that is not upgraded (`gnl upgrade` has not run) delivers nothing and says so once: no handler is entered, no attempt is spent, and every waiting event is delivered in order once the upgrade has run.

```ts
import { emit, createConsumer, listDeadEvents, retryDeadEvent } from '@gnldev/events';
import { SqliteStorage } from '@gnldev/durable/sqlite';

const storage = new SqliteStorage('runs.db');
await emit(storage.work, 'refunds', { orderId: 'o1' }, { id: 'refund-o1' });

const consumer = createConsumer(
  storage.work,
  'refunds',
  async (payload: { orderId: string }) => {
    await paymentApi.refund(payload.orderId);      // must be idempotent — delivery is at-least-once
  },
  {
    name: 'refunder',
    maxAttempts: 6,                                // quarantine after 6 failed attempts (default 8)
    retryDelayMs: (attempt) => Math.min(30_000 * 2 ** (attempt - 1), 15 * 60_000),
  },
);
await consumer.poll();

// The operator surface: what was given up on, and how to hand it back once the cause is fixed.
for (const dead of await listDeadEvents(storage.work, 'refunds', 'refunder')) {
  if (dead.status !== 'quarantined') continue;     // 'released' / 'delivered' are history, not a backlog
  console.error(`refund ${dead.id} failed ${dead.attempts}x: ${dead.error}`);
  await retryDeadEvent(storage.work, 'refunds', 'refunder', dead.id);
}
```

## Cost of a failing or waiting event

A failing event waits in its own delivery row, with its next time. A poll reads the log's new events (50 per page) into this consumer's delivery rows,
then takes the deliveries that are due (up to 100 at a time). A waiting or quarantined event is therefore not re-read from the log on every poll.
A **new** consumer reads the whole topic once.

## Empty-poll backoff (on by default)
If `start()` delivers no events on a given `poll()` call, the next wait starts at `pollMs` and doubles
(cap: `maxPollMs ?? pollMs*32`); it resets to `pollMs` as soon as an event is delivered. This prevents a
large number of consumers on an empty topic from generating tens of thousands of empty queries per second
(a poll storm). `backoff: false` reverts to the old fixed-interval behavior.

## License

Apache-2.0 — see [LICENSE](./LICENSE).
