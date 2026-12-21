// The guard decisions in durable-tool.ts (duplicate guard, loop
// detection, maxToolCalls) used to be visible ONLY as a console line, a nudge in the conversation, or
// a thrown error — nothing an operator can query after the fact ("the runtime must at minimum SAY so"
// is weak if the saying evaporates). Every such decision now ALSO lands as a small, queryable
// incident record in the store.
//
// DESIGN (design §8 "record an incident"; 0.18 kept it as the journal record `<runId>:incident:<call>:<source>:<action>`):
// One `steps` row of kind `incident` per call, source and action, its step key `incident:<toolCallId>:<source>:<action>`
//    = IDENTITY: a replay/resume that re-takes the SAME decision (e.g. a still-blocked call re-evaluated on every
//    resume attempt) overwrites the SAME row idempotently → no duplicate spam, no CAS machinery needed.
// INVISIBLE to reader/time-travel/reconstructState (not returned by `readRun`) and deleted with the run — same as
//    the processor report.
// ADVISORY telemetry, never load-bearing: a failed incident write must NEVER break the run
//    (the store's `recordIncident` swallows errors); exactly-once semantics live in the call's own rows, not here.
import { scopeOf } from './store-scope.js';
import { birthBeforeStoreWrite } from './run-identity.js';
import type { Journal } from './journal.js';

/** A guard decision worth an operator's attention — what fired, on which call, and why (verbatim). */
export interface RunIncident {
  at: number;
  /** Which mechanism decided (see limits.ts / durable-tool.ts / taint.ts). */
  // FAZ-7: 'semantic-judge' is its OWN source rather than another semantic-guard action, because the
  // key below is (toolCallId, source, action) — two records the same guard writes for one call with
  // the same action overwrite each other. That is exactly how a de-escalation record was being lost
  // (heyet H16); the scan's counters are now one combined 'semantic-guard' warn, and the judge's
  // own answer lives under this separate source.
  source: 'duplicate-guard' | 'loop-detection' | 'max-tool-calls' | 'taint-guard' | 'semantic-guard' | 'semantic-judge';
  /** What it did: 'warn' executed anyway (named the incident), the rest did not execute the call. */
  action: 'warn' | 'reflect' | 'block' | 'suspend' | 'skip';
  toolName: string;
  toolCallId: string;
  /** The SAME honest message the console/model/error carried — single source of truth, verbatim. */
  message: string;
  detail?: Record<string, unknown>;
}

/**
 * Records one incident (idempotent by its call, source and action — see the design note). Never throws.
 * ACCEPTED BOUND (audit E5): a lost write (the store failed, or the run has no row) makes the incident
 * UNQUERYABLE (readIncidents won't list it), yet the ENFORCEMENT already happened — a 'warn' still executed its
 * effect, a 'reflect'/'block'/'suspend' still took its decision. This is a telemetry gap, NOT a safety gap: the
 * decision itself is durable elsewhere (the call's own row — the 'reflected'/'suspended' state, or, for a block,
 * the absence of any succeeded call), so exactly-once and the audit trail of what the tool DID are intact; only
 * the operator-facing incident annotation is lost. Kept best-effort deliberately (a full CAS/retry here would be
 * load-bearing telemetry — the opposite of the design intent). A host that needs guaranteed incident capture
 * should tee these to its own sink, not rely on the write succeeding.
 */
export async function recordIncident(journal: Journal, runId: string, incident: RunIncident): Promise<void> {
  try {
    const s = await scopeOf(journal, 'recordIncident');
    // A primitive's run not yet born is born by its incident, as 0.18's journal write of it did.
    await birthBeforeStoreWrite(journal, runId);
    await s.store.records.recordIncident({ ...s.at, runId, toolCallId: incident.toolCallId, source: incident.source, action: incident.action, incident });
  } catch {
    // advisory only — a telemetry write must never take the run down with it (the bound above).
  }
}

/** All incidents of a run, oldest first. */
export async function readIncidents(journal: Journal, runId: string): Promise<RunIncident[]> {
  const s = await scopeOf(journal, 'readIncidents');
  const out = (await s.store.records.readIncidents({ ...s.at, runId })) as RunIncident[];
  out.sort((a, b) => (a.at ?? 0) - (b.at ?? 0) || a.toolCallId.localeCompare(b.toolCallId));
  return out;
}
