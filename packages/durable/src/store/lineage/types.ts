// The lineage domain's typed inputs and results (plan A5, its last slice "A5c": "fork a run" and "hand a run over to
// its next period", §8). Both are BIRTHS OF A RUN FROM ANOTHER: the new run's birth is a BIRTH RECORD written through
// A2's THE TOMBSTONE CHECK, its owner the source's, and what it carries from the source is written after it, in
// separate transactions, as today's writes are separate.
//
// Every operation takes `via` (the store, a handle, or a view; the store itself when absent) and reads its
// organization from that object's BOUND PORT (owners/types.ts head). Both DECIDE (a birth), so a person's port is
// refused.
import type { RunCostOptions } from '../../contract/store-shapes.js';
import type { Scoped } from '../owners/types.js';
import type { RunEntry } from '../steps/types.js';

export type { Scoped } from '../owners/types.js';

/** How a new run's id is chosen when the caller names none: the engine's spelling of candidate `n` (from 1), or `undefined` past the last. */
export type IdCandidates = (n: number) => string | undefined;

/** "fork a run" (§8 "fork a run: the birth and the copy"; today `forkRun`, `time-travel.ts:304`). */
export interface ForkRunInput extends Scoped {
  readonly sourceRunId: string;
  /** The source's first `step` model steps are copied (none for 0). */
  readonly step: number;
  /** The caller's id (judged by `gate` like any caller's id); else the first free candidate of `candidates`. */
  readonly newRunId?: string;
  /** Today's `pickForkRunId` spelling (`run1_<d>#fork-<n>`, or the one `<source>:fork:<ms>` of a raw source). */
  readonly candidates?: IdCandidates;
  /** THE RUN-ID GATE of the fork's id (the engine's, as `birthIfMissing`'s); asked before the birth's transaction. */
  readonly gate?: (runId: string) => Promise<void>;
  /** The digest a `tool-call` part's input gives (today `argsHash(parseModelInput(input))`): finds a call kept in args mode. */
  readonly argsHashOf: (toolName: string, input: unknown) => string;
  /** The prices the run counters are seeded with (today's `seedFromHistory` options). */
  readonly costs?: RunCostOptions;
}

/** Today's `ForkResult`. */
export interface ForkResult {
  readonly newRunId: string;
  readonly copiedModel: number;
  readonly copiedTool: number;
}

/** What the source gives the next period's seed, read with no row held (§8 "hand a run over" (3)). */
export interface RolloverSource {
  readonly runId: string;
  /** The source's steps and calls as "read a run" returns them. */
  readonly entries: readonly RunEntry[];
  /** The source's `run_details.input`, as stored. */
  readonly input: unknown;
}

/** The next period's seed, built by the engine from the source (today `reconstructState`, `carry`, `rawInputFingerprint`). */
export interface RolloverSeed {
  /** The seed's `messages` (the period's frozen input carries them, with the source's `system`, `actor`, `origin`). */
  readonly messages: readonly unknown[];
  /** The seed's fingerprint and its form, as admission writes it (`input_hash`, `input_hash_form`). */
  /** `request`: an agent request's fingerprint (`rawInputFingerprint`, read back as the record's `hash`). */
  readonly inputHash: { readonly hash: string | Uint8Array; readonly form: 'json' | 'args' | 'request' };
}

/** "hand a run over to its next period" (§8; today `rolloverRun`, `rollover.ts:186`). */
export interface RolloverInput extends Scoped {
  readonly sourceRunId: string;
  readonly newRunId?: string;
  /** Today's `pickNextRunId` spelling (`run1_<d>#<n>`, `<base>@<n>`). */
  readonly candidates?: IdCandidates;
  readonly gate?: (runId: string) => Promise<void>;
  /** The seed, computed with no row held (it may call a model: today's `carry`). */
  readonly seed: (source: RolloverSource) => Promise<RolloverSeed>;
}

/** Today's `RolloverResult`. */
export interface RolloverResult {
  readonly newRunId: string;
  readonly seededMessages: number;
  readonly messages: unknown[];
}

/** The lineage domain (`store.lineage`). */
export interface LineageOps {
  /** "fork a run": the source checked, THE BIRTH FIRST (a birth record), then THE COPY row by row, first wins, then the request. */
  forkRun(i: ForkRunInput): Promise<ForkResult>;
  /** "hand a run over to its next period": the decided handoff, the source, the birth, the marker, the winner's seed. */
  rolloverRun(i: RolloverInput): Promise<RolloverResult>;
}
