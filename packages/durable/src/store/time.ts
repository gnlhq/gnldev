// THE TIME TYPE AND STORE_NOW() (design §1): one stored time type per store, one clock, the store's.
//   Postgres  timestamptz          STORE_NOW() = clock_timestamp()
//   MySQL/MariaDB DATETIME(6), UTC STORE_NOW() = UTC_TIMESTAMP(6)
//   SQLite    INTEGER ms since the epoch   STORE_NOW() = CAST(ROUND((julianday('now') - 2440587.5) * 86400000) AS INTEGER)
//   MongoDB   BSON Date            STORE_NOW() = $$NOW
// The worker's clock never writes or judges a stored time.
//
// THE EXACT TIME (design §8.1): a stored time that a statement compares with a value read earlier is read
// as the store's exact value and bound back unchanged, never through a JavaScript Date (a Date keeps
// milliseconds; Postgres and MySQL keep microseconds). `ExactTime` is that value: made only by the store
// layer's readers, bound only by its binders, and of the store family that read it.

/** The store families whose time values are interchangeable (MySQL and MariaDB write the same DATETIME(6)). */
export type TimeFamily = 'postgres' | 'mysql' | 'sqlite' | 'mongodb';

const BRAND = Symbol('gnl.exactTime');

/**
 * A stored time, exactly as the store holds it: Postgres the timestamptz's UTC text, read so whatever the session's
 * time zone, every microsecond written (`2026-11-28 14:08:01.123456+00`), MySQL/MariaDB `DATE_FORMAT(…, '%Y-%m-%d %H:%i:%s.%f')`, SQLite the
 * INTEGER milliseconds, MongoDB the BSON Date.
 */
export interface ExactTime {
  readonly [BRAND]: true;
  readonly family: TimeFamily;
  readonly raw: string | bigint | Date;
}

/** @internal — only the dialect readers make one. */
export function exactTime(family: TimeFamily, raw: string | bigint | Date): ExactTime {
  return Object.freeze({ [BRAND]: true as const, family, raw });
}

export function isExactTime(v: unknown): v is ExactTime {
  return typeof v === 'object' && v !== null && (v as Record<symbol, unknown>)[BRAND] === true;
}

/** The raw value to bind for a store of `family`; a time read from another family is refused. */
export function exactRaw(t: ExactTime, family: TimeFamily): string | bigint | Date {
  if (!isExactTime(t)) throw new TypeError('@gnldev/durable: a stored time is bound only as the ExactTime the store read');
  if (t.family !== family) throw new TypeError(`@gnldev/durable: a ${t.family} time cannot be bound on a ${family} store`);
  return t.raw;
}

/**
 * Milliseconds since the epoch, FOR DISPLAY ONLY (a page, a log line). Never bind it back and never
 * compare it with a stored time: it drops the microseconds Postgres and MySQL keep.
 */
export function displayMillis(t: ExactTime): number {
  switch (t.family) {
    case 'sqlite': return Number(t.raw as bigint);
    case 'mongodb': return (t.raw as Date).getTime();
    case 'postgres': return Date.parse((t.raw as string).replace(' ', 'T').replace(/([+-]\d\d)$/, '$1:00'));
    case 'mysql': return Date.parse(`${(t.raw as string).replace(' ', 'T')}Z`);
  }
}

/**
 * THE TEXT OF A STORED TIME, for a name that leaves the store (a completion notice's id): UTC, six digits of a second,
 * one form for every engine (`2026-11-28T14:08:01.123456Z`). It keeps all the store holds (Postgres, MySQL and MariaDB
 * microseconds; SQLite and MongoDB milliseconds, the last three digits zero), so one stored time always gives one text
 * and two different ones never the same. Never bound back: a statement takes the `ExactTime`.
 */
export function exactTimeText(t: ExactTime): string {
  if (t.family === 'sqlite' || t.family === 'mongodb') return new Date(displayMillis(t)).toISOString().replace('Z', '000Z');
  const m = /^(\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d\.\d{6})(?:\+00)?$/.exec(String(t.raw));
  if (!m) throw new TypeError(`@gnldev/durable: a ${t.family} time is not in the form its dialect reads: ${String(t.raw)}`);
  return `${m[1]}T${m[2]}Z`;
}

/**
 * STORE_NOW() as a value: put in a statement's values where a column takes the store's clock; the dialect
 * renders it as its own expression (and MongoDB as `$$NOW` in an update pipeline).
 */
export const STORE_NOW: unique symbol = Symbol('gnl.STORE_NOW');
export type StoreNow = typeof STORE_NOW;

/** The store's clock plus `ms` as a value of a SQL statement (a life that starts now), rendered as STORE_NOW is. */
export class StoreNowPlus { constructor(readonly ms: number) {} }
