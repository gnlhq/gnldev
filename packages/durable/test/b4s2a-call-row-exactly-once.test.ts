// B4 S2.2 (a'): a call-mode call's record is the store's `tool_calls` row (design §4.4, §8 "take a claim", "renew",
// "end a tool call", "give back", "take a seat"); 0.18 kept it as the journal record `<runId>:tool:<toolCallId>`. The
// promises, proven THROUGH `durableTool` (never the store operations directly), on every store: the SQLite legs
// always; Postgres, MySQL, MariaDB and MongoDB when GNL_PG_URL, GNL_MYSQL_URL, GNL_MARIADB_URL, GNL_MONGO_URL name a
// server (skipped visibly otherwise). Each test name carries the engine's name (the MongoDB leg runs `-t mongodb`).
//   1. two attempts of one call at once, over two connections: exactly one execution;
//   2. a REAL child process SIGKILLed after its claim, inside its body: never run twice; the continuation follows
//      today's rule (no recover(): the outcome question; recover() "done": settled with its result, no body);
//   3. the give-back is the owner's only: a pass that ends before its body gives its own claim (and seat) back; another
//      pass of the same call that meets the live claim ends without touching the claim or the seat;
//   4. N calls at once against maxToolCalls k: exactly k bodies run.
import { afterEach, describe, expect } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import pg from 'pg';
import { LEGS, legIt, type Leg } from './store/harness.js';
import { SqliteStorage } from '../src/sqlite-storage.js';
import { PostgresStorage } from '../src/postgres-storage.js';
import { MysqlStorage } from '../src/mysql-storage.js';
import { MongoStorage } from '../src/mongo-storage.js';
import { toJournal } from '../src/storage.js';
import type { Storage } from '../src/contract/storage.js';
import type { Journal } from '../src/journal.js';
import { scopeOf } from '../src/store-scope.js';
import { user } from '../src/contract/identity.js';
import { durableTool } from '../src/durable-tool.js';
import { spawnFixtureEnv } from './fixtures/watchdog.js';

type Opts = { kind: 'sqlite'; path: string } | { kind: 'postgres' | 'mysql' | 'mariadb' | 'mongodb'; connectionString: string };

const here = dirname(fileURLToPath(import.meta.url));
const tsxLoader = join(dirname(createRequire(import.meta.url).resolve('tsx/package.json')), 'dist', 'loader.mjs');
const HOLDER = join(here, 'fixtures', 'call-row-holder.ts');
const T = 180_000;
const ANN = user('ann');

const toClose: Storage[] = [];
const children: ChildProcess[] = [];
afterEach(async () => {
  for (const c of children.splice(0)) { try { if (c.pid) process.kill(c.pid, 'SIGKILL'); } catch { /* gone */ } }
  for (const s of toClose.splice(0)) await s.close?.().catch(() => undefined);
});

/**
 * THE PROCESS'S POSTGRES BUDGET (test/pg-connection-budget.setup.ts: 20 per process). One PostgresStorage holds its
 * journal pool (node-postgres default 10), its store's own pool (10) and a liveness session: 21 on its own, so two of
 * them under 30 calls at once starve the budget (dugunle: a connection waited 20 s, 20 of 20 held). The journal pool is
 * given here at 4 (as the store harness's `poolSize: 4`), and the N-calls cell runs through ONE storage: 4 + 10 + 1 =
 * 15; its races are the store pool's 10 connections. The two-attempts cell keeps two storages (two calls at once).
 */
const pools: Array<{ end(): Promise<void> }> = [];
afterEach(async () => { for (const p of pools.splice(0)) await p.end().catch(() => undefined); });

async function openOn(o: Opts): Promise<Storage> {
  const s: Storage = o.kind === 'sqlite' ? new SqliteStorage(o.path)
    : o.kind === 'postgres' ? new PostgresStorage({ pool: (() => { const p = new pg.Pool({ connectionString: o.connectionString, max: 4 }); pools.push(p); return p; })() as never })
    : o.kind === 'mongodb' ? new MongoStorage({ connectionString: o.connectionString })
    : new MysqlStorage({ connectionString: o.connectionString });
  toClose.push(s);
  await s.init?.();
  return s;
}

/** A fresh database of the leg, its options (for a child), and two connections to it. */
async function twoOn(leg: Leg): Promise<{ o: Opts; a: Journal; b: Journal }> {
  const o = (await leg.fresh()).options as unknown as Opts;
  const sa = await openOn(o);
  const sb = leg.memory ? sa : await openOn(o);
  return { o, a: toJournal(sa), b: toJournal(sb) };
}

async function admit(j: object, runId: string): Promise<void> {
  const s = await scopeOf(j, 'test');
  await s.store.admission.admit({ ...s.at, runId, caller: ANN, kind: 'agent', startedBy: 'direct', entityName: 'a' });
}
const rowOf = async (j: object, runId: string, toolCallId: string) => {
  const s = await scopeOf(j, 'test');
  return s.store.toolCalls.readCallOf({ ...s.at, runId, toolCallId });
};
const totalsOf = async (j: object, runId: string) => {
  const s = await scopeOf(j, 'test');
  return (await s.store.toolCalls.readCounters({ ...s.at, runId })).request;
};
const ctxOf = (j: Journal, runId: string, extra: Record<string, unknown> = {}) => ({ journal: j, runId, caller: ANN, ...extra }) as any;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitFor(cond: () => boolean | Promise<boolean>, ms: number, what: string): Promise<void> {
  const until = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`);
    await sleep(25);
  }
}
const lines = (f: string) => (existsSync(f) ? readFileSync(f, 'utf8').split('\n').filter(Boolean) : []);

function holder(o: Opts, runId: string, toolCallId: string, effects: string, ttl: number, mode: 'hang-body' | 'hang-lookup', out: string, maxToolCalls?: number): ChildProcess {
  const c = spawn(process.execPath, ['--import', tsxLoader, HOLDER, JSON.stringify(o), runId, toolCallId, effects, String(ttl), mode, out, ...(maxToolCalls ? [String(maxToolCalls)] : [])],
    { stdio: ['ignore', 'ignore', 'pipe'], env: spawnFixtureEnv() });
  let err = '';
  c.stderr!.on('data', (d) => { err += String(d); });
  (c as unknown as { err: () => string }).err = () => err;
  children.push(c);
  return c;
}
const exitOf = (c: ChildProcess) => new Promise<string | null>((r) => { if (c.exitCode !== null || c.signalCode !== null) r(c.signalCode); else c.once('exit', (_code, sig) => r(sig)); });

describe('B4 S2.2 (a\'): a call-mode call\'s record is the store\'s call row — exactly once through durableTool', () => {
  for (const leg of LEGS) {
    legIt(leg, 'two attempts of one call at once over two connections: exactly one execution; the row is the success', async () => {
      const { a, b } = await twoOn(leg);
      for (let round = 0; round < 5; round++) {
        const runId = `two-${round}`;
        await admit(a, runId);
        let runs = 0;
        const t = (j: Journal) => durableTool({ sideEffect: true, execute: async () => { runs++; await sleep(150); return 'paid'; } } as any, ctxOf(j, runId), 'charge');
        const out = await Promise.allSettled([t(a).execute!({ n: 1 }, { toolCallId: 'c1' } as any), t(b).execute!({ n: 1 }, { toolCallId: 'c1' } as any)]);
        expect(runs, `round ${round}: one execution (${JSON.stringify(out.map((x) => x.status === 'fulfilled' ? x.value : (x.reason as Error).name))})`).toBe(1);
        expect(out.filter((x) => x.status === 'fulfilled' && x.value === 'paid').length, 'the winner answered with its result').toBeGreaterThanOrEqual(1);
        for (const x of out) if (x.status === 'rejected') expect((x.reason as Error).name).toBe('RunBusyError');
        const row = await rowOf(a, runId, 'c1');
        expect(row).toMatchObject({ state: 'succeeded', result: 'paid', attempt: 1 });
        // A third pass answers from the row: no body.
        expect(await t(b).execute!({ n: 1 }, { toolCallId: 'c1' } as any)).toBe('paid');
        expect(runs).toBe(1);
      }
    }, false, T);

    legIt(leg, 'a real process SIGKILLed in its body after its claim: never run twice; no recover() → the outcome question; recover() "done" → settled, no body', async () => {
      const { o, a } = await twoOn(leg);
      const dir = mkdtempSync(join(tmpdir(), 'gnl-s2a-'));
      const effects = join(dir, 'effects');
      await admit(a, 'kill-1');
      const c = holder(o, 'kill-1', 'c1', effects, 1_500, 'hang-body', join(dir, 'out'));
      await waitFor(() => lines(effects).length === 1, 60_000, `the child's body (${(c as any).err?.()})`);
      expect((await rowOf(a, 'kill-1', 'c1'))?.state, 'the claim is the row\'s').toBe('running');
      process.kill(c.pid!, 'SIGKILL');
      expect(await exitOf(c)).toBe('SIGKILL');
      await sleep(2_200); // past the claim's TTL: no renewal from a dead process
      let runs = 0;
      const plain = durableTool({ sideEffect: true, claimTtlMs: 1_500, execute: async () => { runs++; return 'again'; } } as any, ctxOf(a, 'kill-1'), 'charge');
      const err = await plain.execute!({ amount: 1 }, { toolCallId: 'c1' } as any).then(() => undefined, (e: Error) => e);
      expect(err?.name, 'today\'s rule with no recover(): the outcome is unknown, nothing runs').toBe('OutcomeUnknownError');
      expect(runs).toBe(0);
      expect(lines(effects).length, 'the body ran once').toBe(1);
      expect((await rowOf(a, 'kill-1', 'c1'))?.state, 'still in doubt').toBe('running');
      const recovering = durableTool({ sideEffect: true, claimTtlMs: 1_500, recover: async () => ({ done: true, output: 'recovered' }), execute: async () => { runs++; return 'again'; } } as any, ctxOf(a, 'kill-1'), 'charge');
      expect(await recovering.execute!({ amount: 1 }, { toolCallId: 'c1' } as any)).toBe('recovered');
      expect(runs).toBe(0);
      expect(await rowOf(a, 'kill-1', 'c1')).toMatchObject({ state: 'succeeded', result: 'recovered' });
      expect(lines(effects).length).toBe(1);
    }, leg.memory ? 'a child process cannot share an in-memory database' : false, T);

    legIt(leg, 'the give-back is its owner\'s: a pass ending before its body gives its claim back; another pass of the call meeting it touches neither claim nor seat', async () => {
      const { o, a } = await twoOn(leg);
      const dir = mkdtempSync(join(tmpdir(), 'gnl-s2a-'));
      // The owner: the child claims, waits in lookup(), drains → RunDrainedError before its body → its claim goes back.
      {
        const effects = join(dir, 'own'); const out = join(dir, 'own.out');
        await admit(a, 'gb-own');
        const c = holder(o, 'gb-own', 'c1', effects, 60_000, 'hang-lookup', out);
        await waitFor(() => lines(`${effects}.claimed`).length === 1, 60_000, `the child's claim (${(c as any).err?.()})`);
        expect((await rowOf(a, 'gb-own', 'c1'))?.state).toBe('running');
        process.kill(c.pid!, 'SIGUSR2');
        await exitOf(c);
        expect(JSON.parse(readFileSync(out, 'utf8'))).toMatchObject({ error: 'RunDrainedError' });
        expect((await rowOf(a, 'gb-own', 'c1'))?.state, 'given back: no record').toBe('given_back');
        let runs = 0;
        const t = durableTool({ sideEffect: true, execute: async () => { runs++; return 'paid'; } } as any, ctxOf(a, 'gb-own'), 'charge');
        expect(await t.execute!({ amount: 1 }, { toolCallId: 'c1' } as any)).toBe('paid');
        expect(runs + lines(effects).length, 'a first attempt again, run once').toBe(1);
      }
      // Not the owner: a second pass of the same call (this process, maxToolCalls) finds the child's live claim, is busy,
      // and ends — giving back nothing of the child's: the claim stays the child's, the seat stays held. Then the owner's
      // give-back puts both back.
      {
        const effects = join(dir, 'other'); const out = join(dir, 'other.out');
        await admit(a, 'gb-other');
        const c = holder(o, 'gb-other', 'c1', effects, 60_000, 'hang-lookup', out, 3);
        await waitFor(() => lines(`${effects}.claimed`).length === 1, 60_000, `the child's claim (${(c as any).err?.()})`);
        const held = await rowOf(a, 'gb-other', 'c1');
        expect(held).toMatchObject({ state: 'running', seatState: 'held' });
        let runs = 0;
        const b = durableTool({ sideEffect: true, execute: async () => { runs++; return 'twice'; } } as any, ctxOf(a, 'gb-other', { limits: { maxToolCalls: 3 } }), 'charge');
        const err = await b.execute!({ amount: 1 }, { toolCallId: 'c1' } as any).then(() => undefined, (e: Error) => e);
        expect(err?.name).toBe('RunBusyError');
        expect(runs).toBe(0);
        expect(await rowOf(a, 'gb-other', 'c1'), 'the child\'s claim and seat, untouched by the other pass').toMatchObject({ state: 'running', holdId: held!.holdId, claimEpoch: held!.claimEpoch, seatState: 'held' });
        expect(await totalsOf(a, 'gb-other')).toMatchObject({ seats: 1, succeededToolCalls: 0 });
        process.kill(c.pid!, 'SIGUSR2');
        await exitOf(c);
        expect(JSON.parse(readFileSync(out, 'utf8'))).toMatchObject({ error: 'RunDrainedError' });
        expect(await rowOf(a, 'gb-other', 'c1'), 'the owner gave its claim and seat back').toMatchObject({ state: 'given_back', seatState: 'none' });
        expect(await totalsOf(a, 'gb-other')).toMatchObject({ seats: 0, succeededToolCalls: 0 });
        expect(lines(effects).length, 'the child never ran its body').toBe(0);
      }
    }, leg.memory ? 'a child process cannot share an in-memory database' : false, T);

    legIt(leg, 'N calls at once against maxToolCalls k: exactly k bodies run, the request\'s seats back to 0', async () => {
      const { a } = await twoOn(leg);
      const b = a;
      const N = 30, K = 5;
      await admit(a, 'seats-1');
      let runs = 0;
      const t = (j: Journal) => durableTool({ sideEffect: true, execute: async () => { runs++; await sleep(20); return 'ok'; } } as any, ctxOf(j, 'seats-1', { limits: { maxToolCalls: K } }), 'charge');
      const out = await Promise.all(Array.from({ length: N }, (_, i) => t(i % 2 ? a : b).execute!({ i }, { toolCallId: `c${i}` } as any)));
      expect(runs, 'exactly k bodies').toBe(K);
      expect(out.filter((x) => x === 'ok').length).toBe(K);
      expect(out.filter((x) => JSON.stringify(x).includes('__gnl_limit_exceeded')).length).toBe(N - K);
      expect(await totalsOf(a, 'seats-1')).toMatchObject({ succeededToolCalls: K, seats: 0 });
    }, false, T);
  }
});
