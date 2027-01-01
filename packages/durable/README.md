# @gnldev/durable

**The durable core of [GNL](https://github.com/gnlhq/gnldev), a full agent framework for TypeScript** — call-scoped exactly-once
effect + deterministic replay for [Vercel AI SDK](https://sdk.vercel.ai) agents. Use it inside the agent you already have,
or with the rest of the framework.

Wraps the AI SDK's agent loop (`generateText`/`streamText`) **without changing it**. After a crash/restart a
completed tool call is **never executed a second time**, and the agent **makes the same decisions**
(deterministic replay). The one thing neither other agent frameworks nor plain AI SDK give you structurally:
**correctness.**

The precise guarantee is **at-most-once** for a side effect, because the crash window between executing a
tool and journaling its result cannot be closed by any client-side library — see [the callout
below](#what-never-charged-twice-actually-means). gnl's answer to that window is to refuse to guess: it
blocks and asks, rather than silently re-running or silently continuing.

> Install: `pnpm add @gnldev/durable` — the storage adapters ship inside the same package. (Or clone the [repo](https://github.com/gnlhq/gnldev) and `pnpm install && pnpm -r build`.)

```bash
npm i @gnldev/durable ai @ai-sdk/anthropic
```

The database drivers are optional peers: `pg` for Postgres, `mysql2` for MySQL and MariaDB, `mongodb` for MongoDB and `libsql` for `LibsqlStorage`. Install only the one your store uses; importing `@gnldev/durable` needs none of them. (0.19.0 and 0.20.0 asked for `mongodb` at import; 0.20.1 does not.)

## Durability in 2 lines

```ts
import { runDurable } from '@gnldev/durable';
import { SqliteStorage } from '@gnldev/durable/sqlite';
import { anthropic } from '@ai-sdk/anthropic';
import { tool, stepCountIs } from 'ai';
import { z } from 'zod';

const chargeCard = tool({
  description: "Charge the customer's card",
  inputSchema: z.object({ amount: z.number() }),
  execute: async ({ amount }) => paymentApi.charge(amount),
});

const res = await runDurable({
  runId: 'order-123',                      // ← the id of THIS WORK — never a sessionId (see below)
  journal: new SqliteStorage('runs.db').runs,   // ← state lives here
  model: anthropic('claude-opus-4-8'),
  tools: { chargeCard },
  stopWhen: stepCountIs(10),
  prompt: 'Process the order',
});
```

If the process crashes mid-turn, **call again with the same `runId`** → it resumes where it left off, the
card is never charged a second time:

```ts
const res = await runDurable({ runId: 'order-123', journal, model, tools, prompt: 'Process the order' });
```

> **One id is one JOB, never one session.** `runDurable` is the raw surface: the string you pass *is*
> the identity, so a `sessionId` or a conversation id there makes every later turn replay the first
> one forever. Through `createGnl` you name the work instead (`workKey`) and the engine derives the
> id — see [Work identity](#work-identity-workkey).

> <a id="what-never-charged-twice-actually-means"></a>
> **What "never charged twice" actually means:** the guarantee is **at-most-once**. If a step
> already completed, it's replayed and skipped. But if the crash lands in the narrow window *after* the
> charge executed and *before* its success was journaled, resume can't know whether the charge went
> through — so for a side-effect tool with no `recover()` and not `idempotent: true`, it does **not**
> silently re-run and does **not** silently continue: the run **waits** and a person is asked
> ("did it happen?"). Safe direction (never a double charge), but resume is not always seamless.
>
> The same holds when the tool's body **throws** (any thrown value, including the `timeouts.toolMs`
> limit): gnl cannot tell "threw before the effect" from "threw after it". To say "I did not run",
> throw `ToolDidNotRunError` (see below).
>
> Concretely, `runDurable` **throws** `OutcomeUnknownError` (wire code `outcome_unknown`, HTTP 409) —
> it does not come back in `result.interrupts`, which carries approval suspensions only. Catch it:
>
> ```ts
> import { OutcomeUnknownError } from '@gnldev/durable';
>
> try {
>   await runDurable({ runId: 'order-123', journal, model, tools, prompt });
> } catch (e) {
>   if (e instanceof OutcomeUnknownError) {
>     // The call is in doubt. A person answers in `gnl pending`: "It happened"
>     // or "It did not happen — run it again". Sending an approval does not
>     // answer it. Or give the tool a recover() so this resolves itself.
>   } else throw e;
> }
> ```
>
> `recover()` is the way to avoid the human: it re-checks the provider and must return
> `{ done: true, output }` or `{ done: false }`. A `recover()` that throws, or returns any other
> shape, is no answer: the next rung of the ladder decides.

If you know `generateText`, you already know this — same arguments, same return type. The only addition:
`runId` + `journal`.

## How it works

- **`durableTool`** — wraps a tool's `execute`. The key is the `toolCallId` the AI SDK assigns; on replay
  the model response is reproduced verbatim, so the same id is generated → a tool that already succeeded
  **never runs again**.
- **`withDurableModel`** — via a `wrapLanguageModel` middleware, records every model response to the
  journal and replays it on resume → the agent reproduces the same tool chain.
- **`Journal`** — an append-only log. `InMemoryJournal` (dev) · `SqliteStorage().runs` (prod, `node:sqlite`,
  zero native dependencies).

> Guarantee: a side effect is **never repeated for the same `toolCallId`** (call-scoped, replay/resume-safe).
> Not "the LLM always produces the exact same text" — if there's a recorded entry, it's replayed; everything
> past the crash point runs live. A call whose outcome is unknown (after a crash, or after a side-effecting
> body threw, a tool time limit included) is first checked against the provider via `tool.recover?()`;
> if it's still unknown, the system **waits and asks a person instead of silently retrying** (see
> "Human-in-the-loop").
>
> **Scope caveat (important):** the default dedup is keyed by `toolCallId`. If the model re-plans the *same
> business action* under a **new** `toolCallId` (with identical or slightly different args — a
> documented AI SDK pattern), the call-scoped key does not collapse it. With identical args the default
> `limits.sideEffectDuplicates: 'suspend'` stops the repeat and asks a human — without a key nothing can tell
> "the same work again" from "two of the same, on purpose". With *different* args it is a new call. For
> "this action happens once" without a question, give the tool its identity: `idempotency: 'args'` /
> `idempotencyKey` (next section). A tool that declares nothing (no `sideEffect`, no `idempotent`) is
> treated as side-effecting, on both paths where it matters: when its process dies mid-call, and when its
> body throws — either way the run asks whether the effect happened instead of handing the error to the model
> or running it again. Declare `sideEffect: false` on a read tool, so its errors simply reach the model. A
> later release makes the declaration mandatory.

## A run outlives its caller (`createGnl`)

A registry run — `gnl.run()`, `gnl.stream()`, and every door built on them — executes apart from the
call that started it, on the process's executor (one per process per store). The caller follows it.

```ts
const gnl = createGnl({ storage, agents: { support } });

const s = await gnl.stream('support', { prompt, threadId, resourceId });
for await (const part of s.fullStream) console.log(part); // live, delta by delta
const at = s.cursor();                                 // where this reader is: "41" or "41.230"

// The tab closed, or this process went away. Any process, later:
const again = await gnl.follow(s.runId, { after: at }); // continues right after `at`
```

- **Only a run that exists can be followed.** Reading a follow of any other id fails with `RunNotFoundError`
  (`run_not_found`). `gnl.stream` answers once its run exists, so its `runId` can be followed at once.
- **Leaving does not stop it.** A closed tab, a dropped connection or a request timeout ends the
  reading; the run goes on. `abortSignal` cancels the RUN, durably, wherever it executes
  (`RunCanceledError` for its callers). A second call for a run in flight follows the same execution.
- **A reader is told how the run ended, whoever ended it.** A run that failed, or waited for an answer, and was then
  finished by a direct call (`resumeRun`, `runDurable`, `streamDurable`) reads finished on `gnl.run`, `gnl.stream`,
  `gnl.follow` and `GET /runs/:id/events`: its record decides, not the event log of the earlier attempt. A follower that
  arrives while a direct call works on the run waits for its ending, up to a minute, then gets `run_busy`: follow again.
- **A dead process's runs are taken over; a live one's never are.** Each store has a process liveness
  — a Postgres session advisory lock, a MySQL named lock, a MongoDB connection named for the process, a Sqlite file lock (`SqliteStorage`,
  `PostgresStorage`, `MysqlStorage` and `MongoStorage` bring
  their own; the executor, the queue worker, and `durableTool` / `durableModel` / `runDurable` called
  directly bind it on their first call — on Postgres one connection per store per process). A frozen
  process keeps its runs and its calls; a dead one releases them at once. In the process that holds it,
  a call's claim is held while its attempt is, whatever its age, on every store. Only a claim on a store
  other processes share that brings no liveness, with none installed, is judged by its age
  (`claimTtlMs`) — a holder frozen past it there is taken over. The executor refuses such a store
  (`LivenessRequiredError`): pass `createGnl({ liveness })` for a custom store, or `inMemoryLiveness()`
  for a store only this process reaches. The built-in stores answer for themselves — their own liveness,
  or the one you give them (`new SqliteStorage(path, { liveness })`, `new LibsqlStorage(path, { liveness })`,
  `new PostgresStorage({ …, liveness })`, `new MysqlStorage({ …, liveness })`, `new MongoStorage({ …, liveness })`) —
  and a liveness passed to `createGnl` or `createWorker` beside it is refused (`LivenessConflictError`).
  `unbindLiveness(journal)` forgets the store's liveness in this process only until the next
  acquisition there: `acquireRunLock` and the claims of `durableTool` / `durableModel` / `runDurable`
  bind it again on their next call. It is for a store closing for good (the built-in stores' `close()`
  calls it), not a way to make this process's work look dead — its session still says it is alive, and
  a live process's lock is never taken over.
- **A Postgres liveness needs a real session.** Behind a transaction-mode pooler (PgBouncer
  `pool_mode=transaction`, a managed "-pooler" endpoint) a session lock lands on a server connection lent
  to other clients, so the liveness is refused when it is opened (`TransactionPoolerError`), and a direct
  call on such a store is refused before its body unless a liveness is installed. The store may stay on
  the pooler; give the liveness the direct URL:
  `new PostgresStorage({ connectionString: POOLED_URL, liveness: await postgresLiveness({ connectionString: DIRECT_URL }) })`
  (or `installProcessLiveness(…)` for direct calls).
- **Tuning the executor** (`createGnl({ detached: { … } })`, or `new DetachedRuns({ … })` used
  directly): `sweepMs` — how often it looks for runs whose process is gone (default 1 s; `0` runs no
  sweeper in this process). **The executor, and so its sweeper, starts with the first run, stream, follow,
  cancel or task this process handles** — `createGnl` itself opens no session and no timer. A restarted
  process that has handled nothing yet therefore takes over nothing: a dead process's run waits for the
  first request that reaches any live process (or for `gnl resume <runId>`); `pollMs` — how often a reader on another process reads the store (200 ms);
  `coalesceMs` — the store's segment of a streamed answer (1 s); `outcomeAskMs` — the first wait
  before a call in doubt is put to its tool again (2 s, doubling); `onComplete` — a notice per ending of a
  run (completed, failed or canceled), at least once. Its `id` names that ending
  (`<scope>/<runId>@<when it ended>`): the same in every delivery of it, and a new one when a failed
  run is run again and ends again, so a receiver drops repeats by `id`. Used directly, `journal`
  is where the execution records live and `journalFor(scope)` the journal a scope's runs are in.
  `heartbeatMs` (1 s, on `postgresLiveness`, `mysqlLiveness` and `mongoLiveness`) is how often a process
  proves its own session; a proof not answered within one more heartbeat is a lost session (Postgres: at
  most a third of the server's keepalive window, refused above it). `reconnectGraceMs` (5 s) is how long
  a process's lock must be gone before the others read it as dead — and the time a live process has to
  take its lock back after its session ends; a crashed process is taken over that much later. It is at
  least 4 × `heartbeatMs` (refused below it, `0` too): proofs come at most two heartbeats apart, and the
  bodies are told to stop half a grace after the last one. An `id` given to a liveness (a pm2 slot, a
  hostname) is a prefix: every process gets an id of its own (`<id>:<uuid>`), so one restarted in the
  slot of a crashed one takes that one's work over instead of reading it as its own.
- **The event log.** A run's events (`<runId>:ev:<seq>`) are what every reader reads, scoped and
  erased with the run. The store gets the text in segments of about one second; a reader in the
  executing process gets each delta as it is produced.
- **Background tools.** `gnlTool(t, { background: true })` answers the model at once with
  `{ status: 'started', taskId }` and the turn goes on; the body runs as its own run
  (`task:<runId>:<toolCallId>`), and when it ends its result is written to the thread once and the
  agent is woken once (`cont:<runId>:<toolCallId>`). Both are the parent's owner's, and deleted with it.
  A task that is canceled wakes nobody and costs no model call. The agent learns of it when the conversation
  next takes a turn: a message on the thread, before that turn's question, says the task was canceled, why,
  and whether its work had started.
- **Shutting down.** `drainOnSignal()`: on SIGTERM a new run is refused (503 `draining`), the tool a
  run is executing finishes and is recorded, the queue and the scheduler take nothing new, then the
  process exits and another one continues. `gnl pending` lists what the store still has in hand —
  the same work a drain waits for: a run in its model step or tool body, a job a worker holds, a fire,
  in this process or any other whose liveness says it is alive (a frozen one too).
- **A call that may still report is never declared failed before it has.** When a call reaches its
  retry ceiling and its last attempts never reported (a process cut off from the store may still be in
  the tool's body), a tool that can still tell — it has `recover()`, or is `idempotent: true` — leaves
  the run `waiting-outcome` (`OutcomeUnknownError`, `outcome_unknown`, 409). The run continues from the
  call's recorded result whenever it arrives: written by the late attempt, by `recover()` (asked again,
  backing off), or by an operator in `gnl pending`.

## Work identity (`workKey`)

**A `workKey` is your name for a unit of work — not for a conversation.** While the run it opened
still exists, another call arriving with the same `workKey` in the same `workScope` is routed to that
run instead of starting a second one.

**Coming from `thread_id`?** There the same key means *continue this conversation*. Here the same key
means *this is the same job*: reuse a `workKey` to **retry** work, never to add a turn. A conversation
is `threadId` — a different field, and you can use both at once.

A `workKey` is a **business name** (the invoice being issued, the document being published, the
firmware rollout for device 7742, tonight's reconciliation batch), not a random retry token. Keep
sensitive data out of it — a `workKey` is echoed in error bodies and shown on Studio screens.

```ts
const gnl = createGnl({
  journal,
  agents: {
    // Default. The job belongs to a PERSON: Ayşe's `invoice-4471` and Mehmet's `invoice-4471` are
    // two jobs, because the subject is part of the identity.
    billing: { model, workScope: 'resource' },
    // The job belongs to the INSTALLATION: tonight's reconciliation runs once, whichever of six
    // workers woke up first.
    reconcile: { model, workScope: 'org' },
  },
});

await gnl.run('billing', {
  workKey: 'invoice-2026-04-7742',   // your name for the job
  resourceId: 'u-142',               // the address it is unique WITHIN ('resource' scope)
  prompt: 'Issue the April invoice',
});
```

Pass **either** a `workKey` **or** a `runId`, never both — two identities for one call is a question
with no honest answer. A raw `runId` is still first-class and always will be: `runDurable`,
`resumeRun`, `forkRun` and `streamDurable` take an id, because resume and fork cannot reverse a hash.

### The id you get back

`runId = derive(entityName, workScope, subject, workKey)` — a 128-bit digest behind a `run1_` prefix.
`@gnldev/server` and `@gnldev/chat-adapter` return it in the `X-Gnl-Run-Id` response header;
`@gnldev/agui` carries it in the AG-UI event envelope instead, because that route's answer is a
stream of events and the id belongs on the run's own `RUN_STARTED`, not beside it. In process,
compute it from the same four inputs:

```ts
import { derivedRunId } from '@gnldev/durable';

// NOTE THE `agent:` PREFIX — it is part of the entity name, not decoration.
const id = derivedRunId('agent:billing', 'resource', 'u-142', 'invoice-2026-04-7742');
// 'run1_<32 hex>' — and the same four inputs always produce the same id
```

**The entity name carries a TYPE prefix**: `agent:<name>` for the agent doors, `wf:<name>` for
`runWorkflow`. A workflow and an agent may share a registry name, and without the prefix `pay` the
pipeline and `pay` the agent would derive ONE id from one `workKey` — two unrelated jobs meeting in
a single run. If you compute an id yourself to look one up, use the prefix the engine used.

Three consequences worth knowing before you rely on it:

- **`runId` is a stable *pseudonym* of your `workKey`, not an anonymisation of it.** A low-entropy
  key (`invoice-1`, `order-42`) is recoverable by dictionary, and under GDPR the id keeps whatever
  personal-data status the key had. Treat the digest as a pseudonym, not as a scrub.
- **The agent's name is part of the identity.** Two agents cannot collide on one `workKey` — and
  renaming an agent breaks the resume of its half-finished runs, because the id no longer derives.
- **Collisions die structurally; secrecy does not.** Anyone can compute the digest offline. What
  stops a guessed id from being read is the ownership gate, not the hash.
- **A shape-valid impersonation is indistinguishable.** A caller who knows all four inputs produces
  the same id a legitimate caller would, and the engine cannot tell the two apart — the protection
  is the ownership gates, not the derivation; and a slot that already exists is skipped by rollover,
  never re-born into.

### What happens on the second call

Two axes, whose names are fixed even though v1 gives each exactly one behaviour — there is no field
to set yet, and inventing a single-valued enum would be furniture. The names live here so that
tomorrow's second value is an addition rather than a break.

| Axis | v1 value | The second call gets |
| --- | --- | --- |
| `onConflict` | `'attach'` | The work is **running right now** → the second call follows the same execution and gets its answer. |
| `onReuse` | `'replay'` | The work already **finished** → the recorded answer, nothing re-runs. |

**One execution per run is the executor's, and it is held by a live process, not by a clock.** A
registry run (`gnl.run`, `gnl.stream`, every door) executes apart from the call that started it, on
the process's executor. Its execution record names the process executing it, and that process holds a
liveness — a Postgres session advisory lock, a Sqlite file lock — while it lives. A second call for a
run in flight attaches to it (one execution, one effect, both callers get the answer). Another process
takes a run over only when the one executing it is gone: a frozen process keeps its run, a dead one
releases it at once. A run is as long as its work, with no TTL to outlive. Workflow runs and the raw
engine (`runDurable` / `streamDurable` with `lock: { ttlMs }`) still use a per-run lock and answer a
concurrent duplicate `409 run_busy` + `Retry-After`.

- **A run that ended in FAILURE has no answer to replay, so the same `workKey` is free to run
  again.** This is a rule, not a footnote: retrying failed work is the normal case, not an escape
  hatch.
- The third collision class keeps its own name: **`strictInput`** — same key, different content →
  `409 run_input_mismatch`. Inside the `run1_` space it is unconditional, with no opt-out: the
  caller did not choose that id, so "use a fresh runId" was never advice they could act on.

### How long a `workKey` stays unique

**As long as the run record lives — not a minute longer.** Recognition is a property of the stored
run, not of the text. The moment a sweep deletes that run, the key is a stranger again.

So the number to set is not "how long do I want history"; it is a comparison: **your retention window
should not be shorter than the longest retry your clients can produce.** If you cannot promise that,
nothing to open: every swept run leaves a tombstone, and a late retry is refused with `409 run_swept`
instead of quietly starting the job over. A tombstone is a refusal, not an answer, it is found by a digest
of the id, and it stores only a **hash** of the key. Tombstones are kept until you give the sweep a
`tombstoneTtlMs`; an id whose tombstone is at least that old can run again.

## LLM-aware idempotency (`idempotency: 'args'`)

Call-keyed exactly-once (the default above, keyed by `toolCallId`) is blind to one real-world case: the
model re-planning the *same* work under a **brand-new** `toolCallId` (a documented pattern — the same tool
called 5× in one turn). Opt in per tool and GNL keys the journal by the **arguments** instead:

```ts
import { gnlTool } from '@gnldev/durable';
import { tool } from 'ai';

const tools = {
  charge: gnlTool(
    tool({ description: 'Charge an order', inputSchema: z.object({ orderId: z.string() }), execute: chargeCard }),
    {
      idempotency: 'args',                       // default: 'call' (toolCallId-keyed, unchanged)
      // or dedup by a logical key, saying how far it holds:
      // idempotencyKey: (input) => input.orderId, idempotencyWindow: 'cross-run',
    },
  ),
};
```

> **Same-key only (important):** `idempotency: 'args'` collapses calls that hash to the *same*
> key. It cannot dedup a genuinely *different* action key: `refund({orderId:'123'})` and
> `refund({orderId:'123', note:'retry'})` hash differently → **two refunds**. "Exactly-once" here means
> "once per identical key", not "once per business intent". When the model may vary an irrelevant field,
> supply an `idempotencyKey` that projects out only the fields that define the action (e.g.
> `idempotencyKey: (args) => args.orderId`) so the varying `note` no longer splits the key. A key comes
> with its `idempotencyWindow` — `'cross-run'` (every request), `'run'` (this request) or `'thread'` — and
> is refused without one. Build it from stable identifiers (an id, a date), not from text the model
> writes: `morphine` and `morphine 5mg` are two keys. Measured with three spellings of one dose: a key
> from free text gave it twice each time; a closed input (`z.enum` of the allowed values, or of the ids
> of the rows the agent read) gave it once — the model cannot write a value outside the list.

Every duplicate — including concurrent duplicates inside the same step, which wait for the winner's
result instead of erroring — collapses into a single execution; the rest receive the journaled output.
The dedup window is run-scoped by default. Opt into `idempotencyWindow: 'cross-run'` to make the same
arguments (or logical key) execute once across **all** runs — retried jobs and re-triggered agents
included. Cross-run records live in the store's cross-run window, outside any run's timeline: run
retention/sweep never touches them (purge them on your own schedule with
`purgeCrossRunClaims(storage)`, or one organization's with `purgeCrossRunClaims(storage, { orgId })`;
since 0.19 a cross-run record is a row of the store, not a journal record, and no journal has a `deletePrefix`), and
`withOrg` isolation still applies — including the `options.idempotencyKey` handed to your tool and forwarded to the provider, which carries the org so two organizations using the same `orderId` do NOT collapse into one charge at Stripe. Proof: `test/cross-run-org-key.test.ts`. Proof tests: `test/args-idempotency.test.ts` (reproduces the
duplicate-toolCallId pattern end-to-end) and `test/cross-run-idempotency.test.ts`.

### Conversation-scoped dedup (`idempotencyWindow: 'thread'` + thread-scoped duplicate marker)

"This thread already created that product YESTERDAY, in another run" is invisible to run-scoped
dedup. Two conversation-scoped tools close it, both kept as rows of the thread's own window (scope `thread`, the thread id) so ONE
`purgeThread` sweep reclaims the thread's whole dedup state (nothing outlives the thread):

```ts
// Deterministic business key, silent dedup ACROSS RUNS of one conversation (Stripe semantics):
gnlTool(tool({ inputSchema: z.object({ orderId: z.string() }), execute: async () => ({ ok: true }) }),
  { sideEffect: true, idempotencyWindow: 'thread', idempotencyKey: (a: any) => a.orderId });

// LLM-shaped args where silence would be wrong — the ambiguous repeat becomes a HUMAN question
// carrying the first result's address (firstToolCallId). This one is a RUN option, not a tool one:
const limits = { sideEffectDuplicates: { action: 'suspend', scope: 'thread' } };
```

Use the right layer: silent windows are for DETERMINISTIC business keys, where dedup is
unambiguously correct. For LLM-derived raw args an identical-looking second request may be a genuine
second intent — that case belongs to the suspend ladder (or the semantic gate below), where a human
answers. No default TTL, deliberately: a false positive costs one extra question, a false negative
fires the effect twice (`ttlMs` opts in). Records need a `threadId` at call time — absent one, the
window falls back to run scope LOUDLY. `toolPolicy: 'strict-critical'` raises the bar one rung:
every `sideEffect: true` tool must answer the crash window with `recover()` or a deterministic
`idempotencyKey`, or the run refuses to start.

## Governance (policy)

The LLM sees all tools and reasons freely; policy only gates **execution**:

```ts
await runDurable({
  runId, journal, model, tools, prompt,
  guard: ({ toolName, args }) => {
    // `args` is `unknown`: the guard sees every tool's arguments, so narrow before reading one.
    const { amount } = args as { amount?: number };
    if (toolName === 'chargeCard' && (amount ?? 0) > 1000) return { action: 'require-approval' };
    return { action: 'allow' };
  },
});
```

- `deny` → the tool doesn't run; the model gets `{ __denied: true, reason }` back as the tool result (`reason` is yours, default `'Denied by policy.'`), so it can correct itself.
- `confirm` / `approve` → the run is suspended; `result.interrupts` comes back populated (`require-approval` is the older name of `approve`). Who may answer each is in "Two questions, two people" below.
- For rules that live in the store and change without a deploy, use `policyGuard(journal)` (rules per tool name or `'*'`, read on every call, exact tool name before `'*'`).

## Human-in-the-loop (suspend / resume)

```ts
const r = await runDurable({ runId, journal, model, tools, prompt, guard });
if (r.interrupts.length) {
  // ask the user… then approve and resume:
  await runDurable({ runId, journal, model, tools, prompt, guard, approvals: { [r.interrupts[0].toolCallId]: true } });
}
```

The approval decision is written to the journal as **first-class** (via `claim`, first decision wins): the
next `runDurable` call applies the decision recorded in the journal even if the `approvals` parameter isn't
passed again.

**An approval answers "may this call run?" — never "did it already run?".** A side-effecting call whose
outcome is unknown is never run again on the strength of an approval. Its outcome is unknown when its
process died inside the tool body, and also when its body **threw** (any thrown value, including a tool-level
time limit, `timeouts.toolMs`). gnl cannot tell "before the effect" from "after the effect" in either case.
Both causes go through one ladder:

1. The tool's `recover()` is asked. "Happened" → that result is used. "Did not happen" → after a crash
   the call runs again; after a throw, the thrown error is a plain failure handed to the model now (if a
   continuation meets the same call again, it is a new attempt within `maxRetries`, `recover()` asked first).
   A `recover()` that throws, or returns an unreadable shape, is no answer: next rung.
2. A tool declared `idempotent: true` is attempted again **inside its step**, at once, with the same idempotency
   key, up to `maxRetries` attempts in total, before anything reaches the model — a `ToolDidNotRunError` too.
   Before every attempt after the first, its `recover()` (if any) is asked: "happened" ends the call with that
   result; "did not happen", a throw or an unreadable answer runs the body. Only a body that settled by
   throwing is attempted again: one whose time limit ran out while it may still be running ends the attempts
   (its error says it timed out and how many attempts were made), so within one step the attempts of a call never
   overlap. Between two attempts the engine gives the event loop one turn (no wait, no backoff): an abort or a timer
   is seen there, and an abort stops the attempts. A later continuation of the run that executes the step again may
   start an attempt of an `idempotent` tool not declared `sideEffect` while a timed-out body is still alive (a
   repeat was declared harmless); with `sideEffect: true` the claim the live body holds refuses it.
   A process that dies between attempts is continued after takeover within the same `maxRetries` (the attempt
   the kill interrupted counts) on a journal with `readRun`; without it the attempts end and the recorded error
   answers. Every attempt is visible: one `tool-attempt` event per recorded attempt (`{ toolCallId, toolName,
   attempt, error?, interrupted? }`) on the executor's event log, 1..N after a kill too, and `attempts` (the
   bodies that started) on the call's final record, whatever settled it. In the step in which the model receives
   a success after more than one attempt, a note beside the result says how many attempts the call took (the
   tool's output is not altered; only this run's own attempts); after a last failure the error it receives says
   how many attempts were made. A call at its ceiling is a failed call, not a failed run: a continuation of its
   step answers it with that recorded error. `maxRetries` must be a finite integer >= 1, refused where the tool
   is defined otherwise.
3. Otherwise the **outcome question**: the run waits (`OutcomeUnknownError`, wire code `outcome_unknown`,
   HTTP 409; `waiting-outcome` on the executor), it is not failed, and `gnl pending` lists the call in its
   "in doubt" group.

A person answers in `gnl pending` (a terminal): "It happened" (recorded as the call's result, with who declared it; the tool is
not run again) or "It did not happen — run it again" (the call runs once more as a new attempt). The answer covers that one attempt only: if the new attempt dies or throws, the question is
asked again. Without a terminal, `gnl pending --not-done <call or step key> --yes` answers "it did not run", and `--happened <step key> --output '<json>'` answers "it happened" for a workflow step; a call's "it happened" needs the terminal. For a call of a run that has already ended, `gnl calls recover` answers it. The functions behind these answers (`declareInDoubtDone`, `declareInDoubtNotDone`) are `@internal`: only the CLI calls them, so an application reaches the answer through `gnl pending`. Sending an approval again does not answer it. A workflow's side-effect step in doubt is asked in the same words
(`stepsInDoubt`, answered with `resolveStepInDoubt` or @gnldev/workflow's `resolveWorkflowStep`), in a failed run too. A gate question (guard, taint, repeat) is never
asked over such a call before the outcome question is answered. A run that never fails asks nothing more.

**`confirm` — the tool's own first-call human gate.** For a tool consequential enough to ask a human
EVERY fresh call, declare it on the tool itself — no guard factory to remember (a two-step ceremony
where forgetting the factory leaves the flag silently unenforced is exactly the failure class this
replaces):

```ts
gnlTool(tool({ inputSchema: z.object({ amount: z.number() }), execute: async () => ({ ok: true }) }), {
  sideEffect: true,
  confirm: { reason: (args: any) => `charge ${args.amount} to card — confirm?` },  // or just `true`
});
```

The fresh call suspends with the standard sentinel into the SAME approvals flow (Studio inbox, the
chat `approve()` helper); deny writes a terminal denied record. An approval answers a question that
was **asked**: a yes sent before the question exists (the id of the next call is predictable) is
ignored and written nowhere, so it cannot skip the gate — answer the interrupt the run returned. A
no is kept. Scope: per toolCallId — a model issuing a new call asks again. A
call whose outcome is unknown (its process died, or its body threw) is NOT re-asked "confirm before it
runs" — that state belongs to the outcome question above, which knows the effect may already have fired.

### Two questions, two people: `confirm` and `approve`

A gate asks one of two different things, and they are answered by different people:

| | asks | who says yes |
|---|---|---|
| **confirm** | "are you sure?" — consent | the person who asked for the work; an authorised person may too |
| **approve** | "may this happen?" — permission | only an authorised person (staff: an operator, Studio; the application's own server) |

The requester's own yes on an approve question is refused with `ApprovalNotPermittedError` (code
`approval_not_permitted`, HTTP 403 on every door), nothing is journaled and the question stays open;
anybody's **no** goes through. With no rule, nobody is asked. Declare them where they belong:

```ts
import { tool } from 'ai';
import { z } from 'zod';
import { gnlTool, type Guard } from '@gnldev/durable';

// The agent's general rule: a guard returns allow | deny | confirm | approve
// ('require-approval' is the older name of approve and means exactly that).
const guard: Guard = ({ args }) => ((args as { amount: number }).amount > 1000 ? { action: 'approve', reason: 'over the limit' } : { action: 'allow' });

// The tool's own rule: true, { reason }, or (args) => false | string | true.
const refund = gnlTool(tool({ description: 'refund an order', inputSchema: z.object({ amount: z.number() }), execute: async () => ({ ok: true }) }), {
  sideEffect: true,
  confirm: (a: { amount: number }) => a.amount > 100 && `refund ${a.amount}?`,
  approve: (a: { amount: number }) => a.amount > 1000 && 'over the limit',
});
```

Order: the agent's guard first (a `deny` ends it), then the tool's `confirm`, then its `approve` — a call can
carry both, one question after the other, and runs only when both are yes (an authorised yes answers both).
`taintGuardian` defaults to approve (the requester may be the one who planted the content), `policyGuard`
rules take `confirm` / `approve`, `mcpFirewall`'s per-run call limit is approve, `limits.taintedSideEffects:
'suspend'` is approve (`'confirm'` puts that question to the requester), the duplicate and semantic
questions are confirm, and the outcome question ("it MAY have already happened", after a crash or a throw) is
not a confirm or approve question at all: it is answered in `gnl pending` ("It happened" / "It did not happen
— run it again"), never by an approval, and it comes before any gate question over that call.

Who is authorised is `createGnl({ approvers })`: absent, staff and the application's own server;
set, **your rule replaces that default** (it may narrow it, or name an end-user token) and applies to approve
only. `fourEyes()` is the ready-made one: the approver must not be the person who started the work.

```ts
import { createGnl, fourEyes } from '@gnldev/durable';

declare const agents: Parameters<typeof createGnl>[0]['agents'];
createGnl({ approvers: fourEyes(), agents });                       // not the one who started it
createGnl({ approvers: ({ answeredBy }) => answeredBy === 'operator:head-of-finance', agents });
```

Calling the engine from your own code: a call that names only `resourceId` is the requester; pass
`caller: STAFF` for a staff answer. A call that names nobody is read as authorised and says so once in the
log. Do not forward a browser's `approvals` to the engine blindly from your application server: your server
is authorised, so what it forwards is a yes from staff. Each approval record names who answered
(`answeredBy`, `answeredAs: 'staff' | 'requester'`).

## Limits belong to the run

The limits a call gives a run (`limits`), and its `toolPolicy`, `exclusiveModelStep`, `replayDisclosure` and the
agent's `maxSteps`, are recorded WITH the run: in the same write as its owner record, when it is born. Every later
way of executing it reads them from there: a takeover by another process, an approval that arrives somewhere else, a
REST `resume`, `resumeRun`, a background task and the continuation it wakes.

- A call that passes no limits changes nothing: the run continues under the recorded ones.
- A later call through `createGnl` (a REST request, an approval, `gnl.run` on an existing id) may only **tighten** a recorded limit; the
  tighter value is recorded and holds from then on. Through REST the server's `limits` still cap whatever was recorded.
- What a process's own defaults (`createGnl({ limits })`, a `preset`) expand to applies to the runs that process
  **begins**, never to a run that already exists: a run born under `preset: 'critical'` keeps its protections when a
  process without a preset takes it over, and the other way round.
- A host that calls the engine itself (`runDurable`, `streamDurable`, `resumeRun` with `limits` or `maxSteps`) names the run's
  limits: what it passes replaces the recorded ones and is recorded (the way to continue a run a limit stopped: raise
  it, resume). Calls through `createGnl` (`run`, `stream`, so REST and the other doors) can only tighten.
- A run whose recorded limits cannot be read is refused with `RunLimitsUnreadableError` (`run_limits_unreadable`) and
  nothing of it runs. On a run born after the upgrade a missing `<runId>:cfg:limits` row changes nothing: the record
  of the run is the truth, the row is only a copy. **Known limit, runs born before the upgrade:** old code wrote that
  row only for a run that had limits, so there a missing row cannot be told from "born without limits"; it reads as no
  limits and the run is not refused. The same holds for a network run born before the upgrade: its record names no limits, so its
  members take the limits of the process that runs the step. When the old row is there, the first touch copies it into the run's record, and
  from then on the row does not matter.
- A limit value that is not a limit — a string (even `"9"`), an object, `NaN`, `Infinity`, zero, a negative number, a
  fraction where a count belongs (`maxToolCalls`, `maxSteps`, `loopDetection.maxRepeats`), and for every other field of
  `RunLimits` a value outside its type (an unknown action or scope in `sideEffectDuplicates`, `taintedSideEffects`,
  `taintScope`, `taintLifetime`, `loopDetection.onRepeat`, a `strict` that is not a boolean, an object form with a part
  it cannot take) — is refused where it enters
  (`createGnl`, `run`/`stream`, `runDurable`/`streamDurable`, `resumeRun`, REST birth and resume) with
  `InvalidLimitsError` (`invalid_limits`, `400` over REST), before anything is written: no run is born, and a run that
  exists keeps its record exactly as it was.
- A limits object must be a plain object (`{}`, `JSON.parse`, `Object.create(null)`; no class instance, no inherited or accessor property): its properties must be ordinary enumerable own data properties; the same holds one level down, for `sideEffectDuplicates`, its `byClass`, each spec in it and its `default`. A REST `limits` that is not an
  object, or that carries an own `__proto__` or `constructor` key, is `400 invalid_limits`; `createAgentTool` validates `maxSteps` like every other entry. A network run records
  its limits at birth and its members are held to that record; two processes re-entering it at once keep the stricter
  of both; if its record keeps changing for 65 attempts the call is refused with `LimitsRecordContendedError`
  (`limits_record_contended`, `503`, retry the same request). A `Proxy` whose values change between reads is the
  developer's own code and is not defended against.
- A sub-agent a run delegates to is held to its parent RUN's recorded limits and protections, tightened by its own
  options: not to the options of the call that happens to execute the parent in this process (a takeover carries none).
  A new period made by `rolloverRun` carries the run's limit values; its usage starts again.
- A network run records its limits with its birth like any run; its members are held to that record (tightened only by
  the call's own limits), not to the limits of the process that happens to run the step after a crash.
- Not recorded: `strictInput`, `conflictLedger`, `tombstonePolicy` (they judge a caller's new content or id when a
  call is admitted; a takeover or an approval brings none).
- **A step cut off by a crash** (a streamed step whose process died before it finished, so its usage is unknown) is
  charged, for `maxTokens` and `maxCostUsd`, as much as the most expensive step this run recorded before it (tokens and
  cost each), never as 0; a run's FIRST step has no earlier step to measure by and is charged an estimate (the
  request's input by the char/4 heuristic plus the recorded output). **Known limit:** when the cut step really cost more
  than that charge, the run can pass `maxTokens` or `maxCostUsd` by SEVERAL steps, whether the cut step is the first or
  a later one. Only `maxSteps` bounds it. Measured over every crash point with a model whose steps differ in size
  (`maxTokens`; the run alone does N side effects, a takeover after a crash did up to): falling usage 120, 60, 30, 15, 5
  against 220: 4 steps alone, +4; a spike 10, 10, 300, 10, 10 against 100: 3 alone, +5; a large first step 500 then 10
  against 300: 1 alone, +7; a process that crashes again and again on a cost limit of 2.50 USD at 1.50 USD a step: 2
  alone, up to +6. A limit that must hold to the step is a limit you also give `maxSteps`.
- **The step bound** is an agent's `maxSteps` (default 12), a sub-agent's (`createAgentTool`, default 8) or
  `runDurable({ maxSteps })` (default 12, when you pass no `stopWhen` either). A run it stops while its model still asks for tools has no answer: it
  fails with `RunLimitExceededError` (`run_limit_exceeded`, `detail: { kind: 'maxSteps', value, limit }`), like a run
  another limit stopped, and a parent agent gets it as a failed call. A run whose last allowed step is its answer
  completes. Running the same `runId` again answers the same error with no model call; to continue it, name a higher
  bound: `resumeRun(runId, { ..., maxSteps: 40 })`. Raising the agent's `maxSteps` in your code changes new runs only.
- A `stopWhen` you hand `runDurable` or `streamDurable` is your own stop, not a limit: the run it ends completes, with
  `finishReason: 'tool-calls'`. It is not recorded: pass it again on `resumeRun`, or the default of 12 steps applies there.

## Streaming: catching blocked/limit protections

`runDurable` **throws** when a protection fires (loop / `maxToolCalls` / `maxSteps` / duplicate-side-effect /
tainted-side-effect block). `streamDurable` can't throw mid-stream — the block shows up as an internal
sentinel in `fullStream` (kept there deliberately: `@gnldev/server` / `@gnldev/agui` post-scan `steps` and
emit one terminal error event). As a **direct** consumer you still can't miss it:

```ts
const result = await streamDurable({ runId, journal, model, tools, prompt,
  limits: { maxToolCalls: 5 },
  onBlocked: (breach) => log.warn('protection fired', breach), // { kind, message, detail } — raw, structured
});
try {
  const text = await result.text; // REJECTS with the typed error (RunLimitExceededError, …) if a block fired
} catch (err) { /* mirror of runDurable's throw */ }
```

- `onBlocked` (also on `gnl.stream(name, { onBlocked })`) fires once at stream finish with the raw
  structured breach — you decide what to show your users. It's advisory: a throw from it is swallowed.
- `await result.text` (and the other terminal promises — `content`, `response`, `toolCalls`, …) reject
  with the same typed error `streamFinishError(steps)` would return. `steps`/`finishReason`/`usage` and
  `fullStream` itself deliberately do not reject on a block — the post-scan contract (`streamFinishError(steps)`)
  keeps working, which is what `@gnldev/server`/`@gnldev/agui` rely on.
- A direct `streamDurable` that a limit stopped is recorded `failed` with that limit's error, as `runDurable` records it;
  raise the limit and run the same `runId` again.
- An answer that did not finish is no answer: `finishReason: 'error'` with no error of its own, or a cut (no finish, or
  one that names no reason and no usage). `runDurable`, `streamDurable`, `gnl.run` and `gnl.stream` all reject with
  `RunUnfinishedError` (`code: 'run_unfinished'`), record the run `failed`, and ask the model again when the same `runId`
  runs again. An answer cut by the model's length limit completes, and
  says so: `finishReason` is `'length'`, on the result and on every door that has a place for it. A sub-agent's shortened
  answer reaches its parent's model with `finishReason: 'length'` beside the text (absent when the answer ended by itself).
- A run that was canceled, or whose model call failed (an error part, or only `finishReason: 'error'`), has no
  answer in any step: its stream's last part is the error, with no `finish`, and every promise that describes
  its end rejects with it, `steps`/`finishReason`/`usage` too. A canceled run gives one `RunCanceledError`, to
  `onError` once; a provider that failed after the cancel is its `cause`. What finished steps used is in the
  `finish-step` parts and `onStepFinish`.
- A failed run is given to `onError`, never to `onFinish`, and saves nothing of its turn to the thread but the question
  (on `runDurable` and `gnl.run` too). Running the same `runId` again brings the answer to the thread, once. Where an
  older version already saved part of the failed turn, that part stays and the rest of the answer goes after it (a
  store-kept memory; a memory of your own is not told a part from a whole answer, so nothing is added to it).

## Composable (any agent framework / your own loop)

```ts
import { withDurableModel, durableTools, runIdentity, user } from '@gnldev/durable';
// Who this loop acts for — explicit and typed; tools receive it as `options.gnl`.
const identity = runIdentity(user('ayse'), runId);
const model = withDurableModel(anthropic('claude-opus-4-8'), { journal, runId, identity });
const tools = durableTools(myTools, { journal, runId, identity });
// use these with your own generateText OR with another framework's agent
```

## Who a run acts for

Every run acts for one `Caller`: `user(id)`, `STAFF` (an operator or the system, said out loud) or
`UNKNOWN` (nobody was named). A door translates its own request into one; a direct call passes it:

```ts
import { runDurable, identityOf, STAFF, user } from '@gnldev/durable';

await runDurable({ journal, runId, model, tools, prompt, caller: user('ayse') }); // or `resourceId: 'ayse'`

// Inside a tool: who the call runs for. A call that lost it (by hand, from a tool that did not forward
// its options) is `unknown`, which is closed — never "everyone".
const lookup = { execute: async (args: unknown, options: unknown) => {
  const who = identityOf(options); // { kind: 'user', id } | { kind: 'staff' } | { kind: 'unknown' }
  return who.kind === 'user' ? `rows of ${who.id}` : who.kind === 'staff' ? 'all rows' : 'shared rows only';
} };
```

- The old `options.resourceId` is gone, and reading it **throws**: a tool that still reads it fails
  loudly instead of serving "nobody".
- A child run — agent-as-tool, a network sub-agent, an agent started inside a workflow step
  (`runDurable({ caller: ctx.identity })`) — acts for its parent's caller.
- Re-entering an existing run (resume, retry) acts for its RECORDED owner. Another user, or a call
  that names nobody, is refused (`RunOwnerMismatchError`); staff may, and the run stays its owner's.
- `runOwnerOf(journal, runId)` is the one answer to "does this run exist, and whose is it", and
  `decideRunAccess(owner, caller)` the one rule (`allow | deny | missing`). A run whose record is lost
  but whose rows remain exists and is nobody's; an unreadable record is denied.

## Sub-agents keep what the agent keeps

A sub-agent — agent-as-tool (`agents: [...]`, `createAgentTool`) or a network target — is born through the
same agent run as a direct one, one frame below the run that delegated. What holds for the agent run
directly holds for it, measured case by case (`test/a-sub-agent-guarantees-what-its-parent-does.test.ts`):

- **Once per request.** A keyed or `idempotency: 'args'` call is deduplicated across the whole request —
  the parent, every sibling, every level. Thirty employees handed to payroll sub-agents, one of them ten
  times, are paid thirty times. The record is the request's (a window row of scope `request`, the request's root run); the call that
  executed it is the one that unwinds (`compensateRun`) and erases (`purgeRun`) it.
- **Limits are the request's.** `maxToolCalls`, `maxTokens`, `maxCostUsd` and `maxConcurrency` count the
  parent's calls, every sibling's and the child's; the hand-over to a sub-agent is not itself a call.
- **A result the parent can branch on:** `{ status: 'completed' | 'failed' | 'suspended', text,
  interrupts, failed?, finishReason? }`. `finishReason` is there when the child's model did not end its answer itself
  (`'length'`: the text was cut at its output limit); a network's step carries it too, and its router is told.
- **A question has its own address**, `<delegation call>/<child call>` — two sub-agents both numbering
  their calls `call_0` are two questions. Answer the `toolCallId` the run surfaced.
- **Who, and what stops it:** the parent's caller, cancellation, timeouts, taint (both ways) and approvals
  come down with the delegation; the sub-agent's own processors, scorers, guard and sub-agents run.
- **A run waits with the run it delegated, until it ends.** While a sub-agent waits for a person, the run above it reads
  `suspended` too. A run that has ended reads its own ending (`failed`, `completed`, `canceled`) in every list, filter and
  count, for agents and workflows alike, and `waitingChildren` on its summary says how many of the runs it delegated still
  wait. Each of those is `suspended` under its own id: answer it, or cancel it, there. Retention keeps the whole tree
  meanwhile.
- **A failed run can be given up.** It can be started again, so what it delegated is left as it is. When nobody will, cancel
  it: a failed run that left something open (a run that waits or works, a question, a call or a step in doubt) ends `canceled`
  with its error kept, the cancel goes down, and it never runs again. With nothing open under it, a cancel of a run that has
  ended changes nothing (`{ canceled: false, ended }`).

## Tools

- **`@gnldev/studio`** (separate package) — web UI: runs/timeline + **time-travel** + approval queue.
  `npx @gnldev/studio --db runs.db` — point it at the journal you passed to `runDurable`.
  With a config file instead (`--config gnl.config.ts`) it also serves the Playground. Bare
  `npx @gnldev/studio` has nothing to read and prints its usage.

## Examples

```bash
npx tsx examples/no-double-charge.ts   # no API key needed (mock model) — at-most-once proof
```

## API

The full reference is in four pages (each lists every export, with when to use it and an example):

- [Running an agent](https://github.com/gnlhq/gnldev/blob/main/docs/api/durable-run.md)
- [Governing a run: limits, approvals, policy](https://github.com/gnlhq/gnldev/blob/main/docs/api/durable-govern.md)
- [Stores and retention](https://github.com/gnlhq/gnldev/blob/main/docs/api/durable-store.md)
- [Errors, states and reading the journal](https://github.com/gnlhq/gnldev/blob/main/docs/api/durable-rest.md)

The short table below covers the calls you meet first.

| | |
|---|---|
| `runDurable(args) → DurableResult` | Drop-in `generateText` + `journal`/`runId`/`guard`/`approvals`. Adds `.interrupts`. Optional `timeouts: { modelStepMs, toolMs, claimTtlMs }` — on timeout `StepTimeoutError` flows through the existing failed/retry/recover paths (opt-in, behavior unchanged if not provided). |
| `resumeRun(runId, opts)` | Resume a suspended run: reads the prompt and the run's recorded limits back from the journal, so the resumed turn runs under the same bounds as the original (limits you pass replace them; see [Limits belong to the run](#limits-belong-to-the-run)) — and as its RECORDED owner. Say who is resuming (`caller: STAFF`, or the owner as `user(id)`); with no caller a user's run is refused. NOT an alias for `runDurable` — that name never existed. |
| `withDurableModel(model, ctx)` / `durableTools(tools, ctx)` | Composable wrappers. |
| `InMemoryJournal` / `SqliteStorage` (`/sqlite`, journal at `.runs`) | Journal adapters. |
| `LibsqlStorage` (`/libsql`) | The Sqlite store on the libSQL driver, for a local libSQL file — see below. |
| `Guard`, `Interrupt`, `Journal`, `DurableResult` | Types. |
| `resolveModel(spec)` / `registerModelProvider(prefix, factory)` | Turns `'provider/model'` into a model, lazily importing the provider package. Sixteen prefixes ship built in (`openai`, `anthropic`, `google`, `mistral`, `groq`, `xai`, `deepseek`, `cohere`, `cerebras`, `perplexity`, `fireworks`, `togetherai`, `azure`, `bedrock`, `vertex`, `replicate`; `knownModelProviders()` lists them); a host teaches it more — see below. |

### The shared contract (`@gnldev/durable/contract`)

A subpath of this package that exports only the shared vocabulary: the storage and journal ports and their record types, the `Caller` / `RunIdentity` shapes, owner naming (`ownedName`, `orgPrefix`, ...), capability checks, process-liveness types and the errors that go with them (`ExecutionRevokedError`, `LivenessRequiredError`, ...). Packages that sit on this one (`@gnldev/queue`, `@gnldev/scheduler`, `@gnldev/events`) take these names from it and take what runs (`runDurable`, `createPollLoop`, locks, `executionGrant`) from the root entry.

- **What it is for.** One definition of each contract name. The subpath is a subset of the root entry: every name it exports is a root name and the same binding there (`===`, identical types), so a type or an error class from one is the other's. Importing it loads no third-party package and none of the engine's modules.
- **What it is not.** It does not make a door installable without this package's dependencies: it ships inside `@gnldev/durable`, so installing it installs the package and its peers (measured: a queue-only install saved nothing). It exports no engine (no `runDurable`, no stores, no `executionGrant`) and not `ENGINE_MINT`; the conformance kit stays at `@gnldev/durable/testing`.

### What a stored state means (`@gnldev/durable/states`)

Run, workflow, job, trigger and tool-call states each map to one of eight kinds: `pending`, `running`, `waiting`, `completed`, `failed`, `canceled`, `replaced` and `uncertain`. Read the kind (`RUN_STATE_KINDS`, `WORKFLOW_STATE_KINDS`, `JOB_STATE_KINDS`, `TRIGGER_STATE_KINDS`, `stateKindOf`) when you must say "did it finish?", instead of comparing with one state and treating every other as its opposite. `uncertain` means it is not known whether the work was done: never count it as done and never start it again unasked. The module has no runtime import, so a browser bundle can carry it. The tables and their state-to-kind mappings are in [Errors, states and reading the journal](https://github.com/gnlhq/gnldev/blob/main/docs/api/durable-rest.md#states).

### A libSQL file (`@gnldev/durable/libsql`)

```ts
import { LibsqlStorage } from '@gnldev/durable/libsql';
const storage = new LibsqlStorage('runs.db'); // needs `libsql` installed beside @gnldev/durable
```

The same store as `SqliteStorage` — schema, statements, guarantees, upgrade, liveness — on the libSQL
driver. It passes the conformance kit as the Sqlite store does, and two processes racing on one file
leave one winner. It opens a **local file only**, and refuses two other kinds of libSQL database where
it is made, each because a promise cannot be kept on it:

- an **embedded replica** (`syncUrl`): its reads come from the local copy and its writes go to the
  remote primary, so a write is not read back until the copy syncs — a call could be claimed twice;
- a **remote database** (`libsql:`, `http(s):`, `ws(s):`, or an `authToken` given): a remote libSQL server has no session a
  process holds, so a live process that stalls would be judged dead and its call taken over — a side
  effect run twice. For a database several hosts share, use `PostgresStorage`.

### Your own provider (OpenAI-compatible endpoints)

An endpoint that speaks the OpenAI API — NVIDIA NIM, Together, vLLM, Ollama, a gateway, a local
server — is not one of the built-in prefixes (`knownModelProviders()` lists them), so `resolveModel('nvidia/…')` does not know it
until the host says so:

```ts
import { createOpenAI } from '@ai-sdk/openai';
import { registerModelProvider } from '@gnldev/durable';

// `.chat(id)`, NOT `createOpenAI({...})(id)`. The bare call returns the RESPONSES model, and these
// servers speak /chat/completions — the wrong one fails as a 404 from your own endpoint.
const unregister = registerModelProvider('nvidia', (modelId) =>
  createOpenAI({ baseURL: 'https://integrate.api.nvidia.com/v1', apiKey: process.env.NVIDIA_API_KEY })
    .chat(modelId));
```

After that, `'nvidia/meta/llama-3.1-70b-instruct'` resolves everywhere a model string is accepted —
agent config, the Studio playground, a fallback chain. The returned function unregisters it, so a
test can add one without leaking it into the next.

Two things the router enforces, so a host does not have to:

- **Prefixes are lowercase words** (letters, digits, `.`, `_`, `-`; no space, no slash). `' openai'`, `'OPENAI'` and `'openai '` are refused rather than
  normalised, and so is a built-in prefix (`registerModelProvider('openai', …)` throws): two spellings of one name resolving through different factories in the same process is
  a difference nothing on screen would show.
- **Model ids are checked before they reach your factory.** That string arrives from an HTTP body in
  Studio, and a factory typically puts it in a request URL under your credentials — so `'../../etc'`,
  a whole URL, or anything with a newline is refused at the boundary rather than passed on.

## Critical profile (`preset: 'critical'`)

The banking/defense/medical bundle as ONE opt-in switch — explicit opts still win field by field:

```ts
const gnl = createGnl({ journal, agents, preset: 'critical' });
// = toolPolicy 'strict-critical' + sideEffectDuplicates {action:'suspend', scope:'thread'} + exclusiveModelStep
//   + strictInput + actor binding + conflictLedger
//   + a heartbeated run lock (ttl 300 s) on workflow runs; an agent run has one execution on the executor
```

What each protection answers, in one line each:

- **A run is continued from its recorded input, and the caller-system-message rule asks the record too.**
  Every input is recorded with its origin (a door or the host's code). A record with no origin — written
  by a version before origins existed — that carries a system message may hold a caller's, so it is not
  continued on any path (a door, `resumeRun`, `replayRun`, Studio's resume and regression): `400
  caller_system_message`, saying it is the run's recorded input. From the host's own code,
  `trustRecordedInput: true` (on `gnl.run`, `resumeRun` or `replayRun`) vouches for such a record when
  the host wrote that message; it is ignored on a door's call. A run that already ended is replayed as before.
- **`strictInput`** — one runId carries ONE request: the raw caller input is fingerprinted at freeze
  time; the same runId arriving with different content gets `409 run_input_mismatch` (Stripe's
  "same key, different payload" semantics — the *rule* is Stripe's, the *status* is ours: Stripe
  answers 400, we answer 409, because a conflict is what this is). Legitimate flows stay open: driving the run with its own
  frozen content is a replay; an approval answering a question the run asked and has not answered yet admits a
  re-POST with a grown body; and the exact request that carried an answer, sent again (an at-least-once retry after
  a lost response), replays — also after the answer was spent. An approval naming a call that asked nothing, or an
  answered question sent with other content, does not.
  Without `strictInput` nothing changes for the caller (a finished run still returns its recorded answer, the
  new input is ignored), but the first time a process sees the same runId with different content it prints one
  `console.warn` that says what happened, why, and to use a new runId (it never prints the input). It is
  said where the refusal would be, with the same legitimate-flow exceptions, once per runId per process (a process
  that has told many other ids since may tell it again). Only a request that carries content is compared: a call
  with no prompt and no messages (a resume, an answer turn, a takeover) is never compared, warned about or refused
  for its input. A workflow run (`runWorkflow` with a raw id, or a standalone `wf.run` over a durable journal) says
  the same when its input differs from the one it began with (compared in its JSON form, once per start; a workflow
  used as a step is not a start; a resume that brings input is compared too, on a raw id, a `workKey` and the
  `critical` profile alike — warning only, in the stored form, after the call is admitted: a request refused first, such
  as a busy run or `maxSteps` on a workflow that cannot step through, says nothing and does not use up the warning; a run
  that the `critical` profile or a `workKey` started before this change, or a resume whose form cannot be compared for certain, is never warned about). It says only what is
  certain: a canceled run says no step runs for the new input; any other run continues from its recorded steps — steps
  already recorded keep their results, and steps that had not completed may run with the new input; a workflow whose
  steps the engine does not record (chosen from the object registered under the name, whatever runs inside it) receives
  the new input and decides itself what to do with it; `strictInput` stays agent-only, and the `critical` profile and a `workKey` keep
  refusing workflow runs as before.
- **`actor`** — the runId binds to its first caller (first-wins); a different actor re-driving it
  is refused with `run_actor_mismatch` (409 in code; every HTTP door answers it as 404 `run_not_found`). No actor on either side = no check: an auth-less deployment has no
  protection here, stated rather than silent.
- **`conflictLedger`** — every refusal (busy / thread / input / actor / swept) appends an
  `idem:conflict:*` record: codes, **key hashes** and the actor id, never content. Say it precisely,
  because the difference has legal weight: a hashed `workKey` is a **stable pseudonym**, not an
  anonymisation — a low-entropy key is recoverable by dictionary, and the record keeps whatever
  personal-data status the key itself had. The family lives OUTSIDE
  the run's sweep prefix — the audit's subject cannot erase its own refusal history. Read it with
  `readIdemLedger(journal)`, which THROWS without `listKeys` rather than lying with an empty answer.
- **`auditOnReject: 'require'`** — the conflict-ledger append becomes a PRECONDITION of the
  refusal: if the audit store cannot record the "no", the caller gets the audit error, never an
  unrecorded 409. Default `'best-effort'` (the refusal always lands; a failed append warns).
- **A swept runId is refused** (`409 run_swept`) instead of silently re-running side effects whose dedup
  window died with the journal — on every profile, with nothing to switch on: `sweepRuns` leaves a
  digest-keyed tombstone in the same atomic write as the deletion. `tombstonePolicy: 'ignore'` on a call
  runs a raw id once more, on purpose. Tombstones are kept indefinitely unless the sweep is given a
  `tombstoneTtlMs`; the REAL contract stays: retention window ≥ client retry horizon.
  `sweepRuns({ suspendedTtlMs })` gives abandoned suspended runs an expiry so they stop accumulating forever.

Journal guidance: prefer Postgres, run with synchronous replication if it replicates (see Production
deployment notes below). And the single-home bound, restated where it matters: every
guarantee above spans any number of workers on ONE journal store; two regions with independent
journals are two independent dedup windows — route a runId to its home journal. Scope stated
honestly: the preset wraps `run()`/`stream()`; `runWorkflow()`/`runNetwork()` entry paths are not
covered yet — apply protections there explicitly.

## Profiles beyond `critical`: `assistant`, `headless`, and a tool's `effectClass`

Two declarations calibrate the repeat policy. A tool says what a repeat of it **costs** (`effectClass` on
`gnlTool`); the entry point says **who can answer** (`preset` on `createGnl`). The crossing is the
policy, so nobody writes a policy per tool (`PRESET_MATRIX`, `policy-matrix.ts`):

| `effectClass` | `assistant` (a person is on the screen) | `headless` (cron, worker) | `critical` |
|---|---|---|---|
| `transactional` (money, stock) | ask | refuse (`DuplicateSideEffectError`) | ask |
| `notification` | ask | skip, with a trace | ask |
| `idempotent-write` (upsert) | off | off | warn only |
| `delete` | "already done" note | skip, with a trace | ask |
| `external-api` (own idempotency key) | off | off | ask |
| *(no class)* | ask | refuse | ask |

`assistant` also defaults `replayDisclosure` to `'explain'`. `assistant` and `headless` turn on the
repeat matrix only; the hardening pack above (`strictInput`, lock, ledger, `recover`/key
required) is `critical`'s. A tool's `effectClass` is read only through a profile: without `preset` (or
`limits.sideEffectDuplicates.byClass`) it does nothing and `createGnl` warns, naming the tools. Declare
`sideEffect: false` on a read tool, or an undeclared one asked twice waits for a person too.

A repeat in a **new message** of the same conversation, measured on 0.17.1 for a tool keyed by
`idempotencyKey` (or `idempotency: 'args'`): a `'thread'` or `'cross-run'` window answers from the
journal under every profile (no run, no question); a `'run'` window (or bare `'args'`) runs again with
no profile, asks a person under `assistant`/`critical`, and is refused under `headless`.

**The decision hierarchy, which every layer here serves:** deterministic (work identity, unique
constraints, fingerprints) > human gate (`confirm`, suspend ladders) > probabilistic (semantic
candidates, working memory). **`workKey` sits at the top of the deterministic layer** — it is the
run-level answer to "is this the same job?", settled by exact equality before any tool runs, and the
semantic gate below never overrides it. And the recipe that no framework can automate away: give critical tools
a **read-before-write** sibling (`createProduct` ↔ `findProduct`) so the agent checks the system of
record before acting — and for the same-key half, the framework leg exists: a tool-level
`lookup(input, { idempotencyKey })` hook is consulted before the FIRST attempt of a side-effect tool
(`{exists: true, output}` journals the found result without firing; a throw is fail-open with a loud
warn). `lookup` answers BEFORE the first attempt; `recover` answers the crash window AFTER a crash or a throw
— distinct on purpose — the source of truth is never the conversation, and the LAST line of defense
is always a unique constraint or upsert in the external system itself.

### `ToolDidNotRunError`: "I did not run"

A side-effecting tool that throws leaves its outcome unknown (see the ladder under "Human-in-the-loop").
When the body knows nothing external was done, it can say so:

```ts
import { tool } from 'ai';
import { z } from 'zod';
import { gnlTool, ToolDidNotRunError } from '@gnldev/durable';

declare function chargeCard(amount: number): Promise<{ chargeId: string }>;

export const charge = gnlTool(tool({
  description: 'Charges the card.',
  inputSchema: z.object({ amount: z.number() }),
  execute: async ({ amount }) => {
    if (amount <= 0) throw new ToolDidNotRunError('amount must be positive'); // nothing was charged
    return await chargeCard(amount);
  },
}), { sideEffect: true });
```

The failure is then plain: the model gets the error and nobody is asked. It keeps what a failed call meant
before: if a continuation of a run that has not ended (a resume, a job's retry) meets the same call again while
its own model step is still the open one, it is a new attempt within `maxRetries`, and the tool's `recover()`, if it
has one, is asked first. Once a later model step of the run is recorded — the model received the error and went
on — the failure is history: every continuation answers the call with the same recorded error, and its body never
runs again. The same holds when `recover()` answered "did not happen" for a body that threw, for a person's answer
to the outcome question given after a later step was recorded ("it did not run" runs nothing; "it happened" leaves
the later steps told the recorded error — the answer stays on the record for operators), for an `idempotent: true`
tool whose attempts in its step all failed, and for a failed call of a tool with no side effect (`sideEffect: false`):
its error goes to the model as before, and it is attempted again only while its own step is the open one. A store
whose journal cannot read a run's entries (no `readRun`) cannot tell whether that step is still open, so such a
failure is never attempted again there and its recorded error answers; implement `readRun` to have the new attempt.
Input that fails the tool's schema is also a plain failure, because the body never ran. Throw
`ToolDidNotRunError` only when it is true. A wrong claim hides a possible double effect.

It speaks for the body that makes it. One that comes to a body out of another tool, an agent or a workflow it called is that one's word, so
the outer call is asked about like after any other error: it may have done its own work before. If it had not, say so:
`throw new ToolDidNotRunError('nothing sent', { cause })`. Write the `throw new ToolDidNotRunError(...)` in the body itself: an error made
once for the whole module, rebuilt from its name, or made by a callback of a shared pool or queue does not count, and the call is in doubt.

## Batches: the plan before the run (`createBatch`)

`createBatch(journal, { tool, toolName, itemKey, … })` runs one tool over a list of items. `preflight(batchId, items)`
writes nothing and says what is known of each item before anybody approves the list; `run(batchId, items, { planToken })`
runs the list that plan was made for.

| In the plan | The item |
|---|---|
| `fresh` (a count) | is in no list below. `run` starts it, unless another worker holds it, its run was canceled or its attempts are spent: the plan does not look at those, the report of `run` says them |
| `exactRepeats` | was completed by an earlier run of this batch: `run` replays its answer |
| `suspended` | waits for a person's decision |
| `inDoubt` | an earlier attempt started its side effect and left no answer, so it may have happened. `run` does not execute it and reports it `in-doubt`, unless the tool's `recover()` says it did not happen. Answer it from pending work (`gnl pending`) |
| `xidHits`, `amountMismatches` | the same business identity was handled in another channel, with the same or another amount |
| `intraBatchDuplicates` | the same arguments under more than one `itemKey` in this list |
| `xidScopeDisabled`, `xidIdentityUnusable` | the cross-channel check did not look (no `resourceId` was given, or the tool's declaration cannot identify the item): an empty `xidHits` then means "not looked at", not "clean" |

`itemKey` must be unique in the list and match `[A-Za-z0-9_-]+`; it names the business item (an order number), never a row number. The tool must declare its side-effect intent (`sideEffect`, `idempotent` or `recover`). `onDuplicate` (`'skip' | 'suspend-item' | 'fail-batch'`, default `'suspend-item'`) decides what a repeat does; `resourceId` or `caller` says whom the batch acts for. `run` returns a `BatchReport` (`summary` counts per outcome; `items` with `runId`, `outcome` and `detail`). A `planToken` that does not match the current list is refused (`BatchPlanMismatchError`): approve a fresh `preflight`.

## Semantic duplicate-candidate gate (`sideEffectDuplicates.semantic`)

**The honest claim, verbatim:** this layer finds past side-effect work that LOOKS similar in meaning
("create product ABC" said two different ways — where hash-based dedup is blind) and, ONLY when the
deterministic field comparison also matches (tool name, identity fields, amount fields), puts the
first result next to an approval question. It never silently skips, blocks or tells the model
"already done" on your behalf; the final word is always deterministic field equality + a human. It is
best-effort and fail-open: if your embedder is unreachable or no candidate clears the bar, behavior
is today's behavior — no regression, and no guarantee either. Decision hierarchy: deterministic >
human gate > probabilistic — this layer is the third class serving the first two as a candidate
finder. Which also fixes where it sits relative to run identity: a run's `workKey` is settled by
exact equality before any tool executes, and nothing on this layer can turn two work names into one
job or one work name into two.
It does not replace layers 1-4 (hash/claim/confirm/critical); it runs beneath them, and it
refuses to start where no approvals channel exists. The quality of your `semanticIdentity.keys`
declaration IS the quality of the protection.

**An attempt whose outcome is open is a candidate too.** The call's semantic record is written when its attempt
starts (before its body) and is *provisional* while the outcome is open: a later call that asks for the same work in other
words — while the first is in its body, died there, or threw unanswered — is asked, in words that say the earlier one "has
not finished and may have run". The record becomes final on success and is removed when the call is settled as not run
(a plain failure, `ToolDidNotRunError`, `recover()` "not done", a person's "it did not run"). A person's "yes" to the question
writes the "different work" record for the pair, so neither call of it is asked about the other again. The window of `ttlMs`
counts from the attempt's start while provisional, from the success once final. The one extra question when the earlier attempt
in fact did not run and is not settled yet is the accepted cost. Cost: one conditional write at each attempt's start and one
candidate scan after it, for a call that has the layer on.

**A declaration that cannot identify the call stands its layers down — for that call, and it says
so.** Checked per call, because the keys are static but the VALUES arrive with the arguments:

| `keys` points at | Verdict | Why |
|---|---|---|
| a string, number, boolean | usable | identifies |
| a `Date` | usable | `String(d)` varies per call |
| a plain object | **unusable** | every one of them is `'[object Object]'` |
| an array | **unusable** | element types flatten: `[1,2]` and `['1','2']` both become `'1,2'`, so different work compares equal |
| a field absent from the args (a typo) | **unusable** | every call compares equal to every other |
| a prototype name (`'constructor'`, `'toString'`) | **unusable** | not an argument you passed; resolves to one constant |

"Unusable" is measured on EVERY key: a declaration like `['sku','warehouse']` where only the
optional `warehouse` is missing stays usable, and the question still gets asked.

When it fires, every identity-based layer is off **for that call** — cross-channel XID, the confirm
decoration, the semantic gate, and `createBatch`'s preflight — and the call proceeds exactly as it
would without them. One incident is written (`readIncidents`, source `semantic-guard`, action
`warn`) naming the FIELD names, never their values; `BatchPlan.xidIdentityUnusable` names the
skipped items on the batch path. Nothing is blocked that would otherwise run: the failure direction
is a protection withdrawn and announced, never a job refused on a bad comparison.

```ts
// Double opt-in: the run-level block AND the tool-level declaration — either absent, layer inert.
const limits = {
  sideEffectDuplicates: {
    action: 'suspend', scope: 'thread',            // required — config-time throw otherwise
    semantic: {
      embed: myEmbed,                              // (texts: string[]) => Promise<number[][]>
      embedModelId: 'text-embedding-3-small',      // required stamp — mixed-model cosine is meaningless
      minSimilarity: 0.6,                          // candidate threshold (recall side; misses are safe)
    },
  },
};

const createProduct = gnlTool(tool({
  inputSchema: z.object({ sku: z.string(), price: z.number(), cancel: z.boolean().optional() }),
  execute: async () => ({ ok: true }),
}), {
  sideEffect: true,
  semanticIdentity: {
    keys: ['sku'],                                 // the business identity — REQUIRED, non-empty
    amountFields: ['price'],                       // identity-equal + amount-differ → its own question
    discriminatorFields: ['cancel'],               // negation gate: differ → deterministically not a duplicate
    describe: (args: any) => `create product ${args.sku}`, // the PII boundary: ONLY this reaches the embedder
  },
});
```

**Local, in-process embeddings (recommended for the critical profile — nothing leaves the machine).**
The `embed` contract is provider-agnostic; a ~240MB multilingual model behind it removes the API
bill, the rate limit AND the PII question in one move:

```ts
// npm i @huggingface/transformers   (~150-400MB RAM at runtime, ~5-20ms per short sentence on CPU)
import { pipeline } from '@huggingface/transformers';
const extractor = await pipeline('feature-extraction', 'Xenova/multilingual-e5-small', { dtype: 'q8' });
const embed = async (texts: string[]) => {
  // e5 family quirk: inputs want a "query: " prefix — bake it into the adapter, never into callers.
  const out = await extractor(texts.map((t) => `query: ${t}`), { pooling: 'mean', normalize: true });
  return out.tolist();
};
// embedModelId: 'local:multilingual-e5-small@q8'  ← stamp the QUANTIZATION too — a re-quantized
// model produces different vectors, and the stamp is what keeps old records out of the comparison.
// The same closure serves @gnldev/memory's semantic recall — one model, both jobs.
```

Cost model (documented so the bill is never a surprise): ~1 embed call per guarded side-effect call
on the happy path (the recall-side vector is cached by args hash and reused for the write). Records
live in YOUR store under the thread (~3KB each, no vector DB, no index) and die with the
thread in the same `purgeThread` call as everything else. Written when an attempt starts (provisional while its outcome is open), final on success, removed when the call is
settled as not run; `ttlMs` on the parent block ages records out of consideration. Two paraphrase twins that start together
(different hashes, same identity) are separated by a second scan after each one's own record is written: the one that started
later is asked, the other runs. That second scan is best-effort against simultaneous arrival: under `suspend`, two
paraphrase twins that arrive within tens of milliseconds can BOTH run. Measured with forced-simultaneous pairs in separate
processes (0 to 30 ms apart, 200 rounds per store and variant, two measurement runs): up to about 21% of rounds on MySQL (3% to 21%), and 1% to 9% on SQLite and Postgres. The rate moves with store and machine load. `block` is not affected.
Work that must never run twice belongs to the deterministic layer: `workKey`, `idempotencyKey` and `critical`. What this feature is NOT (binding for
docs and marketing alike): not a "meaning engine", not AI-powered duplicate prevention, not intent
detection, not "semantically exactly-once" — negation and magnitude are solved by the STRUCTURED
fields, never by the vector.

### The rule ladder and the judge (`semantic.rules`, `semantic.judge`)

The gate above asks nothing when the identity fields differ — "TV-42" and "tv-42" normalize into one
job, but "Samsung 42 inch TV" and "SMSNG TV42" do not, and v1 only counts those (`droppedIdentity`).
Two optional rungs work that residue, both opt-in, neither able to decide anything by itself.

**Why not just lower the threshold:** we measured it. On 300 labelled pairs run through a real
embedder, "same job, written differently" averaged 0.906 and "different job that looks alike"
averaged 0.852 — the bands overlap, so every threshold trades recall against false alarms one for
one. Concretely: `Philips Airfryer XL` vs `XXL` (two different products) scored 0.959, HIGHER than a
genuine paraphrase pair at 0.740. A score-only arm would ask about neighbouring SKUs and sibling
companies while missing the abbreviations it exists for, and an operator trained to approve
question-storms approves the real duplicate too. That arm is not deferred; it is refused.

**The ladder (`rules`) is deterministic, free, and journalled.** Its constitution is encoded in the
types, because the direction a rule may conclude is the whole safety argument:

| class | may conclude | examples |
|---|---|---|
| normalizer | `match` → a question | digit VALUE (`0142` = `142`, `42` ≠ `43`), digit concatenation, character folding (`Danışmanlık A.Ş.` = `danismanlik as`, `Air Fryer` = `Airfryer`) |
| separator | `separate` → candidate drops | size ladder (`XL` ≠ `XXL`), one-character short-code difference (`abc` ≠ `abd`) |

**Every rule here is an algorithm, not a list — `rules: true` is the whole configuration.** That is a
deliberate correction, not an oversight. An earlier design had a third class fed by caller-supplied
dictionaries (synonyms, locale tokens, initials); it was removed once measured, for two reasons that
are worth stating because they generalise. First, the safety constitution capped that class at
"defer to the next rung" — which is also what happens when no rule matches, so it could not change a
single outcome while still asking for upkeep. Second, on both calibration sets **every** ladder
decision came from the list-free rules; the dictionary surface contributed nothing. A knob that
changes no behaviour and decays silently is worse than no knob.

Dropping is the safe direction throughout: a `separate` means no question, which is today's
behaviour. And what needs world knowledge — is Ahmet the same person as Mehmet, is a depot a
warehouse — goes to the judge, which brings that knowledge with it and needs no maintenance from you.

Open-ended prefix matching and phonetic skeletons are **not in the framework at all** — not disabled,
absent. Measured directly: a prefix rule that looked sound on one dataset matched `Berg` to `Bergman`
and `Pro` to `ProHeat` on a fresh one, two different people and two different products.

(`gazetteers` survives as an escape hatch for a genuinely small, stable closed set — twelve
warehouses, not "Turkish surnames" — and only pays off when a judge is configured, since it saves
judge calls rather than changing any answer. Default empty; leave it that way unless you have
measured a reason.)

**Where these rungs actually earn their keep — measured, and not where we first assumed.** We ran 144
turns of natural conversation through the real engine with a real tool model writing every argument.
The ladder matched nothing and the judge, called twelve times, asked nothing. The reason is worth
knowing before you enable either: a competent tool model CANONICALISES for you. "one more of that
television" comes back as `sku: "TV-42"` — byte-identical to the earlier call — so the exact-hash
layer catches it and the semantic rungs never get their turn.

So: on identity fields the model can canonicalise (SKUs, invoice references, order ids) you may not
need these rungs at all. They earn their keep where the model passes text through as written —
support-ticket subjects, customer and company names, free-text descriptions — which is exactly where
"same job, different wording" survives all the way to the tool call. Read your own `scan.grayCalls`
before deciding; if it stays near zero, that is your answer.

**And before you write the declaration, check the SCHEMA.** Every false alarm in that run had one
cause: two orders to different warehouses looked identical because `createOrder` had no warehouse
field. The distinguishing fact never reached the tool call, and no declaration can separate what the
engine cannot see. `semanticIdentity.keys` is the second question; the first is whether the tool's
input schema carries what makes two jobs different.

**The judge (`judge`) is the last rung, and it does not decide either.** It answers one question —
"do these two records name the same real-world thing?" — and a `same` answer buys exactly one thing:
a human is asked. `different`, `unsure`, a timeout, an exhausted budget and an unparseable reply all
mean today's behavior, and every one of them is journalled. The judge is never told the work ran
before (that is the permanent model-notification ban, projected onto this surface), and it receives
only the two canonical sentences plus the tool name — never the raw args, amounts or discriminators.

**Read that literally, because the default matters:** the canonical sentence is BY DEFAULT built from
your declared identity values (`"<toolName>: <identity values>"`), so with no `describe()` override
your SKUs, invoice references and customer names DO reach the judge provider — a second provider
beside the embedder. `describe()` is the redaction point for both. If your compliance position is
"nothing identifying leaves the process", the recipe is the same one as for embeddings: a local model
behind both closures, or a `describe()` that emits hashed or bucketed identifiers.

`describe()` is also where RECALL quality is won or lost for free-text identity fields. Measured
systematic blind spot: mixed-language term pairs ("Karanlık mod" vs "Dark mode", "dışa aktarma" vs
"export") score below the candidate threshold, and a record the recall gate never surfaces is never
seen by the rules or the judge — the miss is silent and final. If an identity field can carry the
same term in more than one language, normalize it to ONE canonical language inside `describe()`
(and inside `keys` normalization if the field is also an identity key). This is a per-tool, per-field
decision — the framework deliberately ships no translation dictionary.

```ts
// The `semantic` block from above, with the two quality layers filled in.
const semantic = {
  embed: myEmbed, embedModelId: 'local:multilingual-e5-small@q8',
  rules: true,                                  // defaults; or an object to supply your own lists
  judge: {
    // TRANSPORT ONLY: the framework renders the prompt, you own the model and the bill.
    complete: async ({ system, user }) => (await myModel(system, user)).text,
    judgeModelId: 'your-judge-model',
    qualification: cert,                        // from @gnldev/semantic-qualify — REQUIRED
    maxCallsPerRun: 10,                         // journal-backed slots; survive resume
    timeoutMs: 8000,
  },
};
```

**The certificate is not ceremony.** On identical fixtures with the identical prompt, one model
answered 43% of the paraphrase pairs correctly and another 100%. A third, from a family unrelated to
the one that wrote the fixtures, scored 93% — so the spread is about the model, not about whose
phrasing it recognises. A judge you have not measured is a
layer that looks installed and is not — so a missing, weak (recall < 0.70 or false alarms > 0.05),
model-mismatched, prompt-version-mismatched or older than 180 days certificate is a **config-time throw**, the sibling of
v1's empty-`keys` throw. Swapping the model or upgrading past a prompt-version bump invalidates it
and the exam must be re-sat:

```sh
npx gnl-semantic-qualify --judge ./my-judge.mjs --model your-judge-model   # → gnl-judge-cert.json
```

The bench evaluates blind (opaque ids, shuffled order, labels never sent) and scores against the same
exported constants the runtime enforces. Point it at `--fixtures ./yours.json` to measure something
your model cannot have seen; the published set stops being held out the moment it is published, and
the certificate stamps EXAM performance, not field accuracy.

**Cost, stated before you enable it.** The judge runs only on the gray residue, at most once per
call, bounded by `maxCallsPerRun` slots that are claimed in the journal (so a crash loop cannot re-buy
the budget, and a timeout burns a slot on purpose). Verdicts are cached symmetrically and stamped
with model, prompt and ruleset versions, so a replay never pays twice and a swapped model is never
served the previous one's answers.

**Count first, judge second.** Studio's `/semantic-guard` reports `scan.grayCalls`: the number of
guarded CALLS that produced a gray residue. The unit is deliberate — one call can surface several
candidates, but the judge speaks at most once per call, so calls (not candidates) are what a judge
would cost. Run with `rules` on and `judge` off for a while, read it, then decide. Two traps worth naming: `droppedIdentity` is not a second quote
(it counts the same candidates from the other side, so adding them double-counts), and its MEANING
shifts when you enable `rules` — separator drops move into `droppedByRule`, so the same traffic
reports a smaller `droppedIdentity` after the upgrade and pre/post baselines are not comparable. In
our measurements the ladder settled about a third of the paraphrases for free and dropped a third to
a half of the look-alikes before any judge call.

**Measured on conversation traffic:** 0.10 judge calls per guarded call (12 calls across 126
tool-calling turns), and none of them produced a question — the gray band was genuinely made of
different work. The `maxCallsPerRun` default of 10 is therefore roomy rather than tight; it is a
backstop against a pathological thread, not a budget you should expect to spend.

The chain, end to end:

```
exact-hash → cosine candidate (≥0.60) → identity fields
    equal            → question (v1, unchanged)
    ladder match     → question (deterministic, origin: 'rule')
    ladder separate  → today's behavior + counted (droppedByRule)
    gray + judge     → 'same' → question · anything else → today's behavior + incident
    gray, no judge   → today's behavior + counted (grayUnjudged)
```

Studio's semantic card breaks the questions down by which rung asked (identity / rules / judge)
beside `precision@suspend`. A judge share climbing over time is the first sign your identity
declarations or dictionaries stopped matching the traffic.

When a question turns out to be unnecessary — a human read it and ran the work anyway — the card
also names the declaration it rested on (`byDeclaration`):

```
createOrder · sku — 4 of 4 questions ran anyway
```

`precision@suspend` tells you how many questions were wrong; this tells you which declaration
produced them, which is the part you can change. Questions all resting on the same one or two fields
usually mean the tool call never carried what separates the jobs — two orders for different
warehouses are identical to the gate if `createOrder` has no warehouse field. That is a schema fix
before it is a `semanticIdentity` fix: **the gate can only see what the tool call carries.** Read the
count as a ranking of suspects, not a verdict — a repeat someone deliberately approved lands in the
same column.

**What this is NOT** (binding for docs and marketing alike, extending the v1 list): the judge does
not decide or approve; the ladder does not "catch duplicates" (no guarantee language); this is not
AI-verified dedup; no synthetic measurement here is a field-accuracy promise; and "a qualified judge"
never equals "reliable protection" — the live `precision@suspend` number is the only evidence that
the questions were worth asking.

## Replay disclosure (honest narration)

When a tool result is answered from the journal instead of executing (the repeat of already-done
work), the model receives a plain successful result — and would naturally announce a fresh success
("your order has been created!") for work that did NOT run. Measured live; a user cannot tell the
replay from the real thing. Two mechanisms close that, without touching the permanent panel rule
(the model must NEVER know work was done BEFORE deciding to call — that would enable silent,
unauditable dedup):

- **Envelope (always on):** every consumed pre-existing record lands on the result as
  `result.replayedToolCalls: [{ toolCallId, toolName, status, origin }]` — out-of-band, never shown
  to the model. `origin` separates `'window'` (genuinely earlier work) from `'self'` (this very
  request resuming — an approval continuation must not be narrated as "an earlier request"; the
  identity test is `resolvedToolCallIds`, not key prefix). The field is on the result of `runDurable` /
  `streamDurable` (the process that executes the run). `@gnldev/server` forwards it when the result it holds
  carries it, which `POST /agents/:name/run` does not today: that route follows a detached run, and the
  replay ledger lives in the executing process's memory, not in the journal. The replay itself is unaffected
  (the tool still runs once); only the badge data does not reach that response.
- **`replayDisclosure: 'explain'` (opt-in, per run or `createGnl` config):** a TRANSIENT system
  note is injected into the step FOLLOWING the consume — the model then narrates honestly ("the
  operation was not performed again; this is the record of the earlier one"). The note is
  prepareStep-only: it never reaches the journal, thread memory, or any later turn (pinned by a
  memory-attached test), and only `origin:'window'` + `status:'succeeded'` entries earn it. The
  model stays blind at decision time, informed only while narrating. Honest bounds: a replay
  consumed on the FINAL step gets no note (no following live step — the envelope covers it), and
  the stream result carries the envelope as a lazy, non-enumerable `replayedToolCalls` getter that fills while the stream is consumed: read it after the stream has finished. `replayDisclosure` is `'explain'` or `'silent'` (the default).

### Repeat questions carry their context

Under the critical preset the duplicate policy is thread-scoped suspend: a deliberate identical
repeat becomes a human question EVERY time — approval creates the second job for real, denial
doesn't (product rule: never silently swallow an intentional repeat, never silently run one). And
because the `confirm` gate fires before the duplicate ladder, the confirm question itself is
decorated rather than left generic:

- exact repeat → `⚠ Identical work was ALREADY COMPLETED earlier in this conversation (first
  result: <toolCallId>) — approve only if you intend a deliberate repeat.`
- same normalized identity, different spelling (`'LAMBA-1'` vs `'lamba-1'`) → the confirm arm runs
  the same semantic candidate finder locally: `⚠ Work with the SAME business identity appears
  ALREADY COMPLETED …` (the score only finds; identity fields decide; the outcome is text on a
  HUMAN question — never a silent decision; fail-open if the embedder is down)
- same identity, different amounts → `⚠ … the amounts DIFFER — check carefully before approving.`

The full behavior matrix (different words / key order / spelling / amounts / genuinely different
work / approve / deny / score-alone-never-decides / embedder-down) is pinned in
`test/repeat-matrix.test.ts`.

## Scale characteristics (measured)

Measured on real Postgres, real key schemas, 2048-dim vectors
([`examples/benchmarks`](../../examples/benchmarks#scale), `pnpm scale`). What grows with what:

| Layer | Cost shape | Measured |
|---|---|---|
| Exact dedup (hash/marker/lock) | O(1) point reads per tool call | **0.25 ms/read** at 2 000 markers |
| Semantic recall | linear in THIS THREAD's side-effect records (listKeys + N gets + N cosines, in-process) | 100 recs → **36 ms** · 500 → 160 ms · 2 000 → ~650 ms |
| Record writes (semantic/marker) | O(1) per successful side effect | ~3–4 ms/record |
| HERMES suggestion scans | linear in the TENANT's suggestion/lesson count (approval-time, off the hot path) | 2 000 records → ~0.5 s full scan |

The load-bearing property: semantic cost is **thread-local** — it grows with the number of
side-effect jobs in ONE conversation, not with users, tenants, or total volume. A deployment with
a million users whose conversations each carry tens of side-effect jobs pays tens of milliseconds
per gated call; horizontal scale is the ordinary kind (more workers on one journal — the
single-home routing contract above). Practical bounds, stated honestly:

- A single conversation with **thousands** of side-effect jobs pushes semantic recall toward a
  second per gated call. That is the designed v1 boundary (in-process brute force, thread scope);
  cross-thread recall and an external vector index (Qdrant-class) are the deliberate v2, gated on
  telemetry data — not a rewrite, the recall interface already isolates the scan.
- HERMES merge/promotion scans are full-prefix scans per tenant; comfortable to ~10⁴
  suggestions/lessons per tenant, indexable in v2 the same way.
- Embedding latency is the caller's own closure (one call per gated side effect, content-keyed
  cache in front): a remote API adds its round trip; the documented local-model recipe keeps it
  on-machine.

## One user's view (`withSubjectJournal`, `withSubjectMemory`)

A host that serves end users hands each request a reader narrowed to that user, instead of checking
ownership route by route. `@gnldev/server` does this for every caller that speaks for a user.

```ts
import { withSubjectJournal, withSubjectMemory, type Journal, type JournalReader, type Memory } from '@gnldev/durable';

export function readerFor(journal: Journal & JournalReader, memory: Memory, userId: string) {
  return {
    journal: withSubjectJournal(journal, userId),
    memory: withSubjectMemory(memory, userId, { journal }),
  };
}
```

- A run or thread whose recorded owner is not this user reads as nothing. So does one with **no**
  owner: nothing proves it is this user's.
- A thread is this user's when `threadOwnerOf(journal, memory, threadId)` says so: the owner record,
  the one question the engine's gate and `purgeResource`/`eraseSubject` ask too. That is why the
  memory view takes the raw `journal`. A thread is listed only when it can be read.
- `root: true` hides every organization's rows, for a reader over the unscoped store.
- Counts and change feeds across owners (`countRuns`, `countRunsByStatus`, `listRunsChangedSince`) are withheld: the view does not have them.

## Retention and erasure

The journal is append-only by design, and these are the deliberate exception: permanent deletion,
for a legal erasure request or an age-based retention policy. They all need a store behind the
journal (a journal with no store port is refused with `StorePortMissingError`), and a storage whose
stores cannot delete what they hold is refused before anything is deleted — a deletion that silently
did nothing would be the worst possible failure here.

| Call | Deletes | Reach for it when |
|---|---|---|
| `eraseSubject(storage, resourceId, { orgId?, erasers?, memory? })` | a PERSON, from every store the storage holds: runs, their own threads (not other people's they wrote into) with messages, observations and observational-memory records and vectors, their working memory (0.7 and 0.6 keys), cross-channel ids, lesson counters, records kept about them (`personRecordKey`), documents, owned jobs and events — plus what the `erasers` reach, and a memory kept in another storage (`memory`). Her audit lines are anonymised (the trail itself is kept), a receipt of the erasure is written (`findErasures`, `gnl erasures find`), and her cross-run tool-call records go only with `deleteCrossRunCalls: true` | an erasure request arrives |
| `purgeRun(journal, runId, undefined, { allowUnfinished? })` | one run and its nested sub-agent/workflow children, whole or not at all. Refuses while one of them has not ended (`PurgeUnfinishedRunError`, naming each, its state and its last activity) unless `allowUnfinished: true` | a single run must go |
| `purgeThread(journal, threadId, { memory?, vectors?, allowInFlight? })` | a THREAD, with its runs: every run on it (and their sub-agents), its memory, observational-memory and semantic-record state, its dedup window, tombstones and judge verdicts, and its owner record (last) — plus, given them, the memory store's half (`memory`) and its observation vectors (`vectors`). Refuses while a run on it is in flight (`ThreadRunsInFlightError`) | a conversation must go (`AgentMemory.deleteThread` calls it with its own store) |
| `purgeResource(journal, resourceId, { vectors?, memory? })` | the JOURNAL's share of a person (and, given the vector store, their documents). It does not reach the memory store or the work log | building your own erasure; for a request, use `eraseSubject` |
| `purgeBatch(journal, batchId)` | one batch's bookkeeping | a batch must be re-run from scratch |
| `purgeOrganization(storage, orgId, { erasers?, memory? })` | an ORGANIZATION, from every store the storage holds: its rows in the journal's tables (runs, thread state, counters, and the tombstones and erasure fences of its swept and erased runs), the memory store (threads, messages, observations, every working memory), the vector store (documents and observation vectors), the work store, the cache and meta; its members' owned jobs and events in the root work log, and what the `erasers` reach; its registration and budget last. Keeps only the purge mark (when: the store's `organizations.purged_at`) and the root `__audit__` trail. An organization registered again under the id starts empty | a tenant leaves (Studio's `DELETE /organizations/:id` runs it, given `userErasure`) |
| `sweepRuns(journal, { olderThanMs, keepSuspended?, keepUnfinished?, suspendedTtlMs? })` | ENDED runs older than the threshold. A run and the runs it delegated (sub-agents, workflow tools, network steps) go together, once the youngest of them is that old; until then all of them stay. A run that has not ended is kept, and its tree with it (below) | scheduled retention |
| `sweepThreads(journal, { olderThanMs })` | idle threads: a `live` thread whose last activity is at least that old goes with its runs (as `purgeThread`). A thread with a run in flight, held by a job/fire/batch item or waiting on a person is kept and named in `keptInFlight`. State under a thread id with no thread row is listed in `orphanThreadState`, not deleted | scheduled retention |
| `previewSweepRuns(journal, opts)` | nothing: lists exactly the runs `sweepRuns` with the same options would delete (`gnl sweep` without `--yes`) | check a sweep before running it |
| `purgeCrossRunClaims(storage, { orgId?, batchSize? })` | the cross-run dedup window (`idempotencyWindow: 'cross-run'`) of the root, or of one organization: every claim, whatever its state. No run, thread or erasure takes it | you decide when that window may go; a deleted claim means the call runs again on its next request |
| `sweepLog(journal, ns, opts)` | durable-log entries in one namespace | a log namespace grows without bound |

**A run whose fate is not known is not deleted without your word.** A run has not ended when no ending of it is
recorded (`running`, even if its worker died months ago), when it waits (an approval, a timer, an event), or when a
person has yet to say whether a call or a workflow step of it took effect. Its rows may be the only record of what it did.

- `sweepRuns`, `createRetentionSweeper` and `gnl sweep` keep it, however old. A run that waits is counted in
  `keptSuspended` and named in `waitingRuns` with what it, or a run it delegated, waits for: `effect` (a person has yet
  to say whether a call or a step took effect; these come first), `approval`, `timer`, `event` or `resume`. One with no recorded
  ending is counted in `keptUnfinished` and named in `unfinishedRuns`. Each list names at most 1,000 runs of each
  organization; `moreWaiting` and `moreUnfinished` say there are more. Resume it, answer it or cancel it, and the next sweep takes
  it once it is old enough.
- **A cancel does not say what a call did.** A run that holds a call whose effect is not known (its worker died inside a
  side effect, or a side-effecting tool threw and did not say it had not run), or a workflow's `sideEffect` step that
  threw or was cut off and has no output and no verdict, is kept when it was canceled, when it failed, and
  while it has not ended. One that completed gave its answer with that error in view, and goes at its normal age,
  unless a run under it is kept: a tree goes whole. `gnl pending` answers a call while the run is open, and a workflow's step however its run
  ended; the answer lets the run go at its age. Deleting it unanswered takes your word:
  `keepSuspended: false` or `suspendedTtlMs` for a sweep, `allowUnfinished: true` for `purgeRun`.
- To delete them by age, say so: `keepUnfinished: false` for the ones with no recorded ending, `keepSuspended: false`
  for the ones that wait, or `suspendedTtlMs` to let a waiting run go after that long. A run a living process
  still executes is never deleted, whatever you pass and however long its model call or its tool takes.
- A run goes with every run under it or not at all, whatever its size: for every reader the whole tree is gone at one
  moment. The remaining rows of a very large tree (over 20,000) are deleted right after; if the process dies there, the
  next sweep finishes. A tree that could not be deleted is named in `failedTrees` with its size and the reason, and
  the sweep goes on with the others.
- `purgeRun` refuses such a run without `allowUnfinished: true`. `unfinishedRuns(journal, runId)` lists what it would
  be refused for.
- Erasing a person, a thread or an organization is an explicit request and keeps its own rules.

A package that keeps a record ABOUT a person — a copy of their conversation, say — keeps it under
`personRecordKey(resourceId, rest)` (`kept:res:<length>.<id>:<rest>`), and `eraseSubject` and
`purgeResource` erase it with nothing to wire. The id's length is in the key, so erasing `bob` never
reaches `bob:evil`'s records; in an organization it is that organization's `bob`. The Lab keeps a turn
copied as a scenario there.

### Erasing a person

`eraseSubject` takes the storage itself, not a list of its stores, so no store it holds can be left
out: the journal, the memory store (threads, messages, observations, working memory), the vector
store and the work log. It refuses, before deleting anything, a store that cannot delete what it
holds. What lives outside the storage comes in as `erasers`: the background packages' own records,
or a store of yours.

**How it finds what is theirs.** On Sqlite and Postgres a run's person and thread, and a thread owner
record's person, are columns the store fills in the same write as the record, whoever writes it — so the
erasure (and a person's run list, `listRunsPaged({ resourceId })`) reads an index, not the whole store.
A row written before those columns (by an older version, before its store was upgraded) has no
value yet; it is read too and decided from the record, never skipped. `storage.upgrade({ only:
['relations'] })` fills those rows for speed — nothing depends on it having run. Two database triggers
keep the columns true when another writer rewrites a record; after a write that bypassed them (a
`pg_restore --disable-triggers`, a logical-replication apply worker), run `storage.upgrade({ only:
['verify-relations'] })` (`gnl upgrade --only verify-relations`) to place every row again from its
record. InMemory decides from the records directly; a journal of your own without these lookups is asked
for every run.

```ts
import { InMemoryStorage, eraseSubject, toJournal } from '@gnldev/durable';
import { jobEraser } from '@gnldev/queue';
import { triggerEraser } from '@gnldev/scheduler';
import { eventEraser } from '@gnldev/events';

const storage = new InMemoryStorage();
const report = await eraseSubject(storage, 'ayse', {
  orgId: 'acme', // omit for a person outside organizations
  erasers: [jobEraser(storage), triggerEraser(toJournal(storage)), eventEraser(storage.work!)],
});
// { journalRows, workRecords, memoryThreads, workingMemory, unreachedThreads, byEraser: { jobs, triggers, events }, erasureId, keptCrossRunCalls? }
```

Pass the ROOT storage and name the organization with `orgId`; an organization's view is refused,
because owned jobs and events live in the root work log.

**It is not a snapshot.** `eraseSubject` deletes what is there when it runs. A turn of the person that
is running at that moment — inside the model, say — writes its answer, the thread's messages and its
outcome after the erasure returns, under ids whose owner records the erasure just took: nobody owns
them, and no later `eraseSubject(storage, id)` finds them. Revoking the person's credential stops new
turns, not that one. Before erasing, ask `subjectRuns(storage, id, { orgId })`: each run with
`inFlight: true` may still write (its outcome is still the write-ahead `running`, or a model step or
tool call of it is claimed `running`). Wait until none is, or cancel them (`cancelAgentRun` — they stop
at their next model step, and the step they are in finishes first) and wait again; then erase, and ask
once more, for a run that a request authenticated before the revoke started meanwhile. Studio's
`DELETE /users/:id` does exactly this, bounded by `userErasure.settleMs`. A run whose worker died stays
`inFlight` until you purge it.

```ts
import { InMemoryStorage, subjectRuns, eraseSubject } from '@gnldev/durable';

const storage = new InMemoryStorage();
// after revoking ayse's credential:
while ((await subjectRuns(storage, 'ayse', { orgId: 'acme' })).some((r) => r.inFlight)) {
  await new Promise((r) => setTimeout(r, 100));
}
await eraseSubject(storage, 'ayse', { orgId: 'acme' });
```

The report counts what was deleted, never what was looked for. If your agents' memory was built over
ANOTHER storage (`createGnl({ storage, memory: memoryPreset(otherStorage) })`), nothing in `storage`
says so, and the erasure cannot find it by itself: pass that storage as `memory` (the root one; `orgId`
applies to it too) and its threads, working memory, observational-memory records and documents go by
the same rules. Without it, a thread whose owner record names the person but whose messages no
reached store held is listed in `unreachedThreads` — not empty means the erasure did NOT reach
everything.

```ts
import { InMemoryStorage, eraseSubject } from '@gnldev/durable';

const storage = new InMemoryStorage();      // runs, jobs, documents
const otherStorage = new InMemoryStorage(); // the one memoryPreset(otherStorage) was built over
const { memoryThreads, unreachedThreads } = await eraseSubject(storage, 'ayse', { memory: otherStorage });
```

Working memory written by 0.6.0 (key `res:<id>` for a person, the bare thread id for a thread, under
`org:<id>:` in an organization) is erased too: `eraseSubject` deletes the person's `res:<id>` record, and
`MemoryStore.deleteThread` deletes a thread's bare-id record (`legacyWorkingMemoryScope`) — except for a
thread id that begins `thread:`, `resource:` or `res:`, whose bare key could be a person's. 0.7 does
not READ those keys; `gnl upgrade` moves them to 0.7's keys (step `legacy-working-memory`).

Observational-memory vectors (`omVectors`) carry the thread owner's `owner` label (and, in an
organization, its namespace), so the documents half of the erasure takes them. A staff or ownerless
thread's observations carry no owner: no end user's query is answered from them, and no person's
erasure takes them — they go with the thread's own retention.

Two things the sweeps deliberately do NOT do:

- **Suspended runs are kept** (`keepSuspended`, default true). Work waiting on a human is not
  silently deleted by a clock. Pass `suspendedTtlMs` to put a ceiling on that.
- **A run whose age cannot be measured is kept** (`keptNoTs` in the result). "I could not tell how
  old this is" and "this is new" are different answers, and only one of them justifies keeping it —
  but deleting on an unmeasurable age is the one that cannot be undone.

```ts
import { createRetentionSweeper } from '@gnldev/durable';

// Scheduled sweeps on an interval. `sweepThreads` is NOT part of this loop — thread state is
// conversation data, and deleting it on a timer is a policy decision, not a default.
const sweeper = createRetentionSweeper(journal, {
  intervalMs: 60 * 60_000,                       // default: hourly
  sweep: { olderThanMs: 90 * 24 * 60 * 60_000 }, // runs older than 90 days
  onError: (err) => console.error('retention sweep failed', err),
  // Optional: also sweep durable-log namespaces in the same round (one target or several).
  // logSweep: [{ ns: '__audit__', olderThanMs: 365 * 24 * 60 * 60_000 }],
});
sweeper.start();
// …
await sweeper.stop();
```

### Erasure and retention run in any order

`purgeResource(rid)` (which `eraseSubject` runs) finds a person's threads through their runs AND through the store's
`threads` rows, whose owner column outlives every run. So `sweepRuns` deleting a person's runs first does not hide
their threads from a later erasure, and nothing is left behind to mark them (0.18 kept a `resthr:` trace per swept
run; nothing writes one now and `gnl upgrade` carries none). **You do not have to order the two operations.**
The one order that matters is for `sweepThreads`: a thread it deletes is gone, so erase people before their
threads age out, or carry the thread ids yourself.

One case stays open by construction: thread state that has **no thread row** (a run with no `resourceId` leaves
this) has no owner and no age, so no erasure request and no age-based sweep reaches it.
`listOrphanThreadState(journal)` lists these **without deleting anything** (`gnl doctor` prints the number);
`sweepThreads()` reports the same list in `orphanThreadState` and does not delete it. `purgeThread(journal, id)`
per id closes it.

**This library will not delete that data for you, and that is a decision rather than a gap.** A
retention period is a property of YOUR obligations — a bank's and a game studio's are not the same
number, and a framework that picked one would be picking it for both. What a framework can do is
make the pile impossible to miss, which is what the count is for: `gnl doctor` prints it, the Studio
retention panel shows it, and neither requires you to delete anything to find out. Deleting threads
on a timer is one line away (`sweepThreads({ olderThanMs })`) the day you decide what the timer should be.

## Guarantees and limits

**The promise.** A tool declared side-effecting runs at most once. When gnl cannot know whether its
effect happened — its process died in the body, the body threw, or the process lost the store — it does
not guess: the call is held, the run waits, and the question is asked (the tool's `recover()`, then
`idempotent: true`, then a person in `gnl pending`).

**Its conditions.**

- The tool declares itself side-effecting (`sideEffect: true`; a tool that declares nothing is treated
  the same way).
- Its records are kept: the call's record in the store is what gnl reads to know the call ran (the
  storage preconditions are in the next section).
- The person who answers answers truthfully.

**The known limit.** A process is running a payment and loses its connection to the store for longer
than the call's claim TTL. The store has no process liveness — or it has one, and the process's
liveness session stays gone for longer than `reconnectGraceMs` (5 s by default). Another process meets
the call, cannot tell whether the payment happened, and refuses it as outcome-unknown; `gnl pending`
lists it. But the first body is still running. If a person now answers "it did not run", the call runs
again, and the first body also finishes: the payment is made twice. Without liveness the window lasts
until the first process renews its claim after the store comes back (up to a third of the claim TTL);
with liveness it lasts while the session is gone, and a body that stops on its aborted `abortSignal`
does not land its effect. Measured on Postgres with real processes: the work ran twice when the wrong
answer was given inside that window to a body that kept running, and once when the answer was refused
(given after the renewal) or not given at all. The same holds for a call held by a 0.18 process during a
rolling upgrade: its claim is judged by its TTL or its liveness, it is listed and answered like any other, and
wherever the answer is true the outcome is never worse than on 0.18.

The base case is the one above: the holder is cut off from the store for longer than the claim TTL, the store has no
process liveness, and a person gives a WRONG "it did not run". Three wider cases give the same wrong answer, measured:

1. The holder's liveness session is gone, or comes and goes, while the person answers (the first case above, with liveness).
2. The store has no process liveness and the holder is frozen (a GC pause, `SIGSTOP`, a paused VM). It is alive and
   makes no progress, and its claim ages like a dead one's: the two are not told apart.
3. The operator's tool has no liveness while the store does: its URL is a transaction-mode pooler's, or its liveness
   session could not be opened. It then answers like a store without liveness. Give `gnl pending` a direct database
   URL; when it could not establish liveness it says so, once, on stderr, before the list or the answer.

In a terminal the confirmation sentence below is shown before the answer is taken, in every case above. With
`--not-done <call key> --yes` there is no terminal: `--yes` IS the confirmation, and no sentence is shown.

**What to do.** Answer "it did not run" only when you know: check the outside system (the payment
provider, the mail log — by the call's idempotency key, which `gnl pending` shows). If you do not know,
do not answer: the call stays listed, the run waits, and the work is not lost. `gnl pending` asks you
to confirm "it did not run" with this sentence (exported as `DID_NOT_RUN_CONFIRMATION`):

> Are you sure? If this work did happen, it will be done a second time. If you do not know, do not
> answer — the work waits and is not lost.

Without a terminal the confirmation is stated explicitly — `gnl pending --not-done <call key> --yes` —
or the answer is refused with the same sentence.

## Upgrading a store (`gnl upgrade`)

A version that changes what the store holds or accepts refuses an older store at open and names the command: `gnl upgrade`
(or `await storage.upgrade()`). It is run once, by one process, on the production database. Back the database up first.

**From 0.20: the step `format-2`.** It changes the lists of values twelve tables accept, and what a run's status says when it
ended while a run it delegated still waits: it reads its ending (`failed`, `completed`), where 0.19 read `suspended`. What was
counted by that word is corrected with it: the status of those runs, how many runs a parent waits for, which approvals the
inbox lists, and the counts by status. A workflow that failed, was started again and now waits keeps reading `suspended`. No run,
step, call, question or answer is removed, and no other value you stored is changed. Stop the 0.19
processes or let them finish: they do not open the store again after it. A run in progress, a call in doubt and an approval
that waits stay as they are, and hold nothing back: `gnl upgrade` lists them and exits 0 (`gnl pending` answers a call in
doubt, before or after). A store 0.18 wrote goes straight to this version, by the steps `legacy-…`; an older one through 0.18's own `gnl upgrade`.

- **Look first.** `gnl upgrade --list` writes nothing and names what would stop the step: a value outside its list, a missing
  right, on SQLite a foreign key to a store table or a column you added to one (a server keeps such a column; the SQLite
  table is made again, so its values belong in a table of your own). `gnl doctor` shows the same.
- **It can be stopped and run again.** Each table is done on its own; the store's format moves last. After a kill, a refusal or a
  lost connection the same command goes on where it was.
- **Locks.** On Postgres a table is locked for a moment, then its rows are checked while reads and writes go on; `gnl_runs` alone is
  written again, and reads and writes of it wait until that is done (before Postgres 17 a view that reads `gnl_runs.status` has to
  be dropped first and made again after; `--list` names it). MySQL and
  MariaDB copy each of the tables while writes to it wait; SQLite writes each again under the file's write lock. The step
  waits 10 seconds for a table on the three servers: a transaction somebody left open makes it stop with a message that says
  how to find it, instead of holding every later query behind it.

**The rights it needs**, on top of reading and writing rows. A right that is missing is found before anything changes, and the
message gives the grant:

| | Needs | Grant |
|---|---|---|
| Postgres | to own the tables (the role that created them does) | run it as that role, or `ALTER TABLE "gnl_…" OWNER TO "app"` |
| MySQL, MariaDB | `ALTER` on the tables | `` GRANT ALTER ON `db`.* TO 'app'@'%' `` |
| MongoDB | `collMod` (`dbAdmin` has it, `readWrite` does not) | `db.grantRolesToUser('app', [{ role: 'dbAdmin', db: 'db' }])` |
| SQLite | to write the file | |

They may be taken back after the upgrade.

**Runs 0.19 recorded keep the ending 0.19 gave them** until they run again: the upgrade does not guess. A workflow that failed without
having waited has no `failed` status in the run list, and one stopped by `maxSteps` reads `completed` there, not `paused`.
Runs of this version, and an old run once it runs again, have the new states.

## Production deployment notes (exactly-once preconditions)

The exactly-once guarantee rests on one precondition: **storage never loses an acknowledged write**
(detailed analysis: the core-hardening review). For multi-worker production:

- **Postgres (recommended `runs` backend):** run it with `synchronous_commit = on` +
  `synchronous_standby_names` (quorum). Under **asynchronous replication**, a primary failover can lose
  acknowledged conditional writes → the same tool can run twice.
- **MySQL / MariaDB:** `innodb_flush_log_at_trx_commit = 1` (the default), and for failover
  semi-synchronous replication or a Group Replication / Galera cluster, so an acknowledged commit is on
  a replica before it returns. `storage.durabilityReport()` (also on `storage.runs`) reads the first and `sync_binlog`; it does not inspect
  replication.
- **MongoDB:** a replica set (the store refuses anything else); three members for failover. Every
  transaction commits with `w: "majority"`, so an acknowledged one is on a majority of members.
  `storage.durabilityReport()` reads the set and its members.
- **SQLite:** meant for a single node; WAL mode gives sufficient filesystem durability.
- **Outbound side effects:** the strongest end-to-end defense is using a provider-side **idempotency
  key** on tool calls (see the pattern in `test/idempotency-key.test.ts`) — regardless of the storage
  layer, the external system rejects the duplicate.
- **When a process's session ends.** A process is alive to the others through its liveness session
  (the Postgres advisory lock, the MySQL named lock, the MongoDB connection). That session can end while
  the process lives: the database restarts or fails over, an operator terminates the backend
  (`pg_terminate_backend`), a pooler closes it, or the network is cut long enough for the server to give
  up on it (Postgres: its keepalive, ~25 s). The process takes its lock back under the same id, and the
  others read it as dead only once its lock has been gone for `reconnectGraceMs` (5 s) — so a session
  that is back within it keeps everything the process holds (measured on Postgres, a cut mid-body: 2
  effects in 5 of 5 rounds before, 1 after). A session gone for longer — a partition, a long failover —
  and the process is taken for dead: another process may run the call again. Half a grace after the
  process last proved its session — whether or not it heard of the loss: a session can end on the server
  with the client told nothing (a dropped NAT entry, a failover that moves an address) — the process's
  tool bodies get an aborted `abortSignal` (reason: `LivenessUnavailableError`); a body
  that honours it stops, one that ignores it finishes its own effect. Measured with real processes on
  Postgres: where the provider accepts the call's key, every effect applied once; where it does not, 2
  on a single partition, and at most the retry ceiling on partitions in a row (`maxRetries`, 3 by
  default). A process that is only frozen, its session alive, is never taken over. The caller of a body
  that finished after its call was taken over gets the call's record (or busy while the other attempt
  holds it), never its own diverging result; that result is kept as a late report.
- **Shutdown time.** Give the process manager more time than the drain's 25 s (pm2
  `kill_timeout: 30000`; Kubernetes `terminationGracePeriodSeconds: 30`).

## MySQL and MariaDB (`@gnldev/durable/mysql`)

One store for both servers, with the same ports, guarantees and derived
run table as `PostgresStorage`: the run journal, work, memory, vectors, cache and meta, `upgrade()`,
erasure, organizations, and a process liveness of its own. `mysql2` is an optional peer dependency. The store refuses, when it opens, a MySQL older than 8.0.16 or a MariaDB older than 10.6, and a server that logs with `binlog_format = STATEMENT` (`ROW` or `MIXED` work); the measurements below are on MySQL 8.4 and MariaDB 11.

```ts
import { MysqlStorage } from '@gnldev/durable/mysql';      // npm i mysql2

const storage = new MysqlStorage({ connectionString: 'mysql://app:secret@db:3306/agents' });
const gnl = createGnl({ storage, agents });
```

- **The database must exist** and be named in the URL; the store creates its tables (and its indexes,
  when absent) on first use. Several processes may boot it at once.
- **Every text column is binary** (VARBINARY / LONGBLOB): ids and names compare and sort byte for byte,
  `'k'` and `'k '` are two ids. The server's collation does not matter. An
  id or key longer than 191 characters (counted in code points, the same limit on every store) is refused, never cut.
- **Sessions run at READ COMMITTED** with strict SQL mode, set by the store on each connection it
  opens — also on a pool you pass in (`new MysqlStorage({ pool })`, a `mysql2/promise` pool).
- **Several statements in one text:** the store opens its own pool with `multipleStatements`, so a message waits
  for the server less often. Values are given to the driver separately and it escapes each one; the option does widen
  what a SQL injection could do on such a connection. `?multipleStatements=false` in the connection string turns it
  off; a pool you pass in is used this way only when you gave it the option.
- **One clock:** `now()` is the server's `NOW(6)`.
- **Process liveness** (`storage.processLiveness()`, or `mysqlLiveness({ connectionString })`): a
  named lock (`GET_LOCK`) held by one dedicated session. Lock names are server-wide, so each carries
  a hash of its database. A crashed process's lock is gone with its session; a frozen one keeps it.
  How long a host that is cut off (a partition, not a crash) keeps its runs is the server's TCP
  keepalive — see below.
- **No triggers.** Every write of this store places or unplaces a run's person/thread columns in its
  own transaction. Rows written behind the store's back (plain SQL) are outside its contract.

### Required: short TCP keepalives on the server

The server frees a process's lock — and lets another process take its runs over — when it ends that
process's session. For a crash that is at once (measured ~0.15 s). For a host that is **cut off** the
server only finds out when TCP keepalive gives up, and MySQL has no per-session setting for it: it is
the server host's operating system. Measured on MySQL 8.4 and MariaDB 11, a holder container
disconnected from the network mid-call, 3 rounds each:

| Server keepalive (time / interval / probes) | Lock freed after | Taken over after | Effects |
|---|---|---|---|
| 10 s / 5 s / 3 (the setting below) | ~25.6 s | ~26 s | 1 |
| Linux default, 7200 s / 75 s / 9 | not within 120 s (about 2 h 11 min by the setting) | not within 120 s | 0 |

Until then that host's runs are held: never run twice, but not taken over either. A process that is
only frozen (SIGSTOP for 80 s, 3x the detection time, 3 rounds) is never taken over: its kernel still
answers the probes. The client's own keepalive (`mysql2` `enableKeepAlive`, which the liveness session
sets) does not shorten the server's detection — measured: the default server still held the lock.

Set it on the server host:

```sh
sysctl -w net.ipv4.tcp_keepalive_time=10 net.ipv4.tcp_keepalive_intvl=5 net.ipv4.tcp_keepalive_probes=3
# persist: /etc/sysctl.d/90-gnl-keepalive.conf with the same three lines (key = value)
docker run --sysctl net.ipv4.tcp_keepalive_time=10 --sysctl net.ipv4.tcp_keepalive_intvl=5 --sysctl net.ipv4.tcp_keepalive_probes=3 mysql:8.4
```

On MariaDB the server's own variables do the same without touching the OS (measured: ~25.6 s):
`tcp_keepalive_time=10`, `tcp_keepalive_interval=5`, `tcp_keepalive_probes=3` in its config.

**What gnl can check:** the operating system's setting cannot be read by a client, so gnl does not
pretend to. `storage.durabilityReport()` returns `partitionDetection: { seconds, source }` — `seconds`
from MariaDB's variables when they are set, `null` otherwise, with a note stating the requirement — and
the boot warns only when it can read a detection longer than 60 s (MariaDB variables). On a managed
service (Amazon RDS / Aurora, Google Cloud SQL, Azure Database for MySQL) the host's keepalive is the
provider's: not measured here — check it with the provider (or with `scripts/mysql-partition-probe.mjs`, which measures it) before
relying on a takeover time.

## MongoDB (`@gnldev/durable/mongo`)

A replica set — one node is enough — with the same ports, guarantees and derived run documents as
`PostgresStorage`: the run journal, work, memory, vectors, cache and meta, `upgrade()`, erasure,
organizations, and a process liveness of its own. `mongodb` is an optional peer dependency. Measured on
MongoDB 8.0 and 8.3.

```ts
import { MongoStorage } from '@gnldev/durable/mongo';      // npm i mongodb

const storage = new MongoStorage({ connectionString: 'mongodb://app:secret@localhost:27017/agents?replicaSet=rs0' });
const gnl = createGnl({ storage, agents });
```

- **A replica set, or nothing.** A claimed batch, a record with its run document, a thread's append and
  an erasure that cuts into a run are each one multi-document transaction, and a standalone server
  refuses transactions while it takes single writes. The store and its liveness ask the server first and
  refuse a standalone (and a sharded cluster's router), before anything is written. For one local node:
  `mongod --replSet rs0`, then `rs.initiate()` once, and `?directConnection=true` in the URL.
- **The database must be named** in the URL (or `database`); the store creates its collections and
  indexes on first use. Several processes may boot it at once.
- **Transactions are snapshot reads; a conflict runs the write again.** Two writers of one document
  conflict and the later one runs again from a new snapshot, so a claim has one winner and a record and
  its run document move together. A thread's append writes the thread's lock document first, so an
  append and the thread's deletion conflict too (without it, each could keep what the other removed —
  measured). Keys are string `_id`s in byte order, no collation.
- **One clock:** `now()` is the server's (`hello.localTime`).
- **Open files: size the limit.** One database of this schema is 69 collections and 248 indexes (the schema file creates 179; each collection also has its `_id` index), about 317 files (the
  storage engine keeps one file per collection and per index). A server that holds several databases — one per
  environment, one per tenant — needs the open-file limit to cover all of them: a container with the default soft
  limit of 1,024 that held three of them refused connections ("Too many open files") while loading, because a
  dropped database's files are released late. Raise the limit (`ulimit -n`, `LimitNOFILE` in the unit file, or
  `--ulimit nofile=` on the container) to a multiple of the databases you keep, not to the count of one.
- **Vectors are scanned.** The community server has no vector index, so every query reads its scope's
  documents and ranks them in the process: fine for thousands of documents, not for millions. At scale,
  keep the documents in a vector database (`@gnldev/rag`'s pgvector store, or Qdrant) and the runs here.
- **Slower than Postgres**: about 3.5x on the same writes (each new record takes a position from a
  counter document first, and a commit waits for `w: "majority"`); run listings are as fast.
- **On Linux 6.19 to 7.0.13, MongoDB 8.x does not start** unless glibc keeps rseq: `mongod` exits with
  "MongoDB cannot start: Linux kernel versions 6.19 and newer has a known incompatibility" (MongoDB's
  SERVER-121912; fixed in the kernel from 7.0.14, no MongoDB release fixes it). Start it with
  `GLIBC_TUNABLES=glibc.pthread.rseq=1`: the allocator then keeps per-thread caches instead of per-CPU
  ones, and MongoDB starts. The official `mongo` image sets `rseq=0` for per-CPU caches, so set it on
  the container (`-e GLIBC_TUNABLES=glibc.pthread.rseq=1`, as the repository's `docker-compose.yml` and
  CI do). Measured on a 7.0.0 kernel: without it, or with `rseq=0`, mongo:8.0 and 8.3 refused; with it,
  both started and held under an insert/sort/delete load, and this package's MongoDB tests passed on 8.0
  (`serverStatus().tcmalloc.usingPerCPUCaches` is `false`).

### Required: the liveness must see the other processes' connections

A process's liveness is a connection named for it (`appName`). Another process judges it alive by
finding that connection in `$currentOp` — and a user that cannot see it reads a live holder as dead and
runs its call a second time. A user sees other users' connections only with the `inprog` action, the
**`clusterMonitor`** role:

```js
db.grantRolesToUser('app', [{ role: 'clusterMonitor', db: 'admin' }])
```

Without it, MongoDB 8.0 shows a user its own other connections (so every process may run as one user)
and 8.3 only the connection that asks (so none can). The store does not guess: before the liveness is
handed out it looks for its own connection from a second connection, and refuses when it cannot see it;
and it records each user that opens a liveness in `gnl_liveness_users`, refusing a user beside another
when either of the two sees only its own. `liveness.visibility` and `durabilityReport()` say which it
is (`'every user'` or `'this user'`).

### A transaction a killed process left open

A process killed between a transaction's writes and its commit leaves it open on the server, with no
connection under it, for `transactionLifetimeLimitSeconds` (60 s by default), and every write on those
documents conflicts with it. A write that keeps conflicting for a second ends such transactions: it
looks for idle sessions in a transaction whose connection is gone (`$currentOp`, the `inprog` action above)
and ends them (`killSessions`). That reaches this user's sessions; processes that run as different users
need `killAnySession` for each other's, and without it, or without `inprog`, the server's limit stands: a
write on those documents can fail with a write conflict after the store's 60 s budget.

The look is not limited to this store's database: another application that shares the MongoDB user can
have a transaction ended the same way once its connection is gone. Its commit is refused, nothing it
wrote in the transaction lands, and it must run the transaction again. Give each application its own user
to keep them apart.

### Required: short TCP keepalives on the server

The server drops a process's connection — and lets another process take its runs over — when that
process goes away. For a crash that is at once (measured ~0.15 s). For a host that is **cut off** the
server only finds out when TCP keepalive gives up, set by the server host's operating system. Measured on
MongoDB 8.0, a holder container disconnected from the network mid-call:

| Server host keepalive (time / interval / probes) | Connection gone after | Taken over after | Effects |
|---|---|---|---|
| 10 s / 5 s / 3 (the setting below), 3 rounds | 13.2–13.6 s | 13.3–14.4 s | 1 |
| Linux default, 7200 s / 75 s / 9, 1 round | 334 s (mongod lowers the idle time to 300 s on its connections) | 334 s | 1 |

Until then that host's runs are held: never run twice, but not taken over either. A process that is only
frozen (SIGSTOP for 80 s) is never taken over: its kernel still answers the probes. When the cut-off
process is connected again its old id stays dead and it comes back under a new one — it never resumes
under the id the others acted on.

```sh
sysctl -w net.ipv4.tcp_keepalive_time=10 net.ipv4.tcp_keepalive_intvl=5 net.ipv4.tcp_keepalive_probes=3
docker run --sysctl net.ipv4.tcp_keepalive_time=10 --sysctl net.ipv4.tcp_keepalive_intvl=5 --sysctl net.ipv4.tcp_keepalive_probes=3 mongo:8.0 --replSet rs0
```

**What gnl can check:** the setting cannot be read by a client, so `durabilityReport().partitionDetection`
is `{ seconds: null, source: 'operating system' }` with a note stating the requirement. On a managed
service (MongoDB Atlas and others) the host is the provider's: not measured here — check it with
`scripts/mongo-partition-probe.mjs`, which measures it, before relying on a takeover time.

## Testing your own store (`@gnldev/durable/testing`)

A store is refused where it enters unless it is built on the store's contract (`@gnldev/durable/contract`) and its
connection gives every guarantee the engine builds on: `atomicClaim`, `compareAndSet`, `atomicBatch`,
`exactCounters`, `storeClock`. That a method is there says nothing about whether it is atomic: a compare-and-set that
reads, waits and writes lets every racing worker win. `storageConformance` is how a store shows it keeps them
(ADR-0009): one call registers the scenarios with your test runner, and each scenario gets a fresh store from `make`.

```ts
import { describe, it } from 'vitest';
import { InMemoryStorage } from '@gnldev/durable';
import { storageConformance } from '@gnldev/durable/testing';

// Your storage goes here; InMemoryStorage stands in for it (one process reaches it: no liveness port).
storageConformance('my store', () => new InMemoryStorage(), { describe, it, ports: ['work', 'vectors', 'memory', 'upgrade'] });
```

- **The scenarios:** the guarantees (C1–C6: the store is the store layer's; of eight runs racing one cross-run call
  the effect runs once; of many takers racing one ready entry one holds it; a run's birth killed at any statement
  leaves nothing; counters exact under a race; the store's clock in epoch milliseconds that does not run back); the
  deletions (D1–D7: a thread with its runs and nothing else, the organization boundary, a run in flight, a thread's
  deletion killed at every statement and finished by the next attempt, a run purge, a person's erasure, a cross-run
  claim that outlives its run); then each port the store offers: the work store (W1–W16, WR1–WR3: the log, the
  acknowledgement, the ready set's rank and take, `appendMany`, the create's report, `listNamespaces`), the memory
  store (M1–M2), the process liveness (P1) and the upgrade (U1). The world a deletion scenario deletes from is written
  by real runs on the store, never by raw rows; a process dying mid-operation is the store layer's own fault injection
  in the store's connection. The vector store has its own kit, `vectorStoreConformance`.
- **Options:** `describe` and `it` come from your runner (vitest, jest, mocha or `node:test`). Assertions use
  `node:assert`, so no test framework is a dependency of this package. `timeout` (ms) is enforced by the kit itself,
  on every runner: a scenario still running then fails and its store is closed; it is also handed to `it` as a third
  argument (plus a second), for a runner that reads one.
- **`ports`** names the ports the store offers (default: `work`, `vectors`, `memory`, `liveness`,
  `upgrade`). A named port the store lacks fails; one left out is not checked and not claimed.
- **`reopen(s)`** opens a second handle on the same data, as another process would; with it the
  liveness is checked from that other side too, and racing creates are sent through both handles.
- **Not covered:** `AgentMemory` thread deletes, `eraseSubject` over a whole `Storage` and `adoptIntoOrg` stay in the
  packages that own them.

## License

Apache-2.0 — see [LICENSE](./LICENSE).
