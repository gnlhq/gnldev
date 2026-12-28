// The cancel domain's rules, the same on every store (plan A6): the run's own child tables a removal deletes, in R13's
// order of a run's own rows, and the columns Z7's DELETION blanks on a call-mode side row it keeps `erased`.

import type { WaitsFor } from './types.js';

/** A table whose rows a run's removal deletes: `of` is its column that names the run, `index` the one that finds them where it is not the primary key. */
export interface RemovedTable { readonly table: string; readonly of: 'run_id' | 'owner_id' | 'scope_id' | 'request_root_id' | 'family_root_id'; readonly index?: string }

/**
 * THE TABLES OF A RUN'S REMOVAL (§7 "purge a run", P7-7: every child table named), in R13's order: its own rows (its
 * steps and their late reports by owner), a fire's row with its run (`trigger_fires`, where the scheduler's tables
 * exist: BL8, BL13), what its request and its own scope hold (W30 and its marks; no request or scope but a run's own bears
 * its id), its request's totals and slots, its family's `ext_records`, its details and its feed row.
 */
export const REMOVED_TABLES: readonly RemovedTable[] = [
  { table: 'run_holds', of: 'run_id' }, { table: 'run_events', of: 'run_id' }, { table: 'run_waits', of: 'run_id' }, { table: 'run_taints', of: 'run_id' }, { table: 'judge_slots', of: 'run_id' },
  { table: 'step_late_reports', of: 'owner_id' }, { table: 'steps', of: 'owner_id' }, { table: 'question_twins', of: 'run_id' }, { table: 'questions', of: 'run_id' }, { table: 'call_denials', of: 'run_id' },
  { table: 'tool_call_late_reports', of: 'run_id', index: 'tool_call_late_reports_run' }, { table: 'tool_calls', of: 'run_id', index: 'tool_calls_run' }, { table: 'trigger_fires', of: 'run_id', index: 'trigger_fires_run' },
  { table: 'call_claims', of: 'scope_id', index: 'call_claims_scope' }, { table: 'tool_call_late_reports', of: 'scope_id', index: 'tool_call_late_reports_scope' },
  { table: 'request_totals', of: 'request_root_id' }, { table: 'request_slots', of: 'request_root_id' }, { table: 'ext_records', of: 'family_root_id', index: 'ext_records_family' },
  { table: 'run_details', of: 'run_id' }, { table: 'run_changes', of: 'run_id' },
];
/**
 * A TREE TOO LARGE FOR ONE TRANSACTION: these go with its `runs` rows, being read by no run (a hold, a fire, the feed); the
 * others follow, `run_details` last: it is the mark that rows are left (paths.ts `finishRemoval`).
 */
const NOW: ReadonlySet<string> = new Set(['run_holds', 'trigger_fires', 'run_changes']);
export const NOW_TABLES: readonly RemovedTable[] = REMOVED_TABLES.filter((x) => NOW.has(x.table));
export const LATER_TABLES: readonly RemovedTable[] = REMOVED_TABLES.filter((x) => !NOW.has(x.table) && x.table !== 'run_details');

/** What runs wait for, told from their rows the same way on every store (`CancelEngine.waitsFor`). */
export function waitsTally() {
  const all = new Map<string, Set<WaitsFor>>();
  const put = (runId: string, w: WaitsFor): void => { const has = all.get(runId); if (has) has.add(w); else all.set(runId, new Set([w])); };
  return {
    all,
    /** An open `questions` row. A `nested` one repeats its child's, which says what is asked; one answered waits for the run to be resumed. */
    question(runId: string, kind: string, status: string): void {
      if (kind === 'outcome') put(runId, 'effect');
      else if (kind !== 'nested') put(runId, status === 'pending' ? 'approval' : 'resume');
    },
    /** A call or a workflow's step that awaits a person's answer (R21). */
    call(runId: string): void { put(runId, 'effect'); },
    /** A `run_waits` row still `waiting`. */
    wait(runId: string, kind: string | null): void { put(runId, kind === 'time' ? 'timer' : kind === 'event' ? 'event' : 'resume'); },
  };
}

/** The personal columns of a side row kept `erased` (§4.4 DELETION: "the other columns blanked as for an erasure"); the holder columns stay (PG1, PH5). */
export const ERASED_BLANK: Readonly<Record<string, null>> = {
  channel: null, identity: null, amounts: null, discriminators: null, canonical: null, embedding: null, embed_model_id: null,
  completed_by_amounts: null, completed_by_channel: null, thread_id: null,
};
