// AN ANSWER IS NEVER DROPPED (detached.ts `start`, `answerAfter`): a request carrying an answer (`resumeIntent`) that
// meets an execution of its run in THIS process, which was not started with it, used to be attached to that execution
// and lost. Now `start` still returns at once, and the answer is queued on the execution and applied by a follow-up
// execution after the current one is done; the sweep does not take a run a start is admitting.
//
// The interleaving is forced, not timed: a run is parked on TWO questions at once (pay's outcome question, ship's
// approval question). Pay's outcome is answered on the store ("it ran"); the process's sweep is run by hand and takes the
// run — its execution is held at a gate this test controls (`vi.waitFor` on the process's local execution, never a
// sleep) — and the approval's `start` is called while that execution is held. Then the gate opens.
//
// Stores: in-memory, SQLite, Postgres when GNL_PG_URL is set, in a database of its own (the shared database lets the sweep
// take other tests' dead runs first; the other servers run the store layer's own tests).
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import { z } from 'zod';
import { DetachedRuns, streamDurable, inMemoryLiveness, pendingWork, declareInDoubtDone, readRunOutcome, STAFF } from '../src/index.js';
import { InMemoryStorage } from '../src/index.js';
import { SqliteStorage } from '../src/sqlite-storage.js';
import { PostgresStorage } from '../src/postgres-storage.js';
import { unique } from './audit-r2/stores.js';
import { execRowOf } from './fixtures/exec-store.js';

beforeAll(() => { vi.spyOn(console, 'warn').mockImplementation(() => {}); });
const ends: Array<() => Promise<unknown>> = [];
afterAll(async () => { for (const e of ends.reverse()) await e(); });
const PG_URL = process.env.GNL_PG_URL;
const STORES: Array<[string, () => Promise<any>]> = [['in-memory', async () => new InMemoryStorage()], ['sqlite', async () => new SqliteStorage(':memory:')]];
if (PG_URL) {
  STORES.push(['postgres (real)', async () => {
    // A database of its own: the sweep takes every dead run it finds, so in the shared database it would take other tests' runs first.
    const pg = (await import('pg')).default;
    const admin = new pg.Client({ connectionString: PG_URL }); await admin.connect();
    const db = `answerq_${unique()}`;
    await admin.query(`CREATE DATABASE ${db}`);
    const url = new URL(PG_URL); url.pathname = `/${db}`;
    const s = new PostgresStorage({ connectionString: url.toString() });
    ends.push(async () => { await s.close(); await admin.query(`DROP DATABASE IF EXISTS ${db}`); await admin.end(); });
    await (s as any).init?.();
    return s;
  }]);
}

const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 1, text: 1, reasoning: undefined } };
/** Step one calls pay and every ship; after their results it answers. */
const modelOf = (ships: string[]): any => ({
  specificationVersion: 'v3', provider: 's', modelId: 'm', supportedUrls: {},
  doGenerate: async () => { throw new Error('stream only'); },
  doStream: async ({ prompt }: any) => {
    const turns = prompt.filter((m: any) => m.role === 'tool').length;
    return { stream: new ReadableStream({ start(c) {
      c.enqueue({ type: 'stream-start', warnings: [] });
      if (turns === 0) {
        for (const n of ['pay', ...ships]) c.enqueue({ type: 'tool-call', toolCallId: `c-${n}`, toolName: n, input: '{"n":1}' });
        c.enqueue({ type: 'finish', finishReason: { unified: 'tool-calls', raw: 'tool-calls' }, usage });
      } else {
        c.enqueue({ type: 'text-start', id: 't' }); c.enqueue({ type: 'text-delta', id: 't', delta: 'done' }); c.enqueue({ type: 'text-end', id: 't' });
        c.enqueue({ type: 'finish', finishReason: { unified: 'stop', raw: 'stop' }, usage });
      }
      c.close();
    } }) };
  },
});

async function world(make: () => Promise<any>, ships: string[]) {
  const journal: any = (await make()).runs;
  const runId = `r-${unique()}`;
  const effects: string[] = [];
  const input = z.object({ n: z.number() });
  const tools: Record<string, any> = {
    // pay's first attempt throws after the request may have left: its outcome is unknown (the outcome question).
    pay: { description: 'pay', inputSchema: input, sideEffect: true, execute: async () => { effects.push('pay'); throw new Error('502 after the request left'); } },
  };
  for (const n of ships) tools[n] = { description: n, inputSchema: input, sideEffect: true, execute: async () => { effects.push(n); return { ok: true }; } };
  const model = modelOf(ships);
  const args = (extra: object, signal: AbortSignal) => ({ journal, runId, model, prompt: 'p', caller: STAFF, tools, guard: (c: any) => (c.toolName.startsWith('ship') ? { action: 'require-approval', reason: 'a human' } : { action: 'allow' }), ...extra, abortSignal: signal });
  // Executions of the run in this process: how many started, how many at once, in what order, with which approvals.
  const log = { started: [] as string[][], live: 0, maxLive: 0 };
  const track = async (launch: Promise<any>, approved: string[]) => {
    log.started.push(approved); log.live++; log.maxLive = Math.max(log.maxLive, log.live);
    const res = await launch;
    // The execution is over when the stream's own end is settled (its consumer is the executor's).
    void Promise.resolve((res as any).finishReason).then(() => undefined, () => undefined).finally(() => { log.live--; });
    return res;
  };
  let gate!: () => void; const held = new Promise<void>((r) => { gate = r; });
  const runs = new DetachedRuns({
    journal, liveness: inMemoryLiveness('one'), sweepMs: 0, coalesceMs: 5,
    // What the sweep continues the run with: the execution is HELD until the test opens the gate.
    resume: () => async (signal: AbortSignal) => { await held; return track(streamDurable(args({}, signal) as any), []); },
  });
  const approve = (ids: string[]) => (signal: AbortSignal) => track(streamDurable(args({ approvals: Object.fromEntries(ids.map((i) => [i, true])) }, signal) as any), ids);
  await runs.start({ runId, launch: (signal) => track(streamDurable(args({}, signal) as any), []) });
  await vi.waitFor(async () => { if ((await execRowOf(journal, runId))?.execStatus !== 'parked') throw new Error('not parked'); }, { timeout: 10_000 });
  log.started.length = 0; log.maxLive = 0; // the first execution is the setup
  const w = await pendingWork(journal);
  const idOf = (name: string) => w.awaitingApproval.find((a) => a.runId === runId && a.toolName === name)!.toolCallId;
  return { journal, runs, runId, effects, log, gate, approve, idOf, work: w };
}

/** Pay's outcome is answered ("it ran"), the sweep taken by hand and its execution seen to begin (held at the gate). */
async function sweepTakesIt(w: Awaited<ReturnType<typeof world>>) {
  const call = w.work.inDoubt.find((c) => c.runId === w.runId)!;
  expect(await declareInDoubtDone(w.journal, call, { by: 'operator' }), 'the outcome question is answered').toBe(true);
  const swept = w.runs.sweep();
  await vi.waitFor(() => { if (!(w.runs as any).local.size) throw new Error('the sweep has not started its execution'); }, { timeout: 10_000, interval: 1 });
  return { swept }; // wrapped: returning the promise itself would wait for the held sweep
}

describe.each(STORES)('an answer meeting its run\'s execution in the same process — %s', (_n, make) => {
  it('the approval is queued behind the sweep\'s execution: start returns at once, ship runs once, pay never again, the run completes, never two executions at once, a follower does not stop at the pause', async () => {
    const w = await world(make, ['ship']);
    expect(w.work.awaitingApproval.filter((a) => a.runId === w.runId).map((a) => a.toolName), 'precondition: this run is parked on both questions (the store may hold other runs of earlier tests)').toEqual(['ship']);
    expect(w.effects, 'precondition: pay ran once and ship has not').toEqual(['pay']);
    const { swept } = await sweepTakesIt(w);
    // A reader that follows the run, up to its first pause, attached to the execution the sweep began.
    const seen: any[] = [];
    const follower = (async () => { for await (const ev of w.runs.follow({ runId: w.runId, untilPause: true })) seen.push(ev); })();
    const t0 = Date.now();
    const started = await w.runs.start({ runId: w.runId, launch: w.approve([w.idOf('ship')]), resumeIntent: true });
    // `start` returned while the sweep's execution is still held at the gate: it never waited for it.
    expect(started.state, 'attached to the execution that is running').toBe('attached');
    expect(w.log.started, 'nothing else started yet: the answer is queued behind the held execution').toEqual([]);
    expect(Date.now() - t0, 'it returned promptly').toBeLessThan(5_000);
    w.gate();
    await swept; await follower;
    await vi.waitFor(async () => { if ((await readRunOutcome(w.journal, w.runId))?.status !== 'completed') throw new Error('not completed'); }, { timeout: 15_000 });
    expect(w.effects, 'ship ran exactly once and pay never again').toEqual(['pay', 'ship']);
    expect(w.log.started, 'the sweep\'s execution, then the follow-up that carries the answer, in this order').toEqual([[], [w.log.started[1]![0]!]]);
    expect(w.log.maxLive, 'never two executions at once').toBe(1);
    expect(seen.at(-1), 'the follower did not stop at the intermediate pause').toMatchObject({ kind: 'status', data: { state: 'completed' } });
    await w.runs.close();
  });

  it('control: two answers queued for one run are applied in arrival order, each after the execution before it', async () => {
    const w = await world(make, ['ship1', 'ship2']);
    const { swept } = await sweepTakesIt(w);
    const first = w.idOf('ship1'); const second = w.idOf('ship2');
    await w.runs.start({ runId: w.runId, launch: w.approve([first]), resumeIntent: true });
    await w.runs.start({ runId: w.runId, launch: w.approve([second]), resumeIntent: true });
    expect(w.log.started).toEqual([]);
    w.gate();
    await swept;
    await vi.waitFor(async () => { if ((await readRunOutcome(w.journal, w.runId))?.status !== 'completed') throw new Error('not completed'); }, { timeout: 20_000 });
    expect(w.log.started, 'the sweep\'s execution, then the first answer, then the second').toEqual([[], [first], [second]]);
    expect(w.effects, 'each ship ran once, in the order of the answers; pay never again').toEqual(['pay', 'ship1', 'ship2']);
    expect(w.log.maxLive, 'never two executions at once').toBe(1);
    await w.runs.close();
  });

  it('control: an answer queued behind the execution that ENDS the run comes back finished, and nothing runs', async () => {
    const w = await world(make, []); // pay's outcome is the only question: answering it lets the run end
    const { swept } = await sweepTakesIt(w);
    const started = await w.runs.start({ runId: w.runId, launch: w.approve(['c-late']), resumeIntent: true });
    expect(started.state).toBe('attached');
    w.gate();
    await swept;
    await vi.waitFor(async () => { if ((await readRunOutcome(w.journal, w.runId))?.status !== 'completed') throw new Error('not completed'); }, { timeout: 15_000 });
    // The queued answer meets a finished run: it is told so, and starts nothing.
    await vi.waitFor(() => { if ((w.runs as any).answersAfter.size) throw new Error('still queued'); }, { timeout: 10_000 });
    expect(w.log.started, 'only the sweep\'s execution ever ran: the late answer started nothing').toEqual([[]]);
    expect(w.effects, 'no effect ran for it').toEqual(['pay']);
    expect(await w.runs.start({ runId: w.runId, launch: w.approve(['c-late']), resumeIntent: true }).then((r) => r.state), 'a later answer reads the same').toBe('finished');
    await w.runs.close();
  });
});
