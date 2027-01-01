# gnl — The Complete Guide: What It Is, How It Works, Why It's Different

> This document is written for someone who **has never heard of GNL**. Technical terms are
> explained in parentheses the first time they appear. Diagrams are in Mermaid format
> (GitHub/VS Code render them automatically).
>
> Looking for how to *use* the project (which piece for which need, the project layout, start and stop,
> common mistakes)? That is [Build an app with GNL](./BUILD-AN-APP.md). Every export with its signature
> and defaults is in the [API reference](./api/README.md). This guide explains how the engine works.

---

## 1. What is GNL? (in one paragraph)

GNL is a TypeScript framework (framework: a code library set that provides the skeleton of your
application) for building **AI agents** (agent: an LLM — a language model like ChatGPT — performing
multi-step work using tools). Its core difference from other agent frameworks is this: **in GNL,
every agent run is written to a "journal," so even if the power goes out, the server crashes, or
the process dies mid-execution, the agent picks up exactly where it left off — and irreversible
operations like charging a card or sending an email NEVER run twice.**

---

## 2. The problem it solves: "What happens if an agent dies halfway through?"

Picture an agent: it charges $20 from a customer's card, then sends an invoice email, then leaves
a note in the CRM (customer relationship system). Three steps, three **side effects** (side effect:
an operation that changes the outside world and cannot be undone).

Scenario: card charged ✅ → email sent ✅ → **server crashes** 💥 before the CRM note is written.

Now what?

- **If you restart from scratch:** the card is charged a SECOND time, the email goes out a SECOND
  time. Disaster.
- **If you don't run it at all:** the CRM note is missing. The job is half-done.

Most frameworks don't fully answer this question. GNL's answer:

```
Re-run the agent with the SAME runId.
→ Card charge: found in the journal → SKIPPED (not charged again, the recorded result is used)
→ Email:       found in the journal → SKIPPED
→ CRM note:    never started → runs now ✅
```

This is **deterministic replay**: the same run repeated reconstructs the same outcome from the
journal's records, without going back to the LLM or the tools. Steps that finished are skipped;
steps that never began run.

### The case that sentence quietly skipped

The crash above lands *between* steps, which is the easy half. The hard half is a crash **inside**
one — the CRM write goes out, and the process dies before its result reaches the journal. Resume
now faces a step it cannot classify: it may have happened, it may not.

GNL does not guess in either direction. For a tool that has side effects it **waits and asks**:
`runDurable` throws `OutcomeUnknownError` (wire code `outcome_unknown`, HTTP 409), and through
`createGnl` the run waits instead of failing.

```ts
import { OutcomeUnknownError } from '@gnldev/durable';

try {
  await runDurable({ runId: 'order-42', journal, model, tools, prompt });
} catch (e) {
  if (!(e instanceof OutcomeUnknownError)) throw e;
  // e.detail.key names the call in doubt. It is resolved one of three ways, in this order:
  //   1. tool.recover()  — re-check the provider; returns {done:true, output} or {done:false}
  //   2. tool.idempotent: true — safe to repeat, so the engine repeats it
  //   3. a person answers in `gnl pending`: "it happened" or "it did not happen, run it again".
  //      An approval does NOT answer this question.
}
```

(`SideEffectRetryBlockedError` is the same question asked of a run that had already *failed*: that run is
not re-opened, and nothing is executed.)

So the honest name for the guarantee is **at-most-once**: a side effect never runs twice, and where
the framework cannot tell, it stops rather than risk it. That is a deliberate trade — correctness
over seamlessness — and it is why the resume is not always invisible. **This is GNL's "moat"**
(a moat: a structural advantage that is hard to copy without making the same design bet).

Every tool is treated as side-effecting unless it says otherwise (`durable-tool.ts`:
`tool.sideEffect ?? tool.idempotent !== true`), so this is the default path, not an edge case.

---

## 3. Core concept glossary

| Term | Explanation |
|---|---|
| **LLM** | Large language model — a text-generating AI like GPT, Claude, or Gemini. |
| **Agent** | LLM + tools + loop: the model says "call this tool," the result goes back to the model, the model continues — until the answer is done. |
| **Tool** | A function the agent can call: a weather API, a database query, a card charge... |
| **Run** | A single agent processing one task from start to finish. Every run has a unique `runId`. |
| **Journal** | The heart of GNL: EVERY LLM response and EVERY tool result in a run is written to the database as a key-value pair. It is append-only — only additions, never modifications. |
| **Replay** | When called again with the same `runId`, GNL reads the journal: recorded steps are returned from the record without re-executing, and only missing steps actually run. |
| **Resume** | Restarting a run with the same `runId` after a crash/interruption — thanks to replay, it continues right where it left off. |
| **CAS** | Compare-And-Set: performing "write this key only if it's EMPTY, don't touch it if it's already set" as a SINGLE atomic step in the database engine. Even if two servers try to write at the same time, only ONE wins. The technical foundation of the at-most-once guarantee. |
| **Idempotent** | An operation that produces the same result whether called once or ten times (e.g., "don't create a new record if one already exists with this id"). |
| **HITL** | Human-in-the-loop: the agent pauses before a risky operation and waits for human approval. |
| **RAG** | Retrieval-Augmented Generation: a technique that first retrieves documents relevant to a question from an archive, then feeds them to the LLM as context. |
| **Embedding** | A numeric vector representing the meaning of a piece of text; the "semantic closeness" of two texts is measured using these numbers. |
| **Workflow** | Unlike an agent's free-form loop, a process whose steps YOU define, sequential or branching (step 1 → step 2a or 2b depending on a condition → ...). |
| **workKey** | The name YOU give to a job — the engine derives the run's id from it. It is not a conversation id (that is `threadId`). See §7.2b. |
| **Multi-tenant** | Isolating the data/budget of multiple customers from each other within a single deployment. |

---

## 4. How does a run work, step by step?

```mermaid
sequenceDiagram
    participant K as Your Code
    participant G as GNL (runDurable)
    participant J as Journal (database)
    participant M as LLM (model)
    participant T as Tool

    K->>G: runDurable({ runId: "order-42", prompt: "charge $20" })
    G->>J: write input record (order-42:input)
    G->>J: does step 1's record exist? (order-42:model:0)
    J-->>G: NO
    G->>M: ask the LLM
    M-->>G: "call the chargeCard tool"
    G->>J: write LLM response (model:0)
    G->>J: CAS: LOCK the tool record (tool:call-1 = 'running')
    G->>T: chargeCard(20) — REAL side effect, guarded by that lock
    T-->>G: { charged: 20 }
    G->>J: write result (tool:call-1 = 'succeeded')
    Note over G: 💥 EVEN IF IT CRASHES RIGHT HERE...
    K->>G: call again with the same runId
    G->>J: does model:0 exist? YES → DON'T go to the LLM, read from the record
    G->>J: does tool:call-1 exist? YES → DON'T charge the card AGAIN, read from the record
    G->>M: ask the LLM only for the MISSING step
    M-->>G: "Done" (final text)
    G-->>K: result + cost + trace record
```

Critical details:

1. **The lock is written BEFORE the tool call** (a `'running'` marker via CAS): even if two servers
   process the same run at the same time, only one can execute the tool — the card is never charged
   twice. This is proven with live tests (see the "Proof" section below).
2. **LLM responses are also written to the journal**: on resume, the LLM is never called again →
   this preserves both the same decision (determinism) and the token cost (LLM usage fee), which
   isn't paid again.
3. **Approval (HITL)**: if a tool is marked with a `guard` (guard: a rule that specifies which tool
   requires approval), the run is SUSPENDED there; once human approval arrives, it continues with
   the same `runId`.

---

## 5. Database structure — what does the "journal" look like inside?

### 5.1 The records of a run

These are the names of the records the engine writes for a run. The bundled stores (SQLite, libSQL,
Postgres, MySQL, MariaDB, MongoDB) keep them in typed tables (§5.3), not in a key-value table, and
nothing can read or write a record by its key any more: a run's records are read and written through the
store's own operations. The names still show up in the logical journal the engine replays from
(`InMemoryJournal`, the tool map of `withIdempotency`) and in the diagrams below.

| Key | Content |
|---|---|
| `<runId>:input` | The run's input (question/messages/system instructions) — so resume is self-sufficient. |
| `<runId>:model:<N>` | The Nth LLM response (text + tool-call requests + token counts). |
| `<runId>:tool:<callId>` | The state of a tool call: `running` → `succeeded/failed/denied/skipped/suspended` + output (`skipped`: a duplicate call the policy skipped, recorded apart from a person's `denied`). |
| `<runId>:cfg:model` | The WINNING model in the model fallback chain (fallback: switching to a backup if the primary model fails) — the run "sticks" to the same model throughout. |
| `<runId>:proc:<name>` | The frozen result of non-deterministic intermediate decisions (LLM-based moderation, scoring...). |
| `<runId>:wf:<stepId>` | Workflow step outputs. |
| `<runId>:net:route:<i>` / `net:step:<i>` | In a dynamic agent network (below), router decisions + step results. |
| `<runId>:ev:<seq>` | The run's event log (what a reader follows: text, tool calls, results, its ending), written about once a second while the run streams. |
| `__exec__:<scope>/<runId>#` | The run's execution record: which live process executes it now. Another process takes the run over only when that process is gone. Deleted with the run. |
| `<runId>:lock` | The run lock of the raw engine (`runDurable` / `streamDurable` with `lock`). A registry run (`gnl.run`, `gnl.stream`, every door) writes none: its execution record is what keeps it to one execution. |
| `agent:<callId>` / `net:<runId>:<i>` | Sub-agents' OWN journals (each sub-agent is a full-fledged run). |

### 5.2 Storage architecture: 6 "ports," 6 adapters

GNL never connects to a database directly; it talks through an abstract interface (interface: a
"these functions will exist" contract) called **Storage**. This interface is split into 6 ports:

```mermaid
graph TB
    subgraph Storage ["Storage (one contract)"]
        R["runs — RunJournal<br/>(the journal; the replay engine<br/>talks ONLY to this)"]
        M["memory — MemoryStore<br/>(conversation history, threads,<br/>recall)"]
        V["vectors — VectorStore<br/>(RAG document archive,<br/>embedding search)"]
        W["work — WorkStore<br/>(queue + event log)"]
        C["cache — CacheStore<br/>(TTL-based cache)"]
        Me["meta — MetaStore<br/>(schema version, etc.)"]
    end
    subgraph Adapters
        A1["InMemory<br/>(test/dev)"]
        A2["SQLite<br/>(single machine,<br/>zero setup)"]
        A3["Postgres<br/>(multi-server<br/>production)"]
        A4["MySQL / MariaDB"]
        A5["MongoDB"]
        A6["libSQL<br/>(SQLite file,<br/>libSQL driver)"]
    end
    Storage --- Adapters
```

No adapter is REQUIRED to support every port — the **capability matrix** honestly states what it
can offer. The six ports of one store live in one database; a second database is a second, complete
store, and nothing crosses between them (the old `composite()` that mixed engines per port is gone).

| Adapter | runs (journal) | memory | vectors | work | cache | When? |
|---|---|---|---|---|---|---|
| InMemory | ✅ | ✅ | ✅ | ✅ | ✅ | Testing, prototyping. |
| SQLite | ✅ | ✅ | ✅ (scan) | ✅ | ✅ | Single machine, zero setup (built into Node). |
| Postgres | ✅ | ✅ | ✅ (scan) | ✅ | ✅ | Multi-server production. **Recommended journal.** |
| MySQL / MariaDB | ✅ | ✅ | ✅ (scan) | ✅ | ✅ | Multi-server production on MySQL 8.4 or MariaDB 11 (`@gnldev/durable/mysql`). |
| MongoDB | ✅ | ✅ | ✅ (scan) | ✅ | ✅ | Multi-server production on a MongoDB replica set (`@gnldev/durable/mongo`). |
| libSQL | ✅ | ✅ | ✅ (scan) | ✅ | ✅ | The SQLite store over a libSQL file (`@gnldev/durable/libsql`). |

The cells are the adapters' own `capabilities` matrices, verbatim (`postgres-storage.ts`,
`sqlite-storage.ts`, `mysql-storage.ts`, `mongo-storage.ts`, `in-memory-storage.ts`; libSQL inherits SQLite's).

> **`scan`, not pgvector.** The `vectors` port on the SQLite *and* Postgres adapters stores the
> embedding as a TEXT column and ranks by cosine similarity **in JavaScript, over every eligible
> row** — there is no `CREATE EXTENSION vector` anywhere in `@gnldev/durable`, and no ANN index.
> That is fine for a modest corpus and honest about what it is. **pgvector lives in a different
> package**: `PostgresVectorStore` in `@gnldev/rag`
> (`packages/rag/src/postgres-vector-store.ts`) creates the extension, declares an
> `embedding vector(dim)` column and ranks with the `<=>` operator inside the engine. Use it —
> not the storage adapter's `vectors` port — when the archive is large.

### 5.3 Concrete table structures — which table is used for what, and when?

The SQLite, libSQL, Postgres, MySQL and MariaDB stores create **69 tables** in the database you give them
(MongoDB: 69 collections with the same names), every one named `gnl_<name>` and every one starting with
`org_id` — the organization boundary is a column, not a key prefix. A fresh database is created at
the current store format (format 2). A database an earlier format wrote is refused at open until
`gnl upgrade` has run ([Upgrading a store](../packages/durable/README.md#upgrading-a-store-gnl-upgrade)).
The store creates and changes these tables itself; your code goes through the store's operations, and
the tables are there for you to read (a report, a backup check), not to write.

| Area | Tables | What they hold |
|---|---|---|
| A run | `gnl_runs`, `gnl_run_details`, `gnl_run_holds`, `gnl_run_events`, `gnl_run_waits`, `gnl_run_tombstones` | `gnl_runs` is the one summary row per run that every listing, count and filter reads: kind, status, outcome (`running`, `completed`, `failed` or `canceled`, empty while none is recorded), owner, thread, parent run, a cancel and its reason. `gnl_run_details` holds the run's input, its work key and its limits; `gnl_run_holds` who holds the run now; `gnl_run_events` the event log a reader follows; `gnl_run_waits` what a run sleeps or waits for; `gnl_run_tombstones` the ids of swept runs, so that a late repeat is refused (`run_swept`). |
| Steps and tool calls | `gnl_steps`, `gnl_tool_calls`, `gnl_call_claims`, `gnl_semantic_pairs`, `gnl_step_late_reports`, `gnl_tool_call_late_reports`, `gnl_request_totals` | `gnl_steps` has one row per model response, workflow step, network step or processor result, with its claim (who runs it, until when). `gnl_tool_calls` has one row per tool call: its state, the hash of its arguments, its idempotency key, who holds its claim and which attempt it is. `gnl_call_claims` holds the duplicate and idempotency claims, which is how a repeat is recognised. The `late_reports` tables keep an answer that arrives after its call was already settled. |
| Questions to a person | `gnl_questions`, `gnl_call_denials`, `gnl_question_twins` | Approvals and "did it happen?" questions, and the answers and refusals given to them. |
| Conversations | `gnl_threads`, `gnl_messages`, `gnl_message_batches`, `gnl_observations`, `gnl_working_memory`, `gnl_vectors` | Thread headers and owners; one row per message, its position (`seq`) assigned by the store as it writes, so two runs appending to one thread both land; the claim that makes a batch of messages land at most once (`appendMessagesOnce`, written in the transaction that writes the messages); distilled observations; the agent's working memory; the document archive for RAG (ranked by a scan, see §5.2). |
| Queue, schedule, batches, events | `gnl_jobs`, `gnl_job_lanes`, `gnl_job_type_slots`, `gnl_queue_workers`, `gnl_triggers`, `gnl_trigger_fires`, `gnl_batches`, `gnl_batch_items`, `gnl_events`, `gnl_event_topics`, `gnl_event_consumers`, `gnl_event_deliveries`, `gnl_work_records`, `gnl_work_ready_set`, `gnl_work_acks` | Queued jobs and their workers; scheduler triggers and each fire; batches and their items; events per topic with each consumer's position and deliveries. |
| Usage | `gnl_org_usage`, `gnl_daily_stats`, `gnl_daily_scores`, `gnl_org_run_counts`, `gnl_counters` | Totals and daily figures that Studio and the budgets read. They are derived data. |
| People and organizations | `gnl_organizations`, `gnl_org_settings`, `gnl_subjects`, `gnl_erasures`, `gnl_person_records`, `gnl_audit_log` | Organizations and their budget limits, end users, the receipts of erasing one, and the audit trail. |
| Store bookkeeping | `gnl_store_facts`, `gnl_schema_migrations`, `gnl_ext_records`, `gnl_cache` | The store's format mark, the state of every upgrade step, records of extensions, and the TTL cache that runs share. |
| The paid tier | `gnl_staff_*`, `gnl_licence` | Staff accounts of `@gnldev/auth-ee`. |

The tables not named here are support tables of the ones above. Each store's own schema file lists every
table and column (`packages/durable/src/store/ddl/`), and `gnl upgrade --list` shows which upgrade steps
are pending.

> The critical guarantee lives in `gnl_tool_calls` and `gnl_call_claims` — and, for message appends, in
> `gnl_message_batches`. The listing and usage tables are derived and can be recomputed.

---

## 6. Package map — 31 packages, 6 groups

```mermaid
graph LR
    subgraph Core
        durable["@gnldev/durable<br/>journal + replay engine<br/>(the heart of EVERYTHING)"]
    end
    subgraph Capabilities
        memory["@gnldev/memory<br/>rich memory"]
        rag["@gnldev/rag<br/>RAG + GraphRAG + chunking"]
        workflow["@gnldev/workflow<br/>workflows + retry"]
        processors["@gnldev/processors<br/>PII masking, moderation,<br/>toolSearch..."]
        evals["@gnldev/evals<br/>quality measurement (scorers,<br/>experiment comparison)"]
    end
    subgraph Distributed
        queue["@gnldev/queue<br/>background job queue"]
        events["@gnldev/events<br/>event publishing (pubsub)"]
        scheduler["@gnldev/scheduler<br/>scheduled triggers"]
        cache["@gnldev/cache<br/>cross-run cache"]
    end
    subgraph Presentation
        server["@gnldev/server<br/>automatic REST API"]
        client["@gnldev/client<br/>type-safe client + React"]
        studio["@gnldev/studio + studio-ui<br/>web control panel"]
        agui["@gnldev/agui<br/>CopilotKit bridge"]
    end
    subgraph Integration
        mcp["@gnldev/mcp<br/>MCP tool protocol"]
        a2a["@gnldev/a2a<br/>remote agent calls"]
        otel["@gnldev/otel<br/>tracing (Langfuse, etc.)"]
        schema["@gnldev/tool-schema<br/>provider schema compatibility"]
    end
    subgraph Operations
        auth["@gnldev/auth<br/>four credential classes,<br/>org isolation, resourceId"]
        cli["@gnldev/cli + create-gnl<br/>CLI + scaffolding"]
    end
    Capabilities --> durable
    Distributed --> durable
    Presentation --> durable
```

The map shows the 22 packages that fall into these six groups. Nine more live in `packages/` without
one. `@gnldev/upgrade-tests` is `private` (it opens databases that earlier releases wrote and checks the
upgrade; not shipped). Eight publish: `@gnldev/chat-adapter` (the `useChat` stream and history), `@gnldev/docs-mcp`
(the docs as an MCP server for coding assistants), `@gnldev/channels` (agents on Slack and Telegram),
`@gnldev/experiment`, `@gnldev/lab` and `@gnldev/optimizer` (replaying recorded runs to see what a
change would do, and what the money goes to), `@gnldev/options` (one rule for every options object: a name
it does not take is refused) and `@gnldev/semantic-qualify` — the bench a judge closure has to pass before
`@gnldev/durable` will run it (on identical fixtures with the identical prompt, one model scored 43%
paraphrase recall and another 100%, so the runtime refuses an uncertified judge at config time). That is
31 manifests in `packages/`, 30 of which publish to npm.

Key point: **every package is built on top of `@gnldev/durable`** — a RAG query, a queue job, a
remote agent call are all automatically written to the journal and INHERIT the same
[at-most-once](../packages/durable/README.md#what-never-charged-twice-actually-means) guarantee. In competing frameworks these features exist individually, but there's no shared
durability foundation.

---

## 7. Full usage walkthrough — from zero to production

### 7.1 Your first agent (5 minutes)

```ts
import { createGnl, InMemoryJournal } from '@gnldev/durable';
import { openai } from '@ai-sdk/openai';

const gnl = createGnl({
  journal: new InMemoryJournal(),           // in prod: new SqliteStorage('app.db').runs
  agents: {
    assistant: {
      model: ['openai/gpt-4o', 'anthropic/claude-sonnet-4'], // FALLBACK CHAIN: if the first fails, use the second
      system: 'Answer briefly and clearly.', // system instructions (the agent's personality/rules)
    },
  },
});

const r = await gnl.run('assistant', { runId: 'question-1', prompt: 'Hello!' });
console.log(r.text);
```

Passing an array to `model` activates **deterministic fallback**: the first model that succeeds
gets "frozen" into the journal, and the rest of the run and all resumes use the SAME model (in
many other frameworks, the fallback decision isn't persistent — a resume can produce a different
answer with a different model).

### 7.2 Tools + human approval (HITL)

```ts
const gnl = createGnl({
  journal,
  agents: {
    cashier: {
      model: 'openai/gpt-4o',
      tools: {
        chargeCard: tool({
          description: 'charge the card',
          inputSchema: z.object({ amount: z.number() }),
          execute: async ({ amount }) => ({ charged: amount }),
        }),
      },
      // `guard` is a FUNCTION, not a config object: it sees every tool call and returns a decision
      // (allow, deny, confirm or approve). `confirm` asks the person who asked for the work.
      guard: ({ toolName }) =>
        toolName === 'chargeCard' ? { action: 'confirm' } : { action: 'allow' },
    },
  },
});

const r1 = await gnl.run('cashier', {
  workKey: 'payment-7',                          // YOUR NAME for this job, not for the conversation
  resourceId: 'u-142',                           // whose payment it is — the address the name is unique within
  prompt: 'charge $20',
});
// r1.interrupts → [{ toolCallId: '…', toolName: 'chargeCard', args: {...} }]  → SUSPENDED

// ... the person said yes, in your own UI ...
const r2 = await gnl.run('cashier', {
  workKey: 'payment-7',                          // SAME workKey = the SAME WORK — the answer
  resourceId: 'u-142',                           // addresses that job, it does not add a turn
  approvals: { [r1.interrupts[0].toolCallId]: true },
});
// The LLM was not called again, and the card was charged EXACTLY once.
```

`confirm` is answered by the person who asked for the work, so the call above is that person's own. A
permission question (`{ action: 'approve' }`, the older `'require-approval'`) is answered by someone
else: staff in Studio, or your own code with `caller: STAFF` and the run's id (`r1.runId`). The requester's
own yes on an approve question is refused (`approval_not_permitted`, HTTP 403).

The repeated key here means *"this is the same payment"* — never *"continue the conversation"*. A
conversation is `threadId`, a separate field ([§7.3](#73-memory-conversation-history)); reuse a
`workKey` to **retry or resume** a job, never to add a turn to a chat. The engine derives the run's
id from the key, so `payment-7` never reaches the journal as a key on its own — see
[Work identity](../packages/durable/README.md#work-identity-workkey).

### 7.2b Work identity (`workKey`)

**A `workKey` is your name for a unit of work — not for a conversation.** While the run it opened
still exists, another call arriving with the same `workKey` in the same `workScope` is routed to that
run instead of starting a second one.

**Coming from `thread_id`?** There the same key means *continue this conversation*. Here the same key
means *this is the same job*: reuse a `workKey` to **retry** work, never to add a turn. A conversation
is `threadId` — a different field, and you can send both at once.

A `workKey` is a business name (the invoice being issued, the document being published, the firmware
rollout for device 7742, tonight's reconciliation batch), not a random retry token. Keep sensitive data
out of it — it is echoed in error bodies and shown on Studio screens.

```ts
const gnl = createGnl({
  journal,
  agents: {
    billing: { model, workScope: 'resource' },  // default: the job belongs to a PERSON
    reconcile: { model, workScope: 'org' },     // the whole installation: a nightly batch
  },
});

await gnl.run('billing', {
  workKey: 'invoice-2026-04-7742',   // the name of the job
  resourceId: 'u-142',               // the address it is unique within ('resource' scope)
  prompt: 'Issue the April invoice',
});
```

A call carries **either** a `workKey` **or** a `runId`, never both: two identities for one call is a
question the engine could only answer by guessing. The raw engine surface (`runDurable`, `resumeRun`,
`forkRun`, `streamDurable`) always takes a raw id — resume and fork cannot reverse a hash.

**What happens on the second call.** Two axes. Each has one behaviour in v1 (so there is no field to
set), but the names are fixed from today:

| Axis | v1 value | The second call gets |
| --- | --- | --- |
| `onConflict` | `'attach'` | The work is **running right now** → the second call follows the same execution and gets its answer. |
| `onReuse` | `'replay'` | The work already **finished** → the recorded answer comes back, nothing re-runs. |

**One execution per run is held by a live process, not by a clock.** A registry run (`gnl.run`,
`gnl.stream`, every door) executes apart from the call that started it, on the process's executor. Its
execution record names the process executing it, and that process holds a liveness (a Postgres session
lock, a Sqlite file lock) while it lives. A second call for a run in flight attaches to it: one
execution, one effect, both callers get the answer. Another process takes a run over only when the one
executing it is gone: a frozen process keeps its run, a dead one releases it at once. There is no TTL to
outlive; a run is as long as its work. Workflow runs and the raw engine (`runDurable` / `streamDurable`
with `lock: { ttlMs }`) still use a per-run lock and answer a concurrent duplicate `409 run_busy` +
`Retry-After`.

And a rule, not a footnote: **a run that ended in failure has no answer to replay, so the same
`workKey` is free to run again.** Retrying failed work is the normal case, not an escape hatch.

**How long a `workKey` stays unique: as long as the run record lives, not a minute longer.** Recognition
is a property of the stored run, not of the text. The moment a sweep deletes the run, the key is a
stranger again. So the number to set is not "how long do I want history" but a comparison: **your
retention window should not be shorter than the longest retry your clients can produce.** If you cannot
promise that, nothing needs opening: every swept run leaves a tombstone, and a late retry is refused with
`409 run_swept` instead of quietly starting the job over (tombstones are kept until you give
`sweepRuns({ tombstoneTtlMs })`). A tombstone is a refusal, not an answer, and it holds only a **hash** of
the key.

One last honest sentence: **the `runId` is a stable pseudonym of your `workKey`, not an anonymisation of
it.** A low-entropy key (`invoice-1`) is recoverable by dictionary, and under GDPR the id keeps whatever
personal-data status the key had.

### 7.3 Memory (conversation history)

```ts
import { AgentMemory } from '@gnldev/memory';
import type { Storage } from '@gnldev/durable';
// `memoryFactory` receives whatever the registry was given, which may be a bare journal.
// AgentMemory needs the full Storage (messages + vectors), so this form assumes the `storage`
// above rather than a journal-only setup.
const gnl = createGnl({ storage, memoryFactory: (s) => new AgentMemory({ storage: s as Storage, embed }) });
await gnl.run('assistant', { runId: 'r1', threadId: 'customer-5', prompt: 'My name is Ali' });
await gnl.run('assistant', { runId: 'r2', threadId: 'customer-5', prompt: 'What was my name?' }); // "Ali"
```
Runs sharing the same `threadId` (conversation thread identifier) share history; **semantic
recall** (finding past messages relevant to the current question via embeddings) and **working
memory** (the running summary the agent keeps for itself) are both supported.

**Write-ahead persistence.** The user's message is written to the thread *before* the first model
call; the assistant's answer is appended at completion. A run that fails before its first token
(provider outage, quota) therefore never loses the question — the thread shows what was asked, and
a retry (same `runId` or a fresh one re-sending the same text) is deduplicated instead of doubling
the message. A turn suspended for approval likewise shows its question while it waits.

**Client contract (delta-only).** With memory active, the server owns the history: send only the
*new* message(s) per turn — not the whole transcript. Clients that POST their full history anyway
(the `useChat` wire format does this) are handled: once a thread has stored history, assistant/tool
messages inside the request can only be echoes of earlier server turns and are trimmed before
persisting and prompting. Seeding a *new* thread with a prepared transcript (few-shot history on the
first turn) still persists wholesale.

**Memory provenance (why did the model know that?).** Every memory-enabled turn freezes a `:memctx`
record next to its input: which messages semantic recall injected (with their similarity scores),
the recent-window messages themselves, working-memory/observation injections, and how many
client-echoed messages were trimmed. The frozen input says *what* the model saw; this record says
*where each part came from* — read it via Studio's API, `GET /runs/:id/memory-context`, or in Studio's Inspector:
Threads → a conversation → a turn's **memory** row. Unanswered questions (a run that died before its
first token) appear in the same ledger as ghost rows.

The record also carries two fields that only appear when something went wrong, both of them about
**input processors**. `incomingUnrecoverable` is set when the processor chain left no recoverable copy
of the turn, so the thread was stored with an answer and no question; its value says which way that
happened — `messages-dropped` (the chain returned no `messages` array at all), `boundary-lost`
(nothing recognizable survived, so where history ends and the new turn begins is unknown), or
`turn-dropped` (the split is known and the chain removed the turn from it). The pre-processor messages
are deliberately *not* used as a fallback — they are the unmasked ones — so `incomingCount` becomes
`0` and the run also warns on `console.warn`; keep the new turn in `messages` as an array to fix it.
`incomingDedupedByShape` is set when this turn was dropped as a duplicate of the stored one on the
**post-processor** shapes: once memory holds the masked question, the comparison can only run on
masked text, so two genuinely different raw questions that redact to the same string are
indistinguishable and the second is treated as a retry. What that costs is the turn *count*, not
content — the model saw one identical string either way.

**A row the chain appends behind your turn is shown to the model and never stored** (`chainAppended`).
An input processor that adds its own message after the caller's — a compliance reminder, a
`[trimmed]` marker, an injected policy line — used to have that row counted as part of the user's
turn and written into the thread. Because it is *stored*, it came back as history and the chain
appended a fresh one on top of it: measured over 10 turns, 30 messages in memory of which 10 were the
processor's note (33% of the rows), and the model saw the reminder once on turn 1 and **ten times** on
turn 10. The turn now ends where the caller stopped writing, so the note reaches the model exactly
once per turn and the thread holds the conversation only. `:memctx.incomingCount` still counts the
frozen input's whole trailing block (that is what regression replay slices with) and `chainAppended`
says how many of those were the chain's — "what memory holds" is `incomingCount - chainAppended`. The
field is absent when the chain appended nothing, which is every run without input processors.

**Counterfactual replay (prove it, don't infer it).** "The model must have read it from the recall
snippet" is an inference — the Studio Lab's capsule turns it into an experiment: with *memory* off it
leaves out exactly what the run's own memory layout proves memory put in — the observations, recall
and recent rows, and the working memory inside the system prompt — and plays the same turn again,
answering every tool call from the recording, then shows how often the calls came out the same (and,
given what a right answer does, how often it did that). A row an input processor added stays. It
refuses to run on a turn without a layout, with the reason, rather than guessing what to strip from
the counts. In code:
`runCapsule({ memory: false })` from `@gnldev/lab`, or `replayRun({ stripMemoryContext: true })` from
`@gnldev/durable` for a new, real run.

### 7.4 RAG — answering from a document archive

```ts
import { ingestDocuments, PostgresVectorStore, createRagTool, GraphRag } from '@gnldev/rag';

// 1) A persistent vector store (pgvector: Postgres's embedding search extension):
const store = new PostgresVectorStore({ connectionString: PG_URL });
// 2) Split the document into chunks (small, searchable pieces), embed them and write them. Run it
//    again after an edit: the document's old chunks go first, so a shorter version leaves none behind.
// `shared: true` — every end user may read it; a user's own document gets `owner: '<user id>'` instead.
await ingestDocuments(store, embed, [{ id: 'handbook', text: longText, shared: true }], { strategy: 'markdown' });
// 3) Give it to the agent as a tool:
tools: { knowledgeBase: createRagTool({ store, embed, topK: 4 }) }
```
Fine detail: since the RAG query is also written to the journal, **the search isn't repeated on
resume** — even if new documents are added to the archive in the meantime, the run continues with
the same evidence (deterministic RAG — rare, because it requires the retrieval itself to be journaled). `GraphRag` builds a
similarity graph between chunks and also finds **indirectly related** chunks.

### 7.5 Multi-agent — static and dynamic

```ts
const cfg = {
  // STATIC: the parent agent sees sub-agents as tools (agent-as-tool).
  agents: {
    manager: { model, agents: ['researcher', 'writer'] },   // agent_researcher, agent_writer tools
    researcher: { model, description: 'does web research' },
    writer: { model, description: 'writes text' },
  },
  // DYNAMIC NETWORK: a router LLM decides FOR ITSELF which agent runs each turn.
  networks: {
    support: { router: 'openai/gpt-4o-mini', agents: ['researcher', 'writer'], maxIterations: 6 },
  },
};
const result = await gnl.runNetwork('support', { runId: 'ticket-9', task: 'Research and summarize topic X' });
```
GNL's difference: routing decisions are also **frozen into the journal via CAS** → on resume, the
router isn't called again, and the network follows the same path. If a sub-agent suspends for
approval, the interruption propagates upward. Studio's `GET /runs/:id/network` shows a visual of
the tree.

### 7.6 Workflow — controlled processes + retry

```ts
import { workflow, step, retry } from '@gnldev/workflow';

const wf = workflow<Order>()
  .then(retry(step('stockCheck', check), { attempts: 3, backoffMs: 500, fallback: step('manual', enqueue) }))
  .branch((s) => s.amount > 1000, step('managerApproval', approve), step('autoApproval', pass))
  .foreach((s) => s.items, (item) => prepare(item));

await wf.run(order, { runId: 'wf-42', journal });
```
Every step is written to the journal → if the process crashes midway, completed steps are
skipped. Even `retry`'s attempt counter lives in the journal: a crash doesn't give the "3 attempts
allowed" back. Starting a run that has *failed* again does: `attempts` count per start of the run.

A step that changes something outside (charges, sends, writes to another system) must say so:
`step('charge', fn, { sideEffect: true, recover })`. An unmarked step may run twice after a crash
inside it, because the journal only knows a step is finished once its result is written.

Two endings to know. A run that was canceled (`cancelWorkflowRun`) runs no further step, and `wf.run()`
throws `RunCanceledError`; it is never recorded `completed`. A `loop`, `dowhile` or `dountil` that uses
up its `maxIters` rounds (100 by default) without its condition ending it throws `LoopExhaustedError`
instead of returning its last value: raise `maxIters` and run the same `runId` again, and the rounds
already done are not repeated.

### 7.7 Quality measurement (evals)

```ts
import { faithfulness, toxicity, createDatasetsManager } from '@gnldev/evals';

// Automatic end-of-run scoring: agents.assistant.scorers = [toxicity({ model: judge })]
// Experiment comparison:
const m = createDatasetsManager(journal);
await m.runExperiment({ dataset, run: withOldModel, scorers, experimentId: 'v1' });
await m.runExperiment({ datasetId: dataset.id, run: withNewModel, scorers, experimentId: 'v2' });
const diff = await m.compare(dataset.id, 'v1', 'v2');  // which questions regressed, which improved
```
If the suite crashes midway, completed test cases are skipped (**resumable evals** — uncommon,
because it needs the eval run to be journaled like any other); LLM-judge scores are also written to
the journal, so repeated runs return the same score (and no money is burned again).

### 7.8 Server, client, Studio

```ts
// Server: turns the CONFIG (not the registry instance) into an automatic REST API + OpenAPI schema.
import { createRestApi } from '@gnldev/server';
import { serve } from '@hono/node-server';
const api = createRestApi(config, { auth });    // `config` is the object you passed to createGnl; `auth` is required
serve({ fetch: api.fetch, port: 3000 });        // POST /agents/assistant/run, /stream, /resume, GET /runs, /openapi.json...
// `auth` (for example roleAuth from @gnldev/auth) is not optional: without it, and without the explicit
// `allowOpenAccess: true`, createRestApi refuses to be built, in every environment.

// Client (browser/React):
import { GnlClient } from '@gnldev/client';
const client = new GnlClient({ baseUrl: 'http://localhost:3000' });
await client.run('assistant', { runId: 'order-42', prompt: '...' });
// runId is optional — omit it and the client generates one, which means a retry is a NEW run and
// gets no dedup protection. Pass your own whenever the call has a side effect.

// Studio: web control panel — npx @gnldev/studio --db runs.db
// (or --config gnl.config.ts, which also serves the Playground; it needs one or the other)
// 22 views (one nav row per route — see studio-ui's NAV list in src/App.tsx): run timeline,
// TIME-TRAVEL (jump back to a past step and FORK from there), approval queue, cost, traces,
// organization/budget management, network tree, dead-letter, playground...
```

Install `@hono/node-server@1`, not the unpinned latest: the CLI, server and Studio are built and tested against the 1.x line, and 2.x makes `npm i -D @gnldev/cli` fail with ERESOLVE.

### 7.9 Deployment and observability

**No deployment step is required**, and that is the design: `createRestApi()` returns a web-standard
`fetch` handler, so what runs it is whatever your platform already expects. No adapter in between,
nothing to keep in step with a provider's API.


```ts
import { createRestApi } from '@gnldev/server';
const api = createRestApi(config, { auth });

// Node — bring any server that speaks fetch handlers
import { serve } from '@hono/node-server';
serve({ fetch: api.fetch, port: Number(process.env.PORT ?? 3000) });

// Cloudflare Workers, Deno Deploy, Bun — the handler *is* the module's default export
export default { fetch: api.fetch };
```

```ts
import { exportRunToOtlp, otlpPresets } from '@gnldev/otel';
await exportRunToOtlp(journal, 'order-42', otlpPresets.langfuse({ publicKey, secretKey }));
// the run's full trace to Langfuse (an LLM tracing service) in a single line
```

### 7.9b Capacity: what one Postgres holds, and what adding machines does

Measured, not estimated. A 16-core box at a fixed 2.4 GHz, Postgres in Docker, an agent turn of 3
model steps and 2 tool calls, half the traffic over SSE, 256 concurrent conversations, with a fixed
3 ms delay injected on every query to stand in for a remote database (Neon/RDS in the same region):

| deployment | req/s | p50 | p99 |
|---|---:|---:|---:|
| 1 worker | ~19 † | 11.5 s | 14.8 s |
| 4 workers | 76 | 3.2 s | 4.1 s |
| 8 workers | 119 | 2.1 s | 2.9 s |
| 16 workers | ~123 ‡ | — | — |

† Not certified. At 256 concurrent, one worker is far past saturation — throughput wobbled about 40%
between 5-second buckets and the harness's stability gate rejected the run in 8 pairs out of 8. The
figure is what the offered load produced, not a capacity this deployment can hold.

‡ Indistinguishable from 8. Doubling the workers measured **+3.49%**, under the 3.5% floor the harness
requires before it will call two arms different — over 125,000 requests with zero errors. The load
generator was eliminated as the cause: splitting the same load across two client processes moved the
total by +3.3%, also under the floor. The figure is 8 workers plus that unresolvable 3.49%, not a
measurement in its own right.

The certified steps: **4 → 8 workers is 1.43×** (p = 0.0005, 12 pairs). Against a faster provider
(100 ms per model step) the earlier steps are **1 → 4: 3.38×** and **4 → 8: 1.56×** (both p = 0.002).

At 8 workers, 119 turns/s is about **10 million agent turns in 24 hours** at full saturation — plan
at half that for headroom, so roughly **5 million a day**, or, at that same half-saturation point,
about **1,700 people holding a conversation at once** if each sends a message every 30 seconds. A local database is faster still
(the contention these numbers are dominated by barely exists at sub-millisecond latency), so
development will not show you this shape.

Three things worth knowing before you plan against it.

**The connection budget is a hard wall, and it is yours to respect.** Each process opens its own
pool — node-postgres defaults to 10 connections — and Postgres allows `max_connections`, commonly
100. Sixteen workers therefore ask for 160 and the server starts refusing: measured in an earlier
round at the default 10-connection pool, 513 of 600 requests came back as 500s. (The 16-worker run
in the table above stayed inside the budget and returned zero errors — the wall is the connection
arithmetic, not the worker count.) Keep

```
processes × pool size  <  max_connections − 20
```

leaving room for autovacuum and superuser sessions. Pass your own pool to go wider:
`new PostgresStorage({ pool: new Pool({ connectionString, max: 5 }) })`. gnl states its share at
startup when the margin is thin, and a refusal now arrives with this arithmetic attached rather than
Postgres's bare `sorry, too many clients already`.

**Adding processes helps until 8, and then stops.** Going from 1 worker to 8 multiplies throughput
about fivefold — 3.38× then 1.56×, both certified against the 100 ms provider. (The 300 ms arm's
1-worker figure is uncertified, so that ratio cannot be read off the table above.) Going from 8 to 16
does nothing measurable.

*Where* the ceiling sits was not measured in this round: no CPU-idle or database wait-event sampling
was taken, and the two-client test eliminated only the load generator. The shared database is the
standing hypothesis, not a finding. An older round reported that a second application group against
the *same* database added 32%, which would support it; that figure was not re-measured.

Plan for 8 workers per database. More capacity than that means another database — and the next
paragraph is why that is a project rather than a flag.

**Beyond one Postgres there is currently no story.** gnl assumes a single database: there is no
routing layer that spreads the journal across several. That is a deliberate consequence of the
positioning — your own database, no infrastructure to operate — and it is the boundary of this
design. Splitting a large tenant across databases is a real project, not a configuration flag, and
organizations are *not* a substitute: an organization is a tenancy boundary (isolation, budget, GDPR
deletion), not a sharding knob.

**Whether any of this binds depends on who pays for inference.** If you rent it — Anthropic, OpenAI,
Bedrock — you meet the provider's rate limits and a five-figure daily token bill long before you meet
this ceiling, and the numbers above are trivia. If you run the model yourself, on your own GPUs, the
marginal token is free, there is no rate limit but your own hardware, and this ceiling is the first
one you will hit. That is not a hypothetical audience: "your own database, no infrastructure to
operate" describes a team that already runs its own machines. Plan against these numbers, not against
the reassurance.

### 7.10 Maintenance: cleanup and long-lived agents

```ts
await sweepRuns(journal, { olderThanMs: 30 * DAY });   // delete old runs (runs that wait, or have no recorded ending, are kept)
await purgeRun(journal, 'order-42');                    // GDPR: delete ALL traces of a run
                                                        // (including sub-agent journals — recursively)
const { newRunId } = await rolloverRun(journal, 'main-assistant');  // for an agent that's been
// running for weeks and whose journal has grown → move its state to a new "period," delete the old one later
```

---

## 8. Design trade-offs — what GNL does, and what it deliberately doesn't

Every framework spends its complexity budget somewhere. GNL spends nearly all of it on one thing:
**a run that can be replayed, audited and resumed without repeating a side effect.** That choice
buys the first list and costs the second.

**What the budget bought**

| Capability | What it means in practice |
|---|---|
| **At-most-once side effects** | A tool call already recorded as done is not run again — enforced with CAS, verified across two OS processes and against real Postgres in CI |
| **Deterministic replay** | The same run reconstructs to the same result without calling the model again — the model's response is in the journal, not just the state |
| **Time-travel + fork** | Jump to any past step and branch from there, visually in Studio |
| **Model fallback is persistent** | The model that actually won is written to the journal; a resume sticks with it instead of re-rolling the dice |
| **Dynamic agent-network decisions are frozen** | A routing decision made once is recorded, so a replay follows the same path |
| **Resumable evals** | A test suite continues where it stopped instead of starting over |
| **Governance surface** | Studio ships 22 views: approval queue, policy, budget, audit, dead-letter, the Lab (explain a run, change it in a capsule) |
| **Edge-native** | Optional dependencies, and a core that fits a Workers-class bundle: 503.0 KiB gzip, 586.1 KiB with the AI SDK, 19.1% of the free tier's 3 MiB (`pnpm --filter @gnldev/showcase bundle`) |

**What it cost — deliberately, not by omission**

| Not here | Why |
|---|---|
| Voice (TTS/STT), a WhatsApp channel | Out of scope. These are integration surface, not durability; adding them would widen the core without making a single run safer. (Slack and Telegram are in `@gnldev/channels`, outside the core.) |
| No-code agent editor | Code-first by design. An agent's behaviour lives in reviewable, testable, version-controlled code — a visual editor moves it somewhere a diff cannot follow it. |
| A large catalogue of storage adapters | Six (InMemory, SQLite, libSQL, Postgres, MySQL/MariaDB, MongoDB), each a whole store in one database. Each adapter has to prove at-most-once against a real engine, and that proof is expensive; a long list of adapters that were never raced under load would be a liability, not a feature. |
| A large catalogue of built-in scorers | Sixteen — 8 LLM-judge, 4 model-free text, 3 rule-based, plus `embeddingSimilarity` — and the judge infrastructure to write your own. (Count them in `packages/evals/src/index.ts`: `scorers.ts` contributes 8, `text-scorers.ts` 4, `scorer.ts` 4. The trajectory scorers are a separate family on top.) |

If your workload is "running twice is a disaster" — payments, finance, legal, healthcare, anything
long-running and distributed — the first table is the whole argument. If what you need is a quick
multi-channel demo, the second table is telling you honestly that this is not the shortest path.

---

## 9. Proof — have these claims actually been tested?

Yes; most of the claims are proven with **live tests against real engines** — the tests
themselves live under `packages/durable/test/`:

- **Multi-server CAS race:** two separate Postgres connection pools write to the same key at the
  same time → EXACTLY ONE winner every time (20 rounds + a 10-way burst).
- **Live failover** (server replacement): the primary Postgres was **killed with SIGKILL**, a
  replica was promoted → 30/30 acknowledged writes preserved, the at-most-once guarantee held. (Precondition:
  synchronous replication (`synchronous_commit = on` with a synchronous standby); this guarantee does
  NOT hold under asynchronous setups, documented honestly. The setup itself is built by
  `docker-compose.failover.yml` and tested by `packages/durable/test/failover-real.test.ts`; the storage
  preconditions are in "Production deployment notes" in `packages/durable/README.md`.)
- **Lock takeover:** two servers tried to take over an expired lock at the same time → only one
  won (`putIfMatch` CAS; a race here was found and closed in an earlier version).
- **Process-kill tests:** two flavours, and the difference is the point. `process-kill.test.ts` and
  `exactly-once-intersection.test.ts` have a child process hard-exit mid-run (`process.exit(1)`,
  after the effect and before the run finishes) and the parent resume against the same SQLite file.
  `sigkill-status.test.ts` goes further: the child is killed with a real `SIGKILL` mid-model-call —
  no exit handler, no flush — and the parent then reads the run as `running`, never `completed`,
  which is what the write-ahead design exists to make possible. (The failover test above SIGKILLs
  Postgres itself, which is a third thing again.)
- Total: **1,976 test files** (counted on 2026-12-31 with `npx vitest list --filesOnly`; run `npx vitest run`
  for the passing count at the commit you have), plus real-infrastructure suites gated
  behind `GNL_INTEGRATION=1` and `GNL_FAILOVER=1`.

---

## 10. Frequently asked questions

**"Doesn't the journal bloat over time?"** It grows linearly with the number of recorded steps
per run. Finished runs are deleted with `sweepRuns`; for a single agent that lives for weeks,
`rolloverRun` moves its state into a new period. Resume reads the entire journal in ONE batched
query (no per-step query storm — measured and tested).
👉 A deep dive on this topic: **Section 11**.

**"If the LLM gives different answers to the same input, how is determinism preserved?"** Here's
the secret: GNL doesn't "make the model deterministic," it **records the answer**. Whatever the
model said on the first run is what's in the journal; replay reads that record and never calls
the model again.

**"Which LLMs does it work with?"** It's built on the Vercel AI SDK → OpenAI, Anthropic, Google,
Mistral... just write `'provider/model'`; provider packages are only loaded if actually used.

**"What's the smallest possible starting point?"** `npm create gnl` → a working scaffold with
SQLite single-file persistence, server, and Studio included. Moving to Postgres in
production is a one-line `storage` change.

---

## 11. Deep dive: journal growth, read cost, and lifecycle

> This section is the complete answer to "doesn't the journal bloat?" The numbers are backed by
> `packages/durable/test/journal-growth.test.ts` characterization tests (characterization test: a test that
> measures and pins down a behavior without changing it) — not estimates.

### 11.1 Exactly how much does the journal grow?

Two kinds of rows get written to the journal: 1 row every time the LLM **speaks**, 1 row every
time a tool **runs**. Key observation: **every tool use produces a PAIR** — first the LLM says
"call this tool" (1 row), then the tool's result is written (1 row). At the very end, the LLM
speaks one more time to give the final answer (+1). Let's count a run with 2 tools:

```
Question: "What's the weather in Istanbul, and what's the dollar exchange rate?"
1. LLM: "call the weather tool"       → row 1 ┐
2. Tool: weather = sunny              → row 2 ┘ pair 1
3. LLM: "call the FX tool"            → row 3 ┐
4. Tool: dollar = 40 TRY              → row 4 ┘ pair 2
5. LLM: "It's sunny, dollar is 40"    → row 5   FINAL (+1)
                                      ─────────
 2 tools → 2 pairs + 1 final          =  5 rows
 3 tools → 3 pairs + 1 final          =  7 rows
10 tools → 10 pairs + 1 final         = 21 rows      ← shorthand: "2K+1"
```

On top of this, the question itself (input) is written once at the start of the run, plus 2–3
small administrative notes like the lock and the selected model — these **don't scale with step
count** (the same 3–4 rows whether there are 2 tools or 100), so what matters for growth math is
just the pairs. Record size, meanwhile, is proportional to the length of the LLM's OUTPUT (the
journal stores the RESPONSE that comes back, not the giant prompt sent to the LLM — this is a
deliberate design choice, otherwise every record would carry the entire conversation history).

```mermaid
graph LR
    subgraph "journal for runId = 'support-42'"
        I[":input<br/>(input, once)"] --> M0[":model:0<br/>(LLM response)"]
        M0 --> T1[":tool:call-1<br/>(tool result)"]
        T1 --> M1[":model:1"]
        M1 --> T2[":tool:call-2"]
        T2 --> M2[":model:2<br/>(final text)"]
    end
```

So growth is **linear WITHIN a run** (proportional to step count — neither exponential nor
unbounded), and ACROSS runs it's proportional to the number of runs. The bloat risk splits into
two separate questions, each with its own answer: **(a)** finished runs accumulate → §11.3,
**(b)** a single run lives for weeks → §11.4.

### 11.2 Read cost: "is resume expensive?" — the photocopy analogy

Analogy: the database is the **archive room** in the basement, and the resuming run is a **clerk**
working at their desk. The clerk has to take over a 500-page file that was left half-done.

**The bad way (naive):** the clerk goes down to the basement every time they need a page — 500
pages = 500 trips down the stairs. Each trip is a **round-trip** (a network round trip between
the application and the database, roughly ~1 millisecond each). 500 trips = half a second spent
just walking.

**GNL's way:** the clerk goes down to the basement ONCE, first thing in the morning, makes a
**photocopy of the entire file**, and puts it on their desk. For the rest of the day, they look
at every page from the desk — they never go back down to the basement.

```mermaid
graph TB
    A["RESUME STARTED"] --> B["1️⃣ ONE trip to the basement:<br/>'give me ALL rows for order-42'<br/>(one SQL query → 500 rows come back at once)"]
    B --> C["2️⃣ Photocopy on the desk:<br/>rows are put into an in-memory map<br/>(key → record; reading from RAM ≈ free)"]
    C --> D{"3️⃣ Is the next step's<br/>record ON the desk?"}
    D -- "YES (old step)" --> E["read from the desk:<br/>don't call the LLM, don't run the tool,<br/>don't go to the basement either ✅"]
    E --> D
    D -- "NO (new step)" --> F["actually execute it<br/>(LLM/tool) and write the<br/>result to the basement RIGHT AWAY 📝"]
    F --> D
    D -- "final answer arrived" --> G["DONE"]
```

Two subtleties:

- **Why write one at a time?** The result of a new step isn't held on the desk — it's written to
  the archive the moment it's done, because if the power goes out the very next second, that
  step's record needs to survive. Reads are batched, **writes are immediate**: the two are
  optimized for different jobs.
- **The desk (the photocopy) is thrown away when the run ends** — the persistent truth is always
  the archive; the desk is just that one resume's speed shortcut. Even if two servers run at the
  same time, neither sees the other's desk — the archive's CAS rules still pick a single winner.

In numbers (proven by tests): basement trips per resume = **1** (whether the run has 3 steps or
500); extra queries per step = **0**; LLM/tool calls during replay = **0** → no token cost is
burned, no side effect is repeated.

Honest limit: if a run is resumed M times, the photocopy is made M times (copying N pages each
time). If a file has grown to THOUSANDS of pages AND is resumed frequently, the photocopying
itself becomes a burden — that's when you close the file and open a new folder: `rolloverRun`
(§11.4).

### 11.3 Lifecycle of finished runs: `sweepRuns` + `purgeRun`

```mermaid
stateDiagram-v2
    [*] --> Active: runDurable started
    Active --> Completed: final answer written
    Active --> Suspended: waiting for approval (HITL)
    Suspended --> Active: approval arrived (same runId)
    Completed --> Deleted: sweepRuns (age > threshold)
    Suspended --> Suspended: sweepRuns DOESN'T TOUCH<br/>(pending work isn't silently deleted)
    Completed --> Deleted2: purgeRun (GDPR - immediate, ignores age)
    Deleted --> [*]
    Deleted2 --> [*]
```

- **`sweepRuns({ olderThanMs })`** — the sweeper: permanently deletes ended runs older than the
  threshold. Safe defaults: **suspended** runs (awaiting approval) and runs with **no recorded ending**
  (`running`, though the worker may be long gone) are NOT deleted — the "don't throw away pending work"
  principle. Both are named in the result: the first in `waitingRuns`, with what each waits for, the second in
  `unfinishedRuns`: cancel or resume them, or pass `keepUnfinished: false` to delete the second kind by age.
  A run with a call or a workflow step whose effect nobody knows is among the first, canceled or failed too; one that completed is deleted
  at its normal age. A run and the runs it delegated go together, or not at all, once the
  youngest of them is past the threshold: a finished sub-agent run is kept until its whole tree is due,
  and a tree that cannot be deleted is named in `failedTrees` while the sweep goes on with the others.
  You hook this up to a cron (scheduled job); it can also be set up from within GNL itself via
  `@gnldev/scheduler`.
- **`purgeRun(runId)`** — targeted deletion (for GDPR "right to be forgotten"): erases ALL traces
  of a run (one that has not ended only with `allowUnfinished: true`) and is **recursive** (recursive: it also processes children, and children of
  children) — sub-agent journals are never orphaned no matter how deep:

```mermaid
graph TB
    P["purgeRun('support-42')"] --> A["support-42:* records"]
    P --> N["net:support-42:0<br/>(network sub-agent journal)"]
    P --> G["agent:call-7<br/>(tool-agent journal)"]
    N --> NG["agent:call-9<br/>(the network sub-agent's OWN sub-agent<br/>— grandchildren are deleted too)"]
    style P fill:#c62828,color:#fff
```

- Side journals are swept too — but only the ones that live in the **journal**: `sweepLog` takes a
  `Journal` and sweeps `appendLog`-based namespaces (the audit log, for instance), and
  `sweepThreads` deletes old journal-based BasicMemory conversation histories. Note what is
  **not** on this list: the queue's jobs and the event log (`gnl_jobs`, `gnl_events`, …) belong to
  `@gnldev/queue` and `@gnldev/events`; `sweepRuns` and `sweepLog` do not reach them (`emit(..., { maxDepth })` caps a topic) — see §5.3.

- **One thing is deliberately NOT swept: cross-run dedup keys.** `idempotencyWindow: 'cross-run'`
  writes a claim into the store's cross-run window (before 0.19: an `xrun:…` journal record) whose
  entire job is to answer "did this argument already run?" *forever* — sweeping it on a TTL would
  silently re-arm the duplicate it exists to prevent, which is the failure the option was bought to
  avoid. The cost is honest: storage grows with the number of distinct (tool, argument) pairs you dedup
  across runs, and nothing reclaims it on a schedule. `purgeOrganization` removes an organization's
  window, so an organization's deletion is complete, and `purgeCrossRunClaims(storage)` deletes a
  window on a schedule of your own choosing (ending the protection for what was in it). There is no
  age-based sweep, by design. If you use `'cross-run'` on a high-cardinality key, size that growth
  deliberately rather than discovering it.

### 11.4 A SINGLE agent that lives for weeks: `rolloverRun` (period rollover)

The genuinely hard scenario: an agent lives for weeks under one `runId` (e.g., an always-on
operations assistant). You can't delete its journal (the run hasn't finished), and you can't trim
it either — because the journal is **append-only** (records are never modified or deleted;
auditability and time-travel depend on that promise).

The solution is what accountants have done for centuries: **close the period.** At year-end you
close the old ledger and write the closing balance as the FIRST line of the new ledger.

```mermaid
graph LR
    subgraph "OLD period: runId = 'assistant'"
        E1["8,000 records<br/>(3 weeks of history)"]
    end
    E1 -->|"1) reconstructState<br/>(rebuild the latest state<br/>from the journal)"| S["Latest state:<br/>all conversation messages"]
    S -->|"2) carry (optional):<br/>summarize — e.g. ask the LLM<br/>to 'summarize this history in 10 bullets'"| O["Baggage to carry over:<br/>summary + latest messages"]
    O -->|"3) write it into the new journal's<br/>:input seed (via CAS,<br/>even if called again, only once)"| Y["NEW period: runId = 'assistant@2'<br/>0 records + seed"]
    E1 -.->|"4) the old period is now a<br/>FINISHED run → sweepRuns<br/>deletes it once its time comes"| X["🗑"]
```

Important properties (all tested):

- **Idempotent**: calling `rolloverRun` twice by mistake doesn't open a second new period — the
  second call returns the existing target; the summary (`carry`) is also generated once and
  frozen — LLM-based summarization doesn't burn money twice.
- **Non-destructive**: the old journal remains exactly as it was (the audit trail is preserved);
  the decision to delete it is separate and belongs to `sweepRuns`.
- **Chainable**: `assistant` → `assistant@2` → `assistant@3`... each period starts with a small
  journal, and resume cost resets.
- The rollover link is recorded on the old run's row (`rolled_over_to`: `assistant` → `assistant@2`) — so
  which period handed off to which can be traced later. A run started with a `workKey` continues as
  `<its id>#2`, not `@2`.

### 11.5 Why is there no "in-place compaction"?

A deliberate design decision: deleting records in place and replacing them with a "summary
record" (compaction) breaks the append-only promise. Breaking that promise kills three things at
once: **time-travel** (jumping back to a past step — if the record's gone, there's nowhere to
jump to), **auditability** (audit: proof of "what did the model actually say that day?"), and
**replay determinism** (a summary ≠ the original; a run continuing from a summary can behave
differently). Rollover delivers the same benefit (a small active journal) without breaking any of
these three guarantees — the old period stands as full proof until it's actually deleted.

### 11.6 Summary table: what grows, what limits it, which tool manages it

| What grows | Growth rate | Limiting mechanism |
|---|---|---|
| A single run's journal | 1–2 records per step (linear) | Run ends → `sweepRuns`; if it doesn't → `rolloverRun` |
| Total across runs | Linear with run count | `sweepRuns` (via cron) + `purgeRun` (GDPR) |
| Queue jobs and event records (`gnl_jobs`, `gnl_events`, …) | 1 row per job or event | Not `sweepRuns` or `sweepLog`. `emit(..., { maxDepth })` caps a topic (§5.3) |
| Journal durable-log namespaces (audit log, …) | 1 record per append | `sweepLog(journal, ns, …)` |
| Conversation histories, journal BasicMemory (`mem:<threadId>:*`) | Messages accumulate inside a single journal record per thread | `sweepThreads` + `purgeThread` (a thread goes with its runs; one with a run in flight is kept for the next round) |
| Conversation histories, `@gnldev/memory` (`gnl_threads`/`gnl_messages`) | 1 row per message | A different store — `AgentMemory.deleteThread` (the thread with its runs); `sweepThreads` does NOT reach it |
| Resume read cost | Linear with run steps, but in a SINGLE query | replay-cache (§11.2); frequent-resume + huge-run → rollover |

---

## 12. Deep dive: what happens if code/model changes during a crash?

> Scenario: a run crashed midway, the developer changed the model/code/prompt while the server
> was down, then it was resumed. Short answer: **recorded history is untouchable; the change
> only affects "everything from here forward."** Replay is READING THE RECORD, not re-running the
> model — even if the model changes, the record doesn't.

### 12.1 A concrete timeline

```
Monday: run started (model: gpt-4o)
  row 1: LLM said "charge the card"      → written to the journal
  row 2: card charged ($20)              → written to the journal
  💥 CRASH

Tuesday: developer changed the model (gpt-4o → claude-sonnet), server came back up
  resume with the same runId:
  rows 1-2: read FROM THE JOURNAL → Claude is NEVER asked, the card is NOT charged again
             (history is fixed as "whatever gpt-4o said that day")
  row 3+:   new steps → the new configuration now takes effect
```

### 12.2 Behavior table by type of change

| What did the developer change? | What happens on resume? |
|---|---|
| **The model** | Recorded steps come from the journal. For new steps: the winning model from the start of the run is FROZEN in the journal (`:cfg:model`) — if that model is still in the new list, the run sticks to it (you never end up with a run that's half gpt-4o, half Claude); only if it's removed from the list entirely is a new chain attempted. |
| **The prompt / system instructions** | The input is written to the journal on the first call, FIRST-WRITE-WINS: even if you pass a different prompt on resume, the original in the journal takes precedence (`resumeRun` reads the input from the journal). The run finishes with the question it started with. |
| **A tool's code** | Recorded tool calls are returned from the journal (the tool body is NOT re-executed — whatever the old code returned, that's what you get). New calls run with the new code. |
| **Removing a tool entirely** | Recorded calls work fine (from the journal). If the model tries to call the now-missing tool in a NEW step, you get the normal "tool not found" error — that's a consequence of the design change, not of the framework. |
| **The agent's `maxSteps`** | Recorded with the run: a run that exists keeps the bound it was born with. `resumeRun(runId, { ..., maxSteps })` replaces it for that run. |
| **Other agent settings** (guard, sub-agent list...) | The recorded portion is fixed; new steps use the new settings. |
| **The network router** | Routing decisions are frozen via CAS → resume follows the same path; a new router CANNOT change past decisions. |

### 12.3 Drift protection: what if a mismatch is detected?

If a change is big enough that the conversation reconstructed during replay CONFLICTS with the
record (e.g., the arguments generated for a tool differ from what's in the record — this is
called **drift**), GNL has two modes:

- **`replay: 'lenient'`** (default, forgiving): a diverging **tool argument** logs a warning and the
  run continues from the recorded result — the "I don't want the job to stall" mode. A diverging
  **model request** isn't even checked here.
- **`replay: 'strict'`**: a diverging **tool argument** throws `DivergenceError` and STOPS the run —
  the "don't blindly continue if something's inconsistent" mode; you turn this on for finance/legal
  work.

**The honest bound, which the two modes above don't cover evenly.** Strict is strict about tool
arguments only. A replayed **model step** that produces a different request is `console.warn`ed and
the run continues, in strict mode too — it never throws. That is deliberate, and the reason is in
`durable-model.ts`'s own comment: with memory or an input processor in play, calling `runDurable`
again with the same raw arguments legitimately reconstructs a different request (the processor does
not re-run on resume), so a hard error there would break working code for a difference that cannot
affect the outcome — the model step is replayed from the journal either way. So: `strict` buys you
a hard stop on tool-argument drift and a log line on model drift. If you read the flag as "nothing
diverges silently," that is more than it promises.

### 12.4 "I want to SEE what the new model would do" — not resume, but experiment tools

Resume is about fidelity to history; experimenting WITH history is a separate door:

- **`replayRun(record, { model: newModel })`** — replays a recorded run against a new model: side
  effects DON'T run (tool results come from the record), only the model's DECISIONS are compared
  → "would the new model have behaved differently in the same situation?"
- **`regressionReport`** — does this in bulk: runs N old runs against a new model and reports the
  decision differences. A safety net before upgrading a model.
- **`forkRun` (time-travel)** — jump back to a past step in Studio and open a NEW BRANCH from
  there; the original run is untouched, and the branch lives on as a separate runId.

```mermaid
graph LR
    subgraph "Production gate"
        R["resume<br/>(FIDELITY to history:<br/>whatever's recorded, stands)"]
    end
    subgraph "Experiment gate"
        RP["replayRun<br/>(replay against<br/>a new model)"]
        RG["regressionReport<br/>(bulk comparison)"]
        F["forkRun<br/>(branch from<br/>a past step)"]
    end
    J["📖 Journal<br/>(immutable record)"] --> R
    J --> RP
    J --> RG
    J --> F
```

One-sentence summary: **resume = fidelity to history (production safety), replay/fork =
experimenting with history (a development tool).** A code/model change can never break the
former; it's tested with the latter.

---

## 13. Technology stack — what each technology is for (and why no ClickHouse?)

| Layer | Technology | What's it for in this project? |
|---|---|---|
| Language / runtime | TypeScript + Node.js | All code is TypeScript (type safety: wrong data shapes are caught at compile time). Thanks to Node 22's built-in `node:sqlite`, SQLite doesn't even need an extra package. |
| Monorepo management | pnpm workspaces | Keeps 31 packages in one repo (monorepo: a single repo holding many packages); 30 of them publish to npm. |
| LLM abstraction | **Vercel AI SDK** (`ai`) | The most critical dependency: a SINGLE interface to OpenAI/Anthropic/Google/Mistral. `runDurable` is essentially a durable wrapper around `generateText` — no provider lock-in. |
| Schema validation | Zod | Tool input schemas (shape-checking the parameters the LLM will send to a tool). |
| Web framework | **Hono** | The HTTP layer for Server/Studio/auth. Hono instead of Express: runs identically on Node and at the edge (Cloudflare Workers), which is what lets the same handler run on Workers. |
| Storage | SQLite / libSQL / PostgreSQL / MySQL and MariaDB / MongoDB | The adapters from §5; all OPTIONAL dependencies (a driver you don't use is never loaded — lazy import). |
| Serialization | superjson | Record-to-text conversion; unlike plain JSON, it doesn't lose types like `Date`. |
| Testing | Vitest + pg-mem + Docker | the unit suite runs with pg-mem (an in-memory fake Postgres, fast); CI also runs the store against real Postgres, MySQL, MariaDB and MongoDB servers, and the Docker compose files give a real Postgres integration run and a live failover scenario. |
| Bundling | — | Not needed: `createRestApi()` returns a web-standard fetch handler, so each platform bundles it the way it already bundles anything else. |
| Studio UI | React + TanStack Query + Recharts | The panel's front end: UI + data fetching/caching + charts. |
| Observability | OTLP/HTTP (hand-rolled, ~8KB) | Sends traces to external tools; a hand-written translator instead of the massive OTel SDK (the stay-thin philosophy). Live mode also optionally uses the OTel SDK. |
| Protocols | MCP · A2A · AG-UI · OpenAPI | Attaching external tools · remote agent calls · CopilotKit bridge · machine-readable API schema. |
| Identity | `node:crypto` (no jose) | JWT/JWKS signature verification with built-in crypto — zero extra dependencies. |

The common pattern across the stack: **heavy things are optional/lazy; if
it's built in, don't import it from outside.**

### 13.1 "Why no ClickHouse?" — the OLTP/OLAP distinction and the road taken

Note that two similar-looking acronyms mean DIFFERENT things: **OLTP** = a transactional database
type (like Postgres — good at atomic single-row operations); **OTLP** = OpenTelemetry Protocol (the
universal wire format for tracing data — "the USB port of observability"). **ClickHouse**, on the
other hand, is an **OLAP** database (analytical: columnar storage built for asking BULK questions
across billions of rows, like "how many tokens did each model burn last month?" — not for
atomically updating a single row).

There are two different questions over the same data:

- **"What happened in THIS run?"** → a point read → an OLTP job → GNL's journal + Studio (the
  trace is derived INSTANTLY from the journal; no second copy is kept). The journal CANNOT live in
  ClickHouse: no CAS → the at-most-once guarantee breaks down.
- **"p95 latency trend across 5 million runs?"** → a bulk scan → an OLAP job → GNL hands this off
  to an external tool via the OTLP plug (`otlpPresets`). Amusing detail: the very Langfuse
  instance you plug into also runs ClickHouse under the hood — so your traces end up in
  ClickHouse anyway, you just don't have to operate it.

**The other direction:** a framework can ship its own analytics store and dashboard, which gives a
single-vendor experience at the cost of operating that store (or paying for a managed one). GNL's
bet runs the opposite way: **what's critical isn't analytics, it's the RECORD** — if the record
(the journal) is
in your hands and complete, you can pour analytics into any tool you like later; if you keep the
record incomplete just to have a pretty dashboard, there's no coming back from that. That's why
Studio isn't just a monitoring dashboard, it's an **operations/governance** panel (time-travel,
approval queue, the Lab's what-if capsule, organization/budget — things dedicated tracing tools don't have);
fleet-wide analytics and alerting are deliberately left to the specialist at the other end of the
plug.
