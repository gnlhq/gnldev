// WHAT A STORED STATE MEANS, ONCE. Every state the store can give a run, a workflow run, a queued job or a trigger,
// and which of eight kinds it is. A reader that has to say "did it finish?" (a page's colour and card, a
// success rate, the event a stream ends with) asks this table instead of comparing with one state and taking every
// other for its opposite: that is how a canceled run was shown as completed.
//
// The tables are EXHAUSTIVE by their type: a state added to one of the unions below does not compile until it has a
// kind here, and a reader that switches over `StateKind` does not compile until it handles a new kind.
//
// This module has no runtime import, so a browser bundle can carry it (`@gnldev/durable/states`; Studio's pages do).
import type { RunStatus } from './contract/journal.js';
import type { WfStatus } from './store/workflow/rules.js';
import type { JobStatus } from './store/queue/types.js';
import type { TriggerStatus } from './store/scheduler/types.js';
import type { ToolJournalRecord } from './journal.js';

/**
 * - `pending`: it has not started, and starts on its own.
 * - `running`: something executes it now.
 * - `waiting`: it stopped before its end and goes on only when it is answered or resumed.
 * - `completed`: it did its work.
 * - `failed`: it ended without doing its work.
 * - `canceled`: it was stopped on purpose.
 * - `replaced`: something else stands for it now (a job moved to an owner).
 * - `uncertain`: whether it did its work is not known. Never count it as done, and never start it again unasked.
 */
export type StateKind = 'pending' | 'running' | 'waiting' | 'completed' | 'failed' | 'canceled' | 'replaced' | 'uncertain';

export type WorkflowState = WfStatus;
export type JobState = JobStatus;
export type TriggerState = TriggerStatus;
/** A tool call's (`ToolJournalRecord.status`). It has no table: what a call's state means depends on the question asked of it. */
export type ToolCallState = ToolJournalRecord['status'];
export type { RunStatus };

/** A run (`RunSummary.status`). An ending (`completed`, `failed`, `canceled`) is the run's own, also while a run it delegated waits (`waitingChildrenText`). */
export const RUN_STATE_KINDS = {
  running: 'running', completed: 'completed', suspended: 'waiting', failed: 'failed', canceled: 'canceled', pending: 'pending',
} as const satisfies Record<RunStatus, StateKind>;

/**
 * WHAT STANDS BESIDE A RUN'S WORD, never instead of it: how many runs it delegated still wait (`RunSummary.waitingChildren`),
 * in words. A run that ended reads its ending; each run that waits is in the waiting list under its own id. Undefined: none.
 */
export function waitingChildrenText(n: number | undefined): string | undefined {
  return n !== undefined && n > 0 ? `${n} delegated run${n === 1 ? '' : 's'} still wait${n === 1 ? 's' : ''}` : undefined;
}

/** A workflow run (`WorkflowRunStatus.status`). `forked`: a copy that is not running; running it makes it a run like any other. */
export const WORKFLOW_STATE_KINDS = {
  forked: 'pending', suspended: 'waiting', paused: 'waiting', completed: 'completed', failed: 'failed', canceled: 'canceled',
} as const satisfies Record<WorkflowState, StateKind>;

/** A queued job. `in-doubt`: its last attempt never reported. `moved`: its owned copy is the job now. */
export const JOB_STATE_KINDS = {
  waiting: 'pending', pending: 'pending', running: 'running', done: 'completed', failed: 'failed', 'in-doubt': 'uncertain', cancelled: 'canceled', moved: 'replaced',
} as const satisfies Record<JobState, StateKind>;

/** A trigger. `paused`: it fires nothing until it is resumed, whatever its next time says. */
export const TRIGGER_STATE_KINDS = {
  pending: 'pending', paused: 'waiting', done: 'completed', failed: 'failed', canceled: 'canceled', removed: 'canceled',
} as const satisfies Record<TriggerState, StateKind>;

/**
 * The kind of a state read as plain text, from one of the tables above; `undefined` for a state the table does not hold
 * (a newer store's). Treat that as "not known", never as completed.
 */
export function stateKindOf(table: Readonly<Record<string, StateKind>>, state: unknown): StateKind | undefined {
  return typeof state === 'string' && Object.hasOwn(table, state) ? table[state] : undefined;
}
