// C+ step A2 — a run's status is a column the adapter writes, not four flags decoded on every read.
//
// Up to 0.10 (and on the step-B code, 19b94c3f) `gnl_runs` kept a run's status as four booleans —
// `suspended`, `failed`, `running`, `canceled` — and every listing, count and filter decoded them in the
// precedence `deriveRunStatus` applies, each in its own copy (two SQL CASEs, two TypeScript ternaries, a
// filter per status). Now the row holds the two inputs of the status and the status itself, written in
// the statement that writes the run's counters: `suspended_count`, `outcome` (the `:outcome` record's
// 'running' | 'failed' | 'canceled', NULL otherwise) and `status` (`runStatusOf` of the two). Every reader
// reads `status`. The `run-status` upgrade step moves a store from the flags to the columns and drops the
// flags; until it has run this version refuses the store.
//
// What has to hold, on Sqlite and real Postgres (GNL_PG_URL):
//   Q1 after every step of a scripted history — started, suspended, resumed, failed, canceled while
//      suspended, canceled after failed, failed then suspended then resolved, completed, sub-agents,
//      fork, rollover, a batch, a takeover — the stored status is `deriveRunStatus` of the journal's own
//      records, the stored outcome is the record's, and every listing, count and status filter answers
//      exactly what 19b94c3f (the flags) answered for the same history (BEFORE, captured on that commit);
//   Q2 the rule is one table: `runStatusOf` and the SQL each database evaluates agree on every input, and
//      'completed' decides the same as no outcome at all (why `outcome` stores it as NULL);
//   Q3 the status alone is not enough — two runs with the same status and counter need different
//      statuses after the same write — so the outcome is stored;
//   M1 a store in the flag format is refused, with the one way through (`gnl upgrade`);
//   M2 the `run-status` step gives every run the status the flags decoded to, in every combination;
//      listings and counts answer the same before and after; it runs once (idempotent), and a step
//      killed half-way leaves the store as it was, so running it again is the whole migration;
//   M3 a 0.10 write after the step fails on its first statement — the database's own "column does not
//      exist" — and writes nothing;
//   M4 a process that opened the store before the step serves it once the step has run elsewhere;
//   M5 one `upgrade()` with no boot first (a pending store cannot boot) finishes every step;
//   M6 an earlier version booting after the step puts three flags back (its boot DDL): this version
//      refuses again, and the step drops them without changing a status;
//   M7 (Postgres, which fills page by page) a write an earlier version makes after its run was filled
//      is reconciled in the step's locked transaction.
// Against the real earlier code (19b94c3f, 0.10.0 = 8905dbb2), M1–M3 are proven by the step's evidence
// scripts (raporlar/2026-10-07-db-yapisi/ekler/cplus-a2/), which need those builds.
import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import pg from 'pg';
import { tool } from 'ai';
import { z } from 'zod';
import { runDurable, cancelAgentRun, forkRun, rolloverRun, createGnl, gnlTool, STAFF, stampFormat, type Storage } from '../src/index.js';
import { SqliteStorage } from '../src/sqlite-storage.js';
import { claimRunOwner } from '../src/run-identity.js';
import { PostgresStorage } from '../src/postgres-storage.js';
import * as J from '../src/journal.js';
import type { RunStatus } from '../src/journal.js';
import { mintCallId } from '../src/call-identity.js';
import { streamFromGenerate } from './mock.js';
import { seedRun } from './store-seed.js';
import { user } from '../src/run-identity.js';
import { completeRunOnStore, failRunOnStore } from '../src/outcome.js';
import { scopeOf } from '../src/store-scope.js';
import { engineOf } from '../src/store/port.js';

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as { DatabaseSync: new (path: string) => any };
const PG_URL = process.env.GNL_PG_URL;
/** Capture mode (run on 19b94c3f to produce BEFORE): write the snapshots here and assert nothing. */
const CAPTURE = process.env.GNL_CAPTURE_STATUS;
/** Present from this version on; absent on the code BEFORE is captured from. */
const A2 = typeof (J as Record<string, unknown>).runStatusOf === 'function';

// Each test's databases, files and pools are closed when it ends, not when the file does: a suite run
// in parallel shares one Postgres `max_connections`, and this file opens a pool per store it reopens.
const ends: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const e of ends.splice(0).reverse()) await e(); });

interface Backend {
  storage: Storage;
  dialect: 'sqlite' | 'pg';
  /** Raw SQL from a second connection (`?` placeholders on Sqlite, `$n` on Postgres). */
  sql(text: string, params?: unknown[]): Promise<any[]>;
  /** A new storage object on the same database — another process's view. */
  reopen(): Storage;
  real: boolean;
  /**
   * The page size listings are walked with: small, so the cursor path is read too.
   */
  page: number;
}

function sqliteBackend(): Backend {
  const dir = mkdtempSync(join(tmpdir(), 'gnl-runstatus-'));
  const file = join(dir, 'runs.db');
  const storage = new SqliteStorage(file);
  const db = new DatabaseSync(file);
  db.exec('PRAGMA busy_timeout = 5000');
  const opened: Storage[] = [storage];
  ends.push(async () => { db.close(); for (const s of opened) await s.close?.().catch(() => {}); rmSync(dir, { recursive: true, force: true }); });
  return {
    storage, dialect: 'sqlite', real: true, page: 7,
    async sql(text, params = []) {
      const st = db.prepare(text);
      return /^\s*(SELECT|PRAGMA)/i.test(text) ? st.all(...params) : (st.run(...params), []);
    },
    reopen() { const s = new SqliteStorage(file); opened.push(s); return s; },
  };
}

async function realPgBackend(): Promise<Backend> {
  const admin = new pg.Client({ connectionString: PG_URL });
  await admin.connect();
  const name = `cpm_t_${process.pid}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  await admin.query(`CREATE DATABASE ${name}`);
  const u = new URL(PG_URL!); u.pathname = `/${name}`;
  const pools: pg.Pool[] = [];
  const pool = () => { const p = new pg.Pool({ connectionString: u.toString(), max: 2 }); p.on('error', () => {}); pools.push(p); return p; };
  const raw = pool();
  const storage = new PostgresStorage({ pool: pool() });
  ends.push(async () => { for (const p of pools) await p.end().catch(() => {}); await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`); await admin.end(); });
  return {
    storage, dialect: 'pg', real: true, page: 7,
    async sql(text, params = []) { return (await raw.query(text, params)).rows; },
    reopen() { return new PostgresStorage({ pool: pool() }); },
  };
}

const BACKENDS: Array<[string, () => Promise<Backend>]> = [
  ['Sqlite', async () => sqliteBackend()],
];
if (PG_URL) BACKENDS.push(['Postgres (real)', realPgBackend]);

// ── the scripted history ───────────────────────────────────────────────────────────────────────────
const usage2 = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
const base = { specificationVersion: 'v2', provider: 'scripted', modelId: 'm', supportedUrls: {}, doStream: async function (this: any, o: any) { return streamFromGenerate(this, o); } };
const toolMsgs = (prompt: any) => (prompt ?? []).filter((m: any) => m?.role === 'tool').length;
const payModel = (n: number) => ({
  ...base,
  doGenerate: async ({ prompt }: any) => (toolMsgs(prompt) < n
    ? { content: [{ type: 'tool-call', toolCallId: `c${toolMsgs(prompt)}`, toolName: 'pay', input: JSON.stringify({ k: toolMsgs(prompt) }) }], finishReason: 'tool-calls', usage: usage2, warnings: [] }
    : { content: [{ type: 'text', text: 'done' }], finishReason: 'stop', usage: usage2, warnings: [] }),
}) as any;
const dead = { ...base, doGenerate: async () => { throw new Error('401 invalid api key'); } } as any;
const pay = tool({ description: 'pay', inputSchema: z.object({ k: z.number() }).passthrough(), execute: async () => ({ ok: true }) });
Object.assign(pay, { sideEffect: true });
const tools = { pay: pay as any };
const needsApproval = { guard: () => ({ action: 'require-approval', reason: 'human' }) };
const suspendedRec = { status: 'suspended', output: { __gnl_suspend: { toolCallId: 'c1', toolName: 'pay', reason: 'approve' } } };

async function fanOut(storage: Storage, runId: string, n: number): Promise<void> {
  const usage = { inputTokens: { total: 10, noCache: 10 }, outputTokens: { total: 5, text: 5 } };
  const fin = (r: string) => ({ unified: r, raw: r });
  const mock = (f: (o: any) => Promise<any>) => ({ specificationVersion: 'v4', provider: 'mock', modelId: 'm', supportedUrls: {}, doGenerate: f, doStream: async function (this: any, o: any) { return streamFromGenerate(this, o); } }) as any;
  const t = gnlTool({ description: 't', inputSchema: z.object({}).passthrough(), execute: async () => ({ ok: true }) }, { sideEffect: true });
  // One sub-agent per step: two called in one step run side by side, and which is born first — the
  // listing's order (created_at, run_id) — is then up to the scheduler (seen under the real-PG gate's load).
  const parent = mock(async ({ prompt }) => (toolMsgs(prompt) >= n
    ? { content: [{ type: 'text', text: 'ok' }], finishReason: fin('stop'), usage, warnings: [] }
    : { content: [{ type: 'tool-call', toolCallId: `p${toolMsgs(prompt)}`, toolName: 'agent_w', input: JSON.stringify({ task: `w${toolMsgs(prompt)}` }) }], finishReason: fin('tool-calls'), usage, warnings: [] }));
  const w = mock(async ({ prompt }) => (toolMsgs(prompt) >= 2
    ? { content: [{ type: 'text', text: 'done' }], finishReason: fin('stop'), usage, warnings: [] }
    : { content: [{ type: 'tool-call', toolCallId: `c${toolMsgs(prompt)}`, toolName: 't', input: JSON.stringify({ k: toolMsgs(prompt), w: JSON.stringify(prompt).match(/w\d+/)![0] }) }], finishReason: fin('tool-calls'), usage, warnings: [] }));
  await createGnl({ storage, agents: { parent: { model: parent, agents: ['w'] }, w: { model: w, tools: { t } } } } as any)
    .run('parent', { runId, prompt: 'go', caller: STAFF } as any);
}


/** A tool call of `runId` that asks a person (the engine's gate 'before-claim'), through the store. */
async function askOn(journal: object, runId: string, toolCallId: string): Promise<void> {
  const s = await scopeOf(journal, 'askOn');
  const call = { callId: `c-${runId}-${toolCallId}`, toolCallId, toolName: 'pay', callAddress: `${runId}:tool:${toolCallId}`, argsHash: '0000000000000007', sideEffect: false };
  await s.store.toolCalls.askPerson({
    ...s.at, runId, attemptEpoch: await seedRun(journal, runId), call, pass: 'before-claim', kind: 'confirm', needs: 'confirm', questionId: toolCallId,
    prompt: { title: 'ok?' }, sentinel: { __gnl_suspend: { toolCallId, toolName: 'pay', kind: 'confirm' } }, denialReason: 'Confirmation denied.',
  } as never);
}
/** The person says yes to the call `askOn` left, and the call runs and succeeds. */
async function resolveOn(journal: object, runId: string, toolCallId: string): Promise<void> {
  const s = await scopeOf(journal, 'resolveOn');
  const call = { callId: `c-${runId}-${toolCallId}`, toolCallId, toolName: 'pay', callAddress: `${runId}:tool:${toolCallId}`, argsHash: '0000000000000007', sideEffect: false };
  await s.store.toolCalls.answerQuestion({ ...s.at, runId, call, decision: true, answeredBy: 'pat', answeredAs: 'staff' } as never);
  const seen = (await s.store.toolCalls.readCall({ ...s.at, callId: call.callId } as never))!;
  const taken = await s.store.toolCalls.takeClaim({ ...s.at, runId, attemptEpoch: await seedRun(journal, runId), call, claimTtlMs: 60_000, holdId: `h-${call.callId}-ok`, over: { state: seen.state, claimEpoch: seen.claimEpoch } } as never);
  if (taken.outcome !== 'taken') throw new Error(`the claim was not taken: ${JSON.stringify(taken)}`);
  await s.store.toolCalls.endCall({ ...s.at, runId, holder: taken.holder, ending: { state: 'succeeded', result: { ok: true } } } as never);
}

/**
 * Every way a run's status changes, one named step at a time, on fixed ids. Engine paths where the
 * engine produces the state (runDurable, cancel, fork, rollover, sub-agents); the journal's own write
 * paths (put, putIfMatch, applyBatch) for the states the engine reaches only through a crash or a race.
 */
const STEPS: Array<[string, (s: Storage) => Promise<unknown>]> = [
  ['completed', (s) => runDurable({ runId: 'done', journal: s.runs as any, model: payModel(1), tools, prompt: 'x', resourceId: 'ayse', threadId: 'th-1' } as any)],
  ['started (write-ahead, then a crash)', async (s) => { await seedRun(s.runs, 'crashed', { caller: user('ayse') }); }],
  ['suspended', (s) => runDurable({ runId: 'wait', journal: s.runs as any, model: payModel(1), tools, prompt: 'x', resourceId: 'bob', ...needsApproval } as any)],
  ['resumed', (s) => runDurable({ runId: 'wait', journal: s.runs as any, model: payModel(1), tools, prompt: 'x', resourceId: 'bob', approvals: { c0: true } } as any)],
  ['failed', (s) => runDurable({ runId: 'fail', journal: s.runs as any, model: dead, prompt: 'x', resourceId: 'ayse' } as any).catch(() => undefined)],
  ['suspended, to be canceled', (s) => runDurable({ runId: 'cs', journal: s.runs as any, model: payModel(1), tools, prompt: 'x', ...needsApproval } as any)],
  ['canceled while suspended', (s) => cancelAgentRun(s.runs as any, 'cs', { reason: 'operator' })],
  ['canceled after failed', (s) => cancelAgentRun(s.runs as any, 'fail', { reason: 'operator' })],
  // A cancel continues a run: the run is born (owner recorded), never run, then canceled.
  ['canceled before it started', async (s) => { await claimRunOwner(s.runs as any, 'never', STAFF); await cancelAgentRun(s.runs as any, 'never', { reason: 'operator' }); }],
  ['failed (recorded)', async (s) => { await failRunOnStore(s.runs as never, 'fsr', await seedRun(s.runs, 'fsr'), new Error('boom')); }],
  ['failed, then suspended', (s) => askOn(s.runs, 'fsr', 'c1')],
  ['failed, suspended, then resolved', (s) => resolveOn(s.runs, 'fsr', 'c1')],
  ['two approvals pending', async (s) => { await seedRun(s.runs, 'two'); await askOn(s.runs, 'two', 'a'); await askOn(s.runs, 'two', 'b'); }],
  ['one of two resolved', (s) => resolveOn(s.runs, 'two', 'a')],
  // The resumed run finishes, as the engine's finish writes it: a run that never ended is `running` on the store.
  ['both resolved', async (s) => { await resolveOn(s.runs, 'two', 'b'); await completeRunOnStore(s.runs as never, 'two', await seedRun(s.runs, 'two')); }],
  ['running replaced by completed', async (s) => { await completeRunOnStore(s.runs as never, 'pim', await seedRun(s.runs, 'pim')); }],
  ['a batch: claim suspended + failed outcome', async (s) => { await seedRun(s.runs, 'bat'); await askOn(s.runs, 'bat', 'c1'); await failRunOnStore(s.runs as never, 'bat', await seedRun(s.runs, 'bat'), new Error('failed')); }],
  ['a batch resolves it', (s) => resolveOn(s.runs, 'bat', 'c1')],
  ['takeover suspends a failed run', async (s) => { await failRunOnStore(s.runs as never, 'tko', await seedRun(s.runs, 'tko'), new Error('failed')); await askOn(s.runs, 'tko', 'c1'); }],
  ['takeover resolves it', (s) => resolveOn(s.runs, 'tko', 'c1')],
  ['fork', (s) => forkRun(s.runs as any, 'done', 1, 'done-fork')],
  ['rollover', async (s) => { await rolloverRun(s.runs as any, 'done', { newRunId: 'done-next' } as any); await runDurable({ runId: 'done-next', journal: s.runs as any, model: payModel(0), prompt: 'x', resourceId: 'ayse' } as any); }],
  ['sub-agents', (s) => fanOut(s, 'fan', 2)],
];

interface Snapshot {
  step: string;
  /** Every run and the status listRuns gives it. */
  runs: Record<string, RunStatus>;
  counts: Record<string, number>;
  /** listRuns({ status }) for each status, and listRuns({ statuses: open }) — run ids in listing order. */
  byStatus: Record<string, string[]>;
  open: string[];
}
const ALL: RunStatus[] = ['completed', 'suspended', 'failed', 'running', 'canceled', 'pending'];
const OPEN: RunStatus[] = ['canceled', 'suspended', 'failed', 'running', 'pending'];

async function listAll(s: Storage, q: Record<string, unknown> = {}, limit = 7): Promise<J.RunSummary[]> {
  const out: J.RunSummary[] = [];
  let cursor: string | undefined;
  do {
    const p = await s.runs.listRuns({ ...q, limit, ...(cursor ? { cursor } : {}) } as never);
    out.push(...p.items);
    cursor = p.nextCursor;
  } while (cursor);
  return out;
}

async function snapshot(s: Storage, step: string, page: number): Promise<Snapshot> {
  const all = await listAll(s, {}, page);
  const byStatus: Record<string, string[]> = {};
  for (const st of ALL) byStatus[st] = (await listAll(s, { status: st }, page)).map((r) => r.runId);
  const counts = await (s.runs as unknown as J.JournalReader).countRunsByStatus!();
  return {
    step,
    runs: Object.fromEntries(all.map((r) => [r.runId, r.status])),
    counts: Object.fromEntries(Object.entries(counts).filter(([, n]) => n > 0).sort()),
    byStatus,
    open: (await listAll(s, { statuses: OPEN }, page)).map((r) => r.runId),
  };
}

/** What the store's own records say each run's status and outcome are — the definition, not a column: the suspended calls, and the outcome the run's ending wrote. */
async function fromJournal(b: Backend): Promise<Record<string, { status: RunStatus; outcome: string | null; suspended: number }>> {
  const out: Record<string, { status: RunStatus; outcome: string | null; suspended: number }> = {};
  for (const { run_id, outcome, admitted_at } of await storeSql(b, (d) => `SELECT run_id, outcome, admitted_at FROM ${d.table('runs')}`)) {
    const suspended = Number((await storeSql(b, (d) => `SELECT COUNT(*) AS n FROM ${d.table('tool_calls')} WHERE run_id = $1 AND state = 'suspended'`, [run_id]))[0]!.n);
    const oc = (outcome ?? undefined) as J.RunOutcomeRecord['status'] | undefined;
    // A record never admitted, with no outcome and nothing suspended, is a run that never started: `pending`
    // (CHANGELOG, "`RunStatus` gains `'pending'`"); otherwise the journal's precedence decides.
    const never = (admitted_at === null || admitted_at === undefined) && !oc && suspended === 0;
    out[run_id] = { status: never ? 'pending' : J.deriveRunStatus(suspended > 0, oc ? { status: oc } : null), outcome: outcome ?? null, suspended };
  }
  return out;
}

/** SQL on the STORE's own database (its engine's connection). */
async function storeSql(b: Backend, text: (d: any) => string, params: unknown[] = []): Promise<any[]> {
  const s = await scopeOf(b.storage.runs, 'run-status-columns');
  const e = engineOf(s.store);
  if (e.family !== 'sql') throw new Error('run-status-columns reads the store through SQL');
  return (await e.query(text(e.dialect), params)).rows as any[];
}

/** The columns of the STORE's run rows. */
async function storedOnStore(b: Backend): Promise<Record<string, { status: RunStatus; outcome: string | null; suspended: number }>> {
  const rows = await storeSql(b, (d) => `SELECT run_id, status, outcome, suspended_count FROM ${d.table('runs')}`);
  return Object.fromEntries(rows.map((x: any) => [x.run_id, { status: x.status, outcome: x.outcome ?? null, suspended: Number(x.suspended_count) }]));
}

/**
 * What 19b94c3f (the four flags) answered after each step of STEPS — captured by running this file on
 * that commit (`GNL_CAPTURE_STATUS=<file>`): identical on Sqlite and real Postgres. pg-mem differed in one
 * step on that code — after 'one of two resolved' it read `two` as completed with one approval still
 * pending (its evaluation of 0.10's `suspended = (suspended_count + $n) > 0`); this version reads it
 * suspended there too.
 */
// The sub-agents' run ids carry the GNL id of the call that started them (step 0 and step 1 of `fan`).
const FAN0 = `agent:fan:${mintCallId('p0', 'fan', 0, 0)}`;
const FAN1 = `agent:fan:${mintCallId('p1', 'fan', 1, 0)}`;
/**
 * BEFORE with the one deliberate change since 19b94c3f: a fork's birth record never admitted (`done-fork`) reads
 * `pending`, not `completed` (CHANGELOG 0.19, "`RunStatus` gains `'pending'`": "a fork's birth record ... that was
 * never admitted and has no outcome reads `pending`, not `completed`"; `OPEN_RUN_STATUSES` includes it). Every
 * other run, count and listing is 19b94c3f's answer unchanged.
 */
const NEVER_STARTED = new Set(['done-fork']);
// A run that ended `failed` while a call of its own still waits: 19b94c3f read it `suspended`; it reads its own ending now.
const ENDED_OVER_A_WAIT = new Set(['fsr', 'bat', 'tko']);
function today(snap: Snapshot): Snapshot {
  snap = JSON.parse(JSON.stringify(snap)) as Snapshot;
  for (const id of ENDED_OVER_A_WAIT) {
    if (snap.runs[id] !== 'suspended') continue;
    snap.runs[id] = 'failed';
    snap.counts.suspended = (snap.counts.suspended ?? 0) - 1; snap.counts.failed = (snap.counts.failed ?? 0) + 1;
    snap.byStatus.suspended = snap.byStatus.suspended!.filter((x) => x !== id); snap.byStatus.failed = [...(snap.byStatus.failed ?? []), id];
  }
  const runs = Object.fromEntries(Object.entries(snap.runs).map(([id, st]) => [id, NEVER_STARTED.has(id) ? 'pending' as RunStatus : st]));
  const moved = Object.keys(snap.runs).filter((id) => NEVER_STARTED.has(id));
  const counts: Record<string, number> = { ...snap.counts };
  for (const id of moved) {
    expect(snap.runs[id], `19b94c3f listed ${id}`).toBe('completed');
    counts.completed = counts.completed! - 1;
    counts.pending = (counts.pending ?? 0) + 1;
  }
  return {
    step: snap.step,
    runs,
    counts: Object.fromEntries(Object.entries(counts).filter(([, n]) => n > 0).sort()),
    byStatus: { ...snap.byStatus, completed: snap.byStatus.completed!.filter((id) => !NEVER_STARTED.has(id)), pending: moved },
    open: Object.keys(snap.runs).filter((id) => snap.open.includes(id) || NEVER_STARTED.has(id)),
  };
}
const BEFORE: Snapshot[] = [
  {step:'completed',runs:{done:'completed'},counts:{completed:1},byStatus:{completed:['done'],suspended:[],failed:[],running:[],canceled:[]},open:[]},
  {step:'started (write-ahead, then a crash)',runs:{done:'completed',crashed:'running'},counts:{completed:1,running:1},byStatus:{completed:['done'],suspended:[],failed:[],running:['crashed'],canceled:[]},open:['crashed']},
  {step:'suspended',runs:{done:'completed',crashed:'running',wait:'suspended'},counts:{completed:1,running:1,suspended:1},byStatus:{completed:['done'],suspended:['wait'],failed:[],running:['crashed'],canceled:[]},open:['crashed','wait']},
  {step:'resumed',runs:{done:'completed',crashed:'running',wait:'completed'},counts:{completed:2,running:1},byStatus:{completed:['done','wait'],suspended:[],failed:[],running:['crashed'],canceled:[]},open:['crashed']},
  {step:'failed',runs:{done:'completed',crashed:'running',wait:'completed',fail:'failed'},counts:{completed:2,failed:1,running:1},byStatus:{completed:['done','wait'],suspended:[],failed:['fail'],running:['crashed'],canceled:[]},open:['crashed','fail']},
  {step:'suspended, to be canceled',runs:{done:'completed',crashed:'running',wait:'completed',fail:'failed',cs:'suspended'},counts:{completed:2,failed:1,running:1,suspended:1},byStatus:{completed:['done','wait'],suspended:['cs'],failed:['fail'],running:['crashed'],canceled:[]},open:['crashed','fail','cs']},
  {step:'canceled while suspended',runs:{done:'completed',crashed:'running',wait:'completed',fail:'failed',cs:'canceled'},counts:{canceled:1,completed:2,failed:1,running:1},byStatus:{completed:['done','wait'],suspended:[],failed:['fail'],running:['crashed'],canceled:['cs']},open:['crashed','fail','cs']},
  {step:'canceled after failed',runs:{done:'completed',crashed:'running',wait:'completed',fail:'failed',cs:'canceled'},counts:{canceled:1,completed:2,failed:1,running:1},byStatus:{completed:['done','wait'],suspended:[],failed:['fail'],running:['crashed'],canceled:['cs']},open:['crashed','fail','cs']},
  {step:'canceled before it started',runs:{done:'completed',crashed:'running',wait:'completed',fail:'failed',cs:'canceled',never:'canceled'},counts:{canceled:2,completed:2,failed:1,running:1},byStatus:{completed:['done','wait'],suspended:[],failed:['fail'],running:['crashed'],canceled:['cs','never']},open:['crashed','fail','cs','never']},
  {step:'failed (recorded)',runs:{done:'completed',crashed:'running',wait:'completed',fail:'failed',cs:'canceled',never:'canceled',fsr:'failed'},counts:{canceled:2,completed:2,failed:2,running:1},byStatus:{completed:['done','wait'],suspended:[],failed:['fail','fsr'],running:['crashed'],canceled:['cs','never']},open:['crashed','fail','cs','never','fsr']},
  {step:'failed, then suspended',runs:{done:'completed',crashed:'running',wait:'completed',fail:'failed',cs:'canceled',never:'canceled',fsr:'suspended'},counts:{canceled:2,completed:2,failed:1,running:1,suspended:1},byStatus:{completed:['done','wait'],suspended:['fsr'],failed:['fail'],running:['crashed'],canceled:['cs','never']},open:['crashed','fail','cs','never','fsr']},
  {step:'failed, suspended, then resolved',runs:{done:'completed',crashed:'running',wait:'completed',fail:'failed',cs:'canceled',never:'canceled',fsr:'failed'},counts:{canceled:2,completed:2,failed:2,running:1},byStatus:{completed:['done','wait'],suspended:[],failed:['fail','fsr'],running:['crashed'],canceled:['cs','never']},open:['crashed','fail','cs','never','fsr']},
  {step:'two approvals pending',runs:{done:'completed',crashed:'running',wait:'completed',fail:'failed',cs:'canceled',never:'canceled',fsr:'failed',two:'suspended'},counts:{canceled:2,completed:2,failed:2,running:1,suspended:1},byStatus:{completed:['done','wait'],suspended:['two'],failed:['fail','fsr'],running:['crashed'],canceled:['cs','never']},open:['crashed','fail','cs','never','fsr','two']},
  {step:'one of two resolved',runs:{done:'completed',crashed:'running',wait:'completed',fail:'failed',cs:'canceled',never:'canceled',fsr:'failed',two:'suspended'},counts:{canceled:2,completed:2,failed:2,running:1,suspended:1},byStatus:{completed:['done','wait'],suspended:['two'],failed:['fail','fsr'],running:['crashed'],canceled:['cs','never']},open:['crashed','fail','cs','never','fsr','two']},
  {step:'both resolved',runs:{done:'completed',crashed:'running',wait:'completed',fail:'failed',cs:'canceled',never:'canceled',fsr:'failed',two:'completed'},counts:{canceled:2,completed:3,failed:2,running:1},byStatus:{completed:['done','wait','two'],suspended:[],failed:['fail','fsr'],running:['crashed'],canceled:['cs','never']},open:['crashed','fail','cs','never','fsr']},
  {step:'running replaced by completed',runs:{done:'completed',crashed:'running',wait:'completed',fail:'failed',cs:'canceled',never:'canceled',fsr:'failed',two:'completed',pim:'completed'},counts:{canceled:2,completed:4,failed:2,running:1},byStatus:{completed:['done','wait','two','pim'],suspended:[],failed:['fail','fsr'],running:['crashed'],canceled:['cs','never']},open:['crashed','fail','cs','never','fsr']},
  {step:'a batch: claim suspended + failed outcome',runs:{done:'completed',crashed:'running',wait:'completed',fail:'failed',cs:'canceled',never:'canceled',fsr:'failed',two:'completed',pim:'completed',bat:'suspended'},counts:{canceled:2,completed:4,failed:2,running:1,suspended:1},byStatus:{completed:['done','wait','two','pim'],suspended:['bat'],failed:['fail','fsr'],running:['crashed'],canceled:['cs','never']},open:['crashed','fail','cs','never','fsr','bat']},
  {step:'a batch resolves it',runs:{done:'completed',crashed:'running',wait:'completed',fail:'failed',cs:'canceled',never:'canceled',fsr:'failed',two:'completed',pim:'completed',bat:'failed'},counts:{canceled:2,completed:4,failed:3,running:1},byStatus:{completed:['done','wait','two','pim'],suspended:[],failed:['fail','fsr','bat'],running:['crashed'],canceled:['cs','never']},open:['crashed','fail','cs','never','fsr','bat']},
  {step:'takeover suspends a failed run',runs:{done:'completed',crashed:'running',wait:'completed',fail:'failed',cs:'canceled',never:'canceled',fsr:'failed',two:'completed',pim:'completed',bat:'failed',tko:'suspended'},counts:{canceled:2,completed:4,failed:3,running:1,suspended:1},byStatus:{completed:['done','wait','two','pim'],suspended:['tko'],failed:['fail','fsr','bat'],running:['crashed'],canceled:['cs','never']},open:['crashed','fail','cs','never','fsr','bat','tko']},
  {step:'takeover resolves it',runs:{done:'completed',crashed:'running',wait:'completed',fail:'failed',cs:'canceled',never:'canceled',fsr:'failed',two:'completed',pim:'completed',bat:'failed',tko:'failed'},counts:{canceled:2,completed:4,failed:4,running:1},byStatus:{completed:['done','wait','two','pim'],suspended:[],failed:['fail','fsr','bat','tko'],running:['crashed'],canceled:['cs','never']},open:['crashed','fail','cs','never','fsr','bat','tko']},
  {step:'fork',runs:{done:'completed',crashed:'running',wait:'completed',fail:'failed',cs:'canceled',never:'canceled',fsr:'failed',two:'completed',pim:'completed',bat:'failed',tko:'failed','done-fork':'completed'},counts:{canceled:2,completed:5,failed:4,running:1},byStatus:{completed:['done','wait','two','pim','done-fork'],suspended:[],failed:['fail','fsr','bat','tko'],running:['crashed'],canceled:['cs','never']},open:['crashed','fail','cs','never','fsr','bat','tko']},
  {step:'rollover',runs:{done:'completed',crashed:'running',wait:'completed',fail:'failed',cs:'canceled',never:'canceled',fsr:'failed',two:'completed',pim:'completed',bat:'failed',tko:'failed','done-fork':'completed','done-next':'completed'},counts:{canceled:2,completed:6,failed:4,running:1},byStatus:{completed:['done','wait','two','pim','done-fork','done-next'],suspended:[],failed:['fail','fsr','bat','tko'],running:['crashed'],canceled:['cs','never']},open:['crashed','fail','cs','never','fsr','bat','tko']},
  {step:'sub-agents',runs:{done:'completed',crashed:'running',wait:'completed',fail:'failed',cs:'canceled',never:'canceled',fsr:'failed',two:'completed',pim:'completed',bat:'failed',tko:'failed','done-fork':'completed','done-next':'completed',fan:'completed',[FAN0]:'completed',[FAN1]:'completed'},counts:{canceled:2,completed:9,failed:4,running:1},byStatus:{completed:['done','wait','two','pim','done-fork','done-next','fan',FAN0,FAN1],suspended:[],failed:['fail','fsr','bat','tko'],running:['crashed'],canceled:['cs','never']},open:['crashed','fail','cs','never','fsr','bat','tko']},
];

if (CAPTURE) {
  describe('capture (19b94c3f)', () => {
    it('writes the snapshots', async () => {
      const out: Record<string, Snapshot[]> = {};
      for (const [name, make] of BACKENDS) {
        const b = await make();
        await b.storage.init?.();
        const snaps: Snapshot[] = [];
        for (const [step, f] of STEPS) { await f(b.storage); snaps.push(await snapshot(b.storage, step, b.page)); }
        out[name] = snaps;
      }
      writeFileSync(CAPTURE, JSON.stringify(out, null, 1));
    }, 120_000);
  });
}

describe.skipIf(CAPTURE !== undefined || !A2)('Q2/Q3: the status rule is one table', () => {
  it('runStatusOf is deriveRunStatus of (count > 0, outcome); an ended run reads its own ending whatever still waits under it', () => {
    const truth: Array<[number, 'running' | 'failed' | 'canceled' | null, RunStatus]> = [
      [0, null, 'completed'], [0, 'running', 'running'], [0, 'failed', 'failed'], [0, 'canceled', 'canceled'],
      [1, null, 'suspended'], [1, 'running', 'suspended'], [1, 'failed', 'failed'], [1, 'canceled', 'canceled'],
      [2, null, 'suspended'], [2, 'failed', 'failed'], [2, 'canceled', 'canceled'],
    ];
    for (const [n, oc, want] of truth) expect(J.runStatusOf(n, oc), `${n} ${oc}`).toBe(want);
    // A completed outcome ends the run like a failed one: it reads `completed` even when a delegated run still waits (no outcome at all is
    // still `completed` when nothing waits, `suspended` when something does).
    for (const s of [false, true]) expect(J.deriveRunStatus(s, { status: 'completed' })).toBe('completed');
    expect(J.deriveRunStatus(true, null)).toBe('suspended');
    expect(J.deriveRunStatus(false, null)).toBe('completed');
  });

  for (const [name, make] of BACKENDS) {
    it(`${name}: the status column the store evaluates agrees with runStatusOf on every (suspended count, outcome)`, async () => {
      const b = await make();
      await b.storage.init?.();
      let i = 0;
      for (const n of [0, 1, 2]) {
        for (const oc of [null, 'running', 'failed', 'canceled', 'completed'] as const) {
          const runId = `q2-${i++}`;
          await seedRun(b.storage.runs, runId);
          await storeSql(b, (d) => `UPDATE ${d.table('runs')} SET suspended_count = $2, outcome = $3 WHERE run_id = $1`, [runId, n, oc]);
          const [row] = await storeSql(b, (d) => `SELECT status FROM ${d.table('runs')} WHERE run_id = $1`, [runId]);
          expect(row.status, `${n} ${oc}`).toBe(oc === 'completed' ? 'completed' : J.runStatusOf(n, oc));
        }
      }
    });
  }

  it('the status alone is not enough: same status and counter, same write, different answers — the outcome decides', async () => {
    const b = sqliteBackend();
    await b.storage.init?.();
    const j = b.storage.runs;
    await failRunOnStore(j as never, 'h1', await seedRun(j, 'h1'), new Error('failed'));
    await seedRun(j, 'h2');
    for (const r of ['h1', 'h2']) await askOn(j, r, 'c1');
    const before = await storedOnStore(b);
    // h1 ended `failed` over a call that waits: it reads its own ending, the counter still says 1.
    expect([before.h1!.status, before.h1!.suspended]).toEqual(['failed', 1]);
    expect([before.h2!.status, before.h2!.suspended]).toEqual(['suspended', 1]);
    for (const r of ['h1', 'h2']) await resolveOn(j, r, 'c1');
    const after = await storedOnStore(b);
    // h2 never ended: the store's admission wrote its `running` outcome, so it is `running` (not `completed`) once resolved.
    expect([after.h1!.status, after.h2!.status]).toEqual(['failed', 'running']);
  });
});

for (const [name, make] of BACKENDS) {
  describe.skipIf(CAPTURE !== undefined || !A2)(`Q1: a run's status column — ${name}`, () => {
    it('after every step: the column is what the journal says, and every read answers what 19b94c3f answered', async () => {
      const b = await make();
      await b.storage.init?.();
      expect(BEFORE.map((x) => x.step)).toEqual(STEPS.map(([step]) => step));
      for (const [i, [step, f]] of STEPS.entries()) {
        await f(b.storage);
        expect(await storedOnStore(b), step).toEqual(await fromJournal(b));
        expect(await snapshot(b.storage, step, b.page), step).toEqual(today(BEFORE[i]!));
      }
    }, 60_000);
  });
}

