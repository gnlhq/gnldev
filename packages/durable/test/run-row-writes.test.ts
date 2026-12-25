// C+ step B — a run's rows are written once per step of the run, in the store.
//
// Every write of a run touches that run's `gnl_runs` row (its counters, status, person and thread) and, for the writes
// that announce it, its `gnl_run_changes` row, which the change feed reads. It used to be written 2–3 times per journal
// write on Postgres (a lock-only update first, then the counters, then the placement as statements of their own), and the
// parent's row took every child's tool call. The journal's key-value writes are gone (the store's tables are the run's
// records): the same promises are held here on the store's own statements.
//
// What has to hold, held here on Sqlite (statement counts) and real Postgres (GNL_PG_URL, the rows):
//   W1 the store's writes per step of a run are the measured ones, a lost claim writes nothing, and the writes that
//      announce a run are the ones that move its change-feed row;
//   W2 a fan-out writes the same number of store rows for each child, and the parent's own;
//   E1 the counters, status, outcome, person and thread are exactly what the previous code left for the same scripted
//      history (suspend, resume, fail, cancel, fork, rollover, sub-agents), and exactly what the store's records say;
//   E3 concurrent answers of one model step count it once.
// (E2, the 0.10 process writing the same run, and E4, its deadlock with this version's lock order, went with the
// journal's rows: CHANGELOG "A key-value journal is refused where it enters (A3)"; a real deadlock between two
// transactions is retried and asserted in store/transaction.test.ts.)
import { describe, it, expect, afterAll } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import pg from 'pg';
import { tool } from 'ai';
import { z } from 'zod';
import {
  runDurable, cancelAgentRun, forkRun, rolloverRun, createGnl, gnlTool, STAFF, type Storage,
} from '../src/index.js';
import { SqliteStorage } from '../src/sqlite-storage.js';
import { claimRunOwner } from '../src/run-identity.js';
import { PostgresStorage } from '../src/postgres-storage.js';
import { streamFromGenerate } from './mock.js';
import { scopeOf } from '../src/store-scope.js';
import { engineOf } from '../src/store/port.js';
import { countStoreStatements } from './store-statements.js';
import { seedRun, modelRecord } from './store-seed.js';
import { completeRunOnStore } from '../src/outcome.js';

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as { DatabaseSync: new (path: string) => any };
const PG_URL = process.env.GNL_PG_URL;

const ends: Array<() => Promise<void> | void> = [];
afterAll(async () => { for (const e of ends.reverse()) await e(); });

interface Backend {
  storage: Storage;
  /** Raw SQL on the store's database from a second connection (`?` placeholders on Sqlite, `$n` on Postgres). */
  sql(text: string, params?: unknown[]): Promise<any[]>;
  /**
   * Count the store's write statements per run from here on (PL135, review finding 5): a run's `:input` became the
   * store's `runs`/`run_details` rows (B3), written by the store's statements, not on this journal's row. Local legs only
   * (test/store-statements.ts hooks `node:sqlite`); absent on Postgres.
   */
  countStoreWrites?(): Promise<StoreWritesByRun>;
  /** false: concurrent transactions do not block each other on a row, so no race can be proven here. */
  rowLocks?: boolean;
}

function sqliteBackend(): Backend {
  const dir = mkdtempSync(join(tmpdir(), 'gnl-runrow-'));
  const file = join(dir, 'runs.db');
  const storage = new SqliteStorage(file);
  const db = new DatabaseSync(file);
  db.exec('PRAGMA busy_timeout = 5000');
  ends.push(() => { db.close(); storage.close?.(); rmSync(dir, { recursive: true, force: true }); });
  return {
    storage,
    async sql(text, params = []) { return db.prepare(text).all(...params); },
    countStoreWrites: () => storeWritesByRun(storage.runs),
  };
}

/**
 * The store's write statements (INSERT/UPDATE/DELETE; BEGIN/COMMIT name no run and are not attributed) on a run's OWN
 * rows, per run id, and by statement (`detail`), from now until `stop()`. A run's rows are keyed (org_id, run_id), bound
 * as `?1`, `?2` by the store's statements: a write is the run's when its text names `run_id` and its second parameter is
 * the run's id (a child's `runs` row naming the parent as `parent_run_id` is the child's write, not the parent's).
 */
interface StoreWritesByRun { of(runId: string): number; detail: Record<string, Record<string, number>>; stop(): void }
async function storeWritesByRun(given: unknown): Promise<StoreWritesByRun> {
  const byRun = new Map<string, number>();
  const detail: Record<string, Record<string, number>> = {};
  const c = await countStoreStatements(given, {
    each: (sql, params, kind) => {
      // A run's rows are keyed (org_id, run_id) — or (org_id, owner_kind, owner_id) for its steps, whose id is the third parameter.
      const id = /\bowner_id\b/.test(sql) ? params[2] : /\brun_id\b/.test(sql) ? params[1] : undefined;
      if (kind !== 'write' || typeof id !== 'string') return;
      const head = sql.replace(/\s+/g, ' ').trim().slice(0, 60);
      byRun.set(id, (byRun.get(id) ?? 0) + 1);
      (detail[id] ??= {})[head] = (detail[id]![head] ?? 0) + 1;
    },
  });
  return { of: (runId) => byRun.get(runId) ?? 0, detail, stop: () => c.stop() };
}

async function realPgBackend(): Promise<Backend> {
  const admin = new pg.Client({ connectionString: PG_URL });
  await admin.connect();
  const name = `cpb_t_${process.pid}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  await admin.query(`CREATE DATABASE ${name}`);
  // E4 makes two lock orders meet (see PgRunJournal.writeTx): a deadlock is resolved after
  // deadlock_timeout, 1 s by default — shortened here so it costs the suite milliseconds.
  await admin.query(`ALTER DATABASE ${name} SET deadlock_timeout = '50ms'`);
  const u = new URL(PG_URL!); u.pathname = `/${name}`;
  const pool = new pg.Pool({ connectionString: u.toString(), max: 6 });
  const oldPool = new pg.Pool({ connectionString: u.toString(), max: 6 });
  for (const p of [pool, oldPool]) p.on('error', () => {});
  const storage = new PostgresStorage({ pool });
  ends.push(async () => { await storage.close?.().catch(() => {}); await oldPool.end(); await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`); await admin.end(); });
  return {
    storage,
    async sql(text, params = []) { return (await oldPool.query(text, params)).rows; },
  };
}

const BACKENDS: Array<[string, () => Promise<Backend>]> = [
  ['Sqlite', async () => sqliteBackend()],
];
if (PG_URL) BACKENDS.push(['Postgres (real)', realPgBackend]);

// ── scripted models ────────────────────────────────────────────────────────────────────────────────
const usage2 = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
const base = { specificationVersion: 'v2', provider: 'scripted', modelId: 'm', supportedUrls: {}, doStream: async function (this: any, o: any) { return streamFromGenerate(this, o); } };
const toolMsgs = (prompt: any) => (prompt ?? []).filter((m: any) => m?.role === 'tool').length;
/** Calls `pay` `n` times, one call per step, then answers. */
const payModel = (n: number) => ({
  ...base,
  doGenerate: async ({ prompt }: any) => {
    const k = toolMsgs(prompt);
    return k < n
      ? { content: [{ type: 'tool-call', toolCallId: `c${k}`, toolName: 'pay', input: JSON.stringify({ k }) }], finishReason: 'tool-calls', usage: usage2, warnings: [] }
      : { content: [{ type: 'text', text: 'done' }], finishReason: 'stop', usage: usage2, warnings: [] };
  },
}) as any;
const dead = { ...base, doGenerate: async () => { throw new Error('401 invalid api key'); } } as any;
const pay = tool({ description: 'pay', inputSchema: z.object({ k: z.number() }).passthrough(), execute: async () => ({ ok: true }) });
Object.assign(pay, { sideEffect: true });
const tools = { pay: pay as any };

/** The sub-agent fan-out of the hot-row probe: one parent step, `n` children, 5 model steps + 4 side-effect tool calls each. */
async function fanOut(storage: Storage, runId: string, n: number): Promise<void> {
  const usage = { inputTokens: { total: 10, noCache: 10 }, outputTokens: { total: 5, text: 5 } };
  const fin = (r: string) => ({ unified: r, raw: r });
  const mock = (f: (o: any) => Promise<any>) => ({ specificationVersion: 'v4', provider: 'mock', modelId: 'm', supportedUrls: {}, doGenerate: f, doStream: async function (this: any, o: any) { return streamFromGenerate(this, o); } }) as any;
  const t = gnlTool({ description: 't', inputSchema: z.object({}).passthrough(), execute: async () => ({ ok: true }) }, { sideEffect: true });
  const parent = mock(async ({ prompt }) => toolMsgs(prompt) > 0
    ? { content: [{ type: 'text', text: 'ok' }], finishReason: fin('stop'), usage, warnings: [] }
    : { content: Array.from({ length: n }, (_, i) => ({ type: 'tool-call', toolCallId: `p${i}`, toolName: 'agent_w', input: JSON.stringify({ task: `w${i}` }) })), finishReason: fin('tool-calls'), usage, warnings: [] });
  const w = mock(async ({ prompt }) => {
    const id = JSON.stringify(prompt).match(/w\d+/)![0];
    const k = toolMsgs(prompt);
    return k >= 4
      ? { content: [{ type: 'text', text: 'done' }], finishReason: fin('stop'), usage, warnings: [] }
      : { content: [{ type: 'tool-call', toolCallId: `c${k}`, toolName: 't', input: JSON.stringify({ k, w: id }) }], finishReason: fin('tool-calls'), usage, warnings: [] };
  });
  await createGnl({ storage, agents: { parent: { model: parent, agents: ['w'] }, w: { model: w, tools: { t } } } } as any)
    .run('parent', { runId, prompt: 'go', caller: STAFF } as any);
}

/** E1's history: every way a run's row changes, on fixed ids, so two versions of the code can be compared row for row. */
async function history(storage: Storage): Promise<void> {
  const journal = storage.runs as any;
  await runDurable({ runId: 'h-done', journal, model: payModel(2), tools, prompt: 'x', resourceId: 'ayse', threadId: 'th-1' } as any);
  const needsApproval = { guard: () => ({ action: 'require-approval', reason: 'human' }) };
  await runDurable({ runId: 'h-resumed', journal, model: payModel(1), tools, prompt: 'x', resourceId: 'bob', ...needsApproval } as any);
  await runDurable({ runId: 'h-resumed', journal, model: payModel(1), tools, prompt: 'x', resourceId: 'bob', approvals: { c0: true } } as any);
  await runDurable({ runId: 'h-waiting', journal, model: payModel(1), tools, prompt: 'x', ...needsApproval } as any);
  await runDurable({ runId: 'h-failed', journal, model: dead, prompt: 'x', resourceId: 'ayse' } as any).catch(() => {});
  await runDurable({ runId: 'h-canceled', journal, model: payModel(1), tools, prompt: 'x', ...needsApproval } as any);
  await cancelAgentRun(journal, 'h-canceled', { reason: 'operator' });
  await claimRunOwner(journal, 'h-never', STAFF); // a cancel continues a run: born, never run
  await cancelAgentRun(journal, 'h-never', { reason: 'operator' });
  await forkRun(journal, 'h-done', 1, 'h-fork');
  await rolloverRun(journal, 'h-done', { newRunId: 'h-next' } as any);
  await runDurable({ runId: 'h-next', journal, model: payModel(1), tools, prompt: 'x', resourceId: 'ayse' } as any);
  await fanOut(storage, 'h-parent', 3);
}

type Row = [string, number, number, number, string | null, string, string | null, string | null];
/** SQL on the STORE's own database (its engine's connection: the side file, side schema or in-memory store the engine runs on). */
async function storeSql(b: Backend, text: (d: any) => string, params: unknown[] = []): Promise<any[]> {
  const s = await scopeOf(b.storage.runs, 'run-row-writes');
  const e = engineOf(s.store);
  if (e.family !== 'sql') throw new Error('run-row-writes reads the store through SQL');
  return (await e.query(text(e.dialect), params)).rows as any[];
}
/** Every run row of the STORE as [run_id, model_steps, tool_calls, suspended_count, outcome, status, subject_id, thread_id]. */
async function storeRows(b: Backend): Promise<Row[]> {
  const r = await storeSql(b, (d) => `SELECT run_id, model_steps, tool_calls, suspended_count, outcome, status, subject_id, thread_id FROM ${d.table('runs')}`);
  return r.map((x: any): Row => [x.run_id, Number(x.model_steps), Number(x.tool_calls), Number(x.suspended_count), x.outcome ?? null, x.status, x.subject_id ?? null, x.thread_id ?? null])
    .sort((a, c) => (a[0] < c[0] ? -1 : a[0] > c[0] ? 1 : 0)); // byte order: the databases' collations differ
}

/** The same rows derived from the store's own records of each run: its answered model steps, its tool calls (those left `suspended` are the suspended count), its outcome and status. */
async function fromStore(b: Backend): Promise<Row[]> {
  const out: Row[] = [];
  for (const row of await storeRows(b)) {
    const runId = row[0];
    const n = async (t: string, where: string) => Number((await storeSql(b, (d) => `SELECT COUNT(*) AS n FROM ${d.table(t)} WHERE ${where}`, [runId]))[0]!.n);
    const modelSteps = await n('steps', `owner_kind = 'run' AND kind = 'model' AND state = 'succeeded' AND owner_id = $1`);
    const toolCalls = await n('tool_calls', 'run_id = $1');
    const suspended = await n('tool_calls', `run_id = $1 AND state = 'suspended'`);
    out.push([runId, modelSteps, toolCalls, suspended, row[4], row[5], row[6], row[7]]);
  }
  return out;
}

/**
 * What the run rows of `history` hold: the counters, the outcome the store ends the run with, the status and the
 * person and thread. Captured from the previous code's rows (282311f2, before step B) and carried to the store's own
 * `runs` table, where a difference from them is written down here, not hidden: the store ends a finished run
 * `completed` (its outcome column was NULL before), a staff run's person is NULL (it was ''), a canceled run's
 * calls are canceled with it (its suspended count was left at 1 by the old flags, and is 0 beside its `canceled` status).
 */
// The sub-agents' run ids carry the GNL ids the parent's model boundary minted for p0..p2 (one step, three
// provider ids: index 0..2); they are compared by their index.
const child = (i: number) => `agent:h-parent:p${i}`;
const BEFORE: Row[] = ([
  // run_id, model_steps, tool_calls, suspended_count, outcome, status, subject_id, thread_id
  [child(0), 5, 4, 0, 'completed', 'completed', null, null],
  [child(1), 5, 4, 0, 'completed', 'completed', null, null],
  [child(2), 5, 4, 0, 'completed', 'completed', null, null],
  ['h-canceled', 1, 1, 0, 'canceled', 'canceled', null, null], // was suspended + canceled
  ['h-done', 3, 2, 0, 'completed', 'completed', 'ayse', 'th-1'],
  ['h-failed', 0, 0, 0, 'failed', 'failed', 'ayse', null],
  // forked: its records copied, it never ran itself. It reads `pending` (CHANGELOG 0.19, "RunStatus gains 'pending'":
  // "A run record opened ahead of its work (... a fork's birth record ...) that was never admitted and has no outcome
  // reads `pending`, not `completed`").
  ['h-fork', 1, 1, 0, null, 'pending', 'ayse', 'th-1'],
  ['h-never', 0, 0, 0, 'canceled', 'canceled', null, null], // born first (a cancel no longer begins a run), so it has a record
  ['h-next', 1, 0, 0, 'completed', 'completed', 'ayse', 'th-1'],
  ['h-parent', 2, 3, 0, 'completed', 'completed', null, null],
  ['h-resumed', 2, 1, 0, 'completed', 'completed', 'bob', null],
  ['h-waiting', 1, 1, 1, 'running', 'suspended', null, null], // suspended + running
] as Row[]).sort((a, c) => (a[0] < c[0] ? -1 : a[0] > c[0] ? 1 : 0));

for (const [name, make] of BACKENDS) {
  describe(`a run's row, written once per journal write — ${name}`, () => {
    it('W1: the store\'s writes per step of a run — admission, claim, answer, tool claim, result, outcome — none for a lost claim, and which of them announce the run on the change feed', async () => {
      const b = await make();
      if (!b.countStoreWrites) return; // the statements are counted on the local leg only
      await b.storage.init?.();
      const j = b.storage.runs;
      const st = (await scopeOf(j, 'w1')).store;
      const at = (await scopeOf(j, 'w1')).at;
      const storeWrites = await b.countStoreWrites();
      try {
        // The change feed (`listRunsChangedSince`, Studio's /events) announces a run by its `gnl_run_changes` row, so one
        // write fewer must not mean one announcement fewer.
        const changedAt = async (runId: string) => Number((await storeSql(b, (d) => `SELECT changed_at FROM ${d.table('run_changes')} WHERE run_id = $1`, [runId]))[0]?.changed_at ?? 0);
        const counted = async (runId: string, f: () => Promise<unknown>) => {
          const n0 = storeWrites.of(runId);
          const t0 = await changedAt(runId);
          await new Promise((r) => setTimeout(r, 3)); // the feed's time is in ms
          await f();
          const n = storeWrites.of(runId) - n0;
          const moved = (await changedAt(runId)) > t0;
          return `${n}${moved ? ' moved' : ''}`;
        };
        let epoch = 0;
        const measured: Record<string, string> = {};
        measured.admission = await counted('w1', async () => { epoch = await seedRun(j, 'w1'); });
        measured.claim = await counted('w1', () => st.steps.claimModelStep({ ...at, runId: 'w1', step: 0, attemptEpoch: epoch, holdId: 'w1-h' } as never));
        measured.answer = await counted('w1', () => st.steps.answerModelStep({ ...at, runId: 'w1', step: 0, holdId: 'w1-h', attemptEpoch: epoch, claimNo: 1, record: modelRecord(2) } as never));
        const call = { callId: 'c-w1-c1', toolCallId: 'c1', toolName: 'tool', callAddress: 'w1:tool:c1', argsHash: '0000000000000007', sideEffect: false };
        let holder: unknown;
        measured.toolClaim = await counted('w1', async () => {
          const taken = await st.toolCalls.takeClaim({ ...at, runId: 'w1', attemptEpoch: epoch, call, claimTtlMs: 60_000, holdId: 'w1-call-1' } as never);
          holder = (taken as { holder: unknown }).holder;
        });
        measured.toolResult = await counted('w1', () => st.toolCalls.endCall({ ...at, runId: 'w1', holder, ending: { state: 'succeeded', result: { ok: 1 } } } as never));
        // A lost claim: the call already succeeded, so a second taker is told so and writes nothing at all.
        measured.lostClaim = await counted('w1', async () => {
          const again = await st.toolCalls.takeClaim({ ...at, runId: 'w1', attemptEpoch: epoch, call, claimTtlMs: 60_000, holdId: 'w1-call-2' } as never);
          expect((again as { outcome: string }).outcome).not.toBe('taken');
        });
        measured.outcome = await counted('w1', () => completeRunOnStore(j as never, 'w1', epoch));
        // MEASURED on this tree (the store's statements per op; "moved" = the op moved the run's `run_changes` row): a step is
        // announced by its ANSWER, a tool call by its claim, the run by admission and outcome; a lost claim writes nothing.
        expect(measured, `store writes by statement: ${JSON.stringify(storeWrites.detail['w1'])}`).toEqual({
          admission: '3 moved', claim: '1', answer: '2 moved', toolClaim: '1 moved', toolResult: '1', lostClaim: '0', outcome: '7 moved',
        });
      } finally { storeWrites.stop(); }
    });

    it('W2: a sub-agent fan-out writes the same number of store rows for each of its children, and the parent\'s own', async () => {
      const b = await make();
      if (!b.countStoreWrites) return; // the statements are counted on the local leg only
      const storeWrites = await b.countStoreWrites();
      try { await fanOut(b.storage, 'fan', 3); } finally { storeWrites.stop(); }
      const children = (await storeRows(b)).map((r) => r[0]).filter((id) => id.startsWith('agent:'));
      expect(children).toHaveLength(3);
      // Store units (0.18 counted a `gnl_runs` row's writes by trigger: 15 per child, 2 + 2 + 2 * 3 + 3 on the parent). MEASURED on
      // this tree, the store's write statements naming each run (its `runs`, `run_details`, `run_changes`, `run_events`, `steps`
      // and tool-call rows): each child alike, and the parent's own. A hold is one insert (its life written with it).
      const counted = { children: children.map((c) => storeWrites.of(c)), parent: storeWrites.of('fan') };
      expect(counted, `store writes by statement: ${JSON.stringify(storeWrites.detail)}`).toEqual({ children: [36, 36, 36], parent: 58 });
    });

    it('E3: concurrent answers of one model step count it once — the step\'s row is the lock', async () => {
      const b = await make();
      if (b.rowLocks === false) return;
      await b.storage.init?.();
      const j = b.storage.runs;
      const epoch = await seedRun(j, 'race');
      const s = await scopeOf(j, 'race');
      await s.store.steps.claimModelStep({ ...s.at, runId: 'race', step: 0, attemptEpoch: epoch, holdId: 'race-h' } as never);
      // Eight writers answer the one claim at once (the same record: a retried write, a second process finishing the same step).
      await Promise.all(Array.from({ length: 8 }, () =>
        s.store.steps.answerModelStep({ ...s.at, runId: 'race', step: 0, holdId: 'race-h', attemptEpoch: epoch, claimNo: 1, record: modelRecord(2) } as never)));
      await s.store.steps.settleModelStep({ ...s.at, runId: 'race', step: 0, holdId: 'race-h', attemptEpoch: epoch, state: 'succeeded' } as never);
      const [row] = (await storeRows(b)).filter((r) => r[0] === 'race');
      const [truth] = (await fromStore(b)).filter((r) => r[0] === 'race');
      expect(row).toEqual(truth);
      expect(row!.slice(1, 3)).toEqual([1, 0]); // the step counted once, however many answered
    });

    it('E1: the same history leaves the same rows as the previous code, and what the journal says', async () => {
      const b = await make();
      await b.storage.init?.();
      await history(b.storage);
      const raw = await storeRows(b);
      expect(raw).toEqual(await fromStore(b));
      // The sub-agents' run ids end in a per-process token the model boundary minted: compared by their step index.
      const got = raw.map((r): Row => [r[0].replace(/^(agent:h-parent:p\d)\..*$/, '$1'), ...r.slice(1)] as Row);
      expect(got).toEqual(BEFORE);
    }, 30_000);
  });
}
