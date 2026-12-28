// The conversation-and-memory domain's typed inputs and results (plan A11, design §3b package 6): the thread record
// and its owner rule (`createThread`, `updateThread`, `assignThreadOwner`, the reads of §9g.3 (1)), working memory in
// its two scopes (P7), the observations with their position (`pos`, `threads.om_next_pos`; P5 step 3, P6, the kept
// port's `putObservations`), the vectors with THE NAMESPACE RULE (P8, P9, §9g.3 (5)), the bounded history reads (P10,
// the two optional `Memory` members), truncation (P11), and the thread purge with THE WINDOW'S ROW AT A REMOVAL rows
// 2.1–2.5 and the thread move (rows 8.1–8.2, W31m).
//
// Every operation takes `via` (the store, a handle or a view) and reads its organization from that port
// (THE ORGANIZATION FROM THE BOUND PORT); a write that decides refuses a person's port.
import type { Caller } from '../../contract/identity.js';
import type { Scoped } from '../owners/types.js';
import type { RunHolders, SidesByRun } from '../cancel/types.js';
import type { StepSpend } from '../steps/types.js';
import type { RecallOptions } from '../../contract/storage.js';

export type { Scoped } from '../owners/types.js';

/** Today's `ThreadRecord` (§9g.3 (1)): `resourceId` `''` when the thread names no person; optional fields absent when NULL. */
export interface ThreadRecordRead {
  readonly id: string;
  readonly resourceId: string;
  readonly title?: string;
  readonly metadata?: Record<string, unknown>;
  readonly parentThreadId?: string;
  readonly createdAt: number;
  readonly updatedAt: number;
}

/** Today's `ThreadOwnership` (`threadOwnerOf`, §9g.3 (1) THE OWNER RECORD'S READERS). */
export interface ThreadOwnershipRead { readonly exists: boolean; readonly owner?: string; readonly staffClaimed?: boolean }

export interface CreateThreadInput extends Scoped {
  readonly threadId: string;
  /** Who creates it: the owner decided by the one shared decision function (§3), as admission. */
  readonly caller: Caller;
  readonly title?: string;
  readonly metadata?: Record<string, unknown>;
}

export interface UpdateThreadInput extends Scoped {
  readonly threadId: string;
  /** `null` clears; absent leaves it. */
  readonly title?: string | null;
  /** Replaced whole (today `agent-memory.ts:970-977`); `null` clears. */
  readonly metadata?: Record<string, unknown> | null;
}

/** The kept port's `listThreads` (§9g.3 (4b)): OFFSET paging, `total` given, `updated_at DESC, thread_id`. */
export interface PortThreadsInput extends Scoped { readonly resourceId?: string; readonly cursor?: string; readonly limit?: number }
export interface PortPage<T> { readonly items: T[]; readonly total: number; readonly nextCursor?: string }

/** One message as the reads return it (today's `MessageRecord`). */
export interface MessageRead {
  readonly threadId: string;
  readonly seq: number;
  readonly role: string;
  readonly message: unknown;
  readonly text?: string;
  readonly embedding?: number[];
  readonly metadata?: Record<string, unknown>;
  readonly ts: number;
}

/** `Memory.getMessagesPage` (§9g.3 (2), PL108b): newest first, `nextBefore` when older rows remain, no total. */
export interface MessagesPageInput extends Scoped { readonly threadId: string; readonly before?: number; readonly limit?: number }
export interface MessagesPage { readonly items: MessageRead[]; readonly nextBefore?: number }

/** Working memory's two scopes (§9g.3 (3) THE TWO SCOPES). */
export type WorkingMemoryScope = { readonly kind: 'thread'; readonly id: string } | { readonly kind: 'subject'; readonly id: string };

/** P7: a merge in code over the current value (undefined when absent), retried on a lost race. */
export interface UpdateWorkingMemoryInput extends Scoped {
  readonly scope: WorkingMemoryScope;
  readonly merge: (current: unknown) => unknown;
  /** The run the update runs in: its `runs` row is read `FOR SHARE` first (R13). */
  readonly runId?: string;
}

/** Today's `Observation` as §9g.3 (4) rebuilds it. */
export interface ObservationRead {
  readonly id: string;
  readonly text: string;
  readonly createdAt: number;
  readonly sourceIds: string[];
  readonly level: number;
  readonly condensed?: boolean;
  readonly fromSeq?: number;
  readonly toSeq?: number;
  readonly threadId?: string;
}

/** The builder's plain read of the thread's counters (P5 step 1). */
export interface OmState { readonly observedSeq: number; readonly observeSeq: number; readonly reflectSeq: number; readonly nextPos: number; readonly incarnation: string }

/** P5 step 3: the observation `observe:<n>` over the block `[fromSeq, toSeq]`. */
export interface CommitObservationInput extends Scoped {
  readonly threadId: string;
  readonly n: number;
  readonly fromSeq: number;
  readonly toSeq: number;
  readonly text: string;
  /** The block's message numbers (level 0's `source_ids`). */
  readonly sourceSeqs: readonly number[];
  /** An observation vector is configured: the row is written `pending` (MB14). */
  readonly vectorPending?: boolean;
}

/** P6: the reflection `reflect:<m>` over the active rows it read (their ids in today's form). */
export interface CommitReflectionInput extends Scoped {
  readonly threadId: string;
  readonly m: number;
  readonly text: string;
  readonly sourceIds: readonly string[];
  readonly fromSeq?: number;
  readonly toSeq?: number;
  readonly vectorPending?: boolean;
}

/** P8, an observation's vector: written once, its row set `done` in the same transaction. */
export interface ObservationVectorInput extends Scoped {
  readonly threadId: string;
  readonly level: 0 | 1;
  readonly seq: number;
  readonly embedding: readonly number[];
  readonly text?: string;
  readonly metadata?: Record<string, unknown>;
  /** The developer's observation-vector namespace (absent: none). */
  readonly namespace?: string;
}

/** P8, a document (the retrieval package's ingest), with today's labels. */
export interface VectorWriteInput extends Scoped {
  readonly vectorId: string;
  readonly embedding: readonly number[];
  readonly text?: string;
  readonly metadata?: Record<string, unknown>;
  readonly namespace?: string;
  readonly subjectId?: string;
  readonly shared?: boolean;
  readonly doc?: string;
  readonly source?: string;
}

/** Today's `VectorMatch` (§9g.3 (5)). */
export interface VectorMatchRead {
  readonly id: string;
  readonly text: string;
  readonly score: number;
  readonly metadata?: Record<string, unknown>;
  readonly namespace?: string;
  readonly owner?: string;
  readonly shared?: true;
  /** With `allOrganizations`: the organization the row is in. */
  readonly orgId?: string;
}

export interface VectorQueryInput extends Scoped {
  readonly embedding: readonly number[];
  readonly topK?: number;
  /** THE NAMESPACE RULE: absent reads every row of the scope; a value reads that partition (`''` matches nothing). */
  readonly namespace?: string;
  readonly visibleTo?: string;
  /** Observation recall (P9): the thread's own vectors only. */
  readonly threadId?: string;
  /** Only the rows with no namespace (the kept port's root partition). */
  readonly noNamespace?: boolean;
  /** The kept port's metadata filter, read in code over the rows (today's `vectorMetadataMatches`). */
  readonly match?: (metadata: unknown) => boolean;
  /** Every organization's rows (the code-only grant `VECTOR_ALL_PARTITIONS`); each match names its organization. */
  readonly allOrganizations?: boolean;
}

/** The kept port's `VectorStore.delete(where)` on the store's rows (every given condition must hold). */
export interface VectorDeleteInput extends Scoped {
  readonly ids?: readonly string[];
  readonly owner?: string;
  readonly namespace?: string;
  readonly noNamespace?: boolean;
  readonly threadId?: string;
  readonly match?: (metadata: unknown) => boolean;
  readonly allOrganizations?: boolean;
}

/** "purge a thread" (§7, P14; today `purgeThread`, `retention.ts:369`). */
export interface PurgeThreadInput extends Scoped {
  readonly threadId: string;
  /** Delete even when a run on the thread is in flight (an abandoned run; an erasure). */
  readonly allowInFlight?: boolean;
  readonly sides?: SidesByRun;
  readonly tombstoneTtlMs?: number;
  /** Each table's delete in batches of this many rows (default 500). */
  readonly batchSize?: number;
}
export interface PurgeThreadAnswer {
  /** The runs deleted, each children first (A6's T-DEL). */
  readonly runs: readonly string[];
  /** The rows the thread step deleted, by table. */
  readonly rows: Readonly<Record<string, number>>;
  /** False: no such thread (no row, no run). */
  readonly found: boolean;
}

/** P12, clone: the source's messages below `:hi`, then its observations, working memory and observation vectors, into a new thread. */
export interface CloneThreadInput extends Scoped {
  readonly srcThreadId: string;
  readonly newThreadId: string;
  /** Today's `resourceId`: the destination's person. A source that names a person is cloned only to that person (MB3). */
  readonly resourceId?: string;
  /** Messages per chunk (default 1,000, TC5). */
  readonly chunk?: number;
}
/** `resumed`: this call went on with a copy an earlier call started; `already`: it was finished, nothing written. */
export interface CopyAnswer { readonly record: ThreadRecordRead; readonly resumed: boolean; readonly already: boolean }

/** One item of an import (today's `MessageAppend`): `seq` given for every item (an export) or for none. */
export interface ImportItem {
  readonly seq?: number;
  readonly role: string;
  readonly content: unknown;
  readonly text?: string;
  readonly embedding?: readonly number[];
  readonly metadata?: Record<string, unknown>;
}
/** P13, import in bounded chunks under an import key (today's batch key). */
export interface ImportMessagesInput extends Scoped {
  readonly threadId: string;
  readonly importKey: string;
  /** Who imports: a new thread's owner by the one shared decision function (§3b.1). */
  readonly caller: Caller;
  readonly items: readonly ImportItem[];
  /** Only with explicit positions into a new thread (an export); today's ids (`obs-<n>`, `obs-r<n>`). */
  readonly observations?: readonly ObservationRead[];
  /** Items per chunk (default 500, CM4). */
  readonly chunk?: number;
  /** The embedder of a chunk's items with a text and no embedding, called before the chunk's transaction (MB16). */
  readonly embed?: (texts: string[]) => Promise<number[][]>;
}

/** The observer's (`observe:<n>`) or the reflector's (`reflect:<m>`) step of a thread (P5 step 2, P6). */
export interface BuilderStepRef extends Scoped {
  readonly threadId: string;
  readonly builder: 'observe' | 'reflect';
  /** `:n` (`om_observe_seq`) or `:m` (`om_reflect_seq`) as the builder read it. */
  readonly n: number;
}
/** THE TRIGGERING RUN (MB20): the run whose memory load started the pass, and its request root. Absent: a pass with no run. */
export interface TriggeringRun { readonly runId: string; readonly requestRootId?: string }
export interface BuilderClaimInput extends BuilderStepRef {
  /** A new token at every take. */
  readonly holdId: string;
  readonly processId?: string;
  readonly trigger?: TriggeringRun;
}
export type BuilderClaimAnswer =
  /** `incarnation`: the thread's token as this claim read it (the late-report key's `:inc`, MD8). */
  | { readonly outcome: 'taken'; readonly attempts: number; readonly incarnation: string }
  /** The step has its answer: no call; the builder uses THAT answer's block. */
  | { readonly outcome: 'answered'; readonly record: unknown; readonly incarnation: string }
  /** The counter moved, or the thread is not `live`: read again. */
  | { readonly outcome: 'moved' }
  /** The triggering run is canceled or gone (MC8): no claim, no call. */
  | { readonly outcome: 'canceled' };
export interface BuilderAnswerInput extends BuilderStepRef {
  readonly holdId: string;
  /** The claim number this writer took (`attempts` as its claim set it). */
  readonly claimNo: number;
  readonly incarnation: string;
  readonly record: object;
  readonly spend?: StepSpend;
  readonly trigger?: TriggeringRun;
}
export type BuilderAnswerAnswer =
  | { readonly outcome: 'won' | 'own' }
  /** Not stored; this call's spend counted once through its late-report row on the triggering run (`counted`: inserted now). */
  | { readonly outcome: 'lost'; readonly counted: boolean }
  /** The triggering run was deleted under the call: its spend went to the root's late-report row (NR10). */
  | { readonly outcome: 'run-deleted'; readonly stored: boolean; readonly counted: boolean };
/** THE LIMIT CHECK (MB20), plain reads before the claim: `ok`, or why no call is made. */
export type BuilderLimit = 'ok' | 'exceeded' | 'canceled' | 'no-run';

/** P9 message recall: thread scope (the run's own thread), or person scope (`subjectId`, the admitted subject). */
export interface RecallInput extends Scoped {
  readonly threadId: string;
  readonly embedding: readonly number[];
  readonly subjectId?: string;
  readonly topK?: number;
  readonly threshold?: number;
  readonly messageRange?: number | { readonly before: number; readonly after: number };
  readonly filter?: Record<string, unknown>;
}
export type RecalledMessage = MessageRead & { readonly score?: number };

/** `sweepThreads` (today `retention.ts:998`): live threads idle past the horizon, purged with NO tombstone. */
export interface SweepThreadsInput extends Scoped {
  /** Which of these runs a living process holds (`SweepRunsInput.living`): one of a thread's, or of the runs under them, keeps the thread. */
  readonly living?: (runs: readonly RunHolders[]) => Promise<ReadonlySet<string>>;
  readonly olderThanMs: number;
  /** The age's clock in epoch milliseconds (today `opts.now`); absent: the store's clock. */
  readonly now?: number;
  readonly limit?: number;
}
export interface SweepThreadsAnswer {
  readonly scanned: number;
  readonly purged: readonly string[];
  readonly keptNoTs: number;
  readonly keptInFlight?: readonly string[];
  readonly orphanThreadState: readonly string[];
}

/** The domain (`store.memory`). */
export interface MemoryOps {
  // the thread
  createThread(i: CreateThreadInput): Promise<{ readonly record: ThreadRecordRead; readonly created: boolean }>;
  getThread(i: Scoped & { readonly threadId: string }): Promise<ThreadRecordRead | undefined>;
  getThreadResource(i: Scoped & { readonly threadId: string }): Promise<string | undefined>;
  threadOwnership(i: Scoped & { readonly threadId: string }): Promise<ThreadOwnershipRead>;
  /** `AgentMemory.listThreads({ resourceId })`: `''` → `[]`; `last_activity_at DESC, thread_id DESC`, whole. */
  listThreads(i: Scoped & { readonly resourceId: string }): Promise<ThreadRecordRead[]>;
  listAllThreads(i: Scoped): Promise<ThreadRecordRead[]>;
  /** The kept port's `MemoryStore.listThreads`. */
  portListThreads(i: PortThreadsInput): Promise<PortPage<ThreadRecordRead>>;
  updateThread(i: UpdateThreadInput): Promise<ThreadRecordRead>;
  assignThreadOwner(i: Scoped & { readonly threadId: string; readonly subjectId: string }): Promise<'assigned' | 'gone'>;
  // messages (beyond A5b's)
  getMessagesPage(i: MessagesPageInput): Promise<MessagesPage>;
  portGetMessages(i: Scoped & { readonly threadId: string; readonly cursor?: string; readonly limit?: number }): Promise<PortPage<MessageRead>>;
  /** The recent window (P10): the last `n` in order. */
  recentMessages(i: Scoped & { readonly threadId: string; readonly n: number }): Promise<MessageRead[]>;
  /** `truncateMessagesAfterSeq?(id, afterSeq)` (P11; `afterSeq = 0` clears the thread): the messages deleted. */
  truncateAfterSeq(i: Scoped & { readonly threadId: string; readonly afterSeq: number }): Promise<number>;
  /** `truncateMessagesAfter(afterIndex)`: the index in the recent window of `recentN` (today `agent-memory.ts:543-558`). */
  truncateAfterIndex(i: Scoped & { readonly threadId: string; readonly afterIndex: number; readonly recentN: number }): Promise<number>;
  // working memory
  getWorkingMemory(i: Scoped & { readonly key: string }): Promise<unknown>;
  setWorkingMemory(i: Scoped & { readonly key: string; readonly data: unknown }): Promise<void>;
  deleteWorkingMemory(i: Scoped & { readonly key: string }): Promise<boolean>;
  updateWorkingMemory(i: UpdateWorkingMemoryInput): Promise<unknown>;
  // observations
  omState(i: Scoped & { readonly threadId: string }): Promise<OmState | undefined>;
  commitObservation(i: CommitObservationInput): Promise<'committed' | 'moved'>;
  commitReflection(i: CommitReflectionInput): Promise<'committed' | 'moved'>;
  getObservations(i: Scoped & { readonly threadId: string }): Promise<ObservationRead[]>;
  putObservations(i: Scoped & { readonly threadId: string; readonly observations: readonly ObservationRead[] }): Promise<void>;
  pendingObservationVectors(i: Scoped & { readonly threadId: string; readonly limit?: number }): Promise<Array<{ level: 0 | 1; seq: number; text: string }>>;
  writeObservationVector(i: ObservationVectorInput): Promise<'written' | 'done' | 'gone'>;
  // vectors
  writeVector(i: VectorWriteInput): Promise<void>;
  queryVectors(i: VectorQueryInput): Promise<VectorMatchRead[]>;
  deleteVectors(i: Scoped & { readonly ids: readonly string[]; readonly namespace?: string }): Promise<number>;
  /** The kept port's `upsert`: a batch in one transaction (refused whole). */
  writeVectors(i: Scoped & { readonly vectors: readonly Omit<VectorWriteInput, 'via' | 'orgId'>[] }): Promise<void>;
  deleteVectorsWhere(i: VectorDeleteInput): Promise<number>;
  /** The length of the vectors the scope's rows hold (today's `assertVectorDimension` reads it), undefined with none. */
  vectorLength(i: Scoped): Promise<number | undefined>;
  // removal
  purgeThread(i: PurgeThreadInput): Promise<PurgeThreadAnswer>;
  /** `purgeThread`'s refusal, read only (nothing marked or deleted): throws what `purgeThread` would refuse with. */
  refusePurgeThread(i: Scoped & { readonly threadId: string; readonly allowInFlight?: boolean }): Promise<void>;
  /** THE THREAD MOVE's half (`purgeThreadState`, W31m): the thread step alone, no run step, no in-flight refusal. */
  purgeThreadState(i: Scoped & { readonly threadId: string }): Promise<number>;
  /**
   * The threads whose scope holds state — thread-scope side and mark rows, their late reports, semantic pairs — whether
   * or not a `threads` row exists (a plain read, in id order). What retention reports as thread state no age-based sweep
   * reaches (`listOrphanThreadState`, `sweepThreads`' `orphanThreadState`) is read from it.
   */
  threadsWithState(i: Scoped): Promise<string[]>;
  /** THE CLEANER OF AN UNFINISHED COPY (MC12): `building` threads idle past the horizon, purged. */
  sweepBuildingThreads(i: Scoped & { readonly horizonMs?: number; readonly limit?: number }): Promise<{ readonly purged: readonly string[] }>;
  /** Thread retention (`sweepThreads`): `purgeThread`'s removal of each idle thread, with no tombstone (THE TOMBSTONE RULE). */
  sweepThreads(i: SweepThreadsInput): Promise<SweepThreadsAnswer>;
  // copies
  /** P12 (today `cloneThread`): resumable; calling it again finishes it. */
  cloneThread(i: CloneThreadInput): Promise<CopyAnswer>;
  /** P13 (a transcript import, today `appendMessagesOnce` with explicit positions): resumable by its key. */
  importMessages(i: ImportMessagesInput): Promise<CopyAnswer>;
  // the builders' steps (P5 step 2, P6, MB20, IN5)
  builderLimit(i: Scoped & { readonly trigger: TriggeringRun }): Promise<BuilderLimit>;
  /**
   * The step's stored answer, a plain read (MB20: "a builder that finds an answer already stored makes no call and checks
   * nothing"), read before THE LIMIT CHECK and the claim; undefined when the step has none.
   */
  builderStepAnswer(i: Scoped & BuilderStepRef): Promise<{ readonly record: unknown } | undefined>;
  claimBuilderStep(i: BuilderClaimInput): Promise<BuilderClaimAnswer>;
  answerBuilderStep(i: BuilderAnswerInput): Promise<BuilderAnswerAnswer>;
  /** IN5: the memoized embedding `proc:vec:<level>:<seq>`; `compute` runs only when none is stored. */
  observationEmbedding(i: Scoped & { readonly threadId: string; readonly level: 0 | 1; readonly seq: number; readonly compute: () => Promise<readonly number[]> }): Promise<number[]>;
  // recall (P9)
  recallMessages(i: RecallInput): Promise<RecalledMessage[]>;
  /** The kept port's `MemoryStore.recall(threadId, embedding, opts)`: `scope: 'resource'` with a `resourceId` is person scope. */
  portRecall(i: Scoped & { readonly threadId: string; readonly embedding: readonly number[]; readonly opts?: RecallOptions }): Promise<RecalledMessage[]>;
}
