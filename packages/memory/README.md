# @gnldev/memory

> Part of [GNL](https://github.com/gnlhq/gnldev), a full agent framework for TypeScript — works with the rest of it, or on its own.

Conversation memory for `@gnldev/durable` agents: the messages of a thread, what the agent should remember about a person (working memory), recall of older messages by meaning, and summaries of long threads (observations). It is **journaled and replayable**; a write already recorded is replayed rather than applied again ([at-most-once for side effects](../durable/README.md#what-never-charged-twice-actually-means)). One class: `AgentMemory`.

## When to use it

Use it when the agent talks to the same person over time: a chat, a support thread, an assistant that must
remember a name, a plan or an open task. It goes in the `memory` option of `runDurable` or of `createGnl`
(with `threadId`, and `resourceId` for the person), and it keeps the threads in your storage.

`@gnldev/durable` already has a simple memory, `BasicMemory`, that keeps a thread's messages and a working-memory text. Reach for `AgentMemory` when
you need one of: recall of older messages by meaning (and across a person's threads), working memory the
model updates, summaries of a long thread, or the thread API (list, rename, clone, delete).

## When you do not need it

- You need a **knowledge base**: documents that belong to the product or the organization (manuals,
  policies, tickets), searched by the agent as a tool. That is `@gnldev/rag`. The two differ in who writes
  and who reads: memory is written by the conversation itself, automatically, and read by the run before the
  model is called; a knowledge base is written by you (`ingestDocuments`) and read when the model calls a tool.
  They can be used together.
- Each request stands alone (a one-shot question, a batch job). Send no `threadId`; nothing is kept.
- You only want the messages of a thread kept. `BasicMemory` does that.

```ts
import { AgentMemory } from '@gnldev/memory';
import { z } from 'zod';

const mem = new AgentMemory({
  storage,                                // the Storage, not storage.runs — memory needs its own port
  embed,                                  // text → number[] (AI SDK embed or your own fn)
  recentN: 6,
  recall: { topK: 3, messageRange: 1, threshold: 0.2, scope: 'resource' },
  workingMemory: { schema: z.object({ name: z.string().optional(), tier: z.string().optional() }) },
  observationalMemory: { enabled: true, observerModel, observation: { messageThreshold: 30 } },
});

await runDurable({ runId, journal, model, memory: mem, threadId: 'th-1', resourceId: 'user-42', prompt });
```

## 4 tracks (all common agent-memory features + a durable twist)
- **Rich recall** — `topK` + `messageRange` (context around the hit) + `threshold` + metadata `filter` +
  **`scope:'resource'`** (cross-thread). Cross-thread stays inside one scope: a root thread recalls
  only root threads, an organization's thread only that organization's — the same user id in two
  scopes is two people. To search one organization's threads from outside it, recall through
  `withOrgStorage(storage, orgId)`. A root-scope memory refuses thread ids that start with `org:`
  (`ReservedThreadIdError`): that space holds organizations' threads.
- **Schema working memory** — zod/template WM + the `updateWorkingMemory` tool (deep-merge, `null` =
  delete) + `readOnly`. The tool is wrapped with `durableTool` → the merge is journaled.
  `scope: 'thread'` (default) keeps it per thread, `scope: 'resource'` per person. The two live in
  separate key spaces (`workingMemoryScope.thread(id)` / `.resource(id)` from `@gnldev/durable`), so
  no thread id reaches a person's working memory.
- **Thread + resource management** — `createThread/getThreadById/listThreads/updateThread/deleteThread/cloneThread`
  (+ ancestry).
- **Observational memory** — the Observer folds old messages into observations, the Reflector compresses
  them. LLM calls are journaled via `durableProcessorStep` → **replayable compaction**. When it is
  `enabled`, the context is the observations plus the messages not yet observed, and **semantic recall
  of older messages is not used** (`loadContext` builds the context one way or the other).

## Durable twist (not in typical agent-memory implementations)
- **Recall is replayable:** `loadContext` runs before `persistInput` → the recall result **freezes** into
  `:input`; resume replays the same context, embed/query never runs again.
- **WM merge is recorded, not repeated:** the `updateWorkingMemory` tool is journaled → on resume the merge
  comes back from the record instead of being applied a second time (no double-write).
- **OM is replayable:** the same `seq` again → the Observer/Reflector LLM is **never called**, the summary
  is reproduced verbatim (survives even a crash mid-compaction).

## Forgetting a person
`eraseSubject(storage, userId)` from `@gnldev/durable` removes what this package keeps for them: their
threads with messages and observations, the thread and person working memory, observational memory's stored
observer summaries (memoized, so a replay never calls the observer again) and its vectors.
Built over the same storage the engine runs on, nothing has to be listed. Built over ANOTHER storage
(`memoryPreset(otherStorage)`), name it: `eraseSubject(storage, userId, { memory: otherStorage })` —
otherwise that memory is not reached, and the report lists the person's threads in `unreachedThreads`.
`deleteThread(id)` deletes one thread WITH ITS RUNS — every run on it (sub-agents, forks and rollovers
on it too), its messages, working memory and observations, observational memory's stored summaries and
vectors, its idempotency window and its owner record — in one call (`purgeThread` in `@gnldev/durable`,
the plan its dependents model makes). It refuses, deleting nothing, while a run on the thread is still
executing (`ThreadRunsInFlightError`): cancel the run, or pass `{ allowInFlight: true }` for one whose
worker is gone. A run waiting on an approval is not in flight; it goes with the thread.

Observation vectors (`observationalMemory.omVectors`) are written with the thread owner's `owner`
label, through the same vector write rule every store runs, so erasing the person takes them. In an
organization they also carry its namespace: pass the organization's vector store (the storage
`memoryFactory` receives), or the root one — the memory then labels namespace and id itself. Another
organization's vector store is refused. A staff or ownerless thread's observations carry no owner, so
no end user's query is answered from them. A custom store passed as the root one must return each
match's `namespace` from `query`: an organization's semantic recall checks it, and when the matches
carry none it falls back to the keyword match over the organization's own observations, with one
warning, instead of answering from vectors it cannot place.

Each observation vector also carries `metadata: { source: 'observational-memory', threadId }`
(`OM_VECTOR_SOURCE` from @gnldev/durable), and erasing a thread's owner deletes the thread's
observations by that pair — including ones indexed while the thread was still anonymous. The value is
reserved: a knowledge-base document written with the same `source` and `threadId` goes with the thread.

## Upgrading from 0.6
0.6.0 kept working memory under `res:<resourceId>` and the bare thread id; 0.7 reads
`resource:<id>` / `thread:<id>` only. `gnl upgrade` moves the old records when it carries 0.18's working
memory into the store (step `legacy-working-memory`): a value already under the new key is never
overwritten, and a key the move leaves (its scope already has a value, or it is not recognised) is carried
labelled with its person or thread, so that person's erasure still reaches it. `migrateWorkingMemoryKeys`
is removed (CHANGELOG).

## API

### `new AgentMemory(config)`

The constructor refuses a name it does not know, at every level (`recall`, `workingMemory`,
`observationalMemory`), with the closest name.

| Option | Default | Meaning |
|---|---|---|
| `storage` | required | The `Storage` (the whole storage, not `storage.runs`). It must have the memory capability. |
| `embed` | none | `(text) => Promise<number[]>` (`Embed`). Without it, no recall: only the last `recentN` messages. |
| `recentN` | `6` | The last N messages, always included. A tool call whose result is missing is left out of the window. |
| `recall.topK` | `3` | How many older messages to bring back. |
| `recall.threshold` | `0` | Minimum similarity for a hit. |
| `recall.messageRange` | `0` | Also bring this many messages before and after each hit: a number, or `{ before, after }`. |
| `recall.filter` | none | Metadata filter, applied before `topK`: `{ field: value }` or operators `$eq $ne $gt $gte $lt $lte $in $nin`. |
| `recall.scope` | `'thread'` | `'resource'` searches every thread of the same person (`resourceId`), inside one organization's scope. |
| `workingMemory` | none | See below. |
| `observationalMemory` | none | See below. |
| `generateTitle` | none | `(firstUserText) => Promise<string \| undefined>`. Names a thread that has no title, in the background; the title is cut to 80 characters. |

A returned `LoadedContext` is `{ messages, system?, tools?, provenance? }`: the messages to send, the working
memory text for the system prompt, the `updateWorkingMemory` tool, and where each piece came from (Studio
shows it). The run calls this for you; you call `loadContext` only to inspect what a turn would see.

**`workingMemory`** (`WorkingMemoryConfig`): `schema` (a zod object, also the tool's input, all fields
optional), `template` (a text shape to keep it in), `scope` (`'thread'` default, or `'resource'` for the
person; with `'resource'` and no `resourceId` on the run it falls back to the thread's), `readOnly` (show it, register no tool).
The saved values are put in the system prompt inside `<working_memory>`. The tool `updateWorkingMemory` merges
deeply: objects merge, arrays and scalars are replaced, `null` deletes a key.

**`observationalMemory`** (`ObservationalMemoryConfig`):

| Option | Default | Meaning |
|---|---|---|
| `enabled` | off | Nothing happens unless `true`. |
| `observerModel` | required | A model, or `new ModelByTokens({ 4000: cheapModel, 32000: strongModel })` to pick by input size (the first tier whose limit holds the input; the last one for a larger input). |
| `reflectionModel` | none | Model for the reflector. |
| `observation.messageThreshold` | `30` | Unobserved messages that trigger a pass. |
| `observation.tokenThreshold` | none | If set, counts tokens instead of messages. |
| `countTokens` | characters / 4 | A real tokenizer: `(text) => number`. |
| `reflection.observationThreshold` | `40` | Live observations that trigger a compression. |
| `buffering`, `onCompact(threadId, trigger?)` | off | Take the LLM calls out of the request: `onCompact` fires, a worker calls `memory.compact(threadId, trigger)`. |
| `omVectors` | none | `{ store, embed }`: index observations in a vector store, for `recallObservationsSemantic`. `embed` takes a list of texts. |
| `scope` | none | Accepted, but nothing reads it. |

### Methods

| Method | What it does |
|---|---|
| `getMessages(threadId, { query?, resourceId?, scope? })` | The window plus recall for `query`. |
| `loadContext(threadId, { query?, resourceId?, incoming?, titleIncoming?, runId?, requestRootId? })` | What the run calls before the model. |
| `append`, `appendOnce`, `retract` | Used by the run to write the turn. Call them only from a custom run loop. |
| `createThread({ id?, resourceId, title?, metadata? })`, `getThreadById(id)`, `listThreads({ resourceId })`, `listAllThreads()`, `updateThread(id, { title?, metadata? })` | Thread records (`ThreadRecord`: `id`, `resourceId`, `title?`, `metadata?`, `parentThreadId?`, `createdAt`, `updatedAt`, `deletedAt?`). Lists come newest first. |
| `cloneThread(id, { newThreadId?, resourceId? })` | Copies messages, working memory and observations; the copy names its parent. |
| `deleteThread(id, { allowInFlight? })` | Deletes the thread with its runs. Refuses while a run is in flight. |
| `getMessagesPage(id, { before?, limit? })`, `truncateMessagesAfter`, `truncateMessagesAfterSeq` | Paging and cutting, used by Studio. |
| `getWorkingMemory(threadId)`, `setWorkingMemory(threadId, text)` | The thread's working memory as text. |
| `applyWorkingMemoryUpdate(threadId, patch, resourceId?)` | The merge the tool performs. |
| `compact(threadId, trigger?)` | Run an observation pass now (for a buffering worker). |
| `recallObservations(threadId, query)` | Keyword search over a thread's observations. |
| `recallObservationsSemantic(threadId, query, { topK?, threshold? })` | Vector search (`topK` 5, `threshold` 0); falls back to the keyword search without `omVectors`. |
| `expandObservation(threadId, fromSeq, toSeq)` | The raw messages an observation came from. Reads the whole thread. |

The observation recall tool is not added for you. To give the model one:

```ts
import { AgentMemory, createOmRecallTool } from '@gnldev/memory';
import type { Storage } from '@gnldev/durable';

declare const storage: Storage;
declare const threadId: string;
const memory = new AgentMemory({ storage });
const tools = createOmRecallTool({
  recall: (q) => memory.recallObservationsSemantic(threadId, q),
  expand: (from, to) => memory.expandObservation(threadId, from, to),
});
```

### `memoryPreset(storage, kind?, opts?)`

A configured `AgentMemory`. `'chat'`: last 10 messages, no recall. `'recall'` (default): last 8 messages plus
recall over the person's threads (`topK: 3`, `threshold: 0.1`, `scope: 'resource'`) with `defaultEmbed` unless
you pass `embed`. `opts`: `embed`, `workingMemory`, `observationalMemory`. The old kind `'assistant'` throws.
`defaultEmbed` hashes words into 64 numbers: it needs no model, and it is for demos and tests. Use a real
embedding model for real recall.

### Other exports

| Export | What it is | Who needs it |
|---|---|---|
| `Embed`, `defaultEmbed`, `createDefaultEmbed(dims = 64)` | The embed type and the hashing embedder. | App developers (demo), test authors. |
| `MemoryPresetKind`, `MemoryPresetOptions`, `MemoryConfig`, `LoadedContext`, `ThreadRecord`, `RecallOptions`, `WorkingMemoryConfig`, `ObservationalMemoryConfig` | Option and result types. `RecallOptions` also carries the internal `MEMORY_PARTITION` key that an organization's view sets. | App developers. |
| `ModelByTokens` | Model picker by input tokens. | App developers with a long-thread cost. |
| `createOmRecallTool({ recall, expand })` | The `recallObservations` tool (`query`, `expand?`), built over two functions you bind. | App developers. |
| `Observation`, `OmRecallMatch` | An observation (`id`, `text`, `level`, `fromSeq?`, `toSeq?`, `threadId?` ...) and a recall hit with its `range`. | Anyone reading observations. |
| `OmVectorStore`, `OmVectorItem`, `OmVectorMatch` | The structural vector-store port for `omVectors.store`. A `VectorStore` of `@gnldev/rag` or of the storage fits it. `query` must return each match's `namespace`; `delete` is needed for `deleteThread`. | Authors of a vector store. |
| `createWorkingMemoryTool({ apply, schema? })`, `renderWorkingMemorySystem(current, cfg)`, `deepMerge(existing, update)` | The tool, the system text and the merge rule of working memory. | Authors of a memory of their own or a subclass of `AgentMemory`. |
| `observe(model, messages)`, `reflect(model, observations)`, `approxTokens(text)` | The two summarising calls (each returns text) and the character/4 counter. They call the model directly, with no journaling. | Authors of a memory of their own. |
| `messageText(message)`, `hasNorm(vector)` | Text of a message for embedding; whether a vector is not all zeros. | Authors of a memory of their own. |
| `MessageList`, `MessageSource`, `TaggedMessage` | A small list that tags messages by source, removes duplicates (by id, else role and content) and hands clean ones to the model. Nothing in GNL uses it. | Authors of a memory of their own. |

## Honest caveats
- **`scope: 'resource'` recall brings an earlier conversation back as a plain user message.** The recalled
  rows enter the prompt as ordinary `user` / `assistant` messages with no mark that they come from another
  thread, so a model can take an old request ("refund order 41") for the current one and act on it. Use
  `scope: 'resource'` knowing this: give tools with side effects a `threshold` (so only close matches are
  recalled) and `confirm` or an approval, and do not rely on the model to tell old from new.
- **Claude's signed reasoning is left out of the next prompt.** Claude can reject an earlier turn's signed or redacted reasoning when the system prompt, tools or earlier messages change. So when thread memory builds the next prompt, it omits that reasoning from the Anthropic and Bedrock SDKs' metadata. The stored messages and the tool loop of the current turn are unchanged, and other providers keep their own metadata. If you set `providerOptions.anthropic.thinking.blockBinding.prefixMismatchBehavior` to `'drop_block'` yourself, the Anthropic blocks are passed through and the provider keeps the valid ones.
- **Recall freezes on the first run:** resume recalls based on the resource graph from the first run
  (correct for replay determinism). A new turn = new `runId` = fresh recall.
- **WM writes only happen on the first execute** (durableTool short-circuit); resume reads state from the
  first run.
- **Observational memory is per thread.** `observationalMemory.scope` is accepted as an option name but
  nothing reads it: observations are always kept and recalled per thread. Compaction by default runs in the
  request (`buffering: false`); set `buffering: true` and `onCompact` to move it to a worker.
- **Recall needs a query and an `embed`.** Without `embed`, or without a query, only the last
  `recentN` messages are loaded. With `scope: 'thread'` and a thread no longer than `recentN`, the whole
  thread is loaded and nothing is recalled.
- **Concurrent turns on one thread are safe, but not ordered:** two runs appending to the same thread
  at once both land. The store assigns `seq` inside the write, serialised per thread, so nothing is
  dropped — this was NOT true before: a lockless read-then-write lost messages, silently, and a
  dropped `tool-result` broke the thread until the orphan slid out of the recent-message window (five
  consecutive failures, measured). What concurrency still costs is
  adjacency: messages land in SEND order and answers in COMPLETION order, so two racing turns
  interleave as `[A, B, ansA, ansB]`. If a turn must not begin while another is in flight, serialise
  at your own entry point — gnl holds no thread-level lock.
- **Writing your own `MemoryStore`:** `appendMessages` receives `MessageAppend[]`, where `seq` is
  optional and normally ABSENT. An adapter must assign the next positions itself, in the same
  transaction that writes the rows, serialised per thread, and must write the batch all-or-nothing —
  a half-written batch can leave a `tool-call` without its `tool-result`. Rows that DO carry `seq`
  are written exactly there and keep the idempotent CAS form (`cloneThread`, transcript import); a
  batch that mixes the two throws. `recall` with `scope: 'resource'` and `listThreads` must cover only
  the caller's partition — the root's rows (no `org:` id) unless an organization's view passed
  `[MEMORY_PARTITION]: 'org:<id>:'` — applied before `topK`/paging, and never read off the thread id:
  the `MEMORY_PARTITION` option key from `@gnldev/durable` carries it. A store that WRAPS
  another (logging, metrics, an RPC hop) must forward the options object it is given — `{ ...q }`
  keeps the Symbol key; rebuilding it field by field or through JSON drops it, and the organization's
  view then sees none of its own threads (it warns once per store when no store read the partition).
- **Threads 0.9 let the root create under `org:`:** the root scope can no longer name such an id, and
  one shaped like an organization's (`org:acme:support`) is read by that organization.
  `gnl upgrade` places each one that carries 0.18's memory (step `legacy-threads`): an organization's owner
  record makes it that organization's thread; otherwise it stays the root's as `legacy-<id>`, the undecided
  ones listed in the upgrade's report. In the store an organization reads only its own rows, so a root thread
  whose id looks like an organization's is never read by that organization. `migrateReservedRootThreads` is
  removed (CHANGELOG).

## Lite alternative
For anyone who just wants simple topK recall, `SemanticMemory` in `@gnldev/rag` is lighter. It takes a
journal instead of a storage, recalls within one thread only (no `scope: 'resource'`), and has no working
memory tool and no observations. It keeps its messages as the store's thread messages, as `AgentMemory` does.

## License

Apache-2.0 — see [LICENSE](./LICENSE).
