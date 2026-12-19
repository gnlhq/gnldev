// Ruling R21 (K-1, round 4; finding O1): retention protects exactly the runs for which `pendingWork` lists
// something a person must answer — ONE predicate serves both, so they cannot disagree. A terminal run has no
// open outcome question (nothing will read that record again): a COMPLETED 0.18 run that holds a `failed`
// side-effecting record is purged, as 0.18 purges it. Measured on the branch (verifier,
// `.verify2/E-018-journals.log`, E1): `sweepRuns` kept such a run for ever (`keptSuspended`) while
// `pendingWork` listed nothing for it — `hasOpenOutcomeQuestion` reads the run's records without its status.
//
// Both retention paths are exercised: the indexed FAST path (no `suspendedTtlMs`) and the SLOW scan
// (`suspendedTtlMs` given; the value is far beyond every run's age so that only the question, never the
// expiry arm, decides). Real Postgres, real processes for the runs (the crash path SIGKILLs the tool body
// after its effect; the throw path is a side-effecting body that throws); the two 0.18 journals are the
// ones captured on `main` @ 7cfef901 and restored as 0.18 left them (a completed run is NOT resumed here).
//
//   1. a completed 0.18 run with a `failed` side-effecting record is purged on both paths (RED until R21);
//   2. siblings (GREEN): a run with an open outcome question is kept on both paths;
//   3. the one-predicate property: one store, runs in mixed states, kept set == `pendingWork`'s
//      inDoubt ∪ awaitingApproval run ids, on both paths.
//
// PROPOSED SURFACE: none.
import { describe, it, expect, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { restore018Upgraded, type Legacy018Tables } from './legacy-018-pg.js';
import { sweepRuns, listRunsArray, pendingWork, storeLiveness, livenessFor } from '../src/index.js';
import { PostgresStorage } from '../src/postgres-storage.js';
import { PG_BASE, freshDb, turn as crashTurn, observe, inDoubtOf, askedCall, approveUntilTheBodyRuns, type Db } from './outcome-unknown/harness.js';
import { turn as throwTurn, answer, payInDoubt } from './fixtures/outcome-unknown-throw-harness.js';
import type { ThrowCfg } from './fixtures/outcome-unknown-throw-scenario.js';

const here = dirname(fileURLToPath(import.meta.url));
const dbs: Db[] = [];
afterEach(() => { dbs.splice(0).forEach((d) => d.drop()); });
const newDb = (): Db => { const d = freshDb(); dbs.push(d); return d; };

const DAY = 24 * 60 * 60 * 1000;
const T = { timeout: 280_000 };
type Path = { name: string; extra: Record<string, unknown> };
// Far beyond any run's age (the 0.18 fixtures are days old): the expiry arm never decides, the question does.
const PATHS: Path[] = [
  { name: 'fast path (no suspendedTtlMs)', extra: {} },
  { name: 'slow scan (suspendedTtlMs given)', extra: { suspendedTtlMs: 365 * DAY } },
];

const FIXTURES = {
  declared: join(here, 'fixtures', 'outcome-unknown-throw-journal-018-declared.json'),
  undeclared: join(here, 'fixtures', 'outcome-unknown-throw-journal-018-undeclared.json'),
  gate: join(here, 'outcome-unknown', 'journal-018-gate-over-dead-attempt.json'),
};

/**
 * Restores the rows 0.18 processes left, exactly as captured: the real 0.18 `PostgresStorage` makes the 0.18 tables, the
 * captured rows go in, then today's `upgrade()` serves them (once per database, before any run of today's is written).
 */
async function restore018(db: Db, ...files: string[]): Promise<string[]> {
  const fixtures = files.map((f) => JSON.parse(readFileSync(f, 'utf8')) as { runId: string; tables: Record<string, Array<Record<string, unknown>>> });
  const tables: Legacy018Tables = {};
  for (const f of fixtures) for (const [table, rows] of Object.entries(f.tables)) tables[table] = [...(tables[table] ?? []), ...rows];
  await restore018Upgraded(db.url, { tables });
  return fixtures.map((f) => f.runId);
}

/** The run list, and what `gnl pending` lists a person to answer (inDoubt ∪ awaitingApproval), by run id. */
async function snapshot(db: Db): Promise<{ status: Map<string, string>; listed: string[]; pending: Awaited<ReturnType<typeof pendingWork>> }> {
  const storage = new PostgresStorage({ connectionString: db.url });
  (storage as any).pool?.on?.('error', () => {});
  try {
    if (!livenessFor(storage.runs)) await storeLiveness(storage.runs, { own: () => (storage as any).processLiveness?.() });
    const status = new Map((await listRunsArray(storage.runs as any)).map((r: any) => [r.runId as string, String(r.status)] as const));
    const pending = await pendingWork(storage.runs as any);
    const listed = [...new Set([...pending.inDoubt, ...pending.awaitingApproval].map((c) => c.runId))].sort();
    return { status, listed, pending };
  } finally { await storage.close?.().catch(() => {}); }
}

/** One sweep on a fresh connection; every run's last activity is older than the horizon. Returns the runs left. */
async function sweep(db: Db, extra: Record<string, unknown>) {
  const storage = new PostgresStorage({ connectionString: db.url });
  (storage as any).pool?.on?.('error', () => {});
  try {
    const result = await sweepRuns(storage.runs as any, { olderThanMs: 10 * 60 * 1000, now: Date.now() + DAY, ...extra } as any);
    const left = (await listRunsArray(storage.runs as any)).map((x: any) => x.runId as string).sort();
    return { result, left };
  } finally { await storage.close?.().catch(() => {}); }
}

// ── runs, each built by real processes ────────────────────────────────────────────────────────────────────
/** The throw path: a side-effecting body lands its effect and throws; the run waits on the outcome question. */
const THROWS: ThrowCfg = { kind: 'none', fail: 'throw', failTimes: 1000 };

/** Crash path: approved, the body's process is SIGKILLed after its effect, a healthy process parks the run. */
async function parkOnCrash(db: Db, runId: string): Promise<void> {
  const first = await crashTurn(db, { runId, kind: 'confirm', entry: 'runDurable', start: true });
  const { approvals, died } = await approveUntilTheBodyRuns(db, { runId, kind: 'confirm', entry: 'runDurable', crash: 'after', firstQuestion: first.result.interrupts[0].toolCallId });
  expect(died.signal, `setup: ${runId}: the approved attempt is SIGKILLed after its effect`).toBe('SIGKILL');
  await crashTurn(db, { runId, kind: 'confirm', entry: 'runDurable', approvals });
  const seen = await observe(db, runId);
  expect(inDoubtOf(seen.pending, runId, askedCall(approvals)), `setup: ${runId} is parked on the outcome question (crash path)`).toBeDefined();
}

async function parkOnThrow(db: Db, runId: string): Promise<void> {
  await throwTurn(db, { runId, entry: 'runDurable', tool: THROWS, start: true });
  const seen = await observe(db, runId);
  expect(payInDoubt(seen, runId), `setup: ${runId} is parked on the outcome question (throw path)`).toBeDefined();
}

const msg = (what: string, left: string[], listed: string[], all: string[]) =>
  `${what}\n  runs in the store : ${JSON.stringify(all)}\n  pendingWork lists : ${JSON.stringify(listed)}\n  retention kept    : ${JSON.stringify(left)}`;

describe.skipIf(!PG_BASE)('R21 (1): a completed 0.18 run with a failed side-effecting record is purged, as 0.18 purges it', () => {
  for (const p of PATHS) {
    for (const which of ['declared', 'undeclared'] as const) {
      it(`${which} tool · ${p.name}`, T, async () => {
        const db = newDb();
        const [runId] = (await restore018(db, FIXTURES[which])) as [string];
        const before = await snapshot(db);
        expect(before.status.get(runId), 'setup: the restored 0.18 run is completed').toBe('completed');
        expect(before.listed, 'setup: pendingWork lists nothing for a completed run').toEqual([]);
        const { result, left } = await sweep(db, p.extra);
        expect(left, `a completed run was kept although pendingWork lists nothing for it (sweep: ${JSON.stringify(result)})`).not.toContain(runId);
      });
    }
  }
});

describe.skipIf(!PG_BASE)('R21 (2) siblings (GREEN): a run with an open outcome question is kept on both paths', () => {
  for (const p of PATHS) {
    it(`crash path and throw path · ${p.name}`, T, async () => {
      const db = newDb();
      await parkOnCrash(db, 'r21-crash');
      await parkOnThrow(db, 'r21-throw');
      const { left } = await sweep(db, p.extra);
      expect(left, 'the run parked on the outcome question after a crash is kept').toContain('r21-crash');
      expect(left, 'the run parked on the outcome question after a throw is kept').toContain('r21-throw');
    });
  }
});

describe.skipIf(!PG_BASE)('R21 (3) one predicate: retention keeps exactly the runs pendingWork lists', () => {
  /** One store, runs in mixed states (no run with a live holder: that one is neither listed nor purged by age). */
  async function mixedStore(): Promise<{ db: Db; all: string[] }> {
    const db = newDb();
    // 0.18 journals: completed with a failed side-effecting record (both kinds of tool), and the gate over a dead attempt.
    // They go in first: a database today's store has written to is no longer a 0.18 database.
    const [declared, undeclared, gate] = (await restore018(db, FIXTURES.declared, FIXTURES.undeclared, FIXTURES.gate)) as [string, string, string];
    // completed normally
    await throwTurn(db, { runId: 'mix-completed', entry: 'runDurable', tool: { kind: 'none', fail: 'none' }, start: true });
    // suspended on an ordinary approval
    await crashTurn(db, { runId: 'mix-approval', kind: 'confirm', entry: 'runDurable', start: true });
    // parked on an outcome question: crash path, throw path
    await parkOnCrash(db, 'mix-parked-crash');
    await parkOnThrow(db, 'mix-parked-throw');
    // answered "it ran", then completed
    await parkOnThrow(db, 'mix-answered-ran');
    expect(await answer(db, 'mix-answered-ran', 'ran'), 'setup: the answer is recorded').toBe(true);
    await throwTurn(db, { runId: 'mix-answered-ran', entry: 'resumeRun', tool: THROWS });
    const all = ['mix-completed', 'mix-approval', 'mix-parked-crash', 'mix-parked-throw', 'mix-answered-ran', declared, undeclared, gate].sort();
    // the setup each expectation below rests on
    const s = await snapshot(db);
    expect([...s.status.keys()].sort(), 'setup: every run is in the run list').toEqual(all);
    expect(s.status.get('mix-completed'), 'setup').toBe('completed');
    expect(s.status.get('mix-answered-ran'), 'setup: answered "it ran", then the run finished').toBe('completed');
    expect(s.status.get(declared), 'setup').toBe('completed');
    expect(s.status.get(undeclared), 'setup').toBe('completed');
    expect(s.listed, 'setup: what a person has to answer').toEqual(['mix-approval', 'mix-parked-crash', 'mix-parked-throw', gate].sort());
    return { db, all };
  }

  for (const p of PATHS) {
    it(`kept set == pendingWork's inDoubt ∪ awaitingApproval · ${p.name}`, T, async () => {
      const { db, all } = await mixedStore();
      const { listed } = await snapshot(db);
      const { left, result } = await sweep(db, p.extra);
      expect(left, msg(`retention and pendingWork disagree (sweep: ${JSON.stringify(result)})`, left, listed, all)).toEqual(listed);
    });
  }
});
