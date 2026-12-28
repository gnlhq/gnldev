// HOW A STATE LOOKS, ONCE. `@gnldev/durable/states` says what each stored state MEANS (its kind); this file says how a
// kind looks (tone, chart colour, glyph) and what a state is called. Every page asks here: a page that compared a status
// with one word and painted the rest the opposite is how a canceled run was shown as a green "ok".
//
// Both tables are exhaustive by their type: a new state in the store, or a new kind, does not compile until it has a
// name and a look here. A state only a NEWER server sends has no kind: it is drawn neutral under its own word, never green.
import {
  JOB_STATE_KINDS, RUN_STATE_KINDS, TRIGGER_STATE_KINDS, WORKFLOW_STATE_KINDS, stateKindOf,
  type JobState, type RunStatus, type StateKind, type TriggerState, type WorkflowState,
} from '@gnldev/durable/states';

export type { JobState, RunStatus, StateKind, TriggerState, WorkflowState };

export type Tone = 'muted' | 'brand' | 'success' | 'warning' | 'info' | 'destructive' | 'model' | 'uncertain';

interface Look {
  tone: Tone;
  /** The bar's fill in a chart: a different one for each kind. */
  fill: string;
  /** The bar's outline, where the fill alone would be close to another kind's. */
  stroke?: string;
  /** The small dot of a list row. */
  dot: string;
  /** Decorative: the state's name is always written beside it. */
  glyph: string;
}

export const KIND_LOOK: Record<StateKind, Look> = {
  completed: { tone: 'success', fill: 'hsl(var(--success))', dot: 'bg-success/60', glyph: '✓' },
  failed: { tone: 'destructive', fill: 'hsl(var(--destructive))', dot: 'bg-destructive', glyph: '✗' },
  running: { tone: 'info', fill: 'hsl(var(--info))', dot: 'bg-info', glyph: '›' },
  waiting: { tone: 'warning', fill: 'hsl(var(--warning))', dot: 'bg-warning', glyph: '⏸' },
  // Not started yet: the waiting colour, hollow in a chart.
  pending: { tone: 'warning', fill: 'hsl(var(--warning) / 0.2)', stroke: 'hsl(var(--warning))', dot: 'border border-warning', glyph: '→' },
  // Stopped on purpose is not an incident: neutral, never red.
  canceled: { tone: 'muted', fill: 'hsl(var(--muted-foreground))', dot: 'bg-muted-foreground/60', glyph: '⊘' },
  replaced: { tone: 'model', fill: 'hsl(var(--muted-foreground) / 0.2)', stroke: 'hsl(var(--muted-foreground))', dot: 'border border-muted-foreground', glyph: '↪' },
  uncertain: { tone: 'uncertain', fill: 'hsl(var(--destructive) / 0.2)', stroke: 'hsl(var(--destructive))', dot: 'border border-destructive', glyph: '?' },
};
const UNKNOWN_LOOK: Look = { tone: 'muted', fill: 'hsl(var(--muted-foreground-dim))', dot: 'border border-border', glyph: '·' };

type StoreState = RunStatus | WorkflowState | JobState | TriggerState;

/** The `common` key each stored state is named by. */
const STATE_LABEL_KEYS: Record<StoreState, string> = {
  pending: 'statusPending', waiting: 'statusQueued', running: 'statusRunning',
  suspended: 'statusSuspended', paused: 'statusPaused',
  completed: 'statusCompleted', done: 'statusCompleted',
  failed: 'statusFailed',
  // The runs' vocabulary spells it with one L, the queue's with two: one decision, one word on the screen.
  canceled: 'statusCancelled', cancelled: 'statusCancelled',
  'in-doubt': 'statusInDoubt', moved: 'statusMoved', forked: 'statusForked', removed: 'statusRemoved',
};

/** Words Studio's own pages use for a state (a workflow step's, a host's) that no store record holds. */
const PAGE_WORDS: Record<string, { kind?: StateKind; key: string }> = {
  in_progress: { kind: 'running', key: 'statusRunning' },
  ok: { kind: 'completed', key: 'statusCompleted' }, success: { kind: 'completed', key: 'statusCompleted' },
  error: { kind: 'failed', key: 'statusFailed' },
  queued: { kind: 'pending', key: 'statusQueued' },
  'needs approval': { kind: 'waiting', key: 'statusNeedsApproval' }, needs_approval: { kind: 'waiting', key: 'statusNeedsApproval' },
  idle: { key: 'statusIdle' }, all: { key: 'statusAll' },
};

const STORE_STATE_KINDS_OF_JOBS: Readonly<Record<string, StateKind>> = JOB_STATE_KINDS;
const STORE_STATE_KINDS: Record<StoreState, StateKind> = { ...RUN_STATE_KINDS, ...WORKFLOW_STATE_KINDS, ...JOB_STATE_KINDS, ...TRIGGER_STATE_KINDS };

/** The word of a job's state on every part of the Jobs page: one the queue holds back and one a worker may take are both `Queued`. */
export const jobWordOf = (state: string): string => (STORE_STATE_KINDS_OF_JOBS[state] === 'pending' ? 'queued' : state);

/** The kind of a state, or `undefined` when this Studio does not know it (then it is neither done nor failed). */
export function kindOf(state: string): StateKind | undefined {
  const s = state.toLowerCase();
  return stateKindOf(STORE_STATE_KINDS, s) ?? PAGE_WORDS[s]?.kind;
}

export function lookOf(state: string): Look {
  const kind = kindOf(state);
  return kind === undefined ? UNKNOWN_LOOK : KIND_LOOK[kind];
}

/** The `common` translation key of a state, or `undefined`: then the state's own word is shown. */
export function labelKeyOf(state: string): string | undefined {
  const s = state.toLowerCase();
  return Object.hasOwn(STATE_LABEL_KEYS, s) ? STATE_LABEL_KEYS[s as StoreState] : PAGE_WORDS[s]?.key;
}

/** Every state a run can be in, in the order the pages list them (the table's own). */
export const RUN_STATES = Object.keys(RUN_STATE_KINDS) as RunStatus[];

/**
 * The share of runs that ended by completing: completed over completed and failed. A run that has not ended, or was
 * canceled, says nothing about success and is left out; `undefined` when no run has ended either way.
 */
export function successRate(byStatus: Readonly<Record<string, number>> | undefined): number | undefined {
  const completed = byStatus?.completed ?? 0;
  const ended = completed + (byStatus?.failed ?? 0);
  return ended > 0 ? completed / ended : undefined;
}
