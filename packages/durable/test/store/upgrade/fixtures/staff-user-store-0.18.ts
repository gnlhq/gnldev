// FROZEN COPY of packages/auth-ee/src/user-store.ts as it was before B10 (commit 69a94ac5^): the 0.18 journal user store that
// the upgrade test writes its 0.18 world with (the live module now runs on the new store). Not for use outside this test.
// Real (non-stub) journal-backed user store + token-based identity.
// Users live in the journal (policy/budget pattern) → managed from Studio, no deploy needed.
//   __eeuser__:<id>             → EeUserRecord (the token HASH is stored, NEVER the plain token)
//   __eetoken__:<sha256(token)> → userId (reverse index for authentication)
//   __eeemail__:<email, lower>  → userId (uniqueness of an email among the directory's entries)
//   __eeseat__:<n>              → userId (seat n is held by that user; `null` = free)
//   __eeused__:<id>             → epoch ms of the last successful authenticate
//   __eelicence__:seats         → { seats } — the licence's seat count, written by the store the licence
//                                 was bound to and read by EVERY store over this journal (see bindLicenceSeats)
// The token is only ever returned once, at CREATION time; a new token is generated on loss (rotate).
//
// THE ID IS NOT THE EMAIL. It used to be (`id = email.toLowerCase()`), and a principal id is what every
// run and thread records as its owner: delete ayse@x, create ayse@x again for somebody else, and the
// new person was the old one — they read her runs and continued her threads. An id is now random
// (`usr_…`) and never handed out twice; the email is a separate, unique field. Records written before
// this change keep their email-shaped id.
//
// NO WRITE ON THE AUTH PATH REWRITES THE RECORD. `authenticate` used to write `{ ...u, lastUsedAt }`
// back, and an update/revoke/remove landing between its read and its write was undone: a demoted admin
// came back as admin on the next login. `lastUsedAt` has its own key now, and every change to a record
// is a compare-and-set (`putIfMatch`) on the value that was read.
import { createHash, randomBytes } from 'node:crypto';
import type { Principal, PrincipalKind } from '@gnldev/auth';
import { kindOfRecord } from '../../../../../auth-ee/src/kind.js';
import { newUserId, emailKeyOf, normalizeCreate, normalizePatch, SeatLimit, minSeats, licenceSeatsOf } from '../../../../../auth-ee/src/user-input.js';
import { refuseUnknownNames } from '@gnldev/options';
import { USER_STORE_NAMES } from '../../../../../auth-ee/src/option-names.js';

// A minimal structural journal type so we don't couple to @gnldev/durable. @gnldev/durable's Journal
// structurally matches this shape → callers can pass storage.runs directly. `putIfAbsent`/`putIfMatch`
// are what make the seat count and the email uniqueness hold under concurrent requests; every
// first-party journal implements both (see the parity matrix in @gnldev/durable journal.ts).
export interface JournalLike {
  get<T = unknown>(key: string): Promise<T | undefined>;
  put(key: string, value: unknown): Promise<void>;
  listKeys?(prefix: string): Promise<string[]>;
  putIfAbsent?(key: string, value: unknown): Promise<boolean>;
  putIfMatch?(key: string, expected: unknown, value: unknown): Promise<boolean>;
}

export const USER_PRE = '__eeuser__:';
export const TOKEN_PRE = '__eetoken__:';
export const EMAIL_PRE = '__eeemail__:';
export const SEAT_PRE = '__eeseat__:';
export const USED_PRE = '__eeused__:';
/** Where the bound licence's seat count is kept in the journal, for every store over it to read. */
export const LICENCE_SEATS_KEY = '__eelicence__:seats';

export interface EeUserRecord {
  id: string;
  email?: string;
  name?: string;
  roles: string[];
  /**
   * WHAT this user is (see @gnldev/auth `Principal.kind`). Optional in the STORED record only because
   * records written before it existed lack it; every read goes through `kindOfRecord`, which reads a
   * missing or unknown value as `subject`. Staff is a grant, so its absence is not one.
   */
  kind?: PrincipalKind;
  /**
   * The organization the user belongs to. Written to the journal under the `orgId` name (see the
   * `__eeuser__:<id>` record at the top of the file).
   */
  orgId?: string;
  permissions?: string[];
  tokenHash: string;
  createdAt: number;
  /** The token's expiry instant (epoch ms). Unbounded if not given. */
  expiresAt?: number;
  /** The last successful authenticate instant (epoch ms, best-effort). */
  lastUsedAt?: number;
  /** true → the token has been revoked (access is cut WITHOUT deleting the user; audit/history is kept). */
  revoked?: boolean;
  /** The seat this user holds (`__eeseat__:<n>`), when the store has a seat limit. Internal. */
  seat?: number;
}

/** The safe view that leaks to Studio/outward (no tokenHash). `kind` is always resolved here. */
export type EeUserPublic = Omit<EeUserRecord, 'tokenHash' | 'kind' | 'seat'> & { kind: PrincipalKind };

export interface CreateUserInput {
  email?: string;
  name?: string;
  /**
   * The permission role(s): 'admin' (write) or 'viewer' (read), scoped to the organization. To mint a
   * PLATFORM-admin (cross-org, scope: 'platform' — see @gnldev/auth PLATFORM_ADMIN_ROLE), include the
   * reserved 'platform-admin' role (e.g. `['admin', 'platform-admin']` or just `['platform-admin']`).
   * The strict EE multi-org model recognises that role as the explicit platform grant; without it an
   * org-less user is fail-closed (no super-admin by accident).
   */
  roles?: string[];
  /**
   * EXPLICIT fine-grained permissions (e.g. ['*:read', 'agents:run']). When given, these OVERRIDE the
   * role's default grants at authorization time (see rbac.ts `permissionsFor`) → the checkbox-level,
   * per-user permission model. If omitted, permission comes from the role ladder (viewer/member/admin).
   */
  permissions?: string[];
  /**
   * The organization the user is a member of. Written directly to `EeUserRecord.orgId`. Leaving it out
   * does NOT make the user staff — that is `kind`, and org-less is only the platform SCOPE when the
   * `platform-admin` role says so (@gnldev/auth scope.ts).
   */
  orgId?: string;
  /**
   * WHAT the user is. Default `subject`: a store mints people, and staff is a grant. Whether the CALLER
   * may grant `operator`/`application` is checked by the surface that takes the request
   * (@gnldev/auth `assertAssignablePrivileges`); this store only refuses a value that is not a kind.
   */
  kind?: PrincipalKind;
  /** Token lifetime (ms) — if given, expiresAt = now + ttlMs (must not be given together with expiresAt). */
  ttlMs?: number;
  /** The token's absolute expiry instant (epoch ms). Ignored if ttlMs is given. */
  expiresAt?: number;
}

const sha256 = (s: string): string => createHash('sha256').update(s).digest('hex');
const publicOf = (u: EeUserRecord): EeUserPublic => {
  const { tokenHash: _omit, seat: _seat, ...rest } = u;
  void _omit; void _seat;
  return { ...rest, kind: kindOfRecord(u.kind) };
};

export interface JournalUserStore {
  /**
   * Bearer token → Principal (authentication). null if there's no match, it has expired
   * (expiresAt < now), or it has been revoked. On success, lastUsedAt is updated best-effort — under
   * its own key, never by rewriting the user's record (see the header of user-store.ts).
   * `now` can optionally be injected for tests (defaults to Date.now() if not given).
   */
  authenticate(token: string, now?: number): Promise<Principal | null>;
  /** All users (secrets excluded). */
  list(): Promise<EeUserPublic[]>;
  /**
   * Create a user → { user, token }. The token is only ever returned HERE (once). The id is random
   * (`usr_…`); the email is unique among the directory's entries (revoked users included, removed ones
   * not). Throws `SeatsExceededError` once the active (non-revoked) users fill the seat limit (`seats`).
   */
  create(input: CreateUserInput): Promise<{ user: EeUserPublic; token: string }>;
  /**
   * Update a user's ROLES and/or explicit PERMISSIONS in place. The token is NOT changed (identity stays
   * the same) — the next `authenticate` simply picks up the new roles/permissions. Passing an EMPTY
   * `permissions` array CLEARS the explicit override (authorization falls back to the role grants).
   * Throws if the user doesn't exist. Returns the updated public record.
   */
  update(id: string, patch: { roles?: string[]; permissions?: string[]; kind?: PrincipalKind }): Promise<EeUserPublic>;
  /**
   * Delete the user's DIRECTORY ENTRY: record, token, seat and email. The id is not handed out again.
   * The person's data (runs, threads, memory) is not the directory's — erase it with @gnldev/durable
   * `eraseSubject`; Studio's `DELETE /users/:id` does both.
   */
  remove(id: string): Promise<void>;
  /** Invalidate the user's token WITHOUT deleting the user (revoked:true + token reverse index removed). Frees the seat. */
  revoke(id: string): Promise<void>;
  /**
   * The seat limit THIS OBJECT was configured and bound with: the smaller of its `seats` option and the
   * licence it was handed. A store the licence was never handed still obeys the licence's count through
   * the data (see `bindLicenceSeats`); that count is not reflected here.
   */
  readonly seats: number | undefined;
  /**
   * Binds a licence's seat count. `createEnterpriseAuth` calls it with `LicenseInfo.seats` — `undefined`
   * for a licence without one; you do not need to. Throws, synchronously, if the store's own `seats`
   * option is larger than the licence's.
   *
   * THE COUNT IS WRITTEN INTO THE DATA, and every store over that data enforces it on `create`. It used
   * to live only in the object it was handed to: a second store over the same journal — given to Studio
   * by mistake, or built by another process — created five users on a seats:1 licence (measured). The
   * latest boot's licence is the truth: one without `seats` clears the record, a lower one lowers it for
   * every store. The returned promise settles when the record is written; `create` waits for it too, and
   * retries it if it failed.
   */
  bindLicenceSeats(seats: number | undefined): Promise<void>;
}

/**
 * The error thrown by `create()` when the seat limit is exceeded. The `code` field is for
 * programmatic branching (a host, e.g. Studio, can map it to 402/403).
 */
export class SeatsExceededError extends Error {
  readonly code = 'SEATS_EXCEEDED';
  constructor(seats: number, active: number) {
    super(
      `@gnldev/auth-ee: seat limit reached (license: ${seats} seats, active users: ${active}) — ` +
        'cannot add a new user; upgrade the license or delete/revoke a user',
    );
    this.name = 'SeatsExceededError';
  }
}

export interface JournalUserStoreOptions {
  /**
   * A seat limit of your own. `create()` is rejected once the active (NON-revoked) users REACH it.
   * A licence with `seats` binds the store too (`createEnterpriseAuth` does it); the smaller of the
   * two applies, and an option LARGER than the licence's count is refused at that point. Leave it out
   * to use the licence's count; with neither, there is no limit.
   */
  seats?: number;
}

/** How many times a compare-and-set is retried when the record keeps changing under it. */
const MAX_CAS = 16;

/**
 * A user store on top of a journal. Requires `listKeys`, `putIfAbsent` and `putIfMatch`
 * (Sqlite/Postgres/InMemory provide all three).
 *
 * HONEST LIMIT: the journal port has no multi-key transaction. Concurrent requests are safe (every
 * shared key is claimed or changed by compare-and-set), but a process that DIES between the steps of a
 * `create` or `remove` can leave an email or a seat held by an id with no record. `revoke` is healed:
 * a seat held by a revoked user is taken back by the next `create`. The Postgres store runs each
 * operation in one transaction and has no such window.
 */
export function createJournalUserStore(journal: JournalLike, opts: JournalUserStoreOptions = {}): JournalUserStore {
  refuseUnknownNames('createJournalUserStore', opts, USER_STORE_NAMES);
  if (typeof journal.listKeys !== 'function') {
    throw new Error('@gnldev/auth-ee users: journal must support listKeys (Sqlite/Postgres/InMemory provide it)');
  }
  if (typeof journal.putIfAbsent !== 'function' || typeof journal.putIfMatch !== 'function') {
    throw new Error(
      '@gnldev/auth-ee users: journal must support putIfAbsent and putIfMatch — the seat count, the email ' +
        'uniqueness and every change to a user are compare-and-set on the journal (every first-party journal provides both)',
    );
  }
  const listKeys = journal.listKeys.bind(journal);
  const putIfAbsent = journal.putIfAbsent.bind(journal);
  const putIfMatch = journal.putIfMatch.bind(journal);
  const limit = new SeatLimit(opts.seats);

  /**
   * The licence's count, written into the journal by the store it was bound to (`bindLicenceSeats`).
   * Memoized per bind; a failed write is forgotten, so the next `create` retries it — and fails if it
   * fails again, rather than creating users on a limit nobody else can see.
   */
  let licenceRecord: { seats: number | undefined } | undefined;
  let licenceWritten: Promise<void> | undefined;
  const writeLicence = (): Promise<void> => {
    if (!licenceRecord) return Promise.resolve();
    const rec = licenceRecord;
    return (licenceWritten ??= journal.put(LICENCE_SEATS_KEY, rec.seats === undefined ? null : { seats: rec.seats })
      .catch((e) => { licenceWritten = undefined; throw e; }));
  };
  /** The limit `create` enforces: this object's own and bound limit, and the licence's count in the data. */
  async function seatLimitNow(): Promise<number | undefined> {
    await writeLicence();
    return minSeats(limit.value, licenceSeatsOf(await journal.get(LICENCE_SEATS_KEY)));
  }

  async function readUsers(): Promise<EeUserRecord[]> {
    const keys = await listKeys(USER_PRE).catch(() => [] as string[]);
    const out: EeUserRecord[] = [];
    for (const k of keys) {
      const rec = (await journal.get<EeUserRecord>(k).catch(() => null)) ?? null;
      if (rec && typeof rec === 'object' && Array.isArray(rec.roles)) out.push(rec);
    }
    return out;
  }

  const getUser = async (id: string): Promise<EeUserRecord | undefined> =>
    (await journal.get<EeUserRecord | null>(USER_PRE + id)) ?? undefined;

  /** A record with its `lastUsedAt`, which lives under its own key (records written before that carry one inline). */
  async function withLastUsed(u: EeUserRecord): Promise<EeUserRecord> {
    const t = await journal.get<number | null>(USED_PRE + u.id).catch(() => undefined);
    const last = Math.max(u.lastUsedAt ?? -Infinity, typeof t === 'number' ? t : -Infinity);
    return Number.isFinite(last) ? { ...u, lastUsedAt: last } : u;
  }

  /** Take a key that is absent or released (`null`). */
  const claimKey = async (key: string, id: string): Promise<boolean> =>
    (await putIfAbsent(key, id)) || (await putIfMatch(key, null, id));
  /** Release a key only if `id` still holds it. */
  const releaseKey = async (key: string, id: string): Promise<void> => { await putIfMatch(key, id, null); };

  /**
   * Change one record by compare-and-set on the value that was read, retrying when it moved. Returns
   * the record before and after, or undefined if there is no such user.
   */
  async function mutate(id: string, change: (u: EeUserRecord) => EeUserRecord): Promise<{ before: EeUserRecord; after: EeUserRecord } | undefined> {
    for (let i = 0; i < MAX_CAS; i++) {
      const before = await getUser(id);
      if (!before) return undefined;
      const after = change(before);
      if (after === before || (await putIfMatch(USER_PRE + id, before, after))) return { before, after };
    }
    throw new Error(`@gnldev/auth-ee users: user '${id}' kept changing while it was being written (${MAX_CAS} attempts); retry`);
  }

  /**
   * A free seat taken for `id` — or SeatsExceededError. The SLOT is what makes it race-safe: two creates
   * that both read a free count still cannot both take slot 0. The count only covers what slots cannot
   * see: an active user written before seats were slots holds none and still takes a seat (`legacy`),
   * and slots above a limit that was lowered since are still held. Same rule as the Postgres store.
   */
  async function claimSeat(id: string, max: number): Promise<number> {
    const active = (await readUsers()).filter((u) => !u.revoked);
    const legacy = active.filter((u) => u.seat === undefined).length;
    if (active.length >= max) throw new SeatsExceededError(max, active.length);
    for (let n = 0; n < max - legacy; n++) {
      const key = SEAT_PRE + n;
      if (await claimKey(key, id)) return n;
      // A seat whose holder was revoked (or holds another seat) was left behind by a `revoke` that died
      // before releasing it. A holder with NO record may be a `create` in progress: left alone.
      const holder = await journal.get<string | null>(key);
      if (typeof holder !== 'string') continue;
      const h = await getUser(holder);
      if (h && (h.revoked || h.seat !== n) && (await putIfMatch(key, holder, id))) return n;
    }
    throw new SeatsExceededError(max, Math.max(active.length, max));
  }

  return {
    get seats() { return limit.value; },
    bindLicenceSeats(seats) {
      limit.bindLicence(seats); // throws here, synchronously, for an option above the licence
      licenceRecord = { seats: limit.licenceSeats };
      licenceWritten = undefined;
      const written = writeLicence();
      written.catch(() => {}); // `createEnterpriseAuth` does not await it; `create` does
      return written;
    },

    async authenticate(token, now = Date.now()) {
      if (!token) return null;
      const userId = await journal.get<string>(TOKEN_PRE + sha256(token)).catch(() => undefined);
      if (!userId) return null;
      const u = await getUser(userId).catch(() => undefined);
      if (!u) return null;
      if (u.revoked) return null;
      if (u.expiresAt != null && u.expiresAt < now) return null;
      // Its own key: rewriting the record here undid any update/revoke/remove that landed meanwhile.
      await journal.put(USED_PRE + u.id, now).catch(() => {});
      return {
        kind: kindOfRecord(u.kind),
        id: u.id,
        roles: u.roles,
        ...(u.orgId ? { orgId: u.orgId } : {}),
        ...(u.permissions ? { permissions: u.permissions } : {}),
      };
    },

    async list() {
      const users = await Promise.all((await readUsers()).map(withLastUsed));
      return users.map(publicOf).sort((a, b) => (a.email ?? a.id).localeCompare(b.email ?? b.id));
    },

    async create(input) {
      const n = normalizeCreate(input, Date.now());
      const id = newUserId();
      const emailKey = n.email !== undefined ? EMAIL_PRE + emailKeyOf(n.email) : undefined;
      if (n.email !== undefined && emailKey !== undefined) {
        // A record written before ids were random has the lowercased email AS its id, and no email key.
        if (await getUser(emailKeyOf(n.email))) throw new Error(`a user with email '${n.email}' already exists`);
        if (!(await claimKey(emailKey, id))) throw new Error(`a user with email '${n.email}' already exists`);
      }
      let seat: number | undefined;
      let written = false;
      try {
        const max = await seatLimitNow();
        if (max !== undefined) seat = await claimSeat(id, max);
        const token = 'eeu_' + randomBytes(24).toString('hex'); // given to the customer once
        const rec: EeUserRecord = {
          id,
          ...(n.email !== undefined ? { email: n.email } : {}),
          ...(n.name !== undefined ? { name: n.name } : {}),
          // Permission source: the role ladder (viewer/member/admin) by default; an EXPLICIT permissions[]
          // (checkbox-level, from the Studio catalog) OVERRIDES the role grants at authorization time.
          roles: n.roles,
          kind: n.kind,
          ...(n.permissions.length ? { permissions: n.permissions } : {}),
          ...(n.orgId !== undefined ? { orgId: n.orgId } : {}),
          tokenHash: sha256(token),
          createdAt: n.createdAt,
          ...(n.expiresAt != null ? { expiresAt: n.expiresAt } : {}),
          ...(seat !== undefined ? { seat } : {}),
        };
        written = true;
        await journal.put(USER_PRE + id, rec);
        await journal.put(TOKEN_PRE + rec.tokenHash, id);
        return { user: publicOf(rec), token };
      } catch (e) {
        // Nothing of a failed create stays: a record without its token is a user nobody can log in as,
        // listed and counted against the seats all the same.
        if (written) await journal.put(USER_PRE + id, null).catch(() => {});
        if (seat !== undefined) await releaseKey(SEAT_PRE + seat, id).catch(() => {});
        if (emailKey !== undefined) await releaseKey(emailKey, id).catch(() => {});
        throw e;
      }
    },

    async update(id, patch) {
      const p = normalizePatch(patch);
      const r = await mutate(id, (u) => {
        const rec: EeUserRecord = { ...u };
        if (p.roles) rec.roles = p.roles;
        if (p.kind) rec.kind = p.kind;
        if (p.permissions !== undefined) {
          // An empty array clears the explicit override → authorization falls back to the role grants.
          if (p.permissions.length) rec.permissions = p.permissions;
          else delete rec.permissions;
        }
        return rec;
      });
      if (!r) throw new Error(`user '${id}' not found`);
      // The tokenHash / reverse index are untouched → the token keeps working with the new grants.
      return publicOf(await withLastUsed(r.after));
    },

    async remove(id) {
      const u = await getUser(id);
      if (!u) return;
      if (u.tokenHash) await journal.put(TOKEN_PRE + u.tokenHash, null);
      await journal.put(USER_PRE + id, null);
      await journal.put(USED_PRE + id, null);
      if (u.seat !== undefined) await releaseKey(SEAT_PRE + u.seat, id);
      if (u.email) await releaseKey(EMAIL_PRE + emailKeyOf(u.email), id);
    },

    async revoke(id) {
      const u = await getUser(id);
      if (!u) return; // ignored — consistent with remove (idempotent)
      if (u.tokenHash) await journal.put(TOKEN_PRE + u.tokenHash, null); // access is cut first
      const r = await mutate(id, (cur) => {
        if (cur.revoked && cur.seat === undefined) return cur;
        const { seat: _seat, ...rest } = cur;
        void _seat;
        return { ...rest, revoked: true }; // the record is NOT deleted — history/audit is kept
      });
      if (r?.before.seat !== undefined) await releaseKey(SEAT_PRE + r.before.seat, id);
    },
  };
}
