// K-7a — a SIGKILL at every write of the retention sweep never leaves "record gone, no tombstone".
//
// Real Postgres, real OS processes. A completed run (side effect: one row in a plain ledger table the engine
// knows nothing about) is seeded; a child process then runs `sweepRuns({ olderThanMs, now })` — no tombstone
// option, as a default install calls it — and is killed with SIGKILL immediately BEFORE and immediately AFTER
// every statement that changes the database (k7a/sweep-proc.ts counts them at the driver, so the test holds
// however the sweep groups its writes: one transaction, four, or a delete followed by a separate put).
// A fresh call with the same run id then arrives, and the ledger is read.
//
// What the matrix must show, at EVERY crash point (see the four tests below):
//   - the ledger still holds exactly ONE effect (the work never ran again);
//   - where the record is gone, the call was refused with `RunSweptError`;
//   - never a half state: the record is entirely there (and the call replays its recorded answer) or entirely
//     gone (and the call is refused). A tombstone written in a separate step after the deletion, or before
//     it, shows up here as "record gone, call ran" or "record there, call refused".
//
// PROPOSED SURFACE: only what the decision names, with names that exist today — `RunSweptError` (code
// `run_swept`), and `sweepRuns` called with no tombstone option.
//
// Gated like the other real-store tests: it runs when GNL_PG_URL is set (a database per point, dropped after).
import { describe, it, expect, afterAll, beforeAll, vi } from 'vitest';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { stepCountIs } from 'ai';
import { toJournal } from '../src/index.js';
import { PostgresStorage } from '../src/postgres-storage.js';
import { runDurable } from '../src/run.js';
import { readRunTombstone } from '../src/run-tombstone.js';
import { storeRowsOf } from './fixtures/store-rows.js';
import { createMockModel, countToolResults, toolCallResult, finalTextResult } from './mock.js';

const PG_URL = process.env.GNL_PG_URL;
const ROOT = join(__dirname, '..', '..', '..');
const PROC = join(__dirname, 'k7a', 'sweep-proc.ts');
const pg = createRequire(join(ROOT, 'packages', 'durable', 'package.json'))('pg');
const HOUR = 3_600_000;
const ANSWER = 'the-recorded-answer';

beforeAll(() => { vi.spyOn(console, 'warn').mockImplementation(() => {}); });

interface Child { code: number | null; signal: NodeJS.Signals | null; out: string }
const runProc = (env: Record<string, string>): Promise<Child> => new Promise((resolve) => {
  // `node --import tsx` and not the `tsx` launcher: the launcher forks, and the kill must land on the process that holds the connection.
  const c = spawn(process.execPath, ['--import', 'tsx', PROC], { env: { ...process.env, ...env }, cwd: join(__dirname, '..') });
  let out = '';
  c.stdout.on('data', (b: Buffer) => { out += b.toString(); });
  c.stderr.on('data', (b: Buffer) => { out += b.toString(); });
  const timer = setTimeout(() => c.kill('SIGKILL'), 90_000);
  c.on('close', (code, signal) => { clearTimeout(timer); resolve({ code, signal, out }); });
});

interface PointResult {
  point: string;
  killed: boolean;
  state: 'intact' | 'gone' | 'partial';
  parts: string; // which parts of the run the store still holds: events, outcome, call, plus the exec record
  tombstone: boolean; // the store's swept tombstone row (run_tombstones) exists for the run id
  outcome: string; // 'ran' (the call went through) or the name of the error it threw
  effects: number;
}

let seq = 0;
/** One crash point: a fresh database, a seeded completed run, the sweep killed at `crash`, the same id called again. */
async function onePoint(crash: string | undefined): Promise<{ result: PointResult; statements: string[]; child: Child }> {
  const dbName = `k7a_c_${process.pid}_${Date.now().toString(36)}_${seq++}`;
  const admin = new pg.Client({ connectionString: PG_URL });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${dbName}`);
  const url = new URL(PG_URL!); url.pathname = `/${dbName}`;
  const dbUrl = url.toString();
  const ledger = new pg.Pool({ connectionString: dbUrl, max: 1 });
  ledger.on('error', () => undefined); // a pooled client the server ends (the database is dropped under it) is not this test's failure
  await ledger.query('CREATE TABLE k7a_effects (id bigserial PRIMARY KEY, tag text NOT NULL)');
  const tools = {
    charge: {
      description: 'charge', sideEffect: true, recover: async () => ({ done: false as const }),
      execute: async () => { await ledger.query("INSERT INTO k7a_effects(tag) VALUES ('charge')"); return { ok: 1 }; },
    },
  };
  const model = () => createMockModel(async ({ prompt }: any) =>
    countToolResults(prompt) === 0 ? toolCallResult('charge', 'c-0', { a: 1 }) : finalTextResult(ANSWER));
  const runId = 'k7a-run-1';
  const call = (journal: unknown) => runDurable({ journal, runId, model: model(), tools, prompt: 'charge once', stopWhen: stepCountIs(4) } as never);
  try {
    // Seed: the run completes in this process (nothing is killed here).
    const seed = new PostgresStorage({ connectionString: dbUrl });
    try { await call(toJournal(seed.runs)); } finally { await seed.close(); }

    // The sweep, in a child, a day later; killed at `crash` (or run to the end for the reference).
    const child = await runProc({ PG_URL: dbUrl, NOW: String(Date.now() + 24 * HOUR), ...(crash ? { CRASH: crash } : {}) });
    const statements = child.out.split('\n').filter((l) => l.startsWith('STMT ')).map((l) => l.replace(/^STMT \d+ /, ''));

    // The same id arrives again, on a fresh store (a new process's view).
    const after = new PostgresStorage({ connectionString: dbUrl });
    try {
    const journal = toJournal(after.runs);
    // The run's state is read from the STORE (its events, outcome and tool calls through the store's readers), not from a journal key:
    // intact = the run's outcome and its tool call are there; gone = nothing of the run; anything in between = partial.
    const rows = await storeRowsOf(dbUrl, [runId]);
    const hasOutcome = rows.some(([k]) => k === `${runId}:outcome`);
    const hasTool = rows.some(([k]) => k.startsWith(`${runId}:tool:`));
    const hasEvents = rows.some(([k]) => k.startsWith(`${runId}:ev:`));
    const hasExec = rows.some(([k]) => k.startsWith('__exec__:'));
    // Measured on SQLite for this seed (a completed run with one side-effecting call): the store holds the outcome and the call; no run events are written, so events are reported but not required.
    const parts = `events=${hasEvents} outcome=${hasOutcome} call=${hasTool} exec=${hasExec}`;
    const state: PointResult['state'] = rows.length === 0 ? 'gone' : hasOutcome && hasTool ? 'intact' : 'partial';
    const tombstone = (await readRunTombstone(journal as object, runId)) !== undefined;
    const outcome = await call(journal).then((r: any) => (r.text === ANSWER ? 'ran' : `ran:${r.text}`), (e: { name?: string }) => e?.name ?? 'error');
    const effects = (await ledger.query('SELECT count(*)::int n FROM k7a_effects')).rows[0].n as number;
    return { result: { point: crash ?? 'no-crash', killed: child.signal === 'SIGKILL', state, parts, outcome, effects, tombstone }, statements, child };
    } finally { await after.close(); }
  } finally {
    await ledger.end();
    await admin.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`).catch(() => undefined);
    await admin.end();
  }
}

async function pmap<T, R>(items: T[], limit: number, fn: (x: T) => Promise<R>): Promise<R[]> {
  const res: R[] = new Array(items.length); let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => { for (;;) { const i = next++; if (i >= items.length) return; res[i] = await fn(items[i]!); } }));
  return res;
}

interface Matrix { reference: PointResult; statements: string[]; points: PointResult[] }
let matrix: Matrix;
async function buildMatrix(): Promise<Matrix> {
  const ref = await onePoint(undefined);
  const n = ref.statements.length;
  const specs: string[] = [];
  for (let i = 1; i <= n; i++) specs.push(`${i}:before`, `${i}:after`);
  const points = await pmap(specs, 6, async (spec) => (await onePoint(spec)).result);
  return { reference: ref.result, statements: ref.statements, points };
}
const getMatrix = async (): Promise<Matrix> => matrix;

const table = (ps: PointResult[]): string => ps.map((p) => `${p.point.padEnd(9)} killed=${p.killed} state=${p.state} [${p.parts}] tombstone=${p.tombstone} outcome=${p.outcome} effects=${p.effects}`).join('\n');

describe.skipIf(!PG_URL)('a SIGKILL at every write of the retention sweep (real Postgres, real processes)', () => {
  afterAll(() => { /* databases are dropped per point */ });

  // The whole matrix is built once, here, so no single assertion cell carries its cost. Measured basis: ~68 crash points plus the
  // reference, 6 in parallel, took about 683 s on the server; the budget is about twice that, for a slower or busier host.
  beforeAll(async () => { matrix = await buildMatrix(); }, 1_500_000);

  it('the sweep wrote something to count, and every crash point was really reached (the matrix is not vacuous)', { timeout: 280_000 }, async () => {
    const m = await getMatrix();
    if (process.env.K7A_VERBOSE) console.log('MATRIX\nreference: ' + JSON.stringify(m.reference) + '\n' + m.statements.map((t, i) => `${i + 1} ${t}`).join('\n') + '\n' + table(m.points));
    expect(m.statements.length, 'statements the sweep sent').toBeGreaterThan(0);
    expect(m.reference.state, 'crash-free sweep: the record is gone').toBe('gone');
    const notKilled = m.points.filter((p) => !p.killed);
    expect(notKilled.map((p) => p.point), 'points where the child was not killed').toEqual([]);
    expect(m.points.some((p) => p.state === 'gone'), 'some point must be after the deletion').toBe(true);
    expect(m.points.some((p) => p.state === 'intact'), 'some point must be before the deletion').toBe(true);
    expect(m.reference.tombstone, 'crash-free sweep: the swept tombstone is in the store').toBe(true);
  });

  it('crash-free: sweep, then the same id again: the call is refused with RunSweptError and the effect count stays 1', { timeout: 280_000 }, async () => {
    const m = await getMatrix();
    expect(m.reference.outcome, 'the repeat of a swept id').toBe('RunSweptError');
    expect(m.reference.effects, 'effects in the ledger').toBe(1);
  });

  it('at every crash point the effect count stays 1 (the swept work never runs again)', { timeout: 280_000 }, async () => {
    const m = await getMatrix();
    const bad = m.points.filter((p) => p.effects !== 1);
    expect(bad.map((p) => `${p.point}: ${p.effects} effects (state ${p.state} [${p.parts}], outcome ${p.outcome})`), `\n${table(m.points)}\n`).toEqual([]);
  });

  it('at every crash point where the record is gone, the same id is refused with RunSweptError', { timeout: 280_000 }, async () => {
    const m = await getMatrix();
    const bad = m.points.filter((p) => p.state === 'gone' && p.outcome !== 'RunSweptError');
    expect(bad.map((p) => `${p.point}: record gone, but the call said '${p.outcome}'`), `\n${table(m.points)}\n`).toEqual([]);
  });

  it('FAKE-FIX CATCHER: the deletion and the tombstone are one atomic write: at every crash point the state is "record intact, call replays" or "record gone, call refused", nothing between', { timeout: 280_000 }, async () => {
    const m = await getMatrix();
    const partial = m.points.filter((p) => p.state === 'partial');
    expect(partial.map((p) => `${p.point}: part of the record survives [${p.parts}]`), 'a crash must not leave a half-deleted record').toEqual([]);
    const refusedWhileIntact = m.points.filter((p) => p.state === 'intact' && p.outcome === 'RunSweptError');
    expect(refusedWhileIntact.map((p) => `${p.point}: record intact but the call is refused`), 'a tombstone written before the deletion is a separate write').toEqual([]);
    const intactNotReplayed = m.points.filter((p) => p.state === 'intact' && p.outcome !== 'ran');
    expect(intactNotReplayed.map((p) => `${p.point}: record intact, call said '${p.outcome}'`), 'within retention the recorded answer comes back').toEqual([]);
    const goneWithoutTombstone = m.points.filter((p) => p.state === 'gone' && !p.tombstone);
    expect(goneWithoutTombstone.map((p) => `${p.point}: record gone, no tombstone row in the store`), 'the deletion and the tombstone are one store transaction').toEqual([]);
    const tombstoneWhileIntact = m.points.filter((p) => p.state !== 'gone' && p.tombstone);
    expect(tombstoneWhileIntact.map((p) => `${p.point}: tombstone row present while the record is ${p.state}`), 'a tombstone written before the deletion is a separate write').toEqual([]);
    const goneNotRefused = m.points.filter((p) => p.state === 'gone' && p.outcome !== 'RunSweptError');
    expect(goneNotRefused.map((p) => `${p.point}: record gone, no refusal (call said '${p.outcome}')`), 'a tombstone written after the deletion is a separate write').toEqual([]);
  });
});
