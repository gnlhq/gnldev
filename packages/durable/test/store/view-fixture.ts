// The views' fixture: a store seeded with runs of the root, of two organizations and of several people, and
// the reads a later operation makes from a bound port's restriction (its WHERE clause, its write's
// organization), run against the real `runs` and `run_details` tables. Seeded on SQLite: the WHERE clause is
// the dialect-neutral `$n` form every SQL engine binds; the other legs' seeds are their wiring packages'.
import { expect } from 'vitest';
import { engineOf, type Store } from '../../src/store/port.js';
import type { SqlEngine } from '../../src/store/sql-dialect/dialect.js';
import { portOfGiven } from '../../src/store/link.js';
import {
  counterAnswered, hasPerson, readScope, servesCountsAndFeed, sqlReadFilter, writeOrg, refuseDecision,
  type Restriction, type RunOwnerRead,
} from '../../src/store/restriction.js';

export interface SeedRun { readonly orgId: string; readonly runId: string; readonly ownerKind: 'user' | 'staff' | 'unknown'; readonly subjectId: string | null }

/** Root runs of `s` and `t`; `o`'s runs of `s`, `t` and a staff member; `a`'s run of `s`. */
export const RUNS: readonly SeedRun[] = [
  { orgId: '', runId: 'r-root-s', ownerKind: 'user', subjectId: 's' },
  { orgId: '', runId: 'r-root-t', ownerKind: 'user', subjectId: 't' },
  { orgId: 'o', runId: 'r-o-s', ownerKind: 'user', subjectId: 's' },
  { orgId: 'o', runId: 'r-o-t', ownerKind: 'user', subjectId: 't' },
  { orgId: 'o', runId: 'r-o-staff', ownerKind: 'staff', subjectId: null },
  { orgId: 'a', runId: 'r-a-s', ownerKind: 'user', subjectId: 's' },
];
export const id = (r: { orgId: string; runId: string }): string => `${r.orgId}/${r.runId}`;
export const ALL = RUNS.map(id).sort();
export const ROOT_RUNS = ['/r-root-s', '/r-root-t'];
export const O_RUNS = ['o/r-o-s', 'o/r-o-staff', 'o/r-o-t'];

const sql = (store: Store): SqlEngine => {
  const e = engineOf(store);
  if (e.family !== 'sql') throw new Error('the views fixture seeds a SQL store');
  return e;
};

// The values a NOT NULL column without a default takes in the seed (the CHECKs of `runs` respected).
const FILL: Record<string, unknown> = { started_by: 'direct', user_append_state: 'none', produced_append_state: 'none' };

async function insertRow(store: Store, table: string, values: Record<string, unknown>): Promise<void> {
  const e = sql(store);
  const cols = (await e.query(`PRAGMA table_info("gnl_${table}")`)).rows as Array<{ name: string; type: string; notnull: bigint; dflt_value: unknown }>;
  const row: Record<string, unknown> = {};
  for (const c of cols) {
    if (c.name in values) row[c.name] = values[c.name];
    else if (Number(c.notnull) && c.dflt_value === null && c.name !== 'status') row[c.name] = FILL[c.name] ?? (c.type === 'TEXT' ? '' : c.type === 'BLOB' ? Buffer.alloc(0) : 0);
  }
  const names = Object.keys(row);
  await e.query(`INSERT INTO "gnl_${table}" (${names.map((n) => `"${n}"`).join(', ')}) VALUES (${names.map((_, i) => `$${i + 1}`).join(', ')})`, names.map((n) => row[n]));
}

export async function insertRun(store: Store, r: SeedRun): Promise<void> {
  await insertRow(store, 'runs', { org_id: r.orgId, run_id: r.runId, owner_kind: r.ownerKind, subject_id: r.subjectId, request_root_id: r.runId, family_root_id: r.runId });
  await insertRow(store, 'run_details', { org_id: r.orgId, run_id: r.runId });
}

export async function seed(store: Store): Promise<void> {
  for (const r of RUNS) await insertRun(store, r);
}

/** The runs a read under `r` reaches (the runs table, by its own person columns). */
export async function readRuns(store: Store, r: Restriction): Promise<string[]> {
  const f = sqlReadFilter(r, { org: 't.org_id', run: { self: { ownerKind: 't.owner_kind', subjectId: 't.subject_id' } } });
  const rows = (await sql(store).query(`SELECT org_id, run_id FROM "gnl_runs" t WHERE ${f.sql}`, f.params)).rows;
  return rows.map((x) => `${x.org_id}/${x.run_id}`).sort();
}

/** The `run_details` rows a read under `r` reaches (every row through its run). */
export async function readDetails(store: Store, r: Restriction): Promise<string[]> {
  const f = sqlReadFilter(r, { org: 'd.org_id', run: { through: { runsTable: '"gnl_runs"', runId: 'd.run_id' } } });
  const rows = (await sql(store).query(`SELECT org_id, run_id FROM "gnl_run_details" d WHERE ${f.sql}`, f.params)).rows;
  return rows.map((x) => `${x.org_id}/${x.run_id}`).sort();
}

/** A write under `r`: a new run, in the organization the port binds (an unbound port's operation names `''`). */
export async function writeRun(store: Store, r: Restriction, runId: string): Promise<string> {
  const w = writeOrg(r);
  const orgId = w.kind === 'bound' ? w.orgId : '';
  await insertRun(store, { orgId, runId, ownerKind: 'staff', subjectId: null });
  return orgId;
}

/** A candidate run's owner, read from the seeded table. */
export function ownerReader(store: Store): (orgId: string, runId: string) => Promise<RunOwnerRead> {
  return async (orgId, runId) => {
    const rows = (await sql(store).query('SELECT org_id, owner_kind, subject_id FROM "gnl_runs" WHERE org_id = $1 AND run_id = $2', [orgId, runId])).rows;
    const x = rows[0];
    return x ? { orgId: String(x.org_id), ownerKind: String(x.owner_kind), subjectId: x.subject_id === null ? null : String(x.subject_id) } : undefined;
  };
}

/** Everything an operation reads from a made object's port, in one value a test compares. */
export interface PortAnswer {
  readonly runs: string[];
  readonly details: string[];
  readonly write: string;
  readonly decides: boolean;
  readonly counts: boolean;
}

export async function answerOf(store: Store, given: unknown): Promise<PortAnswer> {
  const r = portOfGiven(given, 'the test').restriction;
  const w = writeOrg(r);
  let decides = true;
  try { refuseDecision(r, 'decideRunAccess'); } catch { decides = false; }
  return {
    runs: await readRuns(store, r),
    details: await readDetails(store, r),
    write: w.kind === 'bound' ? w.orgId : '(unbound)',
    decides,
    counts: servesCountsAndFeed(r),
  };
}

/** The read scope and person flag, for an assertion's message. */
export const scopeOf = (r: Restriction) => ({ ...readScope(r), person: hasPerson(r) });

export { counterAnswered };

/** Expects `fn` to throw an error whose message is exactly `message`. */
export function expectMessage(fn: () => unknown, message: string): void {
  let thrown: unknown;
  try { fn(); } catch (e) { thrown = e; }
  expect(thrown, `expected a throw: ${message}`).toBeInstanceOf(Error);
  expect((thrown as Error).message).toBe(message);
}
