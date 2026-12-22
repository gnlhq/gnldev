// The store layer's value rules that hold on every store (R0b, TC11, TC19): the same value is refused, or
// kept byte for byte, whichever store holds it. Per-engine encodings live in the dialect layer and in
// mongo-values.ts; what is decided here is decided once.
import { timingSafeEqual } from 'node:crypto';
import { StoreValueError } from './errors.js';
import { deserialize, serialize } from '../serialize.js';

/** The default length limit of an id or key, in characters (code points), unless a table says otherwise (R0b). */
export const ID_LIMIT = 191;

/**
 * THE TEXT AND ID GATE (R0b): the length is counted in code points, not UTF-16 units and not bytes, so a
 * 4-byte emoji is one character and a ZWJ sequence is as many as it has code points; on MySQL/MariaDB the
 * column is VARBINARY(4 x limit), so the gate, never the column, refuses. U+0000 is refused on every store
 * (Postgres cannot hold it in text, so no store may), and so is a lone surrogate (it has no UTF-8 form, so
 * it could not be kept byte for byte). Nothing is normalised: case, a trailing space, a dotted or dotless i
 * each make a different key.
 */
export function gateId(field: string, value: unknown, limit: number = ID_LIMIT): string {
  if (typeof value !== 'string') throw new StoreValueError(field, `must be a string, got ${value === null ? 'null' : typeof value}`);
  let count = 0;
  for (let i = 0; i < value.length; i++) {
    const c = value.charCodeAt(i);
    if (c === 0) throw new StoreValueError(field, 'holds U+0000, which no store keeps');
    if (c >= 0xd800 && c <= 0xdbff) {
      const next = value.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) throw new StoreValueError(field, 'holds a lone surrogate, which has no UTF-8 form');
      i++;
    } else if (c >= 0xdc00 && c <= 0xdfff) {
      throw new StoreValueError(field, 'holds a lone surrogate, which has no UTF-8 form');
    }
    count++;
  }
  if (count > limit) throw new StoreValueError(field, `is ${count} characters; the limit is ${limit}`);
  return value;
}

/** The number of code points of a string (what the gate counts). */
export function codePoints(value: string): number {
  let n = 0;
  for (const _ of value) n++;
  return n;
}

// ── hashes (TC11): raw bytes, compared byte for byte ─────────────────────────────────────────────────

/** A digest as raw bytes: from a Buffer/Uint8Array as is, from lower-case hex of even length. */
export function digestBytes(field: string, value: Uint8Array | string, length?: number): Buffer {
  let out: Buffer;
  if (typeof value === 'string') {
    if (!/^(?:[0-9a-f]{2})*$/.test(value)) throw new StoreValueError(field, 'is not lower-case hex');
    out = Buffer.from(value, 'hex');
  } else {
    out = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  }
  if (length !== undefined && out.length !== length) throw new StoreValueError(field, `is ${out.length} bytes; it must be ${length}`);
  return out;
}

/** Two digests equal byte for byte (never as text, never case-folded). */
export function sameDigest(a: Uint8Array, b: Uint8Array): boolean {
  return a.byteLength === b.byteLength && timingSafeEqual(a, b);
}

// ── money (TC19): NUMERIC(20,9) / DECIMAL(20,9) / Decimal128 / SQLite integer nano-dollars ─────────

/**
 * An amount of money, as its canonical decimal text with exactly nine fraction digits (`"12.500000000"`,
 * `"-0.000000001"`). It is never a JavaScript number: a double cannot hold nine decimals exactly.
 */
export type Money = string & { readonly __money: true };

/**
 * The largest amount every store holds exactly: SQLite keeps nano-dollars in a 64-bit INTEGER, so its bound
 * (9,223,372,036.854775807) is the bound on every store, below NUMERIC(20,9)'s, so that an amount one store
 * keeps is never refused by another.
 */
export const MONEY_MAX_NANO = 9_223_372_036_854_775_807n;

/** Money from decimal text (at most nine fraction digits) or from integer nano-dollars. A number is refused. */
export function money(field: string, value: string | bigint): Money {
  let nano: bigint;
  if (typeof value === 'bigint') nano = value;
  else if (typeof value === 'string') {
    const m = /^(-?)(\d+)(?:\.(\d{1,9}))?$/.exec(value);
    if (!m) throw new StoreValueError(field, `is not a decimal amount with at most 9 fraction digits: ${JSON.stringify(value)}`);
    nano = BigInt(m[2]!) * 1_000_000_000n + BigInt((m[3] ?? '').padEnd(9, '0') || '0');
    if (m[1] === '-') nano = -nano;
  } else {
    throw new StoreValueError(field, `must be decimal text or integer nano-dollars, never a ${typeof value} (a double is not exact)`);
  }
  if (nano > MONEY_MAX_NANO || nano < -MONEY_MAX_NANO) throw new StoreValueError(field, 'is outside the amount every store keeps exactly');
  return nanoToMoney(nano);
}

/** Integer nano-dollars of an amount. */
export function moneyToNano(m: Money): bigint {
  const neg = m.startsWith('-');
  const [i, f] = (neg ? m.slice(1) : m).split('.') as [string, string];
  const n = BigInt(i) * 1_000_000_000n + BigInt(f);
  return neg ? -n : n;
}

/** The canonical text of integer nano-dollars. */
export function nanoToMoney(nano: bigint): Money {
  const neg = nano < 0n;
  const a = neg ? -nano : nano;
  const s = `${a / 1_000_000_000n}.${(a % 1_000_000_000n).toString().padStart(9, '0')}`;
  return (neg && a !== 0n ? `-${s}` : s) as Money;
}

/** A whole number for a store column: a safe integer, or a bigint inside 64 bits. */
export function wholeNumber(field: string, value: number | bigint): bigint {
  if (typeof value === 'bigint') {
    if (value > 9_223_372_036_854_775_807n || value < -9_223_372_036_854_775_808n) throw new StoreValueError(field, 'is outside 64 bits');
    return value;
  }
  if (!Number.isSafeInteger(value)) throw new StoreValueError(field, `must be a whole number, got ${value}`);
  return BigInt(value);
}

// ── THE PAYLOAD CODEC (PL132): one encoding of every opaque payload ──────────────────────────────────

/**
 * An OPAQUE payload's stored text (PL132): a column the store never reads into to decide (a model step's record, a
 * workflow payload, a message's content, an event's data, a job's payload, a trigger's input, a record's body,
 * working memory, the frozen request) holds today's superjson text (`serialize.ts`), so a Date, `undefined` (also
 * inside an object), a Map, a Set, a BigInt or a RegExp comes back as it went in, on every store alike. It is the
 * text today's journals hold (`sqlite-storage.ts`, `postgres-storage.ts`; `mongo-storage.ts` `v: serialize(value)`),
 * so the upgrade carries a stored value as it is, and MongoDB keeps it as a string field, as today does. `undefined`
 * itself is a value here (it is encoded, never NULL); `payloadTextOrNull` is the form where NULL means "absent".
 * U+0000 is escaped (`\u0000`): a column that holds this text must be one that keeps that escape (TC10).
 */
export function payloadText(value: unknown): string {
  return serialize(value);
}

/** An opaque payload from its stored text (a string, or the bytes a driver hands back for it). */
export function payloadOf<T = unknown>(stored: unknown): T {
  if (typeof stored === 'string') return deserialize<T>(stored);
  if (stored instanceof Uint8Array) return deserialize<T>(Buffer.from(stored.buffer, stored.byteOffset, stored.byteLength).toString('utf8'));
  throw new StoreValueError('payload', `is not the payload codec's stored text (got ${stored === null ? 'null' : typeof stored})`);
}

/** An opaque payload where the column's NULL is "absent": `undefined` is NULL, any other value (also `null`) its text. */
export function payloadTextOrNull(value: unknown): string | null {
  return value === undefined ? null : serialize(value);
}

/** The reverse of `payloadTextOrNull`: NULL (or a missing field) is `undefined`, any text its value. */
export function payloadOrAbsent<T = unknown>(stored: unknown): T | undefined {
  return stored === null || stored === undefined ? undefined : payloadOf<T>(stored);
}
