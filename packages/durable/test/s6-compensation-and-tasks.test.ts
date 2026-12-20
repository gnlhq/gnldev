// S6 (compensation and tasks), proven through the PUBLIC engine (`runDurable`, `compensateRun`, `runCompensated`,
// `createGnl` with a background tool), on every store: in-memory and the SQLite legs always; Postgres, MySQL, MariaDB
// and MongoDB when GNL_PG_URL, GNL_MYSQL_URL, GNL_MARIADB_URL, GNL_MONGO_URL name a server (each leg creates and drops
// a database of its own: the store harness's `leg.fresh()`). Every assertion is on an observable outcome — body and
// hook counters, the statuses compensateRun returns, what the engine refuses — never on a journal key.
//   1. two unwinders compensating one run at once: each call's compensation body runs exactly once;
//   2. a second operator acting on a call while it is being compensated is told `busy`, and no second run happens;
//   3. a task condemned before its call exists, or while it is being launched, never leaves an effect that is not
//      undone exactly once; a task whose call was condemned never runs its body when started again;
//   4. starting a task under a condemned call is refused (CompensatedRunError), its body does not run;
//   5. a compensation that fails mid-way is retried by the next unwind and succeeds exactly once.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { tool, stepCountIs } from 'ai';
import { z } from 'zod';
import pg from 'pg';
import { LEGS, type Leg } from './store/harness.js';
import { InMemoryStorage, BasicMemory, createGnl, gnlTool, compensateRun, runCompensated, readRunOutcome, toJournal } from '../src/index.js';
import { CompensatedRunError } from '../src/compensation.js';
import { SqliteStorage } from '../src/sqlite-storage.js';
import { PostgresStorage } from '../src/postgres-storage.js';
import { MysqlStorage } from '../src/mysql-storage.js';
import { MongoStorage } from '../src/mongo-storage.js';
import { runDurable } from '../src/run.js';
import { mintCallId } from '../src/call-identity.js';
import type { Storage } from '../src/contract/storage.js';
import { createMockModel, countToolResults, toolCallResult, finalTextResult } from './mock.js';
import { model as backgroundModel, sleep, until, turn } from './audit-b/helpers.js';

type Opts = { kind: 'sqlite'; path: string } | { kind: 'postgres' | 'mysql' | 'mariadb' | 'mongodb'; connectionString: string };

const toClose: Storage[] = [];
const pools: Array<{ end(): Promise<void> }> = [];
afterEach(async () => {
  vi.restoreAllMocks();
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

interface Cell { name: string; skip: string | false; make(): Promise<Storage> }
const CELLS: Cell[] = [
  { name: 'in-memory', skip: false, make: async () => { const s = new InMemoryStorage(); toClose.push(s); return s; } },
  ...LEGS.map((leg: Leg): Cell => ({ name: leg.name, skip: leg.skip, make: async () => openOn((await leg.fresh()).options as unknown as Opts) })),
];

const T = 120_000;
const WAIT = 20_000;

/** A compensable tool: `charge` records the order id in its body; its `compensate` is the hook counted per order. */
function saga(hook: (orderId: string) => Promise<void>) {
  const bodies: string[] = [];
  const charge = tool({
    description: 'charge', inputSchema: z.object({ orderId: z.string() }),
    execute: async ({ orderId }: { orderId: string }) => { bodies.push(orderId); return { ok: true }; },
  });
  (charge as any).compensate = async (args: { orderId: string }) => { await hook(args.orderId); return { undone: args.orderId }; };
  return { charge, bodies };
}
async function ranSaga(storage: Storage, runId: string, charge: unknown, n = 3): Promise<void> {
  const model = createMockModel(async ({ prompt }: any) => {
    const done = countToolResults(prompt);
    return done < n ? toolCallResult('charge', `call-${done + 1}`, { orderId: `O${done + 1}` }) : finalTextResult('Done.');
  });
  await runDurable({ runId, journal: storage.runs as any, model, tools: { charge } as any, prompt: 'x', stopWhen: stepCountIs(10) });
}
const count = (m: Map<string, number>, k: string) => m.get(k) ?? 0;
const bump = (m: Map<string, number>, k: string) => void m.set(k, count(m, k) + 1);
const statusesOf = (r: { entries: Array<{ status: string }> }) => r.entries.map((e) => e.status);

describe.each(CELLS)('S6 compensation — %s', (cell) => {
  const t = (name: string, fn: () => Promise<void>) => it.skipIf(!!cell.skip)(cell.skip ? `${name} [skipped: ${cell.skip}]` : name, fn, T);

  t('1. two unwinders compensating one run at once: each call\'s compensation body runs exactly once', async () => {
    const storage = await cell.make();
    const hooks = new Map<string, number>();
    const { charge } = saga(async (o) => { await sleep(25); bump(hooks, o); });
    await ranSaga(storage, 's6-two', charge);
    const tools = { charge } as any;
    const [a, b] = await Promise.all([
      compensateRun('s6-two', { journal: storage.runs as any, tools }),
      compensateRun('s6-two', { journal: storage.runs as any, tools }),
    ]);
    // Contention only ever says compensated / already / busy / not-attempted; never a failure it invented.
    for (const r of [a, b]) for (const s of statusesOf(r)) expect(['compensated', 'already-compensated', 'busy', 'not-attempted'], `status ${s}`).toContain(s);
    // A busy or stopped pass is finished by re-running: converge (bounded), then everything is accounted for.
    let last = await compensateRun('s6-two', { journal: storage.runs as any, tools });
    for (let i = 0; i < 5 && statusesOf(last).some((s) => s === 'busy' || s === 'not-attempted'); i++) { await sleep(50); last = await compensateRun('s6-two', { journal: storage.runs as any, tools }); }
    expect(statusesOf(last)).toEqual(['already-compensated', 'already-compensated', 'already-compensated']);
    expect(['O1', 'O2', 'O3'].map((o) => count(hooks, o)), 'each call compensated exactly once by the two unwinders together').toEqual([1, 1, 1]);
    expect(await runCompensated(storage.runs as any, 's6-two')).toBe(true);
  });

  t('2. a second operator acting on a call while it is being compensated is told busy: no second run', async () => {
    const storage = await cell.make();
    const hooks = new Map<string, number>();
    let entered = false;
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    const { charge } = saga(async (o) => { bump(hooks, o); entered = true; await held; });
    await ranSaga(storage, 's6-busy', charge, 1);
    const tools = { charge } as any;
    const first = compensateRun('s6-busy', { journal: storage.runs as any, tools });
    expect(await until(() => entered, WAIT), 'the first operator reached the hook').toBe(true);
    const second = await compensateRun('s6-busy', { journal: storage.runs as any, tools });
    expect(statusesOf(second), 'the second operator meets the live compensation').toEqual(['busy']);
    expect(count(hooks, 'O1'), 'no second run while the first is in its body').toBe(1);
    release();
    expect(statusesOf(await first)).toEqual(['compensated']);
    expect(statusesOf(await compensateRun('s6-busy', { journal: storage.runs as any, tools }))).toEqual(['already-compensated']);
    expect(count(hooks, 'O1')).toBe(1);
  });

  t('5. a compensation that fails mid-way is retried by the next unwind and succeeds exactly once', async () => {
    const storage = await cell.make();
    const hooks = new Map<string, number>();
    const successes = new Map<string, number>();
    let failOnce = true;
    const { charge } = saga(async (o) => {
      bump(hooks, o);
      if (o === 'O2' && failOnce) { failOnce = false; throw new Error('provider down'); }
      bump(successes, o);
    });
    await ranSaga(storage, 's6-retry', charge);
    const tools = { charge } as any;
    const first = await compensateRun('s6-retry', { journal: storage.runs as any, tools });
    // Unwind order is reverse: O3 done, O2 failed, O1 stopped before it was tried.
    expect(statusesOf(first)).toEqual(['compensated', 'failed', 'not-attempted']);
    const second = await compensateRun('s6-retry', { journal: storage.runs as any, tools });
    expect(statusesOf(second)).toEqual(['already-compensated', 'compensated', 'compensated']);
    const third = await compensateRun('s6-retry', { journal: storage.runs as any, tools });
    expect(statusesOf(third)).toEqual(['already-compensated', 'already-compensated', 'already-compensated']);
    expect(['O1', 'O2', 'O3'].map((o) => count(successes, o)), 'every body completed exactly once').toEqual([1, 1, 1]);
    expect(count(hooks, 'O2'), 'the failed one was tried twice: once failing, once succeeding').toBe(2);
  });
});

/** A gnl on `storage` whose agent `a` has a background `research` tool with a compensate hook. */
function background(storage: Storage, opts: { bodyMs?: number; hook: (output: unknown) => void; onBody?: () => void }) {
  const bodies: string[] = [];
  const research = gnlTool(tool({
    description: 'deep research', inputSchema: z.object({ topic: z.string() }),
    execute: async ({ topic }: { topic: string }) => { opts.onBody?.(); await sleep(opts.bodyMs ?? 20); bodies.push(topic); return `report on ${topic}`; },
  }), { sideEffect: true, background: true, compensate: async (_i: unknown, output: unknown) => { opts.hook(output); return 'undone'; } } as any);
  const hookTool = { background: true, sideEffect: true, compensate: async (_i: unknown, output: unknown) => { opts.hook(output); return 'undone'; } } as any;
  const gnl = createGnl({ storage, memoryFactory: (src: any) => new BasicMemory(src.runs ?? src), agents: { a: { model: backgroundModel([]), tools: { research } } }, detached: { sweepMs: 0 } } as any);
  return { gnl, bodies, tools: { research: hookTool } };
}
const cidOf = (runId: string) => mintCallId('call-1', runId, 0, 0);

describe.each(CELLS)('S6 tasks — %s', (cell) => {
  const t = (name: string, fn: () => Promise<void>) => it.skipIf(!!cell.skip)(cell.skip ? `${name} [skipped: ${cell.skip}]` : name, fn, T);
  const quiet = () => vi.spyOn(console, 'warn').mockImplementation(() => {});

  t('4. starting a task under a condemned call is refused and its body does not run', async () => {
    quiet();
    const storage = await cell.make();
    const hooks: unknown[] = [];
    const { gnl, bodies, tools } = background(storage, { hook: (o) => hooks.push(o) });
    await turn(gnl, { runId: 'p4', threadId: 'T-p4', prompt: 'research', resourceId: 'alice' });
    const taskId = `task:p4:${cidOf('p4')}`;
    expect(await until(async () => (await readRunOutcome(storage.runs as any, `cont:p4:${cidOf('p4')}`))?.status === 'completed', WAIT)).toBe(true);
    expect(bodies).toEqual(['tides']);
    // The unwind condemns the call's task together with the effect.
    expect(statusesOf(await compensateRun('p4', { journal: storage.runs as any, tools }))).toEqual(['compensated']);
    expect(await runCompensated(storage.runs as any, taskId)).toBe(true);
    // Starting the task again (a replayed start, a late sweep) is refused; the body is not run, nothing is undone twice.
    const again = await gnl.stream('a', { runId: taskId, prompt: 'research' }).then(async (r: any) => { await r.consumeStream(); return 'started'; }, (e: { name?: string }) => e?.name);
    expect(again).toBe('CompensatedRunError');
    await sleep(100);
    expect(bodies, 'the body did not run again').toEqual(['tides']);
    expect(statusesOf(await compensateRun('p4', { journal: storage.runs as any, tools }))).toEqual(['already-compensated']);
    expect(hooks).toEqual(['report on tides']);
  });

  t('3a. a parent condemned before its background call is launched: no task body ever runs', async () => {
    quiet();
    const storage = await cell.make();
    const hooks: unknown[] = [];
    const { bodies, tools } = background(storage, { hook: (o) => hooks.push(o) });
    const inner = backgroundModel([]);
    const orig = inner.doStream.bind(inner);
    // The operator condemns the run between its birth and its call: from inside the run's first model step.
    inner.doStream = async (o: any) => { await compensateRun('p3a', { journal: storage.runs as any, tools: tools as any }); return orig(o); };
    const gnl = createGnl({ storage, memoryFactory: (src: any) => new BasicMemory(src.runs ?? src), agents: { a: { model: inner, tools: { research: gnlTool(tool({ description: 'deep research', inputSchema: z.object({ topic: z.string() }), execute: async ({ topic }: { topic: string }) => { bodies.push(topic); return `report on ${topic}`; } }), { sideEffect: true, background: true } as any) } } }, detached: { sweepMs: 0 } } as any);
    const run = await gnl.stream('a', { runId: 'p3a', threadId: 'T-p3a', prompt: 'research', resourceId: 'alice' }).then(async (r: any) => { await r.consumeStream(); return 'ran'; }, (e: { name?: string }) => e?.name);
    await sleep(200);
    expect(bodies, 'a condemned run launched nothing').toEqual([]);
    expect(hooks).toEqual([]);
    expect(await readRunOutcome(storage.runs as any, `task:p3a:${cidOf('p3a')}`), 'no task was born').toBeUndefined();
    expect(await runCompensated(storage.runs as any, 'p3a')).toBe(true);
    void run;
  });

  t('3b. the unwind racing the task\'s launch (the parent\'s next step): the body ran and is undone exactly once, or never ran', async () => {
    quiet();
    for (const bodyMs of [0, 30, 80]) {
      const storage = await cell.make();
      const hooks: unknown[] = [];
      const runId = `p3b-${bodyMs}`;
      const bundle = background(storage, { bodyMs, hook: (o) => hooks.push(o) });
      const inner = backgroundModel([]);
      const orig = inner.doStream.bind(inner);
      let unwound: Promise<unknown> | undefined;
      let calls = 0;
      // The parent's SECOND model step happens right after the launcher answered: the unwind races the task's start.
      inner.doStream = async (o: any) => { if (++calls === 2) unwound = compensateRun(runId, { journal: storage.runs as any, tools: bundle.tools as any }).catch(() => undefined); return orig(o); };
      const gnl = createGnl({ storage, memoryFactory: (src: any) => new BasicMemory(src.runs ?? src), agents: { a: { model: inner, tools: { research: gnlTool(tool({ description: 'deep research', inputSchema: z.object({ topic: z.string() }), execute: async ({ topic }: { topic: string }) => { await sleep(bodyMs); bundle.bodies.push(topic); return `report on ${topic}`; } }), { sideEffect: true, background: true, compensate: async (_i: unknown, o: unknown) => { hooks.push(o); return 'undone'; } } as any) } } }, detached: { sweepMs: 0 } } as any);
      await turn(gnl, { runId, threadId: `T-${runId}`, prompt: 'research', resourceId: 'alice' }).catch(() => undefined);
      await unwound;
      await sleep(bodyMs + 300);
      // Settle: re-run the unwind until nothing is left in doubt or busy.
      let last = await compensateRun(runId, { journal: storage.runs as any, tools: bundle.tools as any });
      for (let i = 0; i < 6 && statusesOf(last).some((s) => s === 'busy' || s === 'uncertain'); i++) { await sleep(100); last = await compensateRun(runId, { journal: storage.runs as any, tools: bundle.tools as any }); }
      // The effect and its undoing agree: every body that ran was undone exactly once; a body that never ran undid nothing.
      expect(hooks.length, `bodyMs=${bodyMs}: undone exactly as often as it ran (${bundle.bodies.length} body runs)`).toBe(bundle.bodies.length);
      expect(bundle.bodies.length).toBeLessThanOrEqual(1);
      // And once condemned, the task never runs again.
      const before = bundle.bodies.length;
      await sleep(200);
      expect(bundle.bodies.length).toBe(before);
      await storage.close?.();
    }
  });
});

void CompensatedRunError;
void toJournal;
