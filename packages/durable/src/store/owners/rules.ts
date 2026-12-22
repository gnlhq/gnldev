// The owners domain's rules that hold on every store, decided once: THE BUDGET WRITE's refusal and rounding, the
// digests of a run id, and how a whole record is kept as text.
import { createHash } from 'node:crypto';
import { BudgetValueError, StoreValueError } from '../errors.js';
import type { KeyRing } from '../keys.js';
import { MONEY_MAX_NANO, payloadOf, payloadText } from '../values.js';
import { RUN_DIGEST_TAG, type BudgetLimit } from './types.js';

// ── THE BUDGET WRITE (§9g.4 (1); PL111b, PL115 minor 7) ──────────────────────────────────────────────

/** The largest whole number every store's column holds (BIGINT, INTEGER, Long). */
export const TOKEN_LIMIT_MAX = 9_223_372_036_854_775_807n;
/**
 * The largest limit in nano-dollars: the bound every store keeps exactly (values.ts `MONEY_MAX_NANO`, SQLite's
 * INTEGER), so a limit one store keeps reads back the same from every other.
 */
export const USD_LIMIT_MAX_NANO = MONEY_MAX_NANO;

/** Today's refusal (Studio's budget PUT): present, not `null`, and not a finite non-negative JS number. */
export function refuseBudgetValue(field: 'usdLimit' | 'tokenLimit', v: unknown): number | undefined {
  if (v == null) return undefined;
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) throw new BudgetValueError(field);
  return v;
}

/**
 * A non-negative finite number at `scale` decimal places, ROUNDED DOWN, from its shortest decimal form
 * (`String(n)`, read as an exact decimal with its exponent: `1e-7` is 0.0000001, `1e+21` is 10^21), capped at `max`.
 */
export function floorAtScale(n: number, scale: number, max: bigint): bigint {
  const m = /^(\d+)(?:\.(\d+))?(?:e([+-]\d+))?$/.exec(String(n));
  if (!m) throw new TypeError(`@gnldev/durable: ${String(n)} is not a non-negative finite number`);
  const frac = m[2] ?? '';
  const mantissa = BigInt(m[1]! + frac);
  const exp = Number(m[3] ?? 0) - frac.length + scale;
  const scaled = exp >= 0 ? mantissa * 10n ** BigInt(exp) : mantissa / 10n ** BigInt(-exp);
  return scaled > max ? max : scaled;
}

/** The two columns of a budget write: whole tokens and nano-dollars, each `null` when that limit is not set. */
export function budgetColumns(usdLimit: number | undefined, tokenLimit: number | undefined): { usdNano: bigint | null; tokens: bigint | null } {
  return {
    usdNano: usdLimit === undefined ? null : floorAtScale(usdLimit, 9, USD_LIMIT_MAX_NANO),
    tokens: tokenLimit === undefined ? null : floorAtScale(tokenLimit, 0, TOKEN_LIMIT_MAX),
  };
}

/** The record a reader gets from the two columns (each ABSENT when NULL), or `undefined` when both are NULL. */
export function budgetOf(usd: string | null, tokens: bigint | null): BudgetLimit | undefined {
  if (usd === null && tokens === null) return undefined;
  return { ...(usd !== null ? { usdLimit: Number(usd) } : {}), ...(tokens !== null ? { tokenLimit: Number(tokens) } : {}) };
}

/** The platform default's record (`budget_default`, kept WHOLE as JSON, as today's `__budget__:default`). */
export function readDefaultBudget(text: string | null | undefined): BudgetLimit | undefined {
  if (text == null) return undefined;
  const def = JSON.parse(text) as BudgetLimit | null;
  return def && (def.usdLimit != null || def.tokenLimit != null) ? def : undefined;
}

/** The id whose budget is the platform default (Studio's `PUT /organizations/default/budget`). */
export const DEFAULT_BUDGET_ID = 'default';
export const DEFAULT_BUDGET_FACT = 'budget_default';

// ── the digests of a run id (§7, §7d) ──────────────────────────────────────────────────────────────

/** The plain sha256 of the organization-local run id (a 0.18 row's digest, and an earlier build's journal fence and tombstone keys'), raw bytes. */
export const plainRunDigest = (runId: string): Buffer => createHash('sha256').update(runId, 'utf8').digest();

/** Every digest a row of this id may carry under `orgId`: the plain one and the keyed one under every known key. */
export function runDigestsOf(keys: KeyRing, orgId: string, runId: string): Buffer[] {
  return [plainRunDigest(runId), ...keys.digestsUnderEveryKey(RUN_DIGEST_TAG, orgId, runId).map((d) => d.digest)];
}

/** The keyed digests of this id under the ROOT scope (an adopting organization's root lookup; no plain digest). */
export function rootRunDigestsOf(keys: KeyRing, runId: string): Buffer[] {
  return keys.digestsUnderEveryKey(RUN_DIGEST_TAG, '', runId).map((d) => d.digest);
}

// ── a record kept whole ───────────────────────────────────────────────────────────────────────────

/** A record as its text (JSON), refused when it has none (`undefined`, a function). */
export function recordText(value: unknown): string {
  if (value === undefined || typeof value === 'function') throw new StoreValueError('value', 'has no JSON form (undefined or a function)');
  return payloadText(value);
}

export const recordOf = <T>(text: string): T => payloadOf<T>(text);
