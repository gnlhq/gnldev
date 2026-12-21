// THE PORT of the new store layer: the `Store` type, one member per domain (A1 lands `schema`; each later
// package adds its own), the key ring, and `ping()`. Exported from no entry point in phase A (R20).
import type { KeyRing } from './keys.js';
import type { LockLog, TransactionLocks } from './lock-record.js';
import type { MongoEngine } from './mongo-engine.js';
import type { OwnersOps } from './owners/types.js';
import type { AdmissionOps } from './admission/types.js';
import type { ToolCallsOps } from './tool-calls/types.js';
import type { StepsOps } from './steps/types.js';
import type { EndingsOps } from './endings/types.js';
import type { MessagesOps } from './messages/types.js';
import type { MetricsOps } from './metrics/types.js';
import type { LineageOps } from './lineage/types.js';
import type { RecordsOps } from './records/types.js';
import type { CancelOps } from './cancel/types.js';
import type { WorkflowOps } from './workflow/types.js';
import type { QueueOps } from './queue/types.js';
import type { SchedulerOps } from './scheduler/types.js';
import type { SystemOps } from './system/types.js';
import type { EventsOps } from './events/types.js';
import type { MemoryOps } from './memory/types.js';
import type { ErasureOps } from './erasure/types.js';
import type { AdoptionOps } from './adoption/types.js';
import type { ReadsOps } from './reads/types.js';
import type { SchemaOps } from './schema/types.js';
import type { SqlEngine } from './sql-dialect/dialect.js';

export type StoreKind = 'postgres' | 'mysql' | 'mariadb' | 'sqlite' | 'mongodb';

export interface Store {
  /** The store's kind, as the server is (a `mysql` store on a MariaDB server is `mariadb`). */
  readonly kind: StoreKind;
  /** The schema domain (A1): package-gated creation, `store_facts`, `schema_migrations`. */
  readonly schema: SchemaOps;
  /** The owners domain (A2): organizations, the marks, the budget, run tombstones, extension records. */
  readonly owners: OwnersOps;
  /** The admission domain (A3): the birth of a run, its `runs` row and what its first transaction writes. */
  readonly admission: AdmissionOps;
  /** The tool-calls domain (A4): a run's tool calls, seats, slots, events, taints, judge slots, the loop chain. */
  readonly toolCalls: ToolCallsOps;
  /** The steps domain (A5): a run's model steps, their late reports, its waits, the takeover, the fail, the resume, the run read. */
  readonly steps: StepsOps;
  /** The endings domain (A5b): "complete" with its message half, THE ENDING PACKAGE's final level, the executor's record after an ending. */
  readonly endings: EndingsOps;
  /** The messages domain (A5b): the write-ahead of the user's message, the input freeze, the append markers, the reads. */
  readonly messages: MessagesOps;
  /** The metrics domain (A5b): `org_usage`, `daily_stats`, `daily_scores`, "count a run's scores". */
  readonly metrics: MetricsOps;
  /** The lineage domain (A5c): "fork a run" and "hand a run over to its next period", births of a run from another. */
  readonly lineage: LineageOps;
  /** The records domain (A5c): a processor's step and report, a network's records, a score's memo, an incident. */
  readonly records: RecordsOps;
  /** The cancel domain (A6): cancel in two steps and its cascade, "purge a run", the retention and tombstone sweeps. */
  readonly cancel: CancelOps;
  /** The workflow domain (A6): a workflow's steps, retries, suspends, resumes, cancels, status and forks. */
  readonly workflow: WorkflowOps;
  /** The queue domain (A7): jobs, lanes, the kinds' slots, worker presence, and the batches with their tombstones. */
  readonly queue: QueueOps;
  /** The scheduler domain (A8): triggers, their fires, the fire hold, the reclaim pass, retention, "release held runs". */
  readonly scheduler: SchedulerOps;
  /** The system domain (A10): audit rows, suggestions and their evidence. */
  readonly system: SystemOps;
  /** The events domain (A12): topics, consumers, delivery rows, dead letters, retention. */
  readonly events: EventsOps;
  /** The conversation-and-memory domain (A11): threads, messages' reads, truncation, working memory, observations and their builder steps, vectors, recall, clone, import, the thread purge and sweep. */
  readonly memory: MemoryOps;
  /** The read side (A14): the published reads (runs, threads, the inbox, usage, jobs, metrics, records, `gnl pending`) through THE ORGANIZATION FROM THE BOUND PORT. */
  readonly reads: ReadsOps;
  /** The erasure domain (A13): "erase a person" and "purge an organization" whole, the receipts, THE KEY's boot check. */
  readonly erasure: ErasureOps;
  /** The adoption domain (B14b): the root scope's rows into one organization, in one transaction (`gnl adopt-org`). */
  readonly adoption: AdoptionOps;
  /** THE KEY: the key ids, the digests, the claim key. */
  readonly keys: KeyRing;
  /** One cheap read: the store answers, or this rejects (IN6; `/ready` asks it). */
  ping(): Promise<void>;
  close(): Promise<void>;
}

/** A store's connection: one of the three SQL dialects, or MongoDB. */
export type Engine = SqlEngine | MongoEngine;

const engines = new WeakMap<Store, Engine>();

/** @internal — the store layer's own modules and its tests reach the connection of a store through this. */
export function bindEngine(store: Store, engine: Engine): Store {
  engines.set(store, engine);
  return store;
}

/** @internal — the connection a store was opened on. */
export function engineOf(store: Store): Engine {
  const e = engines.get(store);
  if (!e) throw new TypeError('@gnldev/durable: not a store opened by openStore');
  return e;
}

/** THE LOCK RECORD of a store's transactions from now on (every attempt of each), until `stop()`. */
export function observeLocks(store: Store): { readonly transactions: TransactionLocks[]; stop(): void } {
  return (engineOf(store).log as LockLog).observe();
}
