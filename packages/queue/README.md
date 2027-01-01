# @gnldev/queue

> Part of [GNL](https://github.com/gnlhq/gnldev), a full agent framework for TypeScript — works with the rest of it, or on its own.

**Durable background-task queue + worker** on top of the store. Each job runs as a durable run: if the process crashes mid-job, another worker takes the job and the run resumes from the journal, and a side effect already recorded as done is not run again ([at-most-once](../durable/README.md#what-never-charged-twice-actually-means)). A worker takes a job under a lease. A worker whose process is frozen (a GC pause, a VM migration, `SIGSTOP`) keeps its job however long, and a worker whose process died loses it at once. The process is asked through the store's process liveness (`SqliteStorage`, `PostgresStorage`, `MysqlStorage` and `MongoStorage` answer for themselves); without one, the lease's TTL (`ttlMs`) decides.

> Install: `pnpm add @gnldev/queue` — or use it from a [repo clone](https://github.com/gnlhq/gnldev): `pnpm install && pnpm -r build`.

```bash
npm i @gnldev/queue   # peer: @gnldev/durable
```

## When to use it

Use the queue when a piece of work must happen **later, elsewhere, or with retries**, and exactly one worker should take each job:

- work a request should not wait for (send an email, build a report, call a slow API);
- work that must survive a crash or a deploy, and be retried when the handler throws;
- work you want to throttle (`typeConcurrency`), delay (`runAt`), cancel, or list and retry when it failed for good;
- work that belongs to one user of one organization (the job's run is that user's).

## When you do not need it

| You need | Use instead |
|---|---|
| An agent run that keeps going after the HTTP request that started it, and that another process continues if its process dies | `createGnl`'s own runs (`gnl.run`, `gnl.stream`): they already run apart from the caller, see [A run outlives its caller](../durable/README.md#a-run-outlives-its-caller-creategnl) |
| Something that happens on a calendar: every night, every 5 minutes, once at a time | [@gnldev/scheduler](../scheduler/README.md) (it starts a workflow; a workflow step can `enqueue` a job) |
| Tell several independent consumers that something happened (each gets its own copy) | [@gnldev/events](../events/README.md) |
| A procedure of several steps that may wait for a time or a person, where finished steps must not run again | [@gnldev/workflow](../workflow/README.md) (a job handler can run one) |
| A chat bot on Slack or Telegram | [@gnldev/channels](../channels/README.md) (it builds on this queue) |

A queue job has **one consumer**: the first worker that takes it. If three parts of your app must each react to the same fact, that is an event, not a job.

## Set it up

```ts
import { enqueue, createWorker } from '@gnldev/queue';
import { SqliteStorage } from '@gnldev/durable/sqlite';

const storage = new SqliteStorage('runs.db');

// Producer: idempotent enqueue (same id → single job). Takes the WORK store, not the run journal.
await enqueue(storage.work, 'send-email', { to: 'a@x.com' }, { id: 'email:order-1' });

// Enqueue the same id with a DIFFERENT type or payload and the first job still wins (it runs once, with its own
// payload), but the process prints one `console.warn` per job id: what happened (and whether the type, the
// payload or both differ), why, and to use a new id (`id: 'import-42-v2'`). It never prints the payload, and
// compares it in its JSON form (a Date and its ISO text are the same payload). A job id the queue generates is never compared. The
// comparison uses a fingerprint stored in the job's row; the store says whether the id was already there, so a new id costs nothing extra.

// Consumer: retried on handler crashes (dead-letter after maxAttempts). Takes the whole storage —
// it needs the work store to take jobs and the run journal to keep the side effect at-most-once.
const worker = createWorker(storage, {
  // A bare `await sendEmail(...)` here is AT-LEAST-once: a crash after the send but before the
  // job is recorded as done gives the job to another worker, and the handler runs again. Route it through the job's durable
  // run (`ctx.run`, a runDurable on a stable runId), and the send happens once.
  'send-email': async (payload, ctx) => ctx.run({ model, tools, prompt: '...' }),
});
await worker.runOnce();   // or worker.start() (poll loop)
```

### One queue: enqueue here, run here

`createQueue` is the two calls above in one: the handlers, and a worker that runs them, started in this process. Pass `worker: false` when the workers run elsewhere.

```ts
import { createQueue } from '@gnldev/queue';
import { SqliteStorage } from '@gnldev/durable/sqlite';
const storage = new SqliteStorage('runs.db');

const queue = createQueue(storage, { 'send-email': async (payload, ctx) => { /* ... */ } });
await queue.enqueue('send-email', { to: 'a@x.com' }, { id: 'email:order-1' });
await queue.enqueueMany([                      // several jobs in ONE write: all of them, or none
  { type: 'send-email', payload: { to: 'b@x.com' }, options: { id: 'email:order-2' } },
  { type: 'send-email', payload: { to: 'c@x.com' }, options: { id: 'email:order-3' } },
]);
// on shutdown: await queue.close();
```

A job still waiting after `NO_WORKER_NOTICE_MS` (10 s) with no worker polling its store is reported once per type (`console.warn`): enqueued where nothing consumes it, it would otherwise wait without a word.

## Delays, retries, cancelling, concurrency

```ts
import { enqueue, createWorker, cancelJob } from '@gnldev/queue';
import { InMemoryStorage } from '@gnldev/durable';
declare function sendReminder(p: unknown, signal: AbortSignal): Promise<void>;
const storage = new InMemoryStorage();

// Not before a time (epoch ms or a Date). Stored in the job's row, so it survives restarts.
const id = await enqueue(storage.work!, 'remind', { to: 'a' }, { runAt: Date.now() + 60 * 60_000 });

// Changed your mind: no worker starts it after this returns true.
await cancelJob(storage.work!, id);

// A bare call is at-least-once (see above): `sendReminder` must be safe to repeat, or go through `ctx.run`.
createWorker(storage, { remind: async (p, ctx) => sendReminder(p, ctx.signal) }, {
  retryDelayMs: (attempt) => 1_000 * 2 ** (attempt - 1), // 1s, 2s, 4s… between failed attempts
  concurrency: 4, // this worker runs up to 4 jobs at once
  typeConcurrency: { remind: 2 }, // at most 2 `remind` jobs at once across ALL workers
});
```

- **`retryDelayMs`** (number or `(attempt, err) => ms`, default 0): after a failed attempt the job may
  not run again before `now + delay`. The time is stored in the job's row, so every worker
  honours it, also after a restart. The last attempt dead-letters without waiting. A function that throws
  counts as no delay (and logs a warning).
- **`maxAttempts`** (default 5): how many attempts before a job is dead-lettered (`failed`).
- **Attempts are counted when they start**, so an attempt the process died in counts too: a handler that
  takes its worker down every time is dead-lettered after `maxAttempts` starts, not started forever.
  `listJobs()` reports attempts started (a job done on its first try shows 1).
- **`runAt`**: compared with the store's clock. A waiting job does not hold up the jobs behind it.
  Re-enqueuing the same id keeps the first `runAt`.
- **`cancelJob(work, id)`** → `true` if it cancelled the job, `false` for an unknown or already finished
  one. A job that is running is not killed: its `ctx.signal` aborts on the worker's next heartbeat tick
  (`ttlMs/3`; with `heartbeat: false` a cancel is not noticed by a running handler), and `ctx.run` passes that signal on.
  If the handler finishes anyway the job shows `done`; otherwise `cancelled`. The job's run is canceled with it unless it had
  completed: a late `ctx.run`, or any other call of that run id, is refused. `retryJob` does not take a cancelled job.
- **`concurrency`** (default 1): that many independent poll loops in one worker, after `start()`.
  `runOnce`/`drain` still run one job per call, and `drain` runs only what is eligible now.
- **`typeConcurrency`**: a per-type limit for the whole fleet, kept as that many slots in the store
  (`job_type_slots`), each held by a job's lease. A dead worker's slot frees with its lease (at once when the
  process is known dead, after `ttlMs` otherwise). Give every worker the same numbers.
- **`maxHoldMs`** (default: no limit): how long one attempt may hold its job. When it is up, `ctx.signal` aborts
  (`timeout`); a handler that stops on it has failed this attempt. The lease is kept until the handler returns.
- A job whose own run (`ctx.runId`) was canceled (`cancelAgentRun`, `cancelWorkflowRun`, a parent's cancel) or erased also
  ends `cancelled`: its handler is not started again, no retry, no dead letter. A handler that calls ANOTHER run that is
  canceled fails like any other.
- `listJobs` shows `status: 'cancelled'` and, for a job that is waiting, `notBefore`.

## Jobs for an end user

A job can say whose it is. The job's run belongs to that owner, and the handler does not pass it on:
`ctx.run` starts the run as the owner.

```ts
import { enqueue, createWorker } from '@gnldev/queue';
import { InMemoryStorage, user } from '@gnldev/durable';
declare const model: import('@ai-sdk/provider').LanguageModelV4;

const storage = new InMemoryStorage();
await enqueue(storage.work!, 'weekly-summary', { week: 39 }, { caller: user('ayse', 'acme') });
// the same job, in the shorthand: { resourceId: 'ayse', orgId: 'acme' }

createWorker(storage, {
  // ctx.run = runDurable on the job's journal and runId, as the job's owner. Nothing to forget.
  'weekly-summary': async (payload, ctx) => ctx.run({ model, prompt: `Summarise week ${payload.week}` }),
});
```

- **Who the run is.** `ctx.caller` is read once from the owner recorded at `enqueue`: `user(id, org)`,
  `staff(org?)` when you enqueued with `caller: staff()`, else `unknown`. A job with no owner is never
  staff by omission — the same rule as `runDurable`. Giving both `caller` and a different `resourceId`/`orgId` is refused.
- **Forgetting cannot give an ownerless run.** Before the handler runs, the worker records the job's
  owner as the owner of `ctx.runId`. A handler that still calls `runDurable({ runId: ctx.runId, … })`
  without the user, or with another user, is refused (`RunOwnerMismatchError`) — the job fails
  loudly instead of producing a run only staff can see.
- **A workflow instead of an agent:** `gnl.runWorkflow(name, input, { runId: ctx.runId, caller: ctx.caller })`.
- `ctx.journal` and `ctx.storage` are scoped to the job's organization. Build the organization's
  `createGnl` from `ctx.storage`.
- `retryJob` and `ctx.enqueue(type, payload)` keep the owner and the organization.
- `retryJob(work, id)` adds a new job (the dead letter stays, for audit) that **continues the dead
  letter's run**: `ctx.runId` is the original `job:<id>`, so a side effect the run already recorded as done
  is replayed, not fired again. For a fresh run on purpose: `retryJob(work, id, { newRun: true })`.
  Passing `ctx.storage.work` to `enqueue` is refused, since no worker polls that store; use `ctx.enqueue`.
- An explicit `id` is a name **within its owner**: two organizations (or two users) using `weekly-report`
  get two jobs. `enqueue` returns the stored id; use that one with `retryJob`, `getJob` and `listJobs`. A system
  job's id is kept as given.
- `maxDepth` is counted per organization (jobs with no organization count together): if that organization already has
  `maxDepth` live jobs (waiting, pending or running), `enqueue` throws `QueueDepthExceededError` (`detail: { type, depth, maxDepth }`).
  The count stops at `maxDepth`, so its cost does not grow with the queue.

### Upgrading a job that already exists

A job enqueued before it had an owner keeps its old id. Enqueuing it again with an owner would add a
second job, and both would run. Move it once, with the workers stopped:

```ts
import { moveJob } from '@gnldev/queue';
import { InMemoryStorage } from '@gnldev/durable';
const storage = new InMemoryStorage();

await moveJob(storage.work!, 'weekly-report', { orgId: 'acme' }); // → the owned id
```

The owned job takes over the old one's state (finished stays finished, a dead letter stays dead) and
a live old one becomes `moved`. A job that had started keeps no progress: its run was `job:<old id>`, the moved job's is new.
After that, `enqueue(…, { id: 'weekly-report', orgId: 'acme' })` finds the moved job. `moveJob` returns the owned id, or
`null` when there is no such job, and refuses an id that already has an owner.

### Upgrading from 0.18

0.18 kept jobs as records of the work store; this version keeps them as rows (`jobs`, `job_lanes`, `job_type_slots`,
`queue_workers`). Register the queue's upgrade step once, next to the store, and `gnl upgrade` runs it:

```ts
import { registerUpgradeSteps } from '@gnldev/durable';
import { queueUpgrade } from '@gnldev/queue';

registerUpgradeSteps(storage, [queueUpgrade]);
```

The step is named `legacy-jobs`. It moves the 0.18 jobs and their lanes into the tables (a finished job stays finished, a
live one stays pending and its run is held). No worker runs during the upgrade. A store that still holds jobs in the 0.16
log (`qjob`) is refused, and the error names 0.18's `gnl upgrade --only queue/lanes`: run that with 0.18 first.

### Erasing a person

`jobEraser(storage)` removes one person's jobs: the job rows, the handler's error text kept on a failed job, the lease
and slot rows, and the job runs. Hand it to
`eraseSubject` from `@gnldev/durable` together with the other packages' erasers. `eraseSubject` takes
the storage itself and erases every store it holds (runs, threads, working memory, documents, owned
jobs and events); the erasers add what each package keeps in its own format:

```ts
import { jobEraser } from '@gnldev/queue';
import { triggerEraser } from '@gnldev/scheduler';
import { eventEraser } from '@gnldev/events';
import { InMemoryStorage, eraseSubject, toJournal } from '@gnldev/durable';

const storage = new InMemoryStorage();
const journal = toJournal(storage);
await eraseSubject(storage, 'ayse', {
  orgId: 'acme',
  erasers: [jobEraser(storage), triggerEraser(journal), eventEraser(storage.work!)],
});
```

`jobEraser` takes the root storage (an organization-scoped work view is refused, except the bound handle of a linked store).
Given only an organization (`purgeOrganization` does), it erases every job owned under it, its members' too.

## API

### What your app calls

- `enqueue(work, type, payload, { id?, maxDepth?, caller?, resourceId?, orgId?, runAt? }) → jobId` — `work` is `storage.work`.
  `caller` is an engine `Caller` (`user(id, org)`, `staff(org?)`); `resourceId`/`orgId` are its shorthand. Unknown option names are refused.
  Refused too: an organization-scoped work store, a bad `orgId`, a non-finite `runAt`, and (for an id you chose) a run id that
  can never be born.
- `enqueueMany(work, jobs) → jobIds` — `jobs` is `[{ type, payload, options? }]` (`options` are `enqueue`'s). One store write: all of the
  jobs or none. Repeating an id inside the call is one job. Ids come back in call order.
- `createQueue(storage, handlers, opts?) → { enqueue, enqueueMany, worker?, close }` — a worker over `handlers` started in this process; `opts` are `createWorker`'s plus `worker: false` (run nothing here). `close()` stops that worker and waits for the job it holds.
- `createWorker(storage, handlers, opts?) → { runOnce, drain, start, stop, close }` — `handlers` is `{ [type]: (payload, ctx) => Promise }`. A job whose type has no handler in this worker is dead-lettered at once (`no handler: <type>`): a worker takes any due job, so every worker needs a handler for every type on its store. `runOnce()` takes one job and resolves `true` if it processed one; `drain()` runs `runOnce` until nothing is due and returns the count; `start()` polls; `stop()` takes nothing new; `close()` stops and waits for the jobs it holds (call it before closing the store). Options:

  | Option | Default | What it does |
  |---|---|---|
  | `owner` | random `w-…` | the worker's name in the store |
  | `ttlMs` | 30 000 | lease length; decides only when the holder's process cannot be asked. The heartbeat renews every `ttlMs/3` |
  | `pollMs` | 200 | poll interval of `start()` |
  | `maxAttempts` | 5 | attempts before a dead letter |
  | `retryDelayMs` | 0 | wait before the next attempt: ms, or `(attempt, err) => ms` |
  | `concurrency` | 1 | poll loops in this worker |
  | `typeConcurrency` | none | `{ [type]: n }`, a per-type limit across all workers |
  | `maxHoldMs` | no limit | how long one attempt may hold its job |
  | `heartbeat` | `true` | renew the lease while the handler runs; `false` only for test/debug |
  | `maxRenewFailures` | 3 | renewals failing in a row before the worker treats the lease as lost (`ctx.signal` aborts, `lease-lost`) rather than risk running the job twice |
  | `backoff`, `maxPollMs` | `true`, `pollMs*32` | an empty poll doubles the interval up to the cap; a job taken resets it. `backoff: false` polls at a fixed interval |
  | `onError` | log once | `(err, jobId)` called for each failed attempt; without it a job that fails for good is logged once (`console.error`) with its run id and the error's code |
  | `liveness` | the process's | only for a custom storage that cannot answer for itself. The built-in stores take it as `new XStorage({ liveness })`, and one passed here beside it is refused (`LivenessConflictError`). A shared store with none is refused (`LivenessRequiredError`) |

- `JobCtx` gives the handler `{ journal, jobId, runId, caller, run, storage, orgId?, enqueue, signal }`. `ctx.run(args)` is
  `runDurable` on `journal`/`runId` as `caller` — it keeps the side effect at-most-once and the run the owner's (`JobRunArgs` is `runDurable`'s
  arguments without `journal`, `runId`, `caller` and `resourceId`). `ctx.signal` aborts when the worker's right to run the job ends
  (`ExecutionRevokedError`, `reason.why`: `canceled`, `lease-lost` or `timeout`); a handler that ignores it keeps running, and the
  framework cannot stop it, so keep side effects inside `ctx.run`.
- `getJob(work, id) → JobStatus | undefined` — one job by its stored id.
- `listJobs(work, { orgId?, cursor?, limit? })` — a page of ONE organization's jobs (with no `orgId`: the jobs that
  have no organization, and only those), in enqueue order, each with its `resourceId`/`orgId` next to its status.
  A `JobStatus` is `{ id, type, status, attempts, notBefore?, resourceId?, orgId? }`; `status` is `pending`, `running`, `done`,
  `failed`, `cancelled`, `in-doubt` or `moved`.
- `listAllJobs(work, { cursor?, limit? })` — a page of EVERY job, for an operator: the jobs with no organization,
  then each organization's, lane by lane in name order, each in enqueue order. A listing is fixed at its
  start: every job enqueued before its first page is listed exactly once, and one enqueued after it — into
  any lane, a new organization's included — is not (it is the next listing's), so it ends under producers
  that never stop. "Before" is the store's clock at the first page. Refuses an organization's view of the store; pass the root storage.
- `retryJob(work, id, { maxDepth?, newRun? }) → newId | null` — re-enqueues a dead letter (`failed` or `in-doubt`) for the same owner. `null` (nothing
  done) for a job that is not a dead letter.
- `cancelJob(work, id) → boolean` — cancels a job that has not finished (see above).
- `QueueDepthExceededError` — thrown by `enqueue`/`retryJob` when `maxDepth` is reached.

### For a store adapter, an upgrade or an operator

| Export | What it does | Who needs it |
|---|---|---|
| `moveJob(work, id, owner)` | gives a pre-owner system job its owner without doubling it | an app upgrading from before jobs had owners |
| `queueUpgrade` | the queue's upgrade step (`legacy-jobs`) for `registerUpgradeSteps` | an app upgrading from 0.18 |
| `jobEraser(storage)` | erases one person's (or an organization's) jobs; returns a `SubjectEraser` | an app using `eraseSubject` / `purgeOrganization` |
| `SubjectEraser` | the shape `eraseSubject` calls: `{ name, erase(owner), eraseOrganization?(orgId) }` | the author of another package's eraser |
| `NO_WORKER_NOTICE_MS` | 10 000: how long a job may wait with no live worker before the warning | tests, or to read the number |
| types `JobHandler`, `JobOwner`, `EnqueueOptions`, `EnqueueManyJob`, `ListJobsOptions`, `ListAllJobsOptions`, `QueueWorkerOptions`, `QueueOptions`, `Worker`, `Queue`, `JobStatus`, `JobRunArgs`, `JobCtx` | the shapes above | TypeScript callers |

### Internal exports — do not build on these

- `ANSWERS_A_QUESTION` — a marker `@gnldev/channels` sets on a job whose id carries an answer (an approval decision), so a repeat of it is never compared or warned about.

## How it works
A job is a row in the store's `jobs` table, in a lane per organization (`job_lanes`); a worker takes the next due job in one transaction and holds it under a lease. The lease names the worker's process, and another worker asks THAT process — through the store's liveness (a Postgres, MySQL or MongoDB session, a Sqlite file lock) — whether the lease is held, not how old it is: a frozen worker keeps its job, a dead one releases it at once. Crash → the process is gone → reclaim → handler runs again → `runDurable` resumes from the journal → **a side effect already recorded as done is not repeated**; one caught in the crash window blocks and asks rather than re-firing ([at-most-once](../durable/README.md#what-never-charged-twice-actually-means)).

The worker's lease is **on the job**, not a lock on the run. That is why the
example above works: your handler is free to take its own run lock on `ctx.runId` — a `lock` option, or
a `runWorkflow` under `preset: 'critical'` — and the two nest instead of colliding.

## A job whose last attempt never reported (`in-doubt`)
A job that reaches `maxAttempts` while its last attempt never reported — its worker cut off from the store, not crashed in the handler — is `in-doubt`, not `failed`: that attempt may still finish. It is not started again. A handler that finishes after its worker lost the job records the job `done`, over an `in-doubt` or `failed` dead letter. `retryJob` retries an `in-doubt` job like a dead letter. A job whose handler threw is still `failed`.

## Shutting down
`drainProcess()` / `drainOnSignal()` from `@gnldev/durable` stop the worker taking new jobs and wait for the one in a handler to end, then the process exits. Give the process manager more time than the drain (pm2 `kill_timeout: 30000`). A job whose run the drain released at its next step (`RunDrainedError`) did not fail: its attempt is given back and it stays pending for another process, which continues the same run. The same holds for a lost liveness session (`LivenessUnavailableError`) and a run refused because it executes elsewhere — none of them is an attempt or reaches `onError` (`attemptEndOf` in `@gnldev/durable` decides it, for the scheduler too). While a worker holds a job, `gnl pending` lists it as running.

## Heartbeat + empty-poll backoff (both on by default)
`heartbeat`: a lease written without a process (a store with no liveness) is judged by its age; if a job's handler runs longer than `ttlMs`, that lease could expire before the handler finishes, letting a second worker take over the same job and run it twice — `createWorker` prevents this by renewing the lease every `ttlMs/3` while the handler runs. If a real takeover is detected (the renewal answers that the job is another worker's), this worker's handler is told through `ctx.signal` (`lease-lost`), and its retry or failure report is ignored because it no longer holds the job. Only a `done` report is recorded whoever holds the job (see `in-doubt` above).
`backoff`: if `runOnce()` claims no job, the next poll interval starts at `pollMs` and grows ×2 (cap `maxPollMs ?? pollMs*32`); it resets to `pollMs` once a job is claimed — prevents a poll storm on an empty queue. `backoff: false` polls at a constant interval.

## License

Apache-2.0 — see [LICENSE](./LICENSE).
