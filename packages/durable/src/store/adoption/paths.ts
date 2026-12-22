// "adopt the root into an organization" (design §7e), ONCE for every store, over the statements of one engine family
// (`AdoptionQ`: sql.ts for Postgres, MySQL, MariaDB and SQLite; mongo.ts for MongoDB). The path decides; the engine
// family only binds and runs the statements.
//
// In ONE transaction (AD2: refused whole, "a half-migrated store is worse than an unmigrated one"), in this order:
//   2. the `organizations` row of :o: the first-use insert (only under `allowUnregistered`), then read shared and held
//      to commit; `purging` or `purged` refuses (R13: no owner data is written under either mark); then
//      `adopted_root = true` (AD5: every read of a keyed digest in :o also looks up the root's);
//   3. THE TWIN READS, before anything is written: a root row whose key :o holds is, by its table's rule, a refusal
//      (`AdoptionConflictError`, the whole adoption), the organization's row kept (`subjects`, AD6; `cache`), or a sum
//      (the counters); and a root run whose id has a tombstone in :o (THE TOMBSTONE CHECK, PL43) refuses as a twin;
//   4. the moves, one statement per table: `subjects` (its twins deleted first), `threads` by copy, its child tables,
//      the root `threads` rows deleted last (`messages` holds the one foreign key); a run's 19 tables; the person's
//      records and the suggestions; the audit lines about a person not yet anonymised (AD7, AD10); the PLAIN sha256
//      tombstones (AD5; a keyed tombstone and every receipt stay at the root); `cache` (its twins deleted first);
//      `ext_records` by namespace;
//   5. the counters, summed into :o's rows (inserted when absent), the root rows deleted.
// A run's execution columns (`exec_*`, the holder, the attempt epoch) move with its `runs` row: they name no scope (0.18's
// root execution records were keyed by the scope, so it deleted them), and no root run is in flight when the move runs.
// Before step 2, the blockers: work in progress at the root (rules.ts) and a root run in flight (CELL M), refused whole.
// A DRY RUN reads the same and counts the same, writes nothing and opens no transaction.
import { adoptionConflict } from '../../adoption.js';
import { AdoptionBlockedError } from '../../errors.js';
import { isPlatformKey as isPlatform } from '../../organization.js';
import type { KeyRing } from '../keys.js';
import { runDigestsOf } from '../owners/rules.js';
import {
  MOVED_COUNTER_NAMESPACES, MOVED_EXT_NAMESPACES, NAMED_TWIN_TABLES, PERSON_TABLES, RUN_TABLES, SUMMED_TABLES, THREAD_CHILDREN,
  MARK_BLOCKERS, WORK_BLOCKERS, bucketOf, logStays, metaStays, shapeOf, sumColumns, twinName, type Blocker, type Cond, type Pass, type TableShape,
} from './rules.js';
import type { AdoptRootResult } from './types.js';

/** A root row as the store read it: its key's values (raw, to bind again) and, for a sum, the values it adds. */
export interface RootRow { readonly key: readonly unknown[]; readonly sums?: readonly unknown[] }

/** The statements of one engine family, inside the adoption's transaction (or, for a dry run, outside any). */
export interface AdoptionQ {
  readonly dryRun: boolean;
  /** Statement 2's read of :o's row: the first-use insert first when `firstUse` (never in a dry run), then a shared read. */
  readOrganization(orgId: string, firstUse: boolean): Promise<{ readonly status: string } | undefined>;
  /** The first root row a blocker finds (its `name` columns), or undefined. */
  firstBlocking(b: Blocker): Promise<unknown[] | undefined>;
  /**
   * The root runs IN FLIGHT, by id (the engine's one rule, model.ts `runsInFlight`, as `subjectRuns` reads it: `running`
   * with no person to wait on, or not completed with one of its steps or its calls claimed `running`, its own claim or the
   * window row its call points at), and how many root runs wait on a person without being in flight (parked: they write
   * nothing until answered, and move).
   */
  inFlightRuns(): Promise<{ readonly inFlight: readonly string[]; readonly parked: number }>;
  /** `adopted_root = true` on :o's row. */
  markAdopted(orgId: string): Promise<void>;
  /** The root rows of a pass whose key :o already holds (with `sums` read for a sum pass). */
  twins(orgId: string, pass: Pass): Promise<RootRow[]>;
  /** Rows of `shape` at the root meeting `conds` (`scope: 'root'`), or belonging to any organization (`'scoped'`). */
  count(shape: TableShape, conds: readonly Cond[], scope: 'root' | 'scoped'): Promise<number>;
  /** The distinct values of `col` among the root rows meeting `conds`. */
  distinct(shape: TableShape, col: string, conds: readonly Cond[]): Promise<unknown[]>;
  /** `cols` of the root rows meeting `conds`. */
  rows(shape: TableShape, cols: readonly string[], conds: readonly Cond[]): Promise<unknown[][]>;
  /** Which of these digests :o's `run_tombstones` hold. */
  tombstoned(orgId: string, digests: readonly Buffer[]): Promise<Buffer[]>;
  /** Deletes these root rows by key; the count. */
  deleteRoot(shape: TableShape, rows: readonly RootRow[]): Promise<number>;
  /** Adds a root row's `sums` into :o's row of the same key. */
  addInto(orgId: string, pass: Pass, row: RootRow): Promise<void>;
  /** `org_id` '' → :o for the root rows meeting `conds`; the count. */
  move(orgId: string, shape: TableShape, conds: readonly Cond[]): Promise<number>;
  /**
   * `work_records`: `org_id` '' → :o, each root record's number raised by :o's number of its namespace (its
   * `work_record_seq`, read before that table's sum); the count.
   */
  moveWorkLog(orgId: string): Promise<number>;
  /** `threads`: the root rows copied to :o (SQL; MongoDB moves them), before the child tables move; the count. */
  copyThreads(orgId: string): Promise<number>;
  /** `threads`: the root rows deleted after the child tables moved (SQL; nothing left on MongoDB). */
  dropRootThreads(): Promise<void>;
}

/** How a store runs the path: the tables it holds, and one transaction (or a dry run's plain reads). */
export interface AdoptionEngine {
  tables(): Promise<ReadonlySet<string>>;
  run<T>(dryRun: boolean, fn: (q: AdoptionQ) => Promise<T>): Promise<T>;
}

/** The blockers read before any write, in this order. */
const BLOCKERS: readonly Blocker[] = [...MARK_BLOCKERS, ...WORK_BLOCKERS];

/** The refusal's reason for root runs in flight (0.18's `assertNoRunsInFlight` wording): they are named, parked ones counted apart. */
const inFlightReason = (inFlight: readonly string[], parked: number): string =>
  `${inFlight.length} run(s) are still executing at the root (${inFlight.slice(0, 3).join(', ')}${inFlight.length > 3 ? ', …' : ''}), `
  + 'and adopting now would split them (their workers go on writing at the root); let them finish or cancel them (cancelAgentRun), '
  + 'then adopt again, or pass { allowInFlight: true } if their workers are gone.'
  + (parked > 0 ? ` ${parked} run(s) waiting on a person are not counted: they write nothing until answered, and move with the rest.` : '');

/** Root runs are read against :o's tombstones in pages of this many ids. */
const TOMBSTONE_PAGE = 200;

/** The passes of the moves, in the design's order, over the tables this store holds; `ext_records` and `counters` per their rows. */
async function passesOf(q: AdoptionQ, has: ReadonlySet<string>): Promise<{ before: Pass[]; threads: Pass | undefined; children: Pass[]; after: Pass[] }> {
  const p = (table: string, twin: Pass['twin'], conds: readonly Cond[] = [], sums?: readonly string[]): Pass => ({ shape: shapeOf(table), conds, twin, bucket: bucketOf(table), ...(sums ? { sums } : {}) });
  const before: Pass[] = [];
  if (has.has('subjects')) before.push(p('subjects', 'keep-organization'));
  const threads = has.has('threads') ? p('threads', 'refuse') : undefined;
  const children = THREAD_CHILDREN.filter((t) => has.has(t)).map((t) => p(t, 'refuse'));
  const after: Pass[] = [];
  for (const t of [...RUN_TABLES, ...PERSON_TABLES]) if (has.has(t)) after.push(p(t, 'refuse'));
  // AD7, AD10: a line about a person moves with the person; a line already anonymised, or about no person, stays.
  if (has.has('audit_log')) after.push(p('audit_log', 'refuse', [{ col: 'subject_id', notNull: true }, { col: 'subject_id', notPrefix: 'hmac:' }]));
  // AD5: the plain sha256 rows (0.18's) move; a keyed digest has the root scope in its input and stays.
  for (const t of ['run_tombstones', 'batch_tombstones']) if (has.has(t)) after.push(p(t, 'refuse', [{ col: 'digest_alg', eq: 'sha256' }]));
  if (has.has('cache')) after.push(p('cache', 'keep-organization'));
  // The work handle's records (B18): a log record or a ready entry the organization holds too refuses (0.18's log
  // collision); an ack the organization holds is kept; a namespace's number is summed, so no number is given twice.
  // A root log record is numbered after the organization's records of its namespace (before the sum below), so a reader
  // of the organization that persisted a cursor reads it: none lands behind the cursor, none is skipped.
  if (has.has('work_records')) after.push({ ...p('work_records', 'refuse'), renumber: 'work-log' });
  if (has.has('work_ready_set')) after.push(p('work_ready_set', 'refuse'));
  if (has.has('work_acks')) after.push(p('work_acks', 'keep-organization'));
  if (has.has('work_record_seq')) after.push(p('work_record_seq', 'sum', [], ['seq']));
  if (has.has('ext_records')) {
    const ext = shapeOf('ext_records');
    const logs = (await q.distinct(ext, 'namespace', []))
      .map(String).filter((ns) => ns.startsWith('log:') && ns.length > 4 && !logStays(ns));
    after.push(p('ext_records', 'refuse', [{ col: 'namespace', in: [...MOVED_EXT_NAMESPACES, ...logs.sort()] }]));
    const stay = (await q.rows(ext, ['record_key'], [{ col: 'namespace', eq: 'meta' }])).filter((r) => metaStays(String(r[0])));
    after.push({ ...p('ext_records', 'refuse', [{ col: 'namespace', eq: 'meta' }, ...(stay.length ? [{ cols: ['record_key'], notRows: stay }] : [])]), bucket: 'meta' });
  }
  for (const t of SUMMED_TABLES) if (has.has(t)) after.push(p(t, 'sum', [], sumColumns(shapeOf(t))));
  if (has.has('counters')) {
    const c = shapeOf('counters');
    // PL76i: a developer's counter whose key is a platform key stays at the root, as today.
    const stay = (await q.rows(c, ['key_hash', 'field_hash', 'counter_key'], [{ col: 'namespace', eq: 'user' }]))
      .filter((r) => isPlatform(String(r[2]))).map((r) => [r[0], r[1]]);
    after.push(p('counters', 'sum', [{ col: 'namespace', in: MOVED_COUNTER_NAMESPACES }, ...(stay.length ? [{ cols: ['key_hash', 'field_hash'], notRows: stay }] : [])], ['value']));
  }
  return { before, threads, children, after };
}

/** THE ADOPTION (see the file's head). */
export async function adoptRootPath(e: AdoptionEngine, keys: KeyRing, orgId: string, dryRun: boolean, allowUnregistered: boolean, allowInFlight = false): Promise<AdoptRootResult> {
  const has = await e.tables();
  return e.run(dryRun, async (q) => {
    // Work in progress at the root the adoption would split refuses it, read before any write (a dry run too).
    for (const b of BLOCKERS) {
      if (!has.has(b.table)) continue;
      const row = await q.firstBlocking(b);
      if (row === undefined) continue;
      const key = twinName(b.table, row);
      throw new AdoptionBlockedError(`@gnldev/durable: adoptIntoOrg refused, nothing was moved: ${b.reason} (${key}).`, { orgId, table: b.table, key, reason: b.reason });
    }
    // A root run still executing (0.18's `assertNoRunsInFlight`): moved under its worker, the worker goes on writing at the
    // root while its rows are the organization's, so one run is split in two scopes. A run waiting on a person is not in
    // flight and moves. `allowInFlight` is the way out for runs whose workers are gone.
    if (!allowInFlight && has.has('runs')) {
      const { inFlight, parked } = await q.inFlightRuns();
      if (inFlight.length > 0) {
        const key = twinName('runs', [inFlight[0]!]);
        const reason = inFlightReason(inFlight, parked);
        throw new AdoptionBlockedError(`@gnldev/durable: adoptIntoOrg refused, nothing was moved: ${reason} (${key}).`, { orgId, table: 'runs', key, reason });
      }
    }
    // 2. The organization's row: first use only under `allowUnregistered`, read shared and held; a purge's mark refuses.
    const org = await q.readOrganization(orgId, allowUnregistered && !dryRun);
    if (org === undefined && !(allowUnregistered && dryRun)) {
      throw new Error(`@gnldev/durable: adoptIntoOrg found no organization '${orgId}' in this store, so nothing was moved. Register it first, or pass { allowUnregistered: true }.`);
    }
    if (org && (org.status === 'purging' || org.status === 'purged')) {
      throw new Error(`@gnldev/durable: adoptIntoOrg refused: organization '${orgId}' is ${org.status} (no owner data is written under a purge's mark), so nothing was moved. `
        + 'Let a purge finish, then register the organization again before adopting into it.');
    }
    if (!dryRun) await q.markAdopted(orgId);

    const { before, threads, children, after } = await passesOf(q, has);
    const all = [...before, ...(threads ? [threads] : []), ...children, ...after];

    // 3. THE TWIN READS, before anything is written.
    const conflicts: string[] = [];
    const childConflicts: string[] = [];
    const twinsOf = new Map<Pass, RootRow[]>();
    for (const pass of all) {
      const found = await q.twins(orgId, pass);
      if (pass.twin !== 'refuse') twinsOf.set(pass, found);
      else for (const r of found) (NAMED_TWIN_TABLES.has(pass.shape.table) ? conflicts : childConflicts).push(twinName(pass.shape.table, r.key));
    }
    // PL43: the move of a root run is its birth in :o, so a root run whose id :o has tombstoned refuses like a twin.
    if (has.has('runs')) {
      const ids = (await q.rows(shapeOf('runs'), ['run_id'], [])).map((r) => String(r[0]));
      for (let i = 0; i < ids.length; i += TOMBSTONE_PAGE) {
        const page = ids.slice(i, i + TOMBSTONE_PAGE);
        const byDigest = new Map<string, string>();
        for (const id of page) for (const dg of runDigestsOf(keys, orgId, id)) byDigest.set(dg.toString('hex'), id);
        const hit = await q.tombstoned(orgId, page.flatMap((id) => runDigestsOf(keys, orgId, id)));
        for (const dg of hit) conflicts.push(twinName('run_tombstones', [byDigest.get(dg.toString('hex')) ?? dg]));
      }
    }
    if (conflicts.length) throw adoptionConflict(orgId, conflicts);
    if (childConflicts.length) throw adoptionConflict(orgId, childConflicts);

    // What already belongs to an organization, counted once per table before anything moves.
    let alreadyScoped = 0;
    const seen = new Set<string>();
    for (const pass of all) {
      if (seen.has(pass.shape.table)) continue;
      seen.add(pass.shape.table);
      alreadyScoped += await q.count(pass.shape, [], 'scoped');
    }

    const byTable: Record<string, number> = {};
    const moved: Record<string, number> = {};
    const bump = (pass: Pass, n: number) => {
      if (!n) return;
      byTable[pass.shape.table] = (byTable[pass.shape.table] ?? 0) + n;
      moved[pass.bucket] = (moved[pass.bucket] ?? 0) + n;
    };
    /** One pass: its twins by its rule, then its rows moved (a dry run counts what would move). */
    const apply = async (pass: Pass) => {
      const twins = twinsOf.get(pass) ?? [];
      if (dryRun) {
        // A kept organization row's root twin is deleted, not moved; a summed one is counted as moved.
        bump(pass, (await q.count(pass.shape, pass.conds, 'root')) - (pass.twin === 'keep-organization' ? twins.length : 0));
        return;
      }
      if (pass.twin === 'keep-organization' && twins.length) await q.deleteRoot(pass.shape, twins);
      if (pass.twin === 'sum' && twins.length) {
        for (const r of twins) await q.addInto(orgId, pass, r);
        await q.deleteRoot(pass.shape, twins);
        bump(pass, twins.length);
      }
      bump(pass, pass.renumber === 'work-log' ? await q.moveWorkLog(orgId) : await q.move(orgId, pass.shape, pass.conds));
    };

    // 4. and 5. The moves, in the design's order.
    for (const pass of before) await apply(pass);
    if (threads) {
      if (dryRun) await apply(threads);
      else bump(threads, await q.copyThreads(orgId));
    }
    for (const pass of children) await apply(pass);
    if (threads && !dryRun) await q.dropRootThreads();
    for (const pass of after) await apply(pass);
    return { orgId, dryRun, moved, byTable, alreadyScoped };
  });
}
