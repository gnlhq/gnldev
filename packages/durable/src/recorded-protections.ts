// What a run was BORN with, and what every later entry of it holds to (decision K-2).
//
// The protection settings a call gives a run — its limits, its tool policy, its model-step exclusivity, its
// replay disclosure and the step bound of its agent — are a property of the RUN, not of the process or the
// call that happened to start it. They are written with the run's birth, in the same write as its owner record
// (`:input`), and every later entry — an explicit resume, a takeover, an approval that arrives in another
// process, a REST resume, a background task, the continuation it wakes — reads them from there. A later call may
// only TIGHTEN a recorded limit (and the tightening is recorded); what a process's own defaults or preset
// expand to applies to the runs it BEGINS, never to one that already exists. A call that carries nothing
// changes nothing.
//
// A run whose record says it has limits and cannot be read does not continue: it is refused with
// `RunLimitsUnreadableError`, never run unbounded.
import { RunLimitsUnreadableError } from './errors.js';
import type { RunLimits } from './limits.js';
import { limitsFromRecord } from './option-names.js';
import { assertLimitValues } from './limit-values.js';

export type ToolPolicy = 'strict' | 'strict-critical';
export type ReplayDisclosure = 'explain' | 'silent';

/** The settings a run is held to. `limits` is always present on a run born by this release (`{}` = recorded as none). */
export interface RunProtections {
  limits: RunLimits;
  toolPolicy?: ToolPolicy;
  exclusiveModelStep?: { ttlMs?: number };
  replayDisclosure?: ReplayDisclosure;
  /** The agent's step bound (`maxSteps`); the loop of every execution of the run stops there. */
  maxSteps?: number;
}

/** What a call itself carried: only these may touch an existing run (a process's defaults never do). */
export interface CallProtections {
  limits?: RunLimits;
  toolPolicy?: ToolPolicy;
  exclusiveModelStep?: { ttlMs?: number };
  replayDisclosure?: ReplayDisclosure;
}

/** The fields of the owner record that carry the protections. */
export const PROTECTION_FIELDS = ['limits', 'toolPolicy', 'exclusiveModelStep', 'replayDisclosure', 'maxSteps'] as const;

const STEP_BOUND = Symbol.for('@gnldev/durable.stepBound');
/**
 * `stepCountIs(n)` whose number can be read back: the engine records the bound a run's agent was given, so that
 * an execution that is not handed the agent (a takeover in a process whose config differs, an embedded
 * `resumeRun`) holds to the same bound instead of the engine's default.
 * @internal
 */
export function stepBound(n: number): (opts: { steps: { length: number } }) => boolean {
  const f = ({ steps }: { steps: { length: number } }) => steps.length === n;
  (f as unknown as Record<symbol, number>)[STEP_BOUND] = n;
  return f;
}
/** The number a `stepBound` carries; `undefined` for any other stop condition. @internal */
export function stepBoundOf(stopWhen: unknown): number | undefined {
  const n = typeof stopWhen === 'function' ? (stopWhen as unknown as Record<symbol, unknown>)[STEP_BOUND] : undefined;
  return typeof n === 'number' ? n : undefined;
}

/** A run that stopped at its step bound: the breach in the shape of the other limits' (`limitBreachFromSteps`). */
export interface StepBoundBreach { kind: 'maxSteps'; message: string; detail: { kind: 'maxSteps'; value: number; limit: number } }
const STEP_BOUND_BREACH = Symbol.for('@gnldev/durable.stepBoundBreach');
/**
 * Marks `step`, the last of a run, as the one its step bound stopped the run at while the model still asked for tools.
 * A tool limit leaves a sentinel in the step's results; a bound stops no call, so it is told on the step itself (not
 * enumerable: it is in no copy and no record of the step). Whoever reads the steps reads it with the other limits.
 * @internal
 */
export function markStepBoundBreach(step: object, breach: StepBoundBreach): void {
  Object.defineProperty(step, STEP_BOUND_BREACH, { value: breach, enumerable: false, configurable: true });
}
/** @internal */
export function stepBoundBreachOf(step: unknown): StepBoundBreach | undefined {
  return typeof step === 'object' && step !== null ? (step as Record<symbol, StepBoundBreach | undefined>)[STEP_BOUND_BREACH] : undefined;
}

const NUMERIC = ['maxCostUsd', 'maxTokens', 'maxToolCalls', 'maxConcurrency'] as const;

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

/**
 * The `limits` a rebuilt record carries for a run whose limit columns say `limits_source = 'legacy_unreadable'` (ruling
 * K2-1): the 0.18 upgrade found its recorded limits unreadable. A text, so it survives any copy of the record; every
 * reader of the record's limits refuses it, as today's reader refuses the 0.18 record itself.
 */
export const LIMITS_UNREADABLE_AT_UPGRADE = '@gnldev/durable: limits unreadable at the 0.18 upgrade';

/**
 * The `limits` a rebuilt record carries for a run whose limits were recorded and are gone (ruling O-1, 4 Dec 2026): its
 * input is frozen (`run_details.input`), so an agent entry admitted it and recorded its limits in that admission
 * (`limits_source` set), yet the source is NULL now. Every reader refuses it (`RunLimitsUnreadableError`), as an
 * unreadable record: such a run never continues on a process's defaults. Only `legacy_absent` (a 0.18 run born before
 * limits were recorded) has no limits and runs on the process's values.
 */
export const LIMITS_LOST = '@gnldev/durable: the run was born with recorded limits and they are gone';

/**
 * The recorded limits as a record holds them, or a refusal. A record that carries `limits` which is not an
 * object, or whose numeric limits are not numbers, is unreadable: the run would continue under limits nobody
 * can state.
 */
function readLimits(runId: string, raw: unknown, where: string): RunLimits {
  if (raw === LIMITS_UNREADABLE_AT_UPGRADE) throw new RunLimitsUnreadableError(runId, `${where} could not be read when the store was upgraded from 0.18`);
  if (raw === LIMITS_LOST) throw new RunLimitsUnreadableError(runId, `${where} are missing: the run's input is frozen, but its limit columns say nothing (limits_source is NULL)`);
  if (!isObject(raw)) throw new RunLimitsUnreadableError(runId, `${where} is ${raw === null ? 'null' : Array.isArray(raw) ? 'an array' : typeof raw}, not an object`);
  for (const k of NUMERIC) {
    const v = raw[k];
    if (v !== undefined && (typeof v !== 'number' || !Number.isFinite(v) || v < 0)) throw new RunLimitsUnreadableError(runId, `${where}.${k} is not a number`);
  }
  const loop = raw.loopDetection;
  if (loop !== undefined && !isObject(loop)) throw new RunLimitsUnreadableError(runId, `${where}.loopDetection is not an object`);
  return limitsFromRecord(raw as RunLimits)!;
}

/**
 * What the owner record says the run was born with. `undefined` = the record does not say (a run born before
 * limits were recorded with it): the caller then looks at the legacy `cfg:limits` row, and failing that the run
 * has nothing recorded.
 */
export function protectionsOfRecord(runId: string, record: unknown): RunProtections | undefined {
  if (!isObject(record) || !('limits' in record)) return undefined;
  const limits = readLimits(runId, record.limits, 'the recorded limits');
  const out: RunProtections = { limits };
  if (record.toolPolicy === 'strict' || record.toolPolicy === 'strict-critical') out.toolPolicy = record.toolPolicy;
  if (isObject(record.exclusiveModelStep)) out.exclusiveModelStep = record.exclusiveModelStep as { ttlMs?: number };
  if (record.replayDisclosure === 'explain' || record.replayDisclosure === 'silent') out.replayDisclosure = record.replayDisclosure;
  if (typeof record.maxSteps === 'number' && Number.isFinite(record.maxSteps) && record.maxSteps > 0) out.maxSteps = record.maxSteps;
  return out;
}

/** The legacy `cfg:limits` row of a run born before limits were recorded with it. */
export function protectionsOfLegacyRow(runId: string, row: unknown): RunProtections | undefined {
  return row === undefined ? undefined : { limits: readLimits(runId, row, 'the frozen limits (cfg:limits)') };
}

const smaller = (a: number | undefined, b: number | undefined): number | undefined => (a === undefined ? b : b === undefined ? a : Math.min(a, b));

/**
 * `recorded` tightened by `call`: a number limit becomes the smaller of the two, a limit the run does not have
 * is taken from the call, and every other setting keeps the recorded value (a call cannot loosen it, and the
 * kinds the server alone may set are not the request's to change). A call whose limits carry a value that is not a
 * limit is refused (`InvalidLimitsError`), so the result never holds NaN or null.
 */
export function tightenLimits(recorded: RunLimits, call: RunLimits | undefined): RunLimits {
  if (!call) return recorded;
  // A value that is not a limit never reaches `Math.min` (NaN) or the record (`null`): it is refused with the typed error.
  assertLimitValues('the call\'s limits', call);
  const out: Record<string, unknown> = { ...recorded };
  for (const k of NUMERIC) {
    const v = smaller(recorded[k], call[k]);
    if (v !== undefined) out[k] = v;
  }
  if (call.loopDetection) {
    const maxRepeats = smaller(recorded.loopDetection?.maxRepeats, call.loopDetection.maxRepeats);
    out.loopDetection = {
      ...(recorded.loopDetection ?? {}),
      ...(recorded.loopDetection?.onRepeat === undefined && call.loopDetection.onRepeat !== undefined ? { onRepeat: call.loopDetection.onRepeat } : {}),
      ...(maxRepeats !== undefined ? { maxRepeats } : {}),
    };
  }
  for (const k of Object.keys(call) as (keyof RunLimits)[]) {
    if ((NUMERIC as readonly string[]).includes(k) || k === 'loopDetection') continue;
    if (out[k] === undefined && call[k] !== undefined) out[k] = call[k];
  }
  return out as RunLimits;
}

/** A stable text of a value, for "did anything change". */
export const canon = (v: unknown): string => JSON.stringify(v, (_k, x) => (isObject(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : x));
