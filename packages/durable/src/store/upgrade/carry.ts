// What the upgrade carries from a 0.18 row into a new one, the same on every engine: a 0.18 time (milliseconds
// since the epoch, today's `created_at BIGINT`) as the store's own time value; the scope of a 0.18 key
// (`org:<o>:<rest>`, `organization.ts:147`); a whole number and a JSON value in each engine's form.
import { parseOrganizationKey } from '../../organization.js';
import { mongoLong } from '../mongo-engine.js';
import type { Engine } from '../port.js';
import { exactTime, type ExactTime } from '../time.js';

/**
 * A 0.18 time, in milliseconds, as the time value the store holds (§1 THE TIME TYPE): SQLite the integer itself,
 * MongoDB a Date, Postgres and MySQL/MariaDB the UTC text the dialect binds back exactly. A carried time is the only
 * time the upgrade writes that is not STORE_NOW() (`created_at`, `last_activity_at` and `ended_at` keep 0.18's).
 */
export function carriedTime(engine: Engine, ms: number): ExactTime {
  const whole = Math.trunc(ms);
  if (engine.family === 'mongo') return exactTime('mongodb', new Date(whole));
  const d = engine.dialect;
  if (d.name === 'sqlite') return exactTime('sqlite', BigInt(whole));
  const iso = new Date(whole).toISOString(); // 2026-11-28T14:08:01.123Z
  const text = `${iso.slice(0, 10)} ${iso.slice(11, 23)}000`;
  return d.name === 'postgres' ? exactTime('postgres', `${text}+00`) : exactTime('mysql', text);
}

/** The scope of a 0.18 key: an organization's `org:<o>:<rest>`, else the root's (`''`). */
export function scopeOf(key: string): { orgId: string; rest: string } {
  const p = parseOrganizationKey(key);
  return p ? { orgId: p.orgId, rest: p.rest } : { orgId: '', rest: key };
}

/** The 0.18 key of `rest` in the scope `orgId` (the inverse of `scopeOf`). */
export const scopedKey = (orgId: string, rest: string): string => (orgId === '' ? rest : `org:${orgId}:${rest}`);

/** A whole number for a column: the dialect's form, or a BSON Long on MongoDB. */
export function whole(engine: Engine, field: string, n: number): unknown {
  return engine.family === 'mongo' ? mongoLong(field, Math.trunc(n)) : engine.dialect.bindInt(Math.trunc(n));
}

/** A JSON value for a column: its text on SQL, the value itself on MongoDB. */
export function jsonValue(engine: Engine, v: unknown): unknown {
  if (v === undefined || v === null) return null;
  return engine.family === 'mongo' ? JSON.parse(JSON.stringify(v)) : JSON.stringify(v);
}
