// The VALUES of a run's limits, checked where they enter (decision K-2, K2-12).
//
// A number limit is a finite number above 0; a count (`maxToolCalls`, `loopDetection.maxRepeats`, an agent's
// `maxSteps`) is a whole number above 0. Every other field of `RunLimits` is held to its own type too: an action
// or a scope outside the ones the engine knows, a flag that is not a boolean, an object form with a part it cannot take. Anything else — a string, a numeric string, an object, NaN, Infinity,
// zero, a negative number, a fraction where a count belongs — is not a limit. It used to travel on: `Math.min(120,
// "x")` is NaN, a NaN limit never trips, and the run finished unbounded with `null` written into its record. It is
// refused instead, before anything is written (`InvalidLimitsError`, code `invalid_limits`; 400 over REST).
import { InvalidLimitsError } from './errors.js';

/** The number limits of a run (`RunLimits`), and which of them count whole things. */
const NUMBER_LIMITS = [
  ['maxCostUsd', false], ['maxTokens', false], ['maxToolCalls', true], ['maxConcurrency', false],
] as const;

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

/**
 * Plain data: an object made by `{}` / `JSON.parse` / `Object.create(null)` whose properties are all OWN DATA properties.
 * A getter, or an inherited limit (`Object.create({ maxToolCalls: 2 })`, a class whose prototype holds it), reads
 * differently each time or only to some readers (the record writer copies own properties; the checks read through the
 * prototype), so what is validated need not be what is run or written (K2-26).
 */
function plainProblem(name: string, v: Record<string, unknown>): string | undefined {
  const proto = Object.getPrototypeOf(v);
  if (proto !== Object.prototype && proto !== null) return `\`${name}\` must be a plain object (not a class instance or an object with a prototype)`;
  for (const [k, d] of Object.entries(Object.getOwnPropertyDescriptors(v))) {
    if (!('value' in d)) return `\`${name}.${k}\` must be a plain value, not a getter or setter`;
  }
  return undefined;
}
const shown = (v: unknown): string => (typeof v === 'string' ? JSON.stringify(v.slice(0, 40)) : typeof v === 'number' ? String(v) : Array.isArray(v) ? 'an array' : v === null ? 'null' : `a${typeof v === 'object' ? 'n object' : ` ${typeof v}`}`);

function numberProblem(name: string, v: unknown, whole: boolean): string | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) return `\`${name}\` must be a finite number above 0, got ${shown(v)}`;
  if (whole && !Number.isInteger(v)) return `\`${name}\` must be a whole number, got ${shown(v)}`;
  return undefined;
}

/** Why `limits` is not a set of limits, or `undefined` when every value in it is one. Names are not checked here (`refuseRunLimitNames`). */
export function limitValueProblem(limits: unknown): string | undefined {
  if (limits === undefined || limits === null) return undefined;
  if (!isObject(limits)) return `\`limits\` must be an object, got ${shown(limits)}`;
  const plain = plainProblem('limits', limits);
  if (plain) return plain;
  for (const [k, whole] of NUMBER_LIMITS) {
    const p = numberProblem(`limits.${k}`, limits[k], whole);
    if (p) return p;
  }
  const loop = limits.loopDetection;
  if (loop !== undefined) {
    if (!isObject(loop)) return `\`limits.loopDetection\` must be an object, got ${shown(loop)}`;
    const plainLoop = plainProblem('limits.loopDetection', loop);
    if (plainLoop) return plainLoop;
    const p = numberProblem('limits.loopDetection.maxRepeats', loop.maxRepeats, true);
    if (p) return p;
    const r = choiceProblem('limits.loopDetection.onRepeat', loop.onRepeat, LOOP_ON_REPEAT);
    if (r) return r;
  }
  const dup = limits.sideEffectDuplicates;
  if (dup !== undefined) {
    const p = dupProblem('limits.sideEffectDuplicates', dup);
    if (p) return p;
  }
  return choiceProblem('limits.taintedSideEffects', limits.taintedSideEffects, TAINTED_ACTIONS)
    ?? choiceProblem('limits.taintScope', limits.taintScope, SCOPES)
    ?? choiceProblem('limits.taintLifetime', limits.taintLifetime, ['persistent', 'content-window'])
    ?? (limits.strict !== undefined && typeof limits.strict !== 'boolean' ? `\`limits.strict\` must be true or false, got ${shown(limits.strict)}` : undefined);
}

const LOOP_ON_REPEAT = ['block', 'reflect'] as const;
const DUP_ACTIONS = ['off', 'warn', 'reflect', 'block', 'suspend', 'skip'] as const;
const DUP_STRINGS = ['off', 'warn', 'reflect', 'block', 'suspend'] as const;
const TAINTED_ACTIONS = ['off', 'warn', 'reflect', 'block', 'suspend', 'approve', 'confirm'] as const;
const SCOPES = ['run', 'thread'] as const;
const EFFECT_CLASSES = ['transactional', 'notification', 'idempotent-write', 'delete', 'external-api'] as const;

function choiceProblem(name: string, v: unknown, allowed: readonly string[]): string | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== 'string' || !allowed.includes(v)) return `\`${name}\` must be one of ${allowed.map((a) => `'${a}'`).join(', ')}, got ${shown(v)}`;
  return undefined;
}

/** One cell of the duplicate policy: `{ action, scope?, ttlMs? }`. */
function dupSpecProblem(name: string, spec: unknown): string | undefined {
  if (!isObject(spec)) return `\`${name}\` must be an object { action, scope?, ttlMs? }, got ${shown(spec)}`;
  const plainSpec = plainProblem(name, spec);
  if (plainSpec) return plainSpec;
  if (spec.action === undefined) return `\`${name}.action\` is required`;
  return choiceProblem(`${name}.action`, spec.action, DUP_ACTIONS)
    ?? choiceProblem(`${name}.scope`, spec.scope, SCOPES)
    ?? numberProblem(`${name}.ttlMs`, spec.ttlMs, false);
}

/** `semantic` is an object (its closures and its qualification are checked where the layer is set up). */
function semanticProblem(name: string, v: unknown): string | undefined {
  return v === undefined || isObject(v) ? undefined : `\`${name}\` must be an object, got ${shown(v)}`;
}

function dupProblem(name: string, dup: unknown): string | undefined {
  if (typeof dup === 'string') return choiceProblem(name, dup, DUP_STRINGS);
  if (!isObject(dup)) return `\`${name}\` must be an action or an object, got ${shown(dup)}`;
  const plainDup = plainProblem(name, dup);
  if (plainDup) return plainDup;
  if ('byClass' in dup) {
    const by = dup.byClass;
    if (!isObject(by)) return `\`${name}.byClass\` must be an object of effect classes, got ${shown(by)}`;
    const plainBy = plainProblem(`${name}.byClass`, by);
    if (plainBy) return plainBy;
    for (const [cls, spec] of Object.entries(by)) {
      if (!(EFFECT_CLASSES as readonly string[]).includes(cls)) return `\`${name}.byClass\` names '${cls.slice(0, 40)}', which is not an effect class (${EFFECT_CLASSES.join(', ')})`;
      const p = dupSpecProblem(`${name}.byClass.${cls}`, spec);
      if (p) return p;
    }
    if (dup.default !== undefined) { const p = dupSpecProblem(`${name}.default`, dup.default); if (p) return p; }
    return semanticProblem(`${name}.semantic`, dup.semantic);
  }
  if (dup.action === undefined) return `\`${name}.action\` is required`;
  return dupSpecProblem(name, dup) ?? semanticProblem(`${name}.semantic`, dup.semantic);
}

/** Refuses `limits` that carry a value that is not a limit. `where` names the entry (`createGnl: limits`). */
export function assertLimitValues(where: string, limits: unknown): void {
  const problem = limitValueProblem(limits);
  if (problem) throw new InvalidLimitsError(where, problem);
}

/** An agent's step bound (`maxSteps`): a whole number above 0, or absent. */
export function assertStepBound(where: string, maxSteps: unknown): void {
  const problem = numberProblem('maxSteps', maxSteps, true);
  if (problem) throw new InvalidLimitsError(where, problem);
}
