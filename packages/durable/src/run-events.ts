// THE RUN'S EVENT LOG — every step of a run, as the caller sees it, in the run's own journal.
//
// A run that executes detached from its caller is followed through this log: the process executing it
// appends, any process serves a reader from a cursor (`seq`). The log is the store's `run_events` rows of
// the run (scoped and erased with the run); a 0.18 store's `<runId>:ev:<seq>` keys are moved there by
// `gnl upgrade`, and nothing here reads them.
//
// An append is a first-writer-wins claim of its sequence number: two executors of one run (which the
// execution record exists to prevent) cannot both write event N — the second learns it lost the run.
import { runRecordPrefix } from './run-id-grammar.js';
import type { Journal } from './journal.js';
import { scopeOf } from './store-scope.js';
import type { RunEventRead } from './store/reads/types.js';

/** One event of a run. `kind` is the agent stream's event name, or `status` (the short state). */
export interface RunEvent {
  /** The schema version (event-codec.ts). Absent on events written before it was introduced. */
  v?: number;
  seq: number;
  kind: string;
  data: unknown;
  /** The model step this event belongs to (-1 before the first step). */
  step: number;
  at: number;
  /**
   * Only on a delta a reader receives LIVE from the executing process, before the segment is written: how
   * much of event `seq + 1`'s text the reader now holds. Its cursor is then `seq` + this offset.
   */
  offset?: number;
}

/** A reader's cursor as a door carries it (`Last-Event-ID`): `seq`, or `seq.offset` mid-segment. */
export function formatCursor(seq: number, offset = 0): string {
  return offset ? `${seq}.${offset}` : String(seq);
}

/** A reader's place in a run's event log: after event `seq`, holding `offset` characters of the next. */
export interface RunCursor { seq: number; offset: number }

const CURSOR_TEXT = /^(\d+)(?:\.(\d+))?$/;
const place = (n: number) => Number.isSafeInteger(n) && n >= 0;

/**
 * The cursor `formatCursor` wrote (a number is a plain `seq`); undefined when it is not one. THE grammar,
 * in one place: whatever this accepts, `formatCursor` writes back as the same cursor — every part a safe
 * integer. A longer number used to pass (`99999999999999999999999` read as 1e23, written back as
 * '1e+23', which no reader takes), and the follow then started over from 0 (release audit A8).
 */
export function parseCursor(raw: unknown): RunCursor | undefined {
  if (typeof raw === 'number') return place(raw) ? { seq: raw, offset: 0 } : undefined;
  const m = typeof raw === 'string' ? CURSOR_TEXT.exec(raw) : null;
  if (!m) return undefined;
  const seq = Number(m[1]);
  const offset = m[2] === undefined ? 0 : Number(m[2]);
  return place(seq) && place(offset) ? { seq, offset } : undefined;
}

/** A cursor that is not one `formatCursor` writes: refused, never read as "from the start". */
export class InvalidCursorError extends Error {
  readonly code = 'invalid_cursor';
  constructor(raw: unknown) {
    super(`@gnldev/durable: '${String(raw).slice(0, 40)}' is not a run cursor — a cursor is an event's seq, or seq.offset mid-answer, as cursor() / Last-Event-ID gave it`);
    this.name = 'InvalidCursorError';
  }
}

/** A reader's cursor, given or not: absent is the start; one that is not a cursor is refused. */
export function readCursor(raw: unknown): RunCursor {
  if (raw === undefined) return { seq: 0, offset: 0 };
  const c = parseCursor(raw);
  if (!c) throw new InvalidCursorError(raw);
  return c;
}

/**
 * The short state a client shows like a notification. `step-retry` is not a state: it tells a reader
 * to discard what it holds of step `data.step` — a process that took the run over produces that
 * step again (its model output may differ from the cut one; its tool results come from the journal).
 */
/**
 * `waiting-outcome`: a call reached its retry ceiling with its outcome unknown (OutcomeUnknownError) — the
 * run waits for the call's result and continues from it (detached.ts). Not an ending: it is a pause, like
 * `waiting-approval`.
 */
export type RunState = 'running' | 'tool' | 'waiting-approval' | 'waiting-outcome' | 'completed' | 'failed' | 'canceled' | 'released';

const SEQ_WIDTH = 10;
/** A 0.18 store's journal key of event `seq` (`<runId>:ev:<seq>`): read only by `gnl upgrade`, which moves it onto `run_events`. */
export const runEventPrefix = (runId: string): string => runRecordPrefix(runId, 'ev');
export const runEventKey = (runId: string, seq: number): string => `${runEventPrefix(runId)}${String(seq).padStart(SEQ_WIDTH, '0')}`;

const asEvent = (e: RunEventRead): RunEvent => ({ v: e.v, seq: e.seq, kind: e.kind, data: e.data, step: e.step ?? -1, at: e.at });

/**
 * Appends event `seq` on the store ("append a run event", `run_events`, first wins on `(org_id, run_id, seq)`) — false
 * when it is already there (another executor wrote it: this one lost the run). The event's `at` is the store's clock at
 * the write. A journal with no store port is refused (StorePortMissingError).
 */
export async function appendRunEvent(journal: Journal, runId: string, ev: RunEvent): Promise<boolean> {
  const s = await scopeOf(journal, 'appendRunEvent');
  const event = { kind: ev.kind, ...(ev.data !== undefined ? { data: ev.data } : {}), step: ev.step };
  return (await s.store.toolCalls.appendRunEvent({ ...s.at, runId, seq: ev.seq, event })) === 'appended';
}

/** The events after `after`, in order (one store read). */
export async function readRunEvents(journal: Journal, runId: string, after = 0, limit = 1_000): Promise<RunEvent[]> {
  const s = await scopeOf(journal, 'readRunEvents');
  return (await s.store.reads.readRunEvents({ ...s.at, runId, after, limit })).map(asEvent);
}

/** The events before `before` (all, when absent), newest first: a reader walking the log backwards, a page at a time. */
export async function readRunEventsBack(journal: Journal, runId: string, before: number | undefined, limit = 64): Promise<RunEvent[]> {
  const s = await scopeOf(journal, 'readRunEvents');
  if (before === undefined) {
    const last = await s.store.reads.lastRunEvent({ ...s.at, runId });
    if (!last) return [];
    before = last.seq + 1;
  }
  return before <= 1 ? [] : (await s.store.reads.readRunEvents({ ...s.at, runId, before, limit })).map(asEvent);
}

/** The last event written (undefined for a run with none). */
export async function lastRunEvent(journal: Journal, runId: string): Promise<RunEvent | undefined> {
  const s = await scopeOf(journal, 'lastRunEvent');
  const last = await s.store.reads.lastRunEvent({ ...s.at, runId });
  return last ? asEvent(last) : undefined;
}

/** A status event that ends a reader's follow: the run is over (or, with `untilPause`, waits on a human). */
export function endsFollow(ev: RunEvent, untilPause = false): boolean {
  if (ev.kind !== 'status') return false;
  const state = (ev.data as { state?: RunState }).state;
  return state === 'completed' || state === 'failed' || state === 'canceled' || (untilPause && (state === 'waiting-approval' || state === 'waiting-outcome'));
}
