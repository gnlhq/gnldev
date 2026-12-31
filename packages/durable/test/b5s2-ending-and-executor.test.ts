// B5-S2 (the executor's record and the run's ending), proven through the PUBLIC engine (`DetachedRuns`, `runDurable`,
// `createGnl`, `pendingWork`) on every store: in-memory and the SQLite legs always; Postgres, MySQL, MariaDB and
// MongoDB when GNL_PG_URL, GNL_MYSQL_URL, GNL_MARIADB_URL, GNL_MONGO_URL name a server (each leg creates and drops a
// database of its own: the store harness's `leg.fresh()`). Every assertion is on an observable outcome — outcomes,
// hook counters, public reads — never on a journal key. "Another process" is a second executor with a liveness of its
// own on the same store (cell 8: a real child process).
//   1. a holder killed between the run's ending and the ending's delivery: another process delivers it (at least once
//      overall; the hook is not lost);
//   2. a LIVE holder's ending is not taken over: the second process sees it busy, the hook runs once;
//   3. one run started by two processes at once: one executes the body, the other attaches and reads the same outcome;
//   4. park vs wake: an answer that lands at park time still wakes the run (no lost wakeup);
//   5. a failed run whose ending is not delivered cannot be resumed (RunBusyError); after delivery it resumes;
//   6. an outcome write that fails once: the caller gets an error, a retry completes once;
//   7. a run's score counts once even when its ending is retried or the run is run again;
//   8. `gnl pending` lists a unit another process holds.
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { tool, stepCountIs } from 'ai';
import { z } from 'zod';
import pg from 'pg';
import { LEGS, type Leg } from './store/harness.js';
import {
  InMemoryStorage, DetachedRuns, streamDurable, runDurable, createGnl, gnlTool, readRunOutcome, readRunEvents, pendingWork,
  declareInDoubtDone, listRunsArray, storeLiveness, livenessFor, readMetricsSummary, RunBusyError,
  type Journal, type ProcessLiveness,
} from '../src/index.js';
import { SqliteStorage } from '../src/sqlite-storage.js';
import { PostgresStorage } from '../src/postgres-storage.js';
import { MysqlStorage } from '../src/mysql-storage.js';
import { MongoStorage } from '../src/mongo-storage.js';
import { scopeOf } from '../src/store-scope.js';
import { execKey } from '../src/exec-record.js';
import { releaseHold } from '../src/liveness.js';
import type { Storage } from '../src/contract/storage.js';
import { createMockModel, finalTextResult, toolCallResult, countToolResults } from './mock.js';
import { streamingModel, textOf } from './detached/models.js';
import { hookCalls } from './fixtures/hook-writes.js';
import { spawnFixtureEnv } from './fixtures/watchdog.js';
import { sleep, until } from './audit-b/helpers.js';

type Opts = { kind: 'sqlite'; path: string } | { kind: 'postgres' | 'mysql' | 'mariadb' | 'mongodb'; connectionString: string };

beforeAll(() => { vi.spyOn(console, 'warn').mockImplementation(() => {}); });
const here = dirname(fileURLToPath(import.meta.url));
const tsxLoader = join(dirname(createRequire(import.meta.url).resolve('tsx/package.json')), 'dist', 'loader.mjs');

const toClose: Storage[] = [];
const pools: Array<{ end(): Promise<void> }> = [];
const cleanups: Array<() => Promise<unknown> | unknown> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const c of cleanups.splice(0).reverse()) await Promise.resolve(c()).catch(() => undefined);
  for (const s of toClose.splice(0)) await s.close?.().catch(() => undefined);
  for (const p of pools.splice(0)) await p.end().catch(() => undefined);
});

async function openOn(o: Opts): Promise<Storage> {
  const s: Storage = o.kind === 'sqlite' ? new SqliteStorage(o.path)
    : o.kind === 'postgres' ? new PostgresStorage({ pool: (() => { const p = new pg.Pool({ connectionString: o.connectionString, max: 4 }); pools.push(p); return p; })() as never })
    : o.kind === 'mongodb' ? new MongoStorage({ connectionString: o.connectionString })
    : new MysqlStorage({ connectionString: o.connectionString });
  toClose.push(s);
  await s.init?.();
  return s;
}

interface Made { storage: Storage; opts?: Opts; /** The same store as ANOTHER process sees it: its own handle (a store holds one liveness per process). */ another(): Promise<Journal> }
interface Cell { name: string; skip: string | false; /** A store a second OS process can open. */ shared: boolean; make(): Promise<Made> }
const CELLS: Cell[] = [
  { name: 'in-memory', skip: false, shared: false, make: async () => { const s = new InMemoryStorage(); toClose.push(s); return { storage: s, another: async () => journalOf(s) }; } },
  ...LEGS.map((leg: Leg): Cell => ({
    name: leg.name, skip: leg.skip, shared: !leg.memory,
    make: async () => { const o = (await leg.fresh()).options as unknown as Opts; const storage = await openOn(o); return { storage, opts: o, another: async () => (leg.memory ? journalOf(storage) : journalOf(await openOn(o))) }; },
  })),
];

const T = 120_000;
const WAIT = 20_000;
const unique = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const journalOf = (s: Storage) => s.runs as unknown as Journal;

// ── a process: an executor with a liveness of its own on the shared store ────────────────────────────────────────────
const alive = new Set<string>();
const liveness = (id: string, secondOnSameStore = false): ProcessLiveness => {
  alive.add(id);
  return { id, ...(secondOnSameStore ? { processOnly: true } : {}), isAlive: async (o) => alive.has(o), confirm: async () => alive.has(id), close: async () => { alive.delete(id); } };
};
const kill = (p: { id: string }) => void alive.delete(p.id);

interface Counters { models: number }
/** A scripted streaming model that counts how many times a run asked it. */
function counted(c: Counters, words = ['a ', 'b ', 'c '], gapMs = 5, fail?: () => boolean): any {
  const inner = streamingModel({ words, gapMs });
  return { ...inner, doStream: async (o: any) => { c.models++; if (fail?.()) throw new Error('provider down'); return inner.doStream(o); } };
}
const launchOf = (journal: Journal, runId: string, model: any) => (signal: AbortSignal) =>
  streamDurable({ journal, runId, model, prompt: 'go', resourceId: 'alice', abortSignal: signal, maxRetries: 0 } as any);

type OnComplete = NonNullable<ConstructorParameters<typeof DetachedRuns>[0]['onComplete']>;
const usedJournals = new WeakSet<object>();
function process_(journal: Journal, id: string, resume: () => any, onComplete?: OnComplete): { id: string; runs: DetachedRuns } {
  // A store holds ONE bound liveness per process; a second process on a store only this process reaches (in memory) offers a process-only one.
  const l = liveness(`${id}-${unique()}`, usedJournals.has(journal));
  usedJournals.add(journal);
  const runs = new DetachedRuns({ journal, liveness: l, resume, sweepMs: 0, pollMs: 20, ...(onComplete ? { onComplete } : {}) });
  cleanups.push(() => runs.close());
  return { id: l.id, runs };
}
const outcomeOf = async (storage: Storage, runId: string) => (await readRunOutcome(journalOf(storage), runId))?.status;
const eventsOf = async (storage: Storage, runId: string) => readRunEvents(journalOf(storage), runId, 0);

describe.each(CELLS)('B5-S2 the run\'s ending and the executor — %s', (cell) => {
  const t = (name: string, fn: () => Promise<void>) => it.skipIf(!!cell.skip)(cell.skip ? `${name} [skipped: ${cell.skip}]` : name, fn, T);

  t('1. a holder killed between the run\'s ending and the ending\'s delivery: another process delivers it, the hook is not lost', async () => {
    const made = await cell.make();
    const storage = made.storage;
    const journal = journalOf(storage);
    const other = await made.another();
    const runId = `b5-kill-${unique()}`;
    const c: Counters = { models: 0 };
    const model = counted(c);
    const delivered: Array<{ by: string; id: string }> = [];
    let entered = false;
    let dies!: (e: Error) => void;
    const hangs = new Promise<void>((_, rej) => { dies = rej; });
    hangs.catch(() => undefined);
    const p = process_(journal, 'P', () => launchOf(journal, runId, model), async (n) => { delivered.push({ by: 'P', id: n.id }); entered = true; await hangs; });
    const d = process_(other, 'D', () => launchOf(journal, runId, model), async (n) => { delivered.push({ by: 'D', id: n.id }); });
    await p.runs.start({ runId, launch: launchOf(journal, runId, model) });
    expect(await until(() => entered, WAIT), 'P ended the run and reached the delivery').toBe(true);
    expect(await outcomeOf(storage, runId), 'the run is ended').toBe('completed');
    kill(p); // P is gone: in its delivery, its record still says it holds the run
    // A killed process's holds go with it; the one store object of an in-memory cell keeps P's hold registry in this process, so end P's hold as its death would.
    { const sc = await scopeOf(journal, 'test'); for (const r of await sc.store.reads.readExecutions({ via: sc.at.via })) if (r.runId === runId && r.holderProcessId === p.id) releaseHold(r.holderHoldId, journal); }
    expect(await d.runs.sweep(), 'D takes the dead holder\'s run').toBeGreaterThanOrEqual(1);
    expect(await until(() => delivered.length >= 2, WAIT), 'the notification was delivered by the other process').toBe(true);
    dies(new Error('P is gone')); // let P's dangling hook end (a killed process has none)
    await sleep(100);
    expect(delivered.map((n) => n.by), 'delivered by D once, not lost and not repeated by its next look').toEqual(['P', 'D']);
    await d.runs.sweep();
    expect(delivered).toHaveLength(2);
    // The id names the run and WHEN it ended (UTC, six digits of a second): the same whoever delivers that ending.
    expect(delivered[0]!.id.slice(0, `/${runId}@`.length)).toBe(`/${runId}@`);
    expect(delivered[0]!.id.slice(`/${runId}@`.length)).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/);
    expect(delivered[1]!.id).toBe(delivered[0]!.id);
    expect(c.models, 'closing the run asked no model again').toBe(1);
    expect(await outcomeOf(storage, runId)).toBe('completed');
    expect((await d.runs.pending()).filter((x) => x.runId === runId), 'nothing of it is left to do').toEqual([]);
  });

  t('2. a LIVE holder\'s ending is not taken over: the second process sees it busy, the hook runs once', async () => {
    const made = await cell.make();
    const storage = made.storage;
    const journal = journalOf(storage);
    const other = await made.another();
    const runId = `b5-live-${unique()}`;
    const c: Counters = { models: 0 };
    const model = counted(c);
    const deliveries: string[] = [];
    let entered = false;
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const p = process_(journal, 'P', () => launchOf(journal, runId, model), async () => { deliveries.push('P'); entered = true; await gate; });
    const d = process_(other, 'D', () => launchOf(journal, runId, model), async () => { deliveries.push('D'); });
    await p.runs.start({ runId, launch: launchOf(journal, runId, model) });
    expect(await until(() => entered, WAIT), 'P is in its delivery').toBe(true);
    expect(await d.runs.sweep(), 'D takes nothing from a live holder').toBe(0);
    const again = await d.runs.start({ runId, launch: launchOf(journal, runId, model) });
    expect(again.state, 'D meeting the run attaches to its live holder').toBe('attached');
    await sleep(150);
    expect(deliveries, 'only the holder runs the hook').toEqual(['P']);
    release();
    expect(await until(async () => (await p.runs.pending()).every((x) => x.runId !== runId) && deliveries.length === 1, WAIT)).toBe(true);
    await sleep(100);
    expect(await d.runs.sweep()).toBe(0);
    expect(deliveries, 'the hook ran once in all').toEqual(['P']);
    expect(c.models).toBe(1);
  });

  t('3. one run started by two processes at once: exactly one executes the body, the other attaches and reads the same outcome', async () => {
    const made = await cell.make();
    const storage = made.storage;
    const journal = journalOf(storage);
    const other = await made.another();
    const runId = `b5-twin-${unique()}`;
    const c: Counters = { models: 0 };
    const words = Array.from({ length: 12 }, (_, i) => `w${i} `);
    const model = counted(c, words, 20);
    const a = process_(journal, 'A', () => launchOf(journal, runId, model));
    const b = process_(other, 'B', () => launchOf(journal, runId, model));
    const [ra, rb] = await Promise.all([
      a.runs.start({ runId, launch: launchOf(journal, runId, model) }),
      b.runs.start({ runId, launch: launchOf(journal, runId, model) }),
    ]);
    expect([ra.state, rb.state].sort(), 'one started it, the other attached').toEqual(['attached', 'started']);
    const read = async (runs: DetachedRuns) => { const evs: any[] = []; for await (const ev of runs.follow({ runId })) evs.push(ev); return evs; };
    const [ea, eb] = await Promise.all([read(a.runs), read(b.runs)]);
    expect(textOf(ea as any), 'the starter reads the answer').toBe(words.join(''));
    expect(textOf(eb as any), 'the attached process reads the same answer').toBe(words.join(''));
    expect(eb.at(-1)).toMatchObject({ kind: 'status', data: { state: 'completed' } });
    expect(c.models, 'the body ran once').toBe(1);
    expect(await outcomeOf(storage, runId)).toBe('completed');
  });

  t('4. park vs wake: an answer that lands while the run parks still wakes it (no lost wakeup)', async () => {
    const { storage } = await cell.make();
    const runId = `b5-park-${unique()}`;
    let effects = 0;
    const pay = gnlTool({ description: 'Charges an order.', inputSchema: z.object({ order: z.string() }), execute: async () => { effects++; throw new Error('gateway 502 after the charge'); } } as any, { sideEffect: true } as any);
    const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 1, text: 1, reasoning: undefined } };
    const model: any = {
      specificationVersion: 'v3', provider: 'scripted', modelId: 'race', supportedUrls: {},
      doGenerate: async ({ prompt }: any) => ((prompt ?? []).some((m: any) => m.role === 'tool')
        ? { content: [{ type: 'text', text: 'paid' }], finishReason: { unified: 'stop', raw: 'stop' }, usage, warnings: [] }
        : { content: [{ type: 'tool-call', toolCallId: 'call-pay', toolName: 'pay', input: JSON.stringify({ order: 'A-1' }) }], finishReason: { unified: 'tool-calls', raw: 'tool-calls' }, usage, warnings: [] }),
    };
    // The park write, wherever the engine keeps it: the executor's record turning `parked` (journal) or the store's park.
    const isPark = (c: { source: string; name: string; keys: string[]; values: unknown[] }) =>
      (c.source === 'journal' && c.keys[0] === execKey(undefined, runId) && (c.values[0] as { status?: string } | undefined)?.status === 'parked')
      || c.name === 'steps.suspendStep';
    let held = false; let released = false; let parkedAt = 0; let answered = false;
    let markHeld!: () => void;
    const heldP = new Promise<void>((r) => { markHeld = r; });
    await hookCalls(storage.runs as object, async (call, next) => {
      if (!held && call.write && isPark(call)) {
        held = true; markHeld();
        if (!livenessFor(storage.runs)) await storeLiveness(storage.runs, { own: () => (storage as any).processLiveness?.() });
        const found = (await pendingWork(journalOf(storage))).inDoubt.find((x) => x.runId === runId && x.toolName === 'pay');
        expect(found, 'setup: while the park write is held, pending lists the call').toBeDefined();
        answered = await declareInDoubtDone(journalOf(storage) as any, found!, { by: 'tester' });
        const v = await next(); released = true; parkedAt = Date.now(); return v;
      }
      return next();
    }, { scopeOf: async (g, w) => scopeOf(g, w) }).catch(async () => { /* a journal with no store port: hook the journal alone */ });
    const gnl: any = createGnl({ storage, agents: { pay: { model, tools: { pay }, maxSteps: 4 } } } as any);
    const first = await gnl.run('pay', { runId, prompt: 'pay order A-1' }).then(() => 'resolved', (e: any) => e?.name);
    expect(first, 'setup: the caller is told the run waits on the outcome question').toBe('OutcomeUnknownError');
    await heldP;
    expect(await until(() => released, WAIT), 'the park write went through').toBe(true);
    expect(answered, 'setup: the answer was recorded at park time').toBe(true);
    const status = async () => (await listRunsArray(journalOf(storage) as any)).find((r: any) => r.runId === runId)?.status;
    expect(await until(async () => (await status()) === 'completed', 10_000), `the answer given at park time was lost: the run is '${await status()}' ${Date.now() - parkedAt} ms after the park`).toBe(true);
    expect(effects, 'the call is not run again').toBe(1);
  });

  t('5. a failed run whose ending is not delivered cannot be resumed (RunBusyError); after delivery it resumes', async () => {
    const made = await cell.make();
    const storage = made.storage;
    const journal = journalOf(storage);
    const other = await made.another();
    const runId = `b5-busy-${unique()}`;
    const c: Counters = { models: 0 };
    let broken = true;
    const model = counted(c, ['x '], 5, () => broken);
    let entered = false;
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const a = process_(journal, 'A', () => launchOf(journal, runId, model), async () => { entered = true; await gate; });
    const b = process_(other, 'B', () => launchOf(journal, runId, model));
    await a.runs.start({ runId, launch: launchOf(journal, runId, model) });
    expect(await until(() => entered, WAIT), 'the failed run reached its delivery').toBe(true);
    expect(await outcomeOf(storage, runId), 'it failed').toBe('failed');
    const err = await b.runs.start({ runId, launch: launchOf(journal, runId, model), resumeIntent: true }).then(() => undefined, (e) => e);
    expect(err, 'resuming a run whose ending is not delivered is refused as busy').toBeInstanceOf(RunBusyError);
    expect(c.models, 'the refused resume ran nothing').toBe(1);
    release();
    broken = false;
    expect(await until(async () => (await a.runs.pending()).every((x) => x.runId !== runId), WAIT), 'the ending was delivered').toBe(true);
    const resumed = await b.runs.start({ runId, launch: launchOf(journal, runId, model), resumeIntent: true });
    expect(['started', 'took-over', 'resumed'], 'after delivery the resume is accepted').toContain(resumed.state);
    expect(await until(async () => (await outcomeOf(storage, runId)) === 'completed', WAIT), 'and the run completes').toBe(true);
  });

  const hookEnding = async (storage: Storage, runId: string) => {
    let failed = 0;
    await hookCalls(storage.runs as object, async (call, next) => {
      const endsRun = (call.source === 'store' && call.domain === 'endings' && call.write && /completeRun/.test(call.op))
        || (call.source === 'journal' && call.write && call.keys.some((k, i) => k === `${runId}:outcome` && (call.values[i] as { status?: string } | undefined)?.status === 'completed'));
      if (endsRun && failed === 0) { failed++; throw new Error('injected: the store refuses the write'); }
      return next();
    }, { scopeOf: async (g, w) => scopeOf(g, w) }).catch(async () => { /* journal-only */ });
    return { failures: () => failed };
  };

  t('6. an outcome write that fails once: the caller gets an error, not a silent success; a retry completes once', async () => {
    const made = await cell.make();
    const storage = made.storage;
    const journal = journalOf(storage);
    const other = await made.another();
    const runId = `b5-write-${unique()}`;
    let bodies = 0;
    const charge = tool({ description: 'charge', inputSchema: z.object({ orderId: z.string() }), execute: async () => { bodies++; return { ok: true }; } });
    const model = createMockModel(async ({ prompt }: any) => (countToolResults(prompt) < 1 ? toolCallResult('charge', 'call-1', { orderId: 'O1' }) : finalTextResult('Done.')));
    const hook = await hookEnding(storage, runId);
    const run = () => runDurable({ runId, journal: journal as any, model, tools: { charge } as any, prompt: 'x', stopWhen: stepCountIs(5) });
    const first = await run().then(() => 'resolved', (e: any) => e);
    expect(hook.failures(), 'setup: the ending write was refused once').toBe(1);
    expect(first, 'the caller is told, not given a silent success').not.toBe('resolved');
    expect(await outcomeOf(storage, runId), 'the run is not recorded as completed').not.toBe('completed');
    await run();
    expect(await outcomeOf(storage, runId), 'the retry ends the run').toBe('completed');
    expect(bodies, 'the tool ran once in all').toBe(1);
    await run();
    expect(bodies).toBe(1);
  });

  t('7. a run\'s score counts once even when its ending is retried or the run is run again', async () => {
    const { storage } = await cell.make();
    const runId = `b5-score-${unique()}`;
    const gnl: any = createGnl({
      storage,
      agents: { a: { model: createMockModel(async () => finalTextResult('final answer')), scorers: [{ name: 'len', score: ({ output }: any) => ({ score: output.length > 0 ? 0.9 : 0 }) }], scorerSampling: { rate: 1 } } },
    } as any);
    cleanups.push(() => gnl.close?.());
    const hook = await hookEnding(storage, runId);
    const first = await gnl.run('a', { runId, prompt: 'x' }).then(() => 'resolved', (e: any) => e);
    expect(hook.failures(), 'setup: the ending write was refused once').toBe(1);
    expect(first, 'the ending that failed told its caller').not.toBe('resolved');
    await gnl.run('a', { runId, prompt: 'x' }); // the retry ends it
    await gnl.run('a', { runId, prompt: 'x' }); // a run that is over is met again
    const scores = async () => (await readMetricsSummary(journalOf(storage) as any)).all?.['score:len:count'] ?? 0;
    await until(async () => (await scores()) >= 1, WAIT); // the score is written off the run's path: wait for it, then count
    expect(await scores(), 'one run, one score').toBe(1);
    await sleep(200);
    expect(await scores(), 'and no late second count').toBe(1);
  });

  it.skipIf(!!cell.skip || !cell.shared)('8. a unit another process holds is listed by pending (every process\'s, not only the caller\'s)', async () => {
    const { storage, opts } = await cell.make();
    const dir = mkdtempSync(join(tmpdir(), 'b5s2-held-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const ready = join(dir, 'ready');
    const name = `b5-held-${unique()}`;
    const where = opts!.kind === 'sqlite' ? opts!.path : opts!.connectionString;
    const child: ChildProcess = spawn(process.execPath, ['--import', tsxLoader, join(here, 'fixtures', 'b5s2-held-unit-holder.ts'), opts!.kind, where, ready, name], { stdio: ['ignore', 'ignore', 'pipe'], env: spawnFixtureEnv() });
    let err = '';
    child.stderr!.on('data', (d) => { err += String(d); });
    cleanups.push(() => { child.kill('SIGKILL'); });
    expect(await until(() => existsSync(ready), 40_000), `the other process holds its unit (${err})`).toBe(true);
    await storeLiveness(storage.runs, { own: () => (storage as any).processLiveness?.() });
    const p = await pendingWork(journalOf(storage));
    expect(p.running.map((r) => r.runId), 'the other process\'s unit is listed').toContain(name);
    expect(p.blocking, 'and it blocks').toBe(true);
    child.kill('SIGKILL');
    expect(await until(async () => !(await pendingWork(journalOf(storage))).running.some((r) => r.runId === name), 30_000), 'a killed holder\'s unit goes').toBe(true);
  });
});
