# @gnldev/memory

> Part of [GNL](https://github.com/gnlhq/gnldev), a full agent framework for TypeScript — works with the rest of it, or on its own.

Rich semantic-recall memory for `@gnldev/durable` — **journaled and replayable**; a write already recorded is replayed rather than applied again ([at-most-once for side effects](../durable/README.md#what-never-charged-twice-actually-means)). One class: `AgentMemory`.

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
  them. LLM calls are journaled via `durableProcessorStep` → **replayable compaction**.

## Durable twist (not in typical agent-memory implementations)
- **Recall is replayable:** `loadContext` runs before `persistInput` → the recall result **freezes** into
  `:input`; resume replays the same context, embed/query never runs again.
- **WM merge is recorded, not repeated:** the `updateWorkingMemory` tool is journaled → on resume the merge
  comes back from the record instead of being applied a second time (no double-write).
- **OM is replayable:** the same `seq` again → the Observer/Reflector LLM is **never called**, the summary
  is reproduced verbatim (survives even a crash mid-compaction).

## Forgetting a person
`eraseSubject(storage, userId)` from `@gnldev/durable` removes what this package keeps for them: their
threads with messages and observations, the thread and person working memory (0.7 keys and the 0.6
ones), observational memory's journal records (the observer's memoized summaries) and its vectors.
Built over the same storage the engine runs on, nothing has to be listed. Built over ANOTHER storage
(`memoryPreset(otherStorage)`), name it: `eraseSubject(storage, userId, { memory: otherStorage })` —
otherwise that memory is not reached, and the report lists the person's threads in `unreachedThreads`.
`deleteThread(id)` deletes one thread WITH ITS RUNS — every run on it (sub-agents, forks and rollovers
on it too), its messages, working memory and observations, observational memory's journal records and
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
- **OM v1 is minimal:** message-count threshold (not a real tokenizer), synchronous compaction (no async
  buffering), single observer model (no token-tier routing). Future: these + time-based markers +
  resource-scope OM.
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
For anyone who just wants simple topK recall, `SemanticMemory` in `@gnldev/rag` is lighter; it uses the same
`sem:${threadId}:log` shape (cross-readable).

## License

Apache-2.0 — see [LICENSE](./LICENSE).
