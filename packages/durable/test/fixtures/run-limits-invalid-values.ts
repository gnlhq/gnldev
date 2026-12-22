// K2-21 (decision K-2, round 4): one refused-value cell for every field of `RunLimits`, shared by the embedded entries
// (packages/durable/test/every-field-of-run-limits-is-refused-with-a-value-it-cannot-take.test.ts) and the REST door
// (packages/server/test/every-field-of-run-limits-is-refused-over-rest-with-a-value-it-cannot-take.test.ts).
//
// The fields are read from the type's source (src/limits.ts `export interface RunLimits`), not from a list kept by
// hand: `runLimitsFields()` parses the interface, and the suites fail when a field has no cell here. Every value is
// JSON, so the same cell reaches the REST door as it is.
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const limitsSource = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'src', 'limits.ts');

/** The top-level field names of `RunLimits`, in the order the interface declares them. */
export function runLimitsFields(): string[] {
  const src = readFileSync(limitsSource, 'utf8');
  const start = src.indexOf('export interface RunLimits {');
  if (start < 0) throw new Error('RunLimits interface not found in src/limits.ts');
  const body = src.slice(start, src.indexOf('\n}', start));
  return [...body.matchAll(/^ {2}([A-Za-z]+)\??:/gm)].map((m) => m[1]!);
}

/** What the field's type allows (the reason a value outside it is refused). */
export const FIELD_TYPES: Record<string, string> = {
  maxCostUsd: 'a finite number above 0',
  maxTokens: 'a finite number above 0',
  maxToolCalls: 'a whole number above 0',
  maxConcurrency: 'a finite number above 0',
  loopDetection: "an object { maxRepeats?: whole number above 0; onRepeat?: 'block' | 'reflect' }",
  sideEffectDuplicates: "'off' | 'warn' | 'reflect' | 'block' | 'suspend', or { action (those + 'skip'), scope?: 'run' | 'thread', ttlMs?: number, semantic?: object }, or { byClass: { <effect class>: DupSpec }, default?: DupSpec, semantic?: object }",
  taintedSideEffects: "'off' | 'warn' | 'reflect' | 'block' | 'suspend' | 'approve' | 'confirm'",
  taintScope: "'run' | 'thread'",
  taintLifetime: "'persistent' | 'content-window'",
  strict: 'a boolean',
};

/** [field, what is wrong, the `limits` sent]. At least one cell per field; the object fields get one per part. */
export const INVALID_CELLS: Array<[string, string, Record<string, unknown>]> = [
  ['maxCostUsd', 'a negative number', { maxCostUsd: -1 }],
  ['maxTokens', 'a string', { maxTokens: 'x' }],
  ['maxToolCalls', 'a fraction', { maxToolCalls: 1.5 }],
  ['maxConcurrency', 'zero', { maxConcurrency: 0 }],
  ['loopDetection', 'a string where an object belongs', { loopDetection: 'x' }],
  ['loopDetection', 'maxRepeats zero', { loopDetection: { maxRepeats: 0 } }],
  ['loopDetection', "onRepeat outside 'block' | 'reflect'", { loopDetection: { maxRepeats: 3, onRepeat: 'explode' } }],
  ['loopDetection', 'onRepeat a number', { loopDetection: { maxRepeats: 3, onRepeat: 1 } }],
  ['sideEffectDuplicates', 'a string outside the actions', { sideEffectDuplicates: 'explode' }],
  ['sideEffectDuplicates', 'a number', { sideEffectDuplicates: 5 }],
  ['sideEffectDuplicates', 'object form: action outside the actions', { sideEffectDuplicates: { action: 'explode' } }],
  ['sideEffectDuplicates', 'object form: no action at all', { sideEffectDuplicates: { scope: 'run' } }],
  ['sideEffectDuplicates', "object form: scope outside 'run' | 'thread'", { sideEffectDuplicates: { action: 'warn', scope: 'galaxy' } }],
  ['sideEffectDuplicates', 'object form: ttlMs a string', { sideEffectDuplicates: { action: 'warn', ttlMs: 'x' } }],
  ['sideEffectDuplicates', 'object form: ttlMs negative', { sideEffectDuplicates: { action: 'warn', ttlMs: -5 } }],
  ['sideEffectDuplicates', 'object form: semantic a string', { sideEffectDuplicates: { action: 'suspend', scope: 'thread', semantic: 'x' } }],
  ['sideEffectDuplicates', 'class form: byClass a string', { sideEffectDuplicates: { byClass: 'x' } }],
  ['sideEffectDuplicates', 'class form: a class that is not an effect class', { sideEffectDuplicates: { byClass: { teleport: { action: 'block' } } } }],
  ['sideEffectDuplicates', 'class form: a cell whose action is outside the actions', { sideEffectDuplicates: { byClass: { transactional: { action: 'explode' } } } }],
  ['sideEffectDuplicates', 'class form: a cell that is a string', { sideEffectDuplicates: { byClass: { transactional: 'block' } } }],
  ['sideEffectDuplicates', 'class form: default whose action is outside the actions', { sideEffectDuplicates: { byClass: {}, default: { action: 'explode' } } }],
  ['taintedSideEffects', 'a string outside the rungs', { taintedSideEffects: 'explode' }],
  ['taintedSideEffects', 'an object', { taintedSideEffects: { action: 'block' } }],
  ['taintScope', "a string outside 'run' | 'thread'", { taintScope: 'galaxy' }],
  ['taintLifetime', "a string outside 'persistent' | 'content-window'", { taintLifetime: 'forever' }],
  ['strict', 'a string where a boolean belongs', { strict: 'yes' }],
  ['strict', 'a number where a boolean belongs', { strict: 1 }],
];

/** The error every embedded entry must throw: matched by name and code, as every door matches engine errors. */
export const isInvalidLimits = (e: unknown): boolean => (e as { name?: string })?.name === 'InvalidLimitsError' && (e as { code?: string })?.code === 'invalid_limits';
export const describeErr = (e: unknown): string => (e === undefined ? 'nothing was thrown' : `${(e as Error)?.name}: ${String((e as Error)?.message).slice(0, 160)} (code ${(e as { code?: string })?.code})`);
