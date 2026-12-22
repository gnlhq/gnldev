// The cancel domain's rules, the same on every store (plan A6): the run's own child tables a removal deletes, in R13's
// order of a run's own rows, and the columns Z7's DELETION blanks on a call-mode side row it keeps `erased`.

/**
 * A run's own child tables (§7 "purge a run", P7-7: every child table named), deleted by `(org_id, run_id)`, or by
 * `(org_id, 'run', run_id)` where the flag says the table is owned (`steps`, `step_late_reports`). The run's
 * `run_details` and `run_changes` go last (`deleteRootRows`), after THE WINDOW'S ROWS. `trigger_fires` (A8, BL8, BL13) is deleted after them, where the scheduler's tables exist.
 */
export const OWN_TABLES: ReadonlyArray<readonly [table: string, owned: boolean]> = [
  ['run_holds', false], ['run_events', false], ['run_waits', false], ['run_taints', false], ['judge_slots', false],
  ['step_late_reports', true], ['steps', true], ['question_twins', false], ['questions', false], ['call_denials', false],
  ['tool_call_late_reports', false], ['tool_calls', false],
];

/** The personal columns of a side row kept `erased` (§4.4 DELETION: "the other columns blanked as for an erasure"); the holder columns stay (PG1, PH5). */
export const ERASED_BLANK: Readonly<Record<string, null>> = {
  channel: null, identity: null, amounts: null, discriminators: null, canonical: null, embedding: null, embed_model_id: null,
  completed_by_amounts: null, completed_by_channel: null, thread_id: null,
};
