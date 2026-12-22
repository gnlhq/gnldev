// The records domain's typed inputs and results (plan A5, its last slice "A5c"; table 2.7a's revision-6 rows): a run's
// records that are `steps` rows of their own kind and are not model steps: "a processor's step" (`proc:<name>`), "a
// processor's report" (`procreport:<name>:<phase>`), "a network's route, veto and step records" (`net:…`), "a score's
// memo" (`proc:eval:<scorer>`) and "record an incident" (`incident:<call>:<source>:<action>`). None has a holder, an
// event or an `ord` ("read a run" does not return them, and no run counter counts them, PL49).
//
// Each write is a FACT (R13): its own transaction, the run's `runs` row share-locked first, then the step's row; none
// is fenced by `attempt_epoch`. A run with no `runs` row gets nothing written (the caller births it first, §8 "a
// primitive's first write under an id nobody began"), and the caller's own value is returned.
import type { Scoped } from '../owners/types.js';

export type { Scoped } from '../owners/types.js';

/** A network record's place (`net:route:<i>`, `net:route:final`, `net:veto:<i>`, `net:step:<i>`). */
export type NetworkKey =
  | { readonly kind: 'route'; readonly iteration: number | 'final' }
  | { readonly kind: 'veto' | 'step'; readonly iteration: number };

/** A decision computed with no row held, then stored first-wins; a lost insert returns the winner's. */
export interface DecisionInput<T> extends Scoped {
  readonly runId: string;
  readonly compute: () => Promise<T>;
}

export interface RecordsOps {
  /** "a processor's step": the stored decision (`{ v }`), else the compute's, first wins; `undefined` is a decision. */
  processorStep<T>(i: DecisionInput<T> & { readonly name: string }): Promise<T>;
  /** "a processor's report": one first-wins insert of `{ v: { name, phase, findings, ts } }`; every error swallowed. */
  recordProcessorReport(i: Scoped & { readonly runId: string; readonly name: string; readonly phase: string; readonly findings: unknown; readonly ts: number }): Promise<void>;
  /** A run's processor reports, by key (`readProcessorReports`). */
  readProcessorReports(i: Scoped & { readonly runId: string }): Promise<{ name: string; phase: string; findings: unknown; ts: number }[]>;
  /** A network record's `v` by its key (plain), or `undefined`; a person's port reads the person's own run only. */
  readNetworkRecord(i: Scoped & { readonly runId: string; readonly key: NetworkKey }): Promise<{ readonly v: unknown } | undefined>;
  /** A route or a step: the stored `v`, else the compute's, first wins (a lost insert returns the winner's). */
  networkRecord<T>(i: DecisionInput<T> & { readonly key: NetworkKey }): Promise<T>;
  /** A veto: ONE insert of `{ v: { replaceResult } }`, its outcome not read (`network.ts:351`). */
  recordNetworkVeto(i: Scoped & { readonly runId: string; readonly iteration: number; readonly replaceResult: unknown }): Promise<void>;
  /**
   * "a score's memo": the stored `v` when its `basis` is this call's, else the scorer's, recorded under the key: a memo
   * of this basis recorded meanwhile wins (its `v` is returned, first wins), one of another basis is replaced.
   */
  scoreMemo<T>(i: DecisionInput<T> & { readonly scorer: string; readonly basis: string }): Promise<T>;
  /** "record an incident": one upsert of `{ v: incident }` by the key (an overwrite); every error swallowed. */
  recordIncident(i: Scoped & { readonly runId: string; readonly toolCallId: string; readonly source: string; readonly action: string; readonly incident: unknown }): Promise<void>;
  /** A run's score memos (`proc:eval:<scorer>` rows), by key: each scorer's name and its memo's `v` (`rebuildMetrics`). */
  readScoreMemos(i: Scoped & { readonly runId: string }): Promise<{ scorer: string; v: unknown }[]>;
  /** A run's incidents, oldest key first (`readIncidents`). */
  readIncidents(i: Scoped & { readonly runId: string }): Promise<unknown[]>;
}
