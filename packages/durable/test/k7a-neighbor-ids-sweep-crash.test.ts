// K-7a, ruling T1: run ids where one is a PREFIX of another (`conv`, `conv:m1`, `conv:m2`, `conv:m1:s1` — the chat
// adapter derives `${conversationId}:${messageId}`, and a host may also run the bare conversation id). A sweep of
// such a family must still be ONE atomic write per run: a crash at any write leaves each run either whole (its
// recorded answer replays) or gone with its tombstone (the id is refused) — never half deleted, never freed.
//
//   Postgres  : real child process, SIGKILL immediately before and after EVERY write the sweep sends
//               (INSERT/UPDATE/DELETE/COMMIT counted at the driver: k7a/sweep-proc-multi.ts)
//   SQLite    : the same, a real file, a real child process, every statement counted
//   in-memory : deterministic fault injection at every write index (before and after the write), below
//
// After each crash, for EVERY run of the family:
//   - it is in exactly one of two states: all of its own records present (the call replays the recorded answer)
//     or none of them (the call is refused with RunSweptError); a half-deleted run is a failure;
//   - its side effect has run once, whatever the call did;
//   - the NEIGHBOUR runs are untouched: a run the sweep had not reached is whole, with every record it had.
//
// PROPOSED SURFACE: none new (RunSweptError; `sweepRuns({ olderThanMs, now })`).
// Real stores run when GNL_PG_URL is set (SQLite needs no server but is gated with it: a matrix of child processes).
import { describe, it, expect, beforeAll, vi } from 'vitest';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { copyFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpDir, removeNow } from './k7a/tmp.js';
import { stepCountIs } from 'ai';
import { InMemoryStorage, sweepRuns, toJournal } from '../src/index.js';
import { scopeOf } from '../src/store-scope.js';
import { engineOf } from '../src/store/port.js';
import type { SqlEngine } from '../src/store/sql-dialect/dialect.js';
import { PostgresStorage } from '../src/postgres-storage.js';
import { SqliteStorage } from '../src/sqlite-storage.js';
import { runDurable } from '../src/run.js';
import { createMockModel, countToolResults, toolCallResult, finalTextResult } from './mock.js';

const PG_URL = process.env.GNL_PG_URL;
const HOUR = 3_600_000;
const ANSWER = 'the-recorded-answer';
/** A prefix chain (`conv` > `conv:m1` > `conv:m1:s1`) with a sibling (`conv:m2`): every shape of "one id starts another". */
const FAMILY = ['conv', 'conv:m1', 'conv:m2', 'conv:m1:s1'];

beforeAll(() => { vi.spyOn(console, 'warn').mockImplementation(() => {}); });

const effects: Record<string, number> = {};
const tools = {
  charge: {
    description: 'charge', sideEffect: true, recover: async () => ({ done: false as const }),
    execute: async (_a: unknown, ctx: { toolCallId?: string }) => { void ctx; effects[current] = (effects[current] ?? 0) + 1; return { ok: 1 }; },
  },
};
let current = '';
const model = () => createMockModel(async ({ prompt }: any) =>
  countToolResults(prompt) === 0 ? toolCallResult('charge', 'c-0', {}) : finalTextResult(ANSWER));
const call = (journal: unknown, id: string) => { current = id; return runDurable({ journal, runId: id, model: model(), tools, prompt: 'charge once', stopWhen: stepCountIs(4) } as never); };
const outcomeOf = (p: Promise<any>): Promise<string> => p.then((r) => (r?.text === ANSWER ? 'ran' : `ran:${r?.text}`), (e: { name?: string }) => e?.name ?? 'error');

interface Verdict { point: string; problems: string[] }

/** The keys of a run's records as the store reads them (`readRun`: the run's own rows, never a neighbour's). */
const keysOf = async (journal: any, id: string): Promise<string[]> => (await journal.readRun(id)).map((e: { key: string }) => e.key);

/** Seeds the family one run at a time; the records each run owns are what the store reads for it afterwards. */
async function seed(journal: any): Promise<Record<string, string[]>> {
  for (const k of Object.keys(effects)) delete effects[k];
  const own: Record<string, string[]> = {};
  for (const id of FAMILY) {
    await call(journal, id);
    own[id] = await keysOf(journal, id);
    if (own[id]!.length === 0) throw new Error(`the seeded run ${id} reads no record on the store`);
  }
  return own;
}

/** After a crash: classify every run, call it again, and say what is wrong. */
async function judge(point: string, journal: any, own: Record<string, string[]>): Promise<Verdict> {
  const problems: string[] = [];
  const present = new Set<string>();
  for (const id of FAMILY) for (const k of await keysOf(journal, id)) present.add(k);
  const state: Record<string, 'intact' | 'gone' | 'partial'> = {};
  for (const id of FAMILY) {
    const here = own[id]!.filter((k) => present.has(k)).length;
    state[id] = here === own[id]!.length ? 'intact' : here === 0 ? 'gone' : 'partial';
    if (state[id] === 'partial') problems.push(`${id}: half deleted (${here} of ${own[id]!.length} records left)`);
  }
  for (const id of FAMILY) {
    const outcome = await outcomeOf(call(journal, id));
    if (state[id] === 'intact' && outcome !== 'ran') problems.push(`${id}: records whole but the call said '${outcome}'`);
    if (state[id] === 'gone' && outcome !== 'RunSweptError') problems.push(`${id}: records gone but the call said '${outcome}' (a freed id)`);
    if ((effects[id] ?? 0) !== 1) problems.push(`${id}: side effect ran ${effects[id] ?? 0} times`);
  }
  return { point, problems };
}

const report = (vs: Verdict[]): string[] => vs.filter((v) => v.problems.length).map((v) => `${v.point}: ${v.problems.join('; ')}`);

async function pmap<T, R>(items: T[], limit: number, fn: (x: T) => Promise<R>): Promise<R[]> {
  const res: R[] = new Array(items.length); let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => { for (;;) { const i = next++; if (i >= items.length) return; res[i] = await fn(items[i]!); } }));
  return res;
}

// ── in-memory: deterministic fault injection at every write index ───────────────────────────────────
// Every write the sweep sends to the store: a mutating statement (inside a transaction or alone) and a transaction's COMMIT
// (the same counting as the child processes below, at the engine instead of the driver). A fault before a statement or
// before the commit leaves the transaction rolled back; a fault after the commit leaves it whole.
const MUTATES = /^\s*(?:WITH\b[\s\S]*?\)\s*)?(?:INSERT|UPDATE|DELETE|TRUNCATE|REPLACE)\b/i;

async function faultAt(k: number, mode: 'before' | 'after'): Promise<{ died: boolean; verdict?: Verdict }> {
  const s = new InMemoryStorage();
  const j: any = toJournal(s.runs);
  const own = await seed(j);
  const e = engineOf((await scopeOf(j, 'fault')).store) as SqlEngine;
  const query = e.query; const transaction = e.transaction.bind(e);
  let n = 0; let died = false;
  const hit = (my: number, when: 'before' | 'after') => { if (my === k && mode === when) { died = true; throw new Error('CRASH'); } };
  const counted = (q: (sql: string, p?: readonly unknown[]) => Promise<any>, onWrite: () => void) => async (sql: string, p?: readonly unknown[]) => {
    if (!MUTATES.test(sql)) return q(sql, p);
    onWrite();
    const my = ++n; hit(my, 'before');
    const out = await q(sql, p); hit(my, 'after');
    return out;
  };
  e.query = counted(query.bind(e) as never, () => undefined) as never;
  e.transaction = ((fn: (tx: any) => Promise<unknown>, opts?: unknown) => {
    let wrote = false; let my = 0;
    return transaction(async (tx: any) => {
      const wtx = Object.assign(Object.create(tx), { query: counted(tx.query.bind(tx), () => { wrote = true; }) });
      const out = await fn(wtx);
      if (wrote) { my = ++n; hit(my, 'before'); }
      return out;
    }, opts as never).then((out) => { if (wrote) hit(my, 'after'); return out; });
  }) as never;
  await sweepRuns(j, { olderThanMs: HOUR, now: Date.now() + 24 * HOUR } as never).catch(() => undefined);
  e.query = query; e.transaction = transaction as never;
  if (!died) return { died };
  return { died, verdict: await judge(`${k}:${mode}`, j, own) };
}

describe('a sweep of runs whose ids prefix each other — in-memory fault at every write', () => {
  it('after a fault before or after ANY write of the sweep, every run of the family is whole (and replays) or gone (and refused); effects 1; neighbours untouched', async () => {
    const verdicts: Verdict[] = [];
    let reached = 0;
    for (let k = 1; k <= 200; k++) {
      const b = await faultAt(k, 'before');
      if (!b.died) break;
      reached++;
      const a = await faultAt(k, 'after');
      verdicts.push(b.verdict!, a.verdict!);
    }
    expect(reached, 'the sweep wrote something to inject into').toBeGreaterThan(0);
    expect(report(verdicts)).toEqual([]);
  }, 120_000);
});

// ── real stores, real processes ─────────────────────────────────────────────────────────────────────
interface Child { signal: NodeJS.Signals | null; out: string }
const runProc = (env: Record<string, string>): Promise<Child> => new Promise((resolve) => {
  const c = spawn(process.execPath, ['--import', 'tsx', join(__dirname, 'k7a', 'sweep-proc-multi.ts')], { env: { ...process.env, ...env }, cwd: join(__dirname, '..') });
  let out = '';
  c.stdout.on('data', (b: Buffer) => { out += b.toString(); });
  c.stderr.on('data', (b: Buffer) => { out += b.toString(); });
  const timer = setTimeout(() => c.kill('SIGKILL'), 90_000);
  c.on('close', (_code, signal) => { clearTimeout(timer); resolve({ signal, out }); });
});
const stmtCount = (c: Child) => c.out.split('\n').filter((l) => l.startsWith('STMT ')).length;

interface Backend {
  name: string;
  /** Seeds one template and returns what a point needs. */
  prepare(): Promise<{ own: Record<string, string[]>; clone(): Promise<{ env: Record<string, string>; open(): Promise<{ journal: any; close(): Promise<void> }>; drop(): Promise<void> }> }>;
}

const pgBackend: Backend = {
  name: 'postgres (real)',
  async prepare() {
    const pg = createRequire(join(__dirname, '..', 'package.json'))('pg');
    const tmpl = `k7a_n_t_${process.pid}_${Date.now().toString(36)}`;
    const admin = new pg.Client({ connectionString: PG_URL }); await admin.connect();
    await admin.query(`CREATE DATABASE ${tmpl}`);
    const urlOf = (db: string) => { const u = new URL(PG_URL!); u.pathname = `/${db}`; return u.toString(); };
    const s = new PostgresStorage({ connectionString: urlOf(tmpl) });
    const own = await seed(toJournal(s.runs));
    await s.close();
    let seq = 0;
    return {
      own,
      async clone() {
        const name = `k7a_n_${process.pid}_${Date.now().toString(36)}_${seq++}`;
        await admin.query(`CREATE DATABASE ${name} TEMPLATE ${tmpl}`);
        return {
          env: { STORE: 'pg', URL: urlOf(name) },
          async open() { const st = new PostgresStorage({ connectionString: urlOf(name) }); return { journal: toJournal(st.runs), close: () => st.close() }; },
          async drop() { await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`).catch(() => undefined); },
        };
      },
      // template dropped with the last clone's admin connection by the caller
      async end() { await admin.query(`DROP DATABASE IF EXISTS ${tmpl} WITH (FORCE)`).catch(() => undefined); await admin.end(); },
    } as any;
  },
};

const sqliteBackend: Backend = {
  name: 'sqlite (real file)',
  async prepare() {
    const dir = tmpDir('nsq');
    const tmpl = join(dir, 'template.db');
    const s = new SqliteStorage(tmpl);
    const own = await seed(toJournal(s.runs));
    await s.close();
    let seq = 0;
    return {
      own,
      async end() { removeNow(dir); },
      async clone() {
        const file = join(dir, `p${seq++}.db`);
        copyFileSync(tmpl, file);
        return {
          env: { STORE: 'sqlite', URL: file },
          async open() { const st = new SqliteStorage(file); return { journal: toJournal(st.runs), close: async () => { await st.close(); } }; },
          async drop() { for (const ext of ['', '-wal', '-shm']) removeNow(file + ext); },
        };
      },
    } as any;
  },
};

describe.skipIf(!PG_URL).each([pgBackend, sqliteBackend])('a sweep of runs whose ids prefix each other — SIGKILL at every write — $name', (backend) => {
  it('after a kill immediately before or after ANY write, every run of the family is whole (and replays) or gone (and refused); effects 1; neighbours untouched', { timeout: 590_000 }, async () => {
    const prepared: any = await backend.prepare();
    try {
    const point = async (crash: string | undefined) => {
      const c = await prepared.clone();
      try {
        const child = await runProc({ ...c.env, NOW: String(Date.now() + 24 * HOUR), ...(crash ? { CRASH: crash } : {}) });
        const store = await c.open();
        try {
          // The seeding was done in this process once; its effects are 1 per run (the template was seeded here).
          for (const id of FAMILY) effects[id] = 1;
          const verdict = await judge(crash ?? 'no-crash', store.journal, prepared.own);
          return { child, verdict };
        } finally { await store.close(); }
      } finally { await c.drop(); }
    };
    const reference = await point(undefined);
    const n = stmtCount(reference.child);
    expect(n, 'writes the sweep sent').toBeGreaterThan(0);
    expect(reference.verdict.problems, 'crash-free sweep').toEqual([]);
    const specs: string[] = [];
    for (let i = 1; i <= n; i++) specs.push(`${i}:before`, `${i}:after`);
    const results = await pmap(specs, 6, point);
    const notKilled = results.filter((r) => r.child.signal !== 'SIGKILL').length;
    expect(notKilled, 'crash points that were not reached').toBe(0);
    expect(report(results.map((r) => r.verdict))).toEqual([]);
    } finally { if (prepared.end) await prepared.end(); }
  });
});
