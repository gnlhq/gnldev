// THE STAFF DIRECTORY AND ITS TRAIL (plan A15 U-7; design §7c "Upgrade (P15, P8-8)", §9g.4 (7)), the step `legacy-staff`.
// Today's journal user store (`auth-ee/src/user-store.ts:1-9, 42-48`) and journal audit sink (`auth-ee/src/audit.ts:108-130`)
// keep the directory as root-journal keys; each goes to the staff tables (package `staff`, built when any key is there):
//   - `__eeuser__:<id>` (`EeUserRecord`; `null` = removed, not carried) → `staff_users`: `id`, `email`, `name`, `org_id`
//     (`orgId`) and `kind` as stored (a missing kind stays NULL: the reader's `kindOfRecord` reads it `subject` as
//     today), `email_key` RECOMPUTED (`emailKeyOf`, the lower-cased e-mail; two accounts with one key STOP the step,
//     CHANGELOG (2) of §7c), `created_at`, `expires_at` from today's epoch ms, `last_used_at` the larger of the record's
//     `lastUsedAt` and `__eeused__:<id>` (today's reader, `user-store.ts:261-265`), `revoked` = `revoked === true`;
//     `roles` and `permissions` into `staff_user_roles` / `staff_user_permissions` with `ord` = the place in the
//     array as given (a value repeated keeps its first place: the key is the pair).
//   - `__eetoken__:<sha256 hex>` → `staff_tokens` (the digest's bytes), ONLY when its value is a string naming a user
//     that exists and is not revoked (F16); any other is listed, not carried.
//   - `__eeseat__:<n>` → `staff_seats` slot `n` for an active holder whose record's `seat` equals `n` (P8-10); the
//     step FAILS, before it writes, when the active users exceed the licence's seat count (P8-14).
//   - `__eelicence__:seats` (`{ seats }`) → the `licence` row `seats`.
//   - `__eeaudit__:<ts36>-<writer>-<seq36>` → a `staff_audit` line, `id` the key's text after the prefix (what today's
//     MAC binds, so a v2 line still verifies), every field as stored, `kind` NULL where the line had none,
//     `tampered_before_erasure` false, `anonymised_by` and `key_id` NULL. A `(writer, seq)` already held by another
//     line is REPORTED (P8-16) and that line not written (the unique index exists from the build).
// RESUMABLE: one transaction per user (the row, its lists, its tokens and seat), one per audit line, first wins per row.
// Each carried 0.18 key is recorded as moved in that transaction (moved-keys.ts); a key listed as not carried, a removed
// user (`null`) and a last-use mark that is no time stay in the journal.
import { createHash } from 'node:crypto';
import type { MongoTx } from '../mongo-engine.js';
import type { Engine } from '../port.js';
import type { SqlTx } from '../sql-dialect/dialect.js';
import { insertRowsMongo, insertRowsSql, type Cell, type PlannedRow } from './calls.js';
import { carriedTime } from './carry.js';
import { journalValue, legacyTableExists, readLegacyRange } from './legacy.js';
import { recordMovedMongo, recordMovedSql } from './moved-keys.js';

const USER = '__eeuser__:';
const TOKEN = '__eetoken__:';
const SEAT = '__eeseat__:';
const USED = '__eeused__:';
const LICENCE = '__eelicence__:seats';
const AUDIT = '__eeaudit__:';

/** The journal prefixes this step reads (the upgrade builds package `staff` when any holds a key). */
export const STAFF_PREFIXES = [USER, TOKEN, SEAT, LICENCE, AUDIT] as const;

const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const T = (v: string | null): Cell => ['text', v];

export interface StaffUserInput { readonly record: Record<string, unknown>; readonly usedAt: number | null }

/** One user's rows (the user, roles, permissions), from today's record. Pure. */
export function planStaffUser(engine: Engine, u: StaffUserInput): PlannedRow[] {
  const r = u.record;
  const id = String(r.id);
  const email = str(r.email);
  const at = (ms: number | null): Cell => ['time', ms === null ? null : carriedTime(engine, ms)];
  const last = Math.max(num(r.lastUsedAt) ?? -Infinity, u.usedAt ?? -Infinity);
  const rows: PlannedRow[] = [{
    table: 'staff_users', key: { id: T(id) },
    values: {
      email: T(email), email_key: T(email === null ? null : email.toLowerCase()), name: T(str(r.name)), org_id: T(str(r.orgId)), kind: T(str(r.kind)),
      created_at: at(num(r.createdAt) ?? 0), expires_at: at(num(r.expiresAt)), last_used_at: at(Number.isFinite(last) ? last : null), revoked: ['bool', r.revoked === true],
    },
  }];
  for (const [table, col, list] of [['staff_user_roles', 'role', r.roles], ['staff_user_permissions', 'permission', r.permissions]] as const) {
    const seen = new Set<string>();
    (Array.isArray(list) ? list : []).forEach((v, i) => {
      if (typeof v !== 'string' || seen.has(v)) return;
      seen.add(v);
      rows.push({ table, key: { user_id: T(id), [col]: T(v) }, values: { ord: ['int', i] } });
    });
  }
  return rows;
}

/** One audit line's row from its key's id and today's stored event. Pure; undefined when the line has no writer or seq. */
export function planAuditLine(id: string, ev: Record<string, unknown>): PlannedRow | undefined {
  const writer = str(ev.writer);
  const seq = num(ev.seq);
  const ts = num(ev.ts);
  if (writer === null || seq === null || ts === null) return undefined;
  return {
    table: 'staff_audit', key: { id: T(id) },
    values: {
      writer: T(writer), seq: ['int', seq], ts: ['int', ts], principal_id: T(str(ev.principalId)), kind: T(str(ev.kind)), org_id: T(str(ev.orgId)), subject_ref: T(null),
      path: T(String(ev.path ?? '')), method: T(String(ev.method ?? '')), action: T(String(ev.action ?? '')), permission: T(str(ev.permission)),
      allowed: ['bool', ev.allowed === true], reason: T(str(ev.reason)), detail: T(str(ev.detail)), status: ['int', num(ev.status)],
      tampered_before_erasure: ['bool', false], anonymised_by: T(null), key_id: T(null), mac: T(str(ev.mac)),
    },
  };
}

export interface StaffReport {
  readonly users: number;
  readonly tokens: number;
  readonly seats: number;
  readonly licence: number | null;
  readonly auditLines: number;
  /** Token keys not carried (value not a string, unknown or revoked user, not a sha256 digest). */
  readonly tokensNotCarried: readonly string[];
  /** Seat keys not carried (free, holder unknown or inactive, or the holder's record names another seat). */
  readonly seatsNotCarried: readonly string[];
  /** Audit ids not carried: no writer, seq or ts, or a `(writer, seq)` another line holds (P8-16). */
  readonly auditNotCarried: readonly string[];
}

async function rootRange(engine: Engine, prefix: string, exact = false) {
  // The directory lives in the journal it was handed (the root's): an `org:` scoped key is not this store's.
  return readLegacyRange(engine, 'run_journal', prefix, exact);
}

/** The rows in one transaction, with the 0.18 keys they hold recorded as moved (moved-keys.ts). */
async function write(engine: Engine, rows: readonly PlannedRow[], label: string, moved: readonly string[]): Promise<number> {
  return engine.family === 'mongo'
    ? engine.transaction(async (tx: MongoTx) => { const n = await insertRowsMongo(tx, engine, rows); await recordMovedMongo(tx, moved); return n; }, { label })
    : engine.transaction(async (tx: SqlTx) => { const n = await insertRowsSql(tx, rows); await recordMovedSql(tx, moved); return n; }, { label });
}

/** The step `legacy-staff` (see the file's head). */
export async function moveLegacyStaff(engine: Engine): Promise<StaffReport> {
  const out = { users: 0, tokens: 0, seats: 0, licence: null as number | null, auditLines: 0, tokensNotCarried: [] as string[], seatsNotCarried: [] as string[], auditNotCarried: [] as string[] };
  if (!(await legacyTableExists(engine, 'run_journal'))) return out;
  const users = new Map<string, Record<string, unknown>>();
  for (const row of await rootRange(engine, USER)) {
    const v = journalValue(row);
    if (v && typeof v === 'object' && typeof (v as { id?: unknown }).id === 'string') users.set(String(row.key).slice(USER.length), v as Record<string, unknown>);
  }
  // THE E-MAIL KEY, recomputed: two accounts with one key stop the step before it writes (§7c CHANGELOG (2)).
  const byKey = new Map<string, string>();
  for (const [id, r] of users) {
    const email = str(r.email);
    if (email === null) continue;
    const k = email.toLowerCase();
    const other = byKey.get(k);
    if (other !== undefined) throw new Error(`@gnldev/auth-ee upgrade: the accounts '${other}' and '${id}' have one e-mail key '${k}'; remove or change one with 0.18, then run the upgrade again`);
    byKey.set(k, id);
  }
  const active = (id: string) => { const u = users.get(id); return u !== undefined && u.revoked !== true; };
  // THE LICENCE and THE SEATS: a converted install over its limit fails, it does not guess (P8-14).
  const [lic] = await rootRange(engine, LICENCE, true);
  const seats = lic ? num((journalValue(lic) as { seats?: unknown } | undefined)?.seats) : null;
  const activeCount = [...users.keys()].filter(active).length;
  if (seats !== null && activeCount > seats) throw new Error(`@gnldev/auth-ee upgrade: ${activeCount} active accounts exceed the licence's ${seats} seats; revoke accounts with 0.18 (or raise the licence), then run the upgrade again`);
  const seatOf = new Map<string, number>();
  const seatKeyOf = new Map<string, string>();
  for (const row of await rootRange(engine, SEAT)) {
    const slotText = String(row.key).slice(SEAT.length);
    const slot = Number(slotText);
    const holder = str(journalValue(row));
    if (!/^\d+$/.test(slotText) || holder === null || !active(holder) || users.get(holder)!.seat !== slot) { out.seatsNotCarried.push(slotText); continue; }
    seatOf.set(holder, slot);
    seatKeyOf.set(holder, String(row.key));
  }
  const tokensOf = new Map<string, Buffer[]>();
  const tokenKeysOf = new Map<string, string[]>();
  for (const row of await rootRange(engine, TOKEN)) {
    const hex = String(row.key).slice(TOKEN.length);
    const holder = str(journalValue(row));
    if (!/^[0-9a-f]{64}$/.test(hex) || holder === null || !active(holder)) { out.tokensNotCarried.push(hex); continue; }
    tokensOf.set(holder, [...(tokensOf.get(holder) ?? []), Buffer.from(hex, 'hex')]);
    tokenKeysOf.set(holder, [...(tokenKeysOf.get(holder) ?? []), String(row.key)]);
  }
  if (seats !== null) out.licence = seats;
  if (lic && seats !== null) await write(engine, [{ table: 'licence', key: { name: T('seats') }, values: { seats: ['int', seats] } }], 'upgrade.staff', [String(lic.key)]);
  for (const [id, record] of [...users.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    const [used] = await rootRange(engine, USED + id, true);
    const usedAt = used ? num(journalValue(used)) : null;
    const rows = planStaffUser(engine, { record: { ...record, id }, usedAt });
    // THE MOVED KEYS: the user's record, its last-use mark when it is a time, and each token and seat carried with it.
    const moved = [USER + id, ...(usedAt !== null ? [USED + id] : []), ...(tokenKeysOf.get(id) ?? []), ...(seatKeyOf.has(id) ? [seatKeyOf.get(id)!] : [])];
    for (const h of tokensOf.get(id) ?? []) rows.push({ table: 'staff_tokens', key: { token_hash: ['bytes', h] }, values: { user_id: T(id) } });
    const slot = seatOf.get(id);
    if (slot !== undefined) rows.push({ table: 'staff_seats', key: { slot: ['int', slot] }, values: { user_id: T(id) } });
    if ((await write(engine, rows, 'upgrade.staff', moved)) > 0) out.users++;
    out.tokens += tokensOf.get(id)?.length ?? 0;
    if (slot !== undefined) out.seats++;
  }
  // THE TRAIL: each line by its id; a `(writer, seq)` pair met twice is reported, the first line in key order kept.
  const pairs = new Set<string>();
  for (const row of await rootRange(engine, AUDIT)) {
    const id = String(row.key).slice(AUDIT.length);
    const ev = journalValue(row);
    const plan = ev && typeof ev === 'object' ? planAuditLine(id, ev as Record<string, unknown>) : undefined;
    const pair = plan ? `${plan.values.writer![1]}\u0000${plan.values.seq![1]}` : '';
    if (!plan || pairs.has(pair)) { out.auditNotCarried.push(id); continue; }
    pairs.add(pair);
    await write(engine, [plan], 'upgrade.staff-audit', [String(row.key)]);
    out.auditLines++;
  }
  return out;
}

/** Whether the root journal holds any staff key (the upgrade then builds package `staff`). */
export async function hasLegacyStaff(engine: Engine): Promise<boolean> {
  if (!(await legacyTableExists(engine, 'run_journal'))) return false;
  for (const p of STAFF_PREFIXES) if ((await rootRange(engine, p, p === LICENCE)).length) return true;
  return false;
}

/** The digest a token is stored under (today's `sha256(token)` hex, `user-store.ts:4`), for the tests. */
export const legacyTokenHex = (token: string): string => createHash('sha256').update(token).digest('hex');
