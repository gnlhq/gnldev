// B5-S1 (a run's own small records: processor steps and reports, network route/step records), proven through the
// engine's public entries on every store: in-memory and the SQLite legs always; Postgres, MySQL, MariaDB and MongoDB
// when GNL_PG_URL, GNL_MYSQL_URL, GNL_MARIADB_URL, GNL_MONGO_URL name a server (each leg creates and drops a database
// of its own: the store harness's `leg.fresh()`). Two "processes" are two storage objects opened on the same database
// (in-memory: the one object). Every assertion is on an observable outcome — call counters, returned values, what a
// replay returns, what the public readers give — never on a journal key.
//   1. two processes run one processor step at once: the FIRST recorded value wins, both see it, a replay returns it
//      without calling the processor again; two processes recording one report: one report, the first findings;
//   2. the same race on a network's route record and on a step record: both sides end with the same route and step;
//   3. the score memo under two concurrent scorers: both may compute, the first recorded score wins for both;
//   4. a crash between the processor computing and its record landing: the next attempt recomputes and records once,
//      and no half record is ever visible.
import { afterEach, describe, expect, it, vi } from 'vitest';
import pg from 'pg';
import { LEGS, type Leg } from './store/harness.js';
import { InMemoryStorage, STAFF, runNetwork, durableProcessorStep, memoizeScoring, createProcessorCtx, recordProcessorReport, readProcessorReports } from '../src/index.js';
import { SqliteStorage } from '../src/sqlite-storage.js';
import { PostgresStorage } from '../src/postgres-storage.js';
import { MysqlStorage } from '../src/mysql-storage.js';
import { MongoStorage } from '../src/mongo-storage.js';
import { claimRunOwner } from '../src/run-identity.js';
import type { Storage } from '../src/contract/storage.js';
import { createMockModel, finalTextResult } from './mock.js';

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

/** Two processes on one database: two storage objects on the same options (in-memory: the one object twice). */
interface Cell { name: string; skip: string | false; pair(): Promise<[Storage, Storage]> }
const CELLS: Cell[] = [
  { name: 'in-memory', skip: false, pair: async () => { const s = new InMemoryStorage(); toClose.push(s); return [s, s]; } },
  ...LEGS.map((leg: Leg): Cell => ({
    name: leg.name, skip: leg.skip,
    pair: async () => {
      const o = (await leg.fresh()).options as unknown as Opts;
      // A ':memory:' SQLite database belongs to its one connection: its two "processes" share the one object.
      if (o.kind === 'sqlite' && o.path === ':memory:') { const s = await openOn(o); return [s, s]; }
      return [await openOn(o), await openOn(o)];
    },
  })),
];

const T = 120_000;
const gate = () => { let open!: () => void; const p = new Promise<void>((r) => { open = r; }); return { p, open }; };

describe.each(CELLS)('B5-S1 run records, first recorded wins — %s', (cell) => {
  const t = (name: string, fn: () => Promise<void>) => it.skipIf(!!cell.skip)(cell.skip ? `${name} [skipped: ${cell.skip}]` : name, fn, T);

  t('1a. two processes run one processor step together: the first recorded value wins for both, and a replay does not call the processor', async () => {
    const [sa, sb] = await cell.pair();
    let computed = 0;
    const inA = gate(); const releaseA = gate();
    const a = durableProcessorStep(sa.runs as any, 'b5-proc', 'verdict', async () => { computed++; inA.open(); await releaseA.p; return 'allow'; });
    await inA.p;
    const b = await durableProcessorStep(sb.runs as any, 'b5-proc', 'verdict', async () => { computed++; return 'block'; });
    releaseA.open();
    expect(b, 'the side that recorded first').toBe('block');
    expect(await a, 'the side that computed first but recorded second sees the recorded value').toBe('block');
    expect(computed, 'both sides computed (nothing held the second back)').toBe(2);
    const before = computed;
    expect(await durableProcessorStep(sa.runs as any, 'b5-proc', 'verdict', async () => { computed++; return 'allow'; })).toBe('block');
    expect(await durableProcessorStep(sb.runs as any, 'b5-proc', 'verdict', async () => { computed++; return 'allow'; })).toBe('block');
    expect(computed, 'a replay never calls the processor').toBe(before);
  });

  t('1b. two processes record one processor report together: one report is kept, the first landed findings', async () => {
    const [sa, sb] = await cell.pair();
    const ca = createProcessorCtx(sa.runs as any, 'b5-report');
    const cb = createProcessorCtx(sb.runs as any, 'b5-report');
    await recordProcessorReport(ca, 'pii', 'input', { found: 'from-A' });
    await Promise.all([
      recordProcessorReport(cb, 'pii', 'input', { found: 'from-B' }),
      recordProcessorReport(ca, 'pii', 'input', { found: 'from-A2' }),
    ]);
    for (const s of [sa, sb]) {
      const reports = await readProcessorReports(s.runs as any, 'b5-report');
      expect(reports, 'one report per (processor, phase)').toHaveLength(1);
      expect(reports[0]!.findings, 'the first landed findings are kept').toEqual({ found: 'from-A' });
    }
    // The same race on a fresh report: both sides read the same single record.
    await Promise.all([
      recordProcessorReport(ca, 'moderation', 'output', { found: 'm-A' }),
      recordProcessorReport(cb, 'moderation', 'output', { found: 'm-B' }),
    ]);
    const [ra, rb] = [await readProcessorReports(sa.runs as any, 'b5-report'), await readProcessorReports(sb.runs as any, 'b5-report')];
    expect(ra.filter((r) => r.name === 'moderation')).toHaveLength(1);
    expect(ra.map((r) => [r.name, r.phase, r.findings])).toEqual(rb.map((r) => [r.name, r.phase, r.findings]));
  });

  t('2a. two processes race a network route: both end with the same route; the other side\'s agent never runs', async () => {
    const [sa, sb] = await cell.pair();
    const ran = { x: 0, y: 0 };
    const agents = {
      x: { description: 'x', run: async () => { ran.x++; return { text: 'from-x' }; } },
      y: { description: 'y', run: async () => { ran.y++; return { text: 'from-y' }; } },
    };
    const inA = gate(); const releaseA = gate();
    const routerFor = (agent: 'x' | 'y', hold?: boolean) => createMockModel(async ({ prompt }: any) => {
      if (JSON.stringify(prompt).includes('(no steps yet)')) {
        if (hold) { inA.open(); await releaseA.p; }
        return finalTextResult(JSON.stringify({ action: 'route', agent, task: `task-${agent}` }));
      }
      return finalTextResult(JSON.stringify({ action: 'final', answer: 'done' }));
    });
    const opts = (s: Storage, router: unknown) => ({ runId: 'b5-route', journal: s.runs as any, routerModel: router, agents, task: 't', caller: STAFF }) as any;
    const a = runNetwork(opts(sa, routerFor('x', true)));
    await inA.p;
    const rb: any = await runNetwork(opts(sb, routerFor('y')));
    releaseA.open();
    const ra: any = await a;
    expect(rb.steps.map((s: any) => s.agent)).toEqual(['y']);
    expect(ra.steps.map((s: any) => [s.agent, s.task, s.text]), 'the side that lost the route follows the recorded one').toEqual(rb.steps.map((s: any) => [s.agent, s.task, s.text]));
    expect(ra.text).toBe(rb.text);
    expect(ran.x, 'the losing route\'s agent never ran').toBe(0);
    expect(ran.y).toBe(1);
    // A replay from either process: same answer, no router, no agent run.
    const dead = createMockModel(async () => { throw new Error('router must not be asked on a replay'); });
    for (const s of [sa, sb]) {
      const again: any = await runNetwork(opts(s, dead));
      expect(again.text).toBe(rb.text);
      expect(again.steps.map((x: any) => x.text)).toEqual(['from-y']);
    }
    expect(ran).toEqual({ x: 0, y: 1 });
  });

  t('2b. two processes race a network step record: both end with the step recorded first', async () => {
    const [sa, sb] = await cell.pair();
    const inA = gate(); const releaseA = gate();
    let runs = 0;
    const agentFor = (text: string, hold?: boolean) => ({ x: { description: 'x', run: async () => { runs++; if (hold) { inA.open(); await releaseA.p; } return { text }; } } });
    const router = createMockModel(async ({ prompt }: any) => JSON.stringify(prompt).includes('(no steps yet)')
      ? finalTextResult(JSON.stringify({ action: 'route', agent: 'x', task: 'go' }))
      : finalTextResult(JSON.stringify({ action: 'final', answer: 'done' })));
    const opts = (s: Storage, agents: any) => ({ runId: 'b5-step', journal: s.runs as any, routerModel: router, agents, task: 't', caller: STAFF }) as any;
    const a = runNetwork(opts(sa, agentFor('text-A', true)));
    await inA.p;
    const rb: any = await runNetwork(opts(sb, agentFor('text-B')));
    releaseA.open();
    const ra: any = await a;
    expect(rb.steps.map((s: any) => s.text)).toEqual(['text-B']);
    expect(ra.steps.map((s: any) => s.text), 'the side that finished second takes the recorded step').toEqual(['text-B']);
    const before = runs;
    const again: any = await runNetwork(opts(sa, agentFor('text-C')));
    expect(again.steps.map((s: any) => s.text), 'a replay reads the one record').toEqual(['text-B']);
    expect(runs, 'a replay does not run the agent').toBe(before);
  });

  t('4. the process dies after the processor computed, before the record lands: the next attempt recomputes and records once, no half record', async () => {
    const [sa] = await cell.pair();
    const journal = sa.runs as any;
    let computed = 0;
    let dieOnce = true;
    // The processor computes its value and then the process dies (the throw stands for it) before the record lands.
    const step = (v: string) => durableProcessorStep(journal, 'b5-crash', 'judge', async () => {
      computed++;
      if (dieOnce) { dieOnce = false; throw new Error('process died after compute'); }
      return v;
    });

    await expect(step('first')).rejects.toThrow(/process died after compute/);
    expect(computed).toBe(1);
    // No half record: nothing was recorded, so the next attempt computes (and its value is the one recorded).
    expect(await step('second')).toBe('second');
    expect(computed, 'the next attempt recomputed').toBe(2);
    expect(await step('third'), 'replay returns the record the second attempt landed').toBe('second');
    expect(await durableProcessorStep(journal, 'b5-crash', 'judge', async () => { computed++; return 'fourth'; })).toBe('second');
    expect(computed, 'recorded once: no further compute').toBe(2);
  });

  t('3. two concurrent scorers on one (run, scorer): both may compute, the first recorded value wins for both, a replay does not call the scorer', async () => {
    const [sa, sb] = await cell.pair();
    // A scorer scores a run that exists: the run is born before its score is memoized.
    await claimRunOwner(sa.runs as any, 'b5-score', STAFF);
    const basis = { sample: { output: 'o', input: 'i' }, scorer: 'fp' };
    let computed = 0;
    const inA = gate(); const releaseA = gate();
    const a = memoizeScoring(sa.runs as any, 'b5-score', 'eval:judge', basis, async () => { computed++; inA.open(); await releaseA.p; return 0.2; });
    await inA.p;
    const b = await memoizeScoring(sb.runs as any, 'b5-score', 'eval:judge', basis, async () => { computed++; return 0.9; });
    releaseA.open();
    expect(b, 'the side that recorded first').toBe(0.9);
    expect(await a, 'the later writer returns the recorded score, not its own').toBe(0.9);
    const before = computed;
    for (const s of [sa, sb]) expect(await memoizeScoring(s.runs as any, 'b5-score', 'eval:judge', basis, async () => { computed++; return 0.5; })).toBe(0.9);
    expect(computed, 'a replay never calls the scorer').toBe(before);
  });
});
