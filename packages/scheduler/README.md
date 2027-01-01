# @gnldev/scheduler

> Part of [GNL](https://github.com/gnlhq/gnldev), a full agent framework for TypeScript — works with the rest of it, or on its own.

Cron, interval and one-shot triggers for durable workflows. A trigger is one row in the store. Several
workers can poll the same schedule: a poller holds a due trigger's row for the fire, and every write of the
fire's outcome is conditioned on that hold and on the state it read, so a slot is never double-advanced
or rolled back — see [the lock section](#lock-ttl-and-what-once-covers) for what that does and does not
promise about the workflow body.

## When to use it

Use the scheduler when a **workflow** must start on a calendar: every night, every 5 minutes, once at a
given time, in a given time zone. It survives restarts (the trigger and its next time are stored), several
processes can poll, and each fire is a durable run you can see, cancel and approve.

## When you do not need it

| You need | Use instead |
|---|---|
| Work a request hands to a background worker, now or after a delay (`runAt`), with retries | [@gnldev/queue](../queue/README.md) |
| Tell several consumers that something happened | [@gnldev/events](../events/README.md) |
| A multi-step procedure with waits, retries and finished steps that must not re-run | [@gnldev/workflow](../workflow/README.md) — the scheduler only starts it |
| An agent run that outlives its request | `createGnl`'s own runs (`gnl.run`), see [A run outlives its caller](../durable/README.md#a-run-outlives-its-caller-creategnl) |

The scheduler fires **workflows** only (`runner.runWorkflow`). To schedule an agent run or a queue job, put it
in a workflow step (`ctx.run` of an agent, or `enqueue`). It is also not a queue: a trigger has one schedule and no
payload per fire (the `input` is the same every time).

## Install

> Install: `pnpm add @gnldev/scheduler` — or use it from a [repo clone](https://github.com/gnlhq/gnldev): `pnpm install && pnpm -r build`.

```bash
npm i @gnldev/scheduler   # peer: @gnldev/durable  ·  dep: @gnldev/workflow
```

## Schedule something

```ts
import { scheduleWorkflow, createScheduler, pollScheduler } from '@gnldev/scheduler';

await scheduleWorkflow(journal, {
  id: 'nightly-invoices',
  cron: '0 3 * * *',
  name: 'invoices',          // the workflow name handed to runner.runWorkflow
});

// in your worker loop. The runner is an object with runWorkflow — createGnl() is one.
setInterval(() => pollScheduler(journal, gnl), 30_000);
```

`journal` is the **root** store (the storage, `storage.runs` or `toJournal(storage)`); an organization's view is refused.
Instead of calling `pollScheduler` yourself, `createScheduler(journal, gnl, opts).start()` runs the loop (`pollMs`
default 1000) and `.stop()` ends it. Defaults: a fire whose workflow threw is tried again after 1 s, 2 s, 4 s … up to 60 s; `retryMs` (30 s) is the wait
after a run that waits, a run another call executes, or a `budgetGuard` refusal. `maxAttempts` is 5 per trigger, `lockTtlMs` is 60 s.

Give exactly one of `at` (epoch ms), `every` (ms, greater than 0) or `cron` (5 fields, UTC unless you
give `tz` — see [Time zones](#time-zones)). A cron field takes `*`, a value, a list `a,b`, a range `a-b` and a step
`/n`; one value with a step (`5/15`) runs from it to the field's maximum (5, 20, 35, 50). A spec that
could not fire — a cron with hour 25, `every: 0`, two of the three, `0 0 30 2 *` (there is no 30
February) — is refused before anything is written. Whether a cron can fire does not depend on the date
you ask: `0 0 29 2 *` fires on every leap day, four (across 2100, eight) years apart.

Calling `scheduleWorkflow` again with the same spec for the same id is a no-op, so every boot can call
it. A different spec for an id that already exists is refused, naming both, until you say which one you
want:

```ts
import { scheduleWorkflow } from '@gnldev/scheduler';
import { InMemoryJournal } from '@gnldev/durable';
const journal = new InMemoryJournal();

await scheduleWorkflow(journal, { id: 'nightly', name: 'report', cron: '0 4 * * *', ifExists: 'replace' });
```

`'replace'` applies the new spec (next time from it, attempts reset, a fire count no run has used);
`'keep'` leaves the stored trigger as it is; or use a new id. A stored definition that cannot fire (left
by 0.9.0) is replaced by the next valid registration whatever `ifExists` says, and the poller fails it
instead of firing it.

## Missed occurrences and concurrency

If no poller ran (the machine slept, every process was down), a trigger comes back with several occurrences
owed. `misfire` says what happens; an occurrence is *missed* when a later one is due as well.

| `misfire` | What fires |
|---|---|
| `'latest'` (default) | The last missed occurrence, once. |
| `'earliest'` | The oldest missed occurrence, once. |
| `'none'` | No missed occurrence. Only one that is due on its own fires; the calendar goes on from the next slot. |
| `'catchup'` | Every missed occurrence, oldest first, one per poll. |

Under every value the schedule goes on from the first occurrence after now, on its planned grid, and each
fire is told which occurrence it is for (`scheduledFor`). `'catchup'` has no limit: a day asleep on a minute
cron is 1440 fires. `maxCatchup: n` keeps only the `n` latest, and the trigger logs one warning saying how
many occurrences the limit dropped and when the oldest was.

`concurrency` (on `createScheduler` and `pollScheduler`) has no default limit: every due trigger fires at
once. Pass a number to cap how many fires run at the same time; the triggers still due stay due and fire as
slots free. Two fires of one trigger never overlap.

A trigger registered without `misfire` is stored as "the default", not as a value, so calling `schedule` again
without it is always the same spec. 0.16 stored `'skip'` for those triggers (named or not, it could not tell);
this version reads such a record as the default (`'latest'`), and the 0.18 upgrade carries it as "none named". The
default now fires the latest missed occurrence, not the oldest: pass `misfire: 'earliest'` for the old behaviour.

## Time zones

`cron` is read in UTC unless the spec names an IANA zone in `tz`:

```ts
import { scheduleWorkflow } from '@gnldev/scheduler';
import { InMemoryJournal } from '@gnldev/durable';
const journal = new InMemoryJournal();

await scheduleWorkflow(journal, { id: 'berlin-standup', name: 'standup', cron: '0 9 * * 1-5', tz: 'Europe/Berlin' });
```

That is 09:00 in Berlin all year. A UTC cron cannot say it: `0 8 * * *` UTC is 09:00 in Berlin on 155
days of 2026 and 10:00 on the other 210. On the two DST days a year:

- a wall time that does not exist (02:30 when clocks go 02:00 → 03:00) fires once, shifted forward by
  the gap — 03:30. A daily job still runs that day.
- a wall time that happens twice (02:30 when clocks go 03:00 → 02:00) fires once, at the first 02:30 —
  unless the hour field is `*`. Then every real hour is its own occurrence: an hourly cron runs 25 times
  on a 25-hour day.

`tz` is only for `cron` (an `every` period and an `at` instant have no zone) and must be a zone the
runtime knows; anything else is refused before a write. The canonical name is stored, so
`'europe/berlin'` and `'Europe/Berlin'` are the same spec. Zone rules come from Node's own `Intl`.

## Stop, pause, resume

```ts
import { unscheduleWorkflow, pauseTrigger, resumeTrigger } from '@gnldev/scheduler';
import { InMemoryJournal } from '@gnldev/durable';
const journal = new InMemoryJournal();

await pauseTrigger(journal, { id: 'nightly-invoices' });        // kept, not fired
await resumeTrigger(journal, { id: 'nightly-invoices' });       // fires again from the next slot
await unscheduleWorkflow(journal, { id: 'nightly-invoices' });  // gone
await unscheduleWorkflow(journal, { id: 'ayse-weekly', resourceId: 'ayse', orgId: 'acme' }); // an owned one
```

Name the trigger as you scheduled it: the `id` (or the workflow name, if you gave no id) and the same
owner. Each returns `true` when the trigger is in the asked-for state and `false` when there was nothing
to act on (no such trigger; or, for pause and resume, one that is removed, `done`, `failed` or `canceled`).

- **Removing** makes the trigger never fire again and drops it from `listTriggers`. A fire whose run was already
  born is canceled with the removal (the run stops at its next step boundary), and a fire in flight cannot write its
  result back, so it cannot bring the trigger back. Scheduling the id again later is a new trigger, with run ids the old one never used. If your boot
  code registers the trigger, remove that call too, or the next boot schedules it again.
- **Pausing** keeps everything (schedule, fire count, attempts) and shows `status: 'paused'`. The
  boot-time `scheduleWorkflow` call does not lift it, and neither does `ifExists: 'replace'`. A fire in
  flight when you pause is recorded under the pause, so resuming never runs that occurrence again.
- **Resuming does not catch up.** Occurrences that fell inside the pause are not run, whatever `misfire`
  says: the pause was the decision not to run them (`misfire` is for occurrences missed because no
  poller ran). The next fire is the first slot after the resume, on the same grid. A one-shot `at` whose
  time passed during the pause fires once, right away: skipping its only occurrence would delete it.

Each is a single write to the trigger's state, compared against the state it read, so it never
overwrites a fire it did not see.

**How often a failing step is tried.** Each attempt of a fire starts its run again, and a failed run started again gives its
unfinished steps their `retry` attempts back. So a step is tried at most `attempts` x `maxAttempts` times (`retry` 3, `maxAttempts` 5: 15).
`maxAttempts: 1` leaves it to `retry` alone. A run that waits, for a person, a time or an answer about a side effect nobody can speak
for, spends no attempt; nor does one that another call executes.

**Canceling a fire's run** (`cancelWorkflowRun(journal, 'sched:<id>:<n>')`, or any cancel of that run)
stops that one occurrence at its next step boundary. The fire is recorded as canceled, not completed:
`PollResult.canceled` counts it (`fired` does not), and no attempt is spent. The trigger itself goes on
with its next occurrence. To stop the trigger, pause or remove it.

`PollResult.rescheduled` counts the triggers that did not finish this time and fire again. It is the sum of four
counters, each its own field: `retrying` (the workflow threw; an attempt is spent), `waiting` (the run waits, on a
person or on time, and is continued), `runDeleted` (the fire's run was deleted; the calendar goes on) and `missed`
(the misfire policy fires nothing for that occurrence).

A one-shot (`at`) has no next occurrence, so it ends as its fire ended: `done` when the run completed,
`canceled` when the run was canceled, `failed` when its attempts ran out, when the fire was given up
because its process kept stopping, or when its run was deleted. For `canceled` and `failed`,
`listTriggers` gives the reason in `lastError`. An ended one-shot does not fire again: register a
different definition with `ifExists: 'replace'`, or remove it and schedule it again.

The store's trigger sweep (`sweepTriggers` on the scheduler store port, with the horizons `doneHorizonMs` and `failedHorizonMs`) deletes ended triggers, and an ended
one-shot that was swept does not come back to life when your boot code registers it again: it is written
`done` and fires nothing. That holds for `done`, `canceled` and those `failed` ones whose work may have been
done (the fire given up, the run deleted). The last kind goes once it is past `failedHorizonMs` and past the
smallest `doneHorizonMs` ever swept with; while no `doneHorizonMs` was ever used it stays. A one-shot whose
attempts ran out failed every time: once swept it is forgotten, and the same registration is a new trigger.

## Triggers for an end user

A trigger can work for one user in one organization. Each fire's run belongs to that user: they can see
it and approve it.

```ts
import { scheduleWorkflow, createScheduler } from '@gnldev/scheduler';
import { createGnl, scopeConfigToOrg } from '@gnldev/durable';

await scheduleWorkflow(journal, {
  id: 'ayse-weekly', every: 7 * 24 * 3600_000, name: 'weekly-summary',
  resourceId: 'ayse', orgId: 'acme',
});

// Each organization's runner. Cache it; building it per fire is wasteful.
const gnlFor = (orgId: string) => createGnl(scopeConfigToOrg(config, orgId).config);
createScheduler(journal, gnl, { runnerForOrg: gnlFor }).start();
```

- **Each fire runs as the trigger's recorded owner.** The scheduler hands the runner `{ runId, caller }`,
  with `caller` read from the trigger (`user(id, org)`), so the runner has nothing to pass on and
  nothing to forget. `caller: user('ayse', 'acme')` is the same as `resourceId` + `orgId`.
- An operator or system trigger says so: `caller: staff()` (or `staff('acme')`). Leave the owner out
  and the fires run as `unknown`: never staff by omission, never visible to an end user.
- A trigger with an `orgId` never runs on the organization-less runner. Without `runnerForOrg` it fails
  with a clear error (`listTriggers` → `lastError`), because a run written there is invisible to the
  organization.
- A bad `orgId` or an empty `resourceId` is refused by `scheduleWorkflow` itself.
- A trigger id (or the workflow name, when no id is given) is a name **within its owner**. Two users
  scheduling the same workflow get two triggers. `scheduleWorkflow` returns the stored id.
- `budgetGuard` receives `orgId` and `resourceId`, so one scheduler can charge each organization.
- Triggers live in the **root** journal, which the poller reads. `scheduleWorkflow`, `pollScheduler`,
  `listTriggers`, `createScheduler` and `createWorkflowWaker` refuse an organization's journal
  (`withOrg`) or an end user's view — a trigger filed there would never fire. Pass the root journal and
  the trigger's `orgId`.
- Sleeping workflows inside organizations: give the waker their ids. It scans each partition and tells
  `resume` which organization the run is in.
- The waker calls your `resume`, and what it passes is yours. Resume as staff (`caller: STAFF`, as below): a resume that
  names nobody is refused on a user's run (`RunOwnerMismatchError`), and the waker only logs it, so that workflow never
  wakes. Staff re-entering a run continues it as its recorded owner: a user's workflow stays that user's.

```ts
import { createWorkflowWaker } from '@gnldev/scheduler';
import { STAFF, toJournal } from '@gnldev/durable';
declare const storage: import('@gnldev/durable').Storage;
declare const gnl: { runWorkflow(n: string, i: unknown, o?: { runId?: string; caller?: typeof STAFF }): Promise<unknown> };
declare const gnlFor: (orgId: string) => typeof gnl;

createWorkflowWaker({
  journal: toJournal(storage),
  orgs: ['acme', 'globex'], // or a function, asked on every tick
  resume: async (runId, status, where) => {
    if (!status.workflowName) return; // recorded without its workflow's name: nothing to rebuild it from
    return (where ? gnlFor(where.orgId) : gnl).runWorkflow(status.workflowName, undefined, { runId, caller: STAFF });
  },
}).start();
```

### Giving a trigger that already exists an owner

A trigger scheduled before it had an owner keeps its old id. Adding `orgId` (or a user) to the spec
would schedule a second trigger on the next boot, and both would fire. Remove the old one once, before
that boot, then schedule it with its owner:

```ts
import { scheduleWorkflow, unscheduleWorkflow } from '@gnldev/scheduler';
import { InMemoryStorage, toJournal } from '@gnldev/durable';
const journal = toJournal(new InMemoryStorage());

await unscheduleWorkflow(journal, { id: 'nightly' });                                  // once, during the upgrade
await scheduleWorkflow(journal, { name: 'nightly', every: 86_400_000, orgId: 'acme' }); // every boot
```

The owned trigger is a new trigger: its first fire is computed from its spec, and its attempts and
fire count start from zero. The old one is removed (`listTriggers` no longer lists it); a fire of it
in flight cannot write back.

### Erasing a person

`triggerEraser(journal)` removes one person's triggers: the rows (definition with its `input`, state, the reason of a failure)
and the fire rows; a fire whose run was born and is not final is canceled in the same transaction. A system trigger (no person,
no organization) is never touched. Given an organization (`purgeOrganization`), it erases every trigger of it. Pass it to `eraseSubject` from `@gnldev/durable`, with the
queue's and the events bus's erasers — see [@gnldev/queue](../queue/README.md#erasing-a-person). The
fires' runs carry their owner record, so `eraseSubject` erases them with the person's other runs. It returns the rows deleted.

## Lock TTL and what "once" covers

Two workers polling at the same moment do not both fire the trigger. The poller **holds the trigger's row** for
the fire (a token on the row, with the poller's process named), and every write of the fire's outcome is
conditioned on that token and on the state the fire read when it began. `fireCount`, `nextRunAt` and `attempts` can
therefore only be advanced by the poller that owns the fire — a poller that lost the hold cannot roll them back or
resurrect a stale attempt count, and says so (`stale state write rejected`, its result discarded). The property comes
from the store rather than from careful timing. A fire's run is born once, as `sched:<id>:<fireCount>`, for the
trigger's owner.

`lockTtlMs` (default **60 s**, on both `pollScheduler` and `createScheduler`) is how long that hold lasts. It is renewed
every `lockTtlMs / 3` for as long as the workflow is in flight, so a run that takes longer than the TTL keeps its hold. A hold
whose process is gone (judged by the store's process liveness), or that expired and names no process, is freed by a reclaim
pass at the start of each poll. A **live** process that stopped renewing keeps its hold until it exits; `gnl triggers release <id>`
frees it. Raise `lockTtlMs` if your triggers are long and your store is slow; lowering it makes a genuinely dead worker's
fire reclaimable sooner on a store with no liveness.

**A stored trigger that cannot fire is answered on the first poll that sees it.** An invalid definition
(only 0.9.0 could store one) is marked `failed` with the reason, shown as `lastError` in `listTriggers`
and Studio. Calling `scheduleWorkflow` with a valid spec for the same id — which a host does on every boot — replaces it.
(`onInvalidTime` is accepted for compatibility and checked (`'fail'` or `'repair'`), but a trigger's next time is a typed
column now, so a stored time that is not a number no longer exists and neither value changes anything.)

**Known limit — the hold covers the state write, not the execution.** If a poller loses its hold anyway — a stalled or
paused process, a clock jump, a store outage that outlasts the TTL — a second poller can take the fire over and call
`runner.runWorkflow` with the **same** `runId`. The first poller is told through the runner's `signal`
(`ExecutionRevokedError`, `why: 'lease-lost'`): `createGnl().runWorkflow` stops at its next step boundary. A custom runner that
ignores the signal, or work outside the workflow's recorded steps, may run beside the second poller, and the store discards
the loser's state write, so the schedule stays correct; it does not undo what the loser's body did.

What keeps that from becoming a duplicated side effect is the run, not the scheduler. Because both
attempts share one `runId`, each workflow step reads its output from the journal first, and a step built on
`runDurable`/`durableTool`, or marked `sideEffect`, gets the real [at-most-once guarantee](../durable/README.md#what-never-charged-twice-actually-means).
A plain step's body may still execute in both pollers. Read the guarantee as *"the schedule advances once and the run
records one result"*, not as *"two workers can never run the same job at the same time"*, and write steps that
touch the outside world to be idempotent — the same rule `@gnldev/queue` and `@gnldev/events` state.

### The fire hold is not the run's lock

The hold on the trigger's row and the run's own lock answer different questions — *"is another poller firing
this occurrence?"* versus *"is this run executing anywhere?"* — and they nest instead of competing: under
`preset: 'critical'`, `runWorkflow` locks the run too, and the poller that holds the fire does not refuse its own run.

### A busy run is a deferral, not an attempt — and a drain is a release

A fire this process gave up is not an attempt either: a drain (`RunDrainedError`) or a lost liveness
session (`LivenessUnavailableError`) writes nothing — the trigger stays due, `attempts` as it was — and a
process that is not leaving fires it, continuing the same run. One function answers what counts, for the
queue too: `attemptEndOf` in `@gnldev/durable`. A fire under way is held by its process: a drain waits for
it, and `gnl pending` lists it as running.

If `runWorkflow` refuses because somebody else is already running this exact `runId` (`RunBusyError`), the trigger is
**deferred by `retryMs`**: `attempts` is not incremented, `status` stays `'pending'`, and `PollResult.skipped` counts
it. Nothing was tried and nothing went wrong, so spending retry budget on it is how a busy minute turns into a
permanently dead trigger. A `budgetGuard` that throws is the same: deferred by `retryMs`, no attempt spent.

Deferrals are counted on the trigger and surfaced on `listTriggers()` as `deferrals` / `lastDeferralAt`, because a
deferred trigger otherwise reads exactly like a healthy one. If that number climbs while `fireCount` does not, the
trigger is being refused, not waiting.

## Time is data

A trigger's next fire time is **resolved and then frozen** in the trigger's row, not recomputed on each
poll. A worker that wakes up late fires the run it owed (as the `misfire` policy says) rather than silently skipping it, and a
second poller with another clock fires the same occurrence. Due triggers are judged on the **store's clock**, not the caller's.

## API

### What your app calls

- `scheduleWorkflow(journal, spec, now?) → id` — registers a trigger. `spec`: `name` (the workflow's name, required), exactly one of `at` /
  `every` / `cron`, and optionally `id` (default: `name`), `input`, `tz`, `maxAttempts` (5), `misfire`, `maxCatchup`, `ifExists`
  (`'refuse'` default, `'replace'`, `'keep'`), and the owner: `caller`, or `resourceId` + `orgId`. Unknown names are refused.
- `pollScheduler(journal, runner, now?, opts?) → PollResult` — fires what is due and resolves when those fires have ended. `opts`:
  `retryMs` (30 000), `lockTtlMs` (60 000), `concurrency` (no limit), `runnerForOrg`, `budgetGuard`, `onInvalidTime`, `owner` (kept for compatibility). `now` is
  only handed to `budgetGuard`; what is due is judged on the store's clock. `PollResult` counts `fired`, `rescheduled`
  (= `retrying` + `waiting` + `runDeleted` + `missed`), `failed`, `skipped` and `canceled`.
- `createScheduler(journal, runner, opts?) → { poll, start, stop }` — the loop as an object. `opts` are `pollMs` (1000), `backoff` (`false`: an
  idle schedule is polled at `pollMs`; `true` lets the interval grow up to `maxPollMs`, default `pollMs * 32`, which can delay a trigger) and
  `pollScheduler`'s options. The `concurrency` limit is per scheduler.
- `listTriggers(journal) → TriggerInfo[]` — every trigger not removed, sorted by id, read-only; needs no runner. `TriggerInfo`:
  `id`, `name`, `kind`, `value`, `input`, `nextRunAt`, `attempts`, `maxAttempts`, `fireCount`, `status` (`pending`, `done`,
  `failed`, `canceled`, `paused`), `misfire`, `tz`, `resourceId`, `orgId`, `lastError`, `lastErrorAt`, `deferrals`, `lastDeferralAt`.
- `unscheduleWorkflow(journal, ref) → boolean`, `pauseTrigger(journal, ref) → boolean`, `resumeTrigger(journal, ref, now?) → boolean` — `ref` is a
  `TriggerRef`: `{ id, caller? | resourceId?, orgId? }`, named as you scheduled it.
- `scheduledForOf({ journal, runId }) → number | undefined` — the occurrence (epoch ms) a fire's run is for, read from the fire's row; `undefined` when the
  run is not a fire. Inside a step, `ctx.scheduledFor` says the same on the call that was handed it.
- `createWorkflowWaker({ journal, resume, orgs?, intervalMs?, jitterMs?, wakeEvented?, onError? }) → { tick, start, stop }` — wakes suspended workflow
  runs. `resume(runId, status, where?)` is yours: it re-runs the workflow (`runResumable`) for that run. `intervalMs` 5000. Only time waits
  (`sleep`) are woken by default; `wakeEvented: true` also resumes `waitFor` / `waitForResume` runs on every tick, one `resume()` per tick per
  still-waiting run, so prefer delivering the answer directly (`runResumable({ resume })`). `tick()` returns `{ resumed, skipped, busy, errored }`.
  A run that a waker is resuming is held for that call (60 s); a waker whose process died is passed once the store knows it is gone.
- `triggerEraser(journal)` — one person's triggers, for `eraseSubject`.
- `upgradeTriggers(journal, { dryRun? }) → { dryRun, migrated }` and `schedulerUpgrade` — the 0.18 upgrade: the `legacy-triggers` step moves 0.18 triggers and
  their fires into the store's tables (a 0.16 `misfire: 'skip'` becomes "none named"). Register it with `registerUpgradeSteps(storage, [schedulerUpgrade])`
  and `gnl upgrade` runs it; `upgradeTriggers` with `dryRun` lists what it would move.
- Types you fill in or receive: `ScheduleSpec`, `TriggerRef`, `TriggerInfo`, `PollOptions`, `PollResult`, `Scheduler`, `WorkflowRunner` (anything with
  `runWorkflow(name, input, { runId, caller, scheduledFor, signal })` — `createGnl()` is one), `RunnerForOrg` (`(orgId) => WorkflowRunner`),
  `BudgetGuard` (`(ctx) => …`, throws to refuse a fire; `ctx` has `triggerId`, `workflowName`, `input`, `now`, `orgId?`, `resourceId?`), `MisfirePolicy`, `Kind`,
  `InvalidTimePolicy`, `UpgradeTriggersResult`, `WorkflowWaker`, `WorkflowWakerOptions`, `WorkflowWakerTickResult`.

### For an author of a UI or another package

| Export | What it does | Who needs it |
|---|---|---|
| `nextCronTime(expr, after, tz?)` | the first cron match after `after` (epoch ms, minute boundary), UTC or in `tz` | a UI that shows the next fires; tests |
| `parseField(field, min, max)` | one cron field as the set of allowed values | tests |
| `SubjectEraser` | the shape `eraseSubject` calls: `{ name, erase(owner), eraseOrganization?(orgId) }` | the author of another package's eraser |

There are no internal-only exports in this package.

## License

Apache-2.0 — see [LICENSE](./LICENSE).
