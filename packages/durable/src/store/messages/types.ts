// The messages domain's typed inputs and results (plan A5b): `messages` and `message_batches` (kind `turn`), the
// WRITE-AHEAD of the user's message with THE FREEZE of the run's input (§3b P1, §8 "write-ahead of the user's message"),
// the input freeze of a run without memory (MC11), THE APPEND MARKERS of a developer's own memory
// (`runs.user_append_state`, `produced_append_state`, §4.1, §9g.3 (2)), and the reads. The completion's half (§3b P2)
// is written by "complete" (endings) through this domain's in-transaction part (sql.ts `appendHalfIn`).
import type { Scoped } from '../owners/types.js';

export type { Scoped } from '../owners/types.js';

/** One message as the model SDK gives it (`content`), with its plain text, embedding and metadata as today. */
export interface MessageInput {
  readonly role: string;
  readonly content: unknown;
  readonly text?: string;
  /** Computed BEFORE the transaction (C2), never inside it. */
  readonly embedding?: readonly number[];
  readonly metadata?: unknown;
  /**
   * A position the caller names (the kept port's `appendMessages` with explicit `seq`, 0.18's replay): the same position
   * with the same message again is a no-op, with another message it is refused naming the position. All of a call's
   * messages name one, or none does.
   */
  readonly seq?: number;
}

/** One half of a turn: its batch key (today `mem-user-appended:<run>`, `mem-appended:<run>`) and its messages. */
export interface TurnHalf { readonly batchKey: string; readonly messages: readonly MessageInput[] }

/** The batch keys of a run's two halves (0.18's journal markers had the same names; the upgrade reads them). */
export const userHalfKey = (runId: string): string => `mem-user-appended:${runId}`;
export const producedHalfKey = (runId: string): string => `mem-appended:${runId}`;
/** The rest of a run's answer, where its produced half already holds the part an older version saved of a turn that failed. */
export const producedRestKey = (runId: string): string => `mem-appended-rest:${runId}`;

/** THE FREEZE (§8; MB11, PL95b, PL98a, PL98b, PL98i): `run_details.input` and its fields, first wins. */
export interface FreezeValues {
  readonly input: unknown;
  readonly memoryLayout?: unknown;
  readonly actor?: string;
  readonly starter?: string;
  readonly origin?: 'host' | 'door';
  readonly workKey?: string;
  readonly workKeyHash?: Uint8Array;
  readonly workScope?: string;
  readonly workScopeKind?: 'resource' | 'org';
  /**
   * The raw input's fingerprint (today `:input.hash`, `run.ts:1149`): `run_details.input_hash` and `input_hash_form`,
   * written by the freeze only where they are still NULL (first wins, as the work key). An agent's raw request
   * fingerprint is form `request` (ruling of 3 Dec 2026 on `16841dd4`; rebuilt as the record's `hash`).
   */
  readonly inputHash?: { readonly hash: Uint8Array | string; readonly form: 'json' | 'args' | 'request' };
}

/** "write-ahead of the user's message" (§3b P1). */
export interface WriteAheadInput extends Scoped {
  readonly runId: string;
  readonly attemptEpoch: number;
  readonly threadId: string;
  readonly user: TurnHalf;
  /** `:cut`, the title a thread with none takes (the first stored user text cut to 80 characters, by the caller's rule). */
  readonly title?: string;
  /**
   * The appended text's taint content hashes (MB11; a content-window taint), MERGED into the thread's `taint_prov`
   * (union, capped, `taint_prov_overflow` past the cap) under the thread's lock, in this transaction.
   */
  readonly taintHashes?: readonly string[];
  readonly freeze?: FreezeValues;
}
export type WriteAheadAnswer =
  /** `stored`: this call wrote the half; `already`: its batch was there (a retry, P3). `frozen`: this call froze the input. */
  | { readonly outcome: 'stored' | 'already'; readonly seqFrom: number; readonly seqTo: number; readonly frozen: boolean }
  | { readonly outcome: 'stale' | 'ended' | 'no-run' | 'thread-not-live' };

/** The input freeze of a run without memory (MC11): its first holder write after the processors. */
export interface FreezeInput extends Scoped { readonly runId: string; readonly attemptEpoch: number; readonly freeze: FreezeValues }
export type FreezeAnswer = 'frozen' | 'kept' | 'stale' | 'ended' | 'no-run';

/** THE APPEND MARKERS of a developer's own memory: a half's two-phase guard (60 s stale takeover). */
export type AppendHalf = 'user' | 'produced';
export interface AppendClaimInput extends Scoped { readonly runId: string; readonly attemptEpoch: number; readonly half: AppendHalf }
/** `claimed`: append now, then `finishAppend`; `busy`: a fresh claim of another attempt; `done`: appended already. */
export type AppendClaimAnswer = 'claimed' | 'busy' | 'done' | 'stale' | 'ended' | 'no-run';
export interface AppendFinishInput extends Scoped { readonly runId: string; readonly half: AppendHalf }

/**
 * A plain append OUTSIDE a run's two halves (EKSIK 5; today `Memory.append(threadId, messages, batchKey?)` of a
 * journal-kept memory, `BasicMemory`, `SemanticMemory`): the messages go to the end of the thread. `batchKey` names the
 * append (a `turn` batch, first wins: the same key again writes nothing) so `retractBatch` can take exactly it back.
 * A thread with no row is created first, staff's (a memory that names no owner holds history nobody owns, as today's
 * owner verdict for such a thread); a thread that is not `live` refuses (`ThreadMissingError`).
 */
export interface AppendPlainInput extends Scoped {
  readonly threadId: string;
  readonly messages: readonly MessageInput[];
  readonly batchKey?: string;
}
/** `stored`: written now; `already`: the batch was there, nothing written. */
export interface AppendPlainAnswer { readonly outcome: 'stored' | 'already'; readonly seqFrom: number; readonly seqTo: number }

export interface MessageRow { readonly seq: number; readonly runId: string | null; readonly role: string; readonly content: unknown; readonly text?: string; readonly embedding?: number[]; readonly metadata?: unknown; readonly createdAtMs: number }
export interface TurnBatchRow { readonly seqFrom: number; readonly seqTo: number }

/** The messages domain (`store.messages`). */
export interface MessagesOps {
  writeAhead(i: WriteAheadInput): Promise<WriteAheadAnswer>;
  freezeInput(i: FreezeInput): Promise<FreezeAnswer>;
  claimAppend(i: AppendClaimInput): Promise<AppendClaimAnswer>;
  finishAppend(i: AppendFinishInput): Promise<'done' | 'not-claimed' | 'no-run'>;
  readAppendState(i: Scoped & { readonly runId: string; readonly half: AppendHalf }): Promise<'none' | 'pending' | 'done' | undefined>;
  /** A thread's messages in its order, from `fromSeq` on (default 1). */
  readMessages(i: Scoped & { readonly threadId: string; readonly fromSeq?: number }): Promise<MessageRow[]>;
  /** "Already appended" (MB11, U3): a half's batch, or undefined. */
  readTurnBatch(i: Scoped & { readonly threadId: string; readonly batchKey: string }): Promise<TurnBatchRow | undefined>;
  /** A plain append (see `AppendPlainInput`). */
  append(i: AppendPlainInput): Promise<AppendPlainAnswer>;
  /**
   * Takes back exactly the batch `batchKey` wrote (today `Memory.retract`): its messages and its identity, in one
   * transaction under the thread's lock. The numbers are not reused. 0 when the batch is absent or the thread is not `live`.
   */
  retractBatch(i: Scoped & { readonly threadId: string; readonly batchKey: string }): Promise<number>;
}
