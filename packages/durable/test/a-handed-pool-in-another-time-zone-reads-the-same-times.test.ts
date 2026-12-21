// A pool the developer hands to PostgresStorage is the pool the store uses, and the store sets no session time zone:
// a time is written by the store's own clock and read back through `exactTimeRead` (`to_char(… AT TIME ZONE 'UTC')`).
// So a handed pool whose sessions run in +05:30 (or -03:30) must read exactly what a store with its own pool reads, and
// must still report the zone the developer set.
//
// The same workload runs on two stores of one server, each on a fresh database: A = PostgresStorage({ connectionString }),
// B = PostgresStorage({ pool }) with the pool's every session started in the zone. Through the public API only:
//   a run started, suspended, answered, completed (statuses, and its times as instants);
//   a thread's messages paged by cursor (order, cursors, times);
//   a scheduler trigger due and one not due (the fire is decided once; the planned time is the one asked for);
//   retention (`sweepRuns`, `sweepThreads`) at a named `now` on either side of its horizon, and an erasure's receipt.
// An instant is checked against the wall clock of the test (a misread zone is hours off, the window is minutes), and the
// two stores' answers are compared whole.
//
// One module copy of durable: everything here comes from the package entry (dist), the copy @gnldev/scheduler loads.
import { describe, it, expect, afterAll } from 'vitest';
import { stepCountIs, tool } from 'ai';
import { z } from 'zod';
import { createRequire } from 'node:module';
import {
  runDurable, mintCallId, readRunOutcome, sweepRuns, sweepThreads, eraseSubject, findErasures,
  type Guard,
} from '@gnldev/durable';
import { PostgresStorage } from '@gnldev/durable/postgres';
import { scheduleWorkflow, pollScheduler, listTriggers, type WorkflowRunner } from '../../scheduler/src/index.js';
import { createMockModel, countToolResults, toolCallResult, finalTextResult } from './mock.js';
import { freshPostgresDatabase } from './real-backends.js';

const { Pool } = createRequire(import.meta.url)('pg') as { Pool: new (o: Record<string, unknown>) => any };
const PG_URL = process.env.GNL_PG_URL;
const HOUR = 60 * 60 * 1000;
/** How far a read instant may be from the test's wall clock. A misread zone is 3.5 hours or more. */
const WINDOW_MS = 10 * 60 * 1000;

const model = () => createMockModel(async ({ prompt }: any) => (countToolResults(prompt) === 0 ? toolCallResult('chargeCard', 'call-c', { amount: 5000 }) : finalTextResult('Done.')));
const tools = (counter: { n: number }) => ({
  chargeCard: tool({ description: 'charge', inputSchema: z.object({ amount: z.number() }), execute: async ({ amount }) => { counter.n++; return { charged: amount }; } }),
});
const needApproval: Guard = ({ toolName }) => (toolName === 'chargeCard' ? { action: 'require-approval', reason: 'large amount' } : { action: 'allow' });

type Obs = Record<string, unknown>;
interface Instants { names: string[]; values: number[] }

/** The same workload on one store: what it answered (comparable across stores) and the instants it read (checked against the wall clock). */
async function workload(storage: any, t0: number): Promise<{ facts: Obs; instants: Instants }> {
  const instants: Instants = { names: [], values: [] };
  const note = (name: string, v: unknown) => { expect(typeof v, `${name} is an instant`).toBe('number'); instants.names.push(name); instants.values.push(v as number); };
  const facts: Obs = {};
  const j = storage.runs;
  const counter = { n: 0 };

  // ── a run: started, suspended, answered, completed ──
  const args = (runId: string, approvals?: Record<string, boolean>) => ({ runId, journal: j, model: model(), tools: tools(counter), guard: needApproval, prompt: 'charge 5000', stopWhen: stepCountIs(6), ...(approvals ? { approvals } : {}) }) as any;
  const r1 = await runDurable(args('o1'));
  facts.suspendedInterrupts = r1.interrupts.length;
  const statusOf = async (runId: string) => ((await j.listRuns({ limit: 100 })).items as any[]).find((r) => r.runId === runId)?.status;
  facts.statusSuspended = await statusOf('o1');
  facts.chargesBeforeAnswer = counter.n;
  const r2 = await runDurable(args('o1', { [mintCallId('call-c', 'o1', 0, 0)]: true }));
  facts.completedInterrupts = r2.interrupts.length;
  facts.statusCompleted = await statusOf('o1');
  facts.chargesAfterAnswer = counter.n;
  // a second run left suspended: retention must keep it
  await runDurable(args('o2'));
  facts.statusWaiting = await statusOf('o2');
  const listed = (await j.listRuns({ limit: 100 })).items as any[];
  facts.runOrder = listed.map((r) => r.runId);
  for (const r of listed) note(`run ${r.runId} createdAt`, r.createdAt);
  const outcome = await readRunOutcome(j, 'o1');
  facts.outcomeStatus = outcome?.status;
  note('o1 outcome at', outcome?.at);
  const changes = await j.listRunsChangedSince(undefined, { limit: 100 });
  for (const c of (changes.items ?? changes) as any[]) note(`run ${c.runId} updatedAt`, c.updatedAt);

  // ── a thread's messages, paged by cursor ──
  await storage.memory.upsertThread({ id: 'th', resourceId: 'bob' });
  const text = (n: number) => `m${n}`;
  await storage.memory.appendMessages('th', Array.from({ length: 7 }, (_, n) => ({ threadId: 'th', role: 'user', text: text(n + 1), ts: Date.now(), message: { role: 'user', content: text(n + 1) } })) as never);
  const pages: Array<{ seqs: number[]; cursor: string | undefined }> = [];
  let cursor: string | undefined;
  for (let i = 0; i < 10; i++) {
    const p = await storage.memory.getMessages('th', { limit: 3, ...(cursor !== undefined ? { cursor } : {}) });
    pages.push({ seqs: p.items.map((m: any) => m.seq), cursor: p.nextCursor });
    for (const m of p.items) note(`message ${m.seq} ts`, m.ts);
    cursor = p.nextCursor;
    if (cursor === undefined) break;
  }
  facts.pages = pages;
  facts.texts = (await storage.memory.getMessages('th', { limit: 100 })).items.map((m: any) => m.text);

  // ── a scheduler: one trigger due an hour ago, one due in an hour ──
  const fired: string[] = [];
  const runner: WorkflowRunner = { async runWorkflow(name, _i, opts) { fired.push(name); return { runId: opts?.runId ?? 'x', output: 'ok' } as any; } };
  await scheduleWorkflow(j, { id: 'due', name: 'wf-due', at: t0 - HOUR }, t0 - 2 * HOUR);
  await scheduleWorkflow(j, { id: 'later', name: 'wf-later', at: t0 + HOUR }, t0);
  const p1 = await pollScheduler(j, runner, Date.now());
  const p2 = await pollScheduler(j, runner, Date.now());
  facts.fired = [p1.fired, p2.fired];
  facts.firedNames = fired;
  const trig = (await listTriggers(j)).map((t) => ({ id: t.id, status: t.status, fireCount: t.fireCount, nextRunAt: t.nextRunAt }));
  facts.triggers = trig.map((t) => ({ id: t.id, status: t.status, fireCount: t.fireCount }));
  facts.plannedTimes = trig.map((t) => [t.id, t.nextRunAt]);

  // ── retention at a named `now`, either side of the horizon ──
  const probe = Date.now();
  const before = { runs: await sweepRuns(j, { olderThanMs: HOUR, now: probe + HOUR - 5 * 60_000 }), threads: await sweepThreads(j, { olderThanMs: HOUR, now: probe + HOUR - 5 * 60_000 }) };
  facts.sweptBeforeHorizon = [before.runs.purged, before.threads.purged];
  const storeClock = await sweepThreads(j, { olderThanMs: HOUR });
  facts.sweptOnStoreClock = storeClock.purged;
  expect(await storage.memory.getThread('th'), 'the thread is there before the horizon').toBeDefined();
  const after = { runs: await sweepRuns(j, { olderThanMs: HOUR, now: probe + HOUR + 5 * 60_000 }), threads: await sweepThreads(j, { olderThanMs: HOUR, now: probe + HOUR + 5 * 60_000 }) };
  facts.sweptAfterHorizon = [after.runs.purged, after.runs.keptSuspended, after.threads.purged];
  facts.threadAfterSweep = await storage.memory.getThread('th');

  // ── an erasure and its receipt ──
  await storage.memory.upsertThread({ id: 'ayse-th', resourceId: 'ayse' });
  await storage.memory.appendMessages('ayse-th', [{ threadId: 'ayse-th', role: 'user', text: 'hello', ts: Date.now(), message: { role: 'user', content: 'hello' } }] as never);
  expect((await storage.memory.getMessages('ayse-th', { limit: 10 })).items.length, 'her rows existed').toBe(1);
  const report = await eraseSubject(storage, 'ayse');
  facts.erased = { memoryThreads: report.memoryThreads, unreached: report.unreachedThreads };
  facts.herThread = await storage.memory.getThread('ayse-th');
  facts.herMessages = (await storage.memory.getMessages('ayse-th', { limit: 10 })).items.length;
  const receipts = await findErasures(storage, 'ayse');
  facts.receipts = receipts.length;
  for (const r of receipts) note('erasure requestedAt', r.requestedAt);
  return { facts, instants };
}

describe.skipIf(!PG_URL).each([
  { zone: 'Asia/Kolkata', offset: /^\+05:30$/ },
  { zone: 'America/St_Johns', offset: /^-0[23]:30$/ },
])('a handed Postgres pool in $zone (real Postgres)', ({ zone, offset }) => {
  const closers: Array<() => Promise<unknown>> = [];
  afterAll(async () => { for (const c of closers.reverse()) await c().catch(() => {}); });

  it('reads the same runs, pages, fires, sweeps and receipts as a store with its own pool, and the pool keeps the zone', async () => {
    const t0 = Date.now();
    const a = new PostgresStorage({ connectionString: await freshPostgresDatabase(PG_URL!) });
    // Every session of this pool starts in the zone (a start-up parameter: set before the first statement, on every connect).
    const pool = new Pool({ connectionString: await freshPostgresDatabase(PG_URL!), max: 4, options: `-c TimeZone=${zone}` });
    pool.on('error', () => undefined);
    const b = new PostgresStorage({ pool: pool as never });
    closers.push(() => a.close(), async () => { await b.close(); await pool.end().catch(() => undefined); });
    await a.init();
    await b.init();

    // The zone is really in force on the handed pool (a vacuous test would pass on UTC).
    const clients = await Promise.all(Array.from({ length: 3 }, () => pool.connect()));
    const zonesBefore = await Promise.all(clients.map(async (c: any) => ({ zone: (await c.query('SHOW TimeZone')).rows[0].TimeZone, offset: (await c.query(`SELECT to_char(now(), 'TZH:TZM') AS o`)).rows[0].o })));
    clients.forEach((c: any) => c.release());
    for (const z of zonesBefore) { expect(z.zone).toBe(zone); expect(z.offset).toMatch(offset); }

    const wa = await workload(a, t0);
    const wb = await workload(b, t0);
    const t1 = Date.now();

    // The two stores answered the same.
    expect(wb.facts).toEqual(wa.facts);
    expect(wb.instants.names).toEqual(wa.instants.names);
    // Sanity of the workload itself (the same on both, so a shared failure cannot hide as agreement).
    expect(wa.facts).toMatchObject({
      suspendedInterrupts: 1, statusSuspended: 'suspended', chargesBeforeAnswer: 0, completedInterrupts: 0, statusCompleted: 'completed', chargesAfterAnswer: 1,
      statusWaiting: 'suspended', outcomeStatus: 'completed', fired: [1, 0], firedNames: ['wf-due'], receipts: 1,
      sweptBeforeHorizon: [[], []], herMessages: 0,
    });
    expect((wa.facts.pages as Array<{ seqs: number[] }>).flatMap((p) => p.seqs)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect((wa.facts.sweptAfterHorizon as string[][])[0]).toContain('o1');
    expect((wa.facts.sweptAfterHorizon as string[][])[0]).not.toContain('o2');
    expect((wa.facts.sweptAfterHorizon as unknown[])[1]).toBe(1);
    expect(wa.facts.herThread).toBeUndefined();
    expect(wa.facts.threadAfterSweep).toBeUndefined();

    // The planned times are the ones asked for, to the millisecond, on both.
    expect(wb.facts.plannedTimes).toEqual([['due', expect.any(Number)], ['later', t0 + HOUR]]);
    // Every instant read is within minutes of the wall clock of the test, on both stores.
    for (const [who, w] of [['A', wa], ['B', wb]] as const) {
      w.instants.values.forEach((v, i) => {
        expect(v, `${who}: ${w.instants.names[i]} (${new Date(v).toISOString()}) is within the window of ${new Date(t0).toISOString()}..${new Date(t1).toISOString()}`).toBeGreaterThan(t0 - WINDOW_MS);
        expect(v, `${who}: ${w.instants.names[i]}`).toBeLessThan(t1 + WINDOW_MS);
      });
    }

    // The store changed nothing about the sessions it used: every one of the pool's sessions still reports the developer's zone.
    const after = await Promise.all(Array.from({ length: 3 }, () => pool.connect()));
    const zonesAfter = await Promise.all(after.map(async (c: any) => (await c.query('SHOW TimeZone')).rows[0].TimeZone));
    after.forEach((c: any) => c.release());
    expect(zonesAfter).toEqual([zone, zone, zone]);
  }, 120_000);
});
