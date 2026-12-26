// AN ANSWER IS NEVER DROPPED when the takeover row is momentarily locked (detached.ts `startOnce`).
// On Postgres/MySQL `FOR UPDATE SKIP LOCKED` answers `skipped` when another transaction holds the run row. The loop used to
// retry at once, give up after its rounds and return `attached from: 0`: a request carrying an answer then read the earlier
// `waiting-approval` ending and got the SAME question back — the yes never written, the body never run.
// The promise: an answer is applied, or refused with RunBusyError to be retried; never silently dropped and asked again.
// The store's skip is simulated on SQLite by wrapping `store.steps.takeOver` for a takeover from a parked run.
import { describe, it, expect, vi, beforeAll, afterEach } from 'vitest';
import { z } from 'zod';
import { DetachedRuns, streamDurable, inMemoryLiveness, pendingWork, readRunOutcome, RunBusyError, STAFF } from '../src/index.js';
import { SqliteStorage } from '../src/sqlite-storage.js';
import { scopeOf } from '../src/store-scope.js';
import { execRowOf, seedExec } from './fixtures/exec-store.js';
import { birthIfMissing } from '../src/run-identity.js';

beforeAll(() => { vi.spyOn(console, 'warn').mockImplementation(() => {}); });
let cleanup: Array<() => Promise<unknown> | unknown> = [];
afterEach(async () => { vi.restoreAllMocks(); vi.spyOn(console, 'warn').mockImplementation(() => {}); for (const c of cleanup.reverse()) await c(); cleanup = []; });

const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 1, text: 1, reasoning: undefined } };
const model: any = {
  specificationVersion: 'v3', provider: 's', modelId: 'm', supportedUrls: {},
  doGenerate: async () => { throw new Error('stream only'); },
  doStream: async ({ prompt }: any) => {
    const turns = prompt.filter((m: any) => m.role === 'tool').length;
    return { stream: new ReadableStream({ start(c) {
      c.enqueue({ type: 'stream-start', warnings: [] });
      if (turns === 0) {
        c.enqueue({ type: 'tool-call', toolCallId: 'c-ship', toolName: 'ship', input: '{"n":1}' });
        c.enqueue({ type: 'finish', finishReason: { unified: 'tool-calls', raw: 'tool-calls' }, usage });
      } else {
        c.enqueue({ type: 'text-start', id: 't' }); c.enqueue({ type: 'text-delta', id: 't', delta: 'done' }); c.enqueue({ type: 'text-end', id: 't' });
        c.enqueue({ type: 'finish', finishReason: { unified: 'stop', raw: 'stop' }, usage });
      }
      c.close();
    } }) };
  },
};

/** A run parked on the approval question of a side-effecting tool `ship`; `body` counts how often ship's body ran. */
async function world() {
  const storage = new SqliteStorage(':memory:');
  const journal: any = storage.runs;
  const runId = 'r-locked-row';
  const body = { n: 0 };
  const tools: Record<string, any> = {
    ship: { description: 'ship', inputSchema: z.object({ n: z.number() }), sideEffect: true, execute: async () => { body.n++; return { ok: true }; } },
  };
  const args = (extra: object, signal: AbortSignal) => ({ journal, runId, model, prompt: 'p', caller: STAFF, tools, guard: () => ({ action: 'require-approval', reason: 'a human' }), ...extra, abortSignal: signal });
  const runs = new DetachedRuns({
    journal, liveness: inMemoryLiveness('one'), sweepMs: 0, coalesceMs: 5,
    resume: () => (signal: AbortSignal) => streamDurable(args({}, signal) as any),
  });
  cleanup.push(async () => { await runs.close(); await storage.close(); });
  await runs.start({ runId, launch: (signal) => streamDurable(args({}, signal) as any) });
  await vi.waitFor(async () => { if ((await execRowOf(journal, runId))?.execStatus !== 'parked') throw new Error('not parked'); }, { timeout: 10_000 });
  const w = await pendingWork(journal);
  const toolCallId = w.awaitingApproval.find((a) => a.runId === runId && a.toolName === 'ship')!.toolCallId;
  const yes = () => runs.start({ runId, launch: (signal) => streamDurable(args({ approvals: { [toolCallId]: true } }, signal) as any), resumeIntent: true });
  const store = (await scopeOf(journal, 'locked-row-test')).store;
  /** Wraps takeOver: a takeover from a parked run is `skipped` while `skip()` says so; every other one goes through. */
  const lock = (skip: () => boolean) => {
    const real = store.steps.takeOver.bind(store.steps);
    const calls = { skipped: 0 };
    const spy = vi.spyOn(store.steps, 'takeOver').mockImplementation(async (q: any) => {
      if ((q.from as any)?.parked && skip()) { calls.skipped++; return { outcome: 'skipped' } as any; }
      return real(q);
    });
    return { calls, unlock: () => spy.mockRestore() };
  };
  return { runs, journal, runId, body, yes, lock };
}

describe('an answer meeting a locked run row', () => {
  it('transient lock: the takeover is skipped ~20 times, then granted — the yes is applied, the body runs once, the question is not asked again', async () => {
    const w = await world();
    expect(w.body.n, 'precondition: ship has not run').toBe(0);
    let n = 0;
    const l = w.lock(() => n++ < 20);
    const started = await w.yes();
    expect(l.calls.skipped, 'the lock was met').toBeGreaterThan(0);
    expect(started.state, 'the answer was taken over, not attached to the earlier waiting-approval ending').not.toBe('attached');
    await vi.waitFor(async () => { if ((await readRunOutcome(w.journal, w.runId))?.status !== 'completed') throw new Error('not completed'); }, { timeout: 15_000 });
    expect(w.body.n, 'the body ran exactly once').toBe(1);
  }, 30_000);

  it('a lock that does not go away: the call is refused with RunBusyError, nothing is answered, and the yes sent again afterwards applies (body once)', async () => {
    const w = await world();
    const l = w.lock(() => true);
    await expect(w.yes(), 'refused as busy, to be retried — not attached to the old question').rejects.toBeInstanceOf(RunBusyError);
    expect(w.body.n, 'the body did not run').toBe(0);
    expect((await execRowOf(w.journal, w.runId))?.execStatus, 'the run is still parked on its question: nothing was answered').toBe('parked');
    l.unlock();
    const started = await w.yes();
    expect(started.state).not.toBe('attached');
    await vi.waitFor(async () => { if ((await readRunOutcome(w.journal, w.runId))?.status !== 'completed') throw new Error('not completed'); }, { timeout: 15_000 });
    expect(w.body.n, 'the retried yes ran the body once').toBe(1);
  }, 30_000);
});

// A start with no `admit` of a run NOBODY HAS BORN is recorded by the launch's own birth (start-seat.ts); of a row ANOTHER
// caller bore while the start was on its way, by the launch's ADMISSION, in its own transaction (a37e10ba, 452534fc). A lock on
// the row afterwards cannot touch either. What stays is a launch that neither bears nor admits the run (a caller's own loop of
// primitives): its start records itself on the row after the launch, waits while it is locked, and past the bound is refused as
// busy. (Rewritten from the situation before a37e10ba, where the launch's own row was recorded after the launch and a lock there
// left the run `running` with nobody executing, and again from the one before 452534fc, where an entry on another caller's row
// waited for a record and met RunBusyError; neither exists now. The skip is made on `takeOver`; the row is born by another
// caller from the start's own lease hold, outside its seat.)
describe('a new run whose row another caller bore while its start was on its way, every later record answering `skipped`', () => {
  const fresh = async (skip: () => boolean, launchOf?: (journal: any, runId: string) => (signal: AbortSignal) => Promise<any>, afterBirth?: (journal: any, runId: string) => Promise<void>) => {
    const storage = new SqliteStorage(':memory:');
    const journal: any = storage.runs;
    const runId = 'r-locked-birth';
    let calls = 0;
    const answers: any = { ...model, doStream: async () => { calls++; return model.doStream({ prompt: [{ role: 'tool' }] }); } };
    const normal = (signal: AbortSignal) => streamDurable({ journal, runId, model: answers, prompt: 'p', caller: STAFF, abortSignal: signal } as any);
    const launch = launchOf ? launchOf(journal, runId) : normal;
    const runs = new DetachedRuns({ journal, liveness: inMemoryLiveness('one'), sweepMs: 0, coalesceMs: 5, resume: () => normal });
    cleanup.push(async () => { await runs.close(); await storage.close(); });
    const store = (await scopeOf(journal, 'locked-row-test')).store;
    const realHold = store.admission.takeHold.bind(store.admission);
    // Another caller bears the row between the start's first look and its launch (outside the start's seat: it names nobody).
    vi.spyOn(store.admission, 'takeHold').mockImplementation(async (q: any) => { const r = await realHold(q); await birthIfMissing(journal, runId, STAFF, undefined); await afterBirth?.(journal, runId); return r; });
    const real = store.steps.takeOver.bind(store.steps);
    const met = { skipped: 0 };
    vi.spyOn(store.steps, 'takeOver').mockImplementation(async (q: any) => {
      if ((q.from as any)?.none && skip()) { met.skipped++; return { outcome: 'skipped' } as any; }
      return real(q);
    });
    const read = async () => { const evs: any[] = []; for await (const ev of runs.follow({ runId })) evs.push(ev); return evs; };
    return { runs, journal, runId, met, models: () => calls, read, normal, start: () => runs.start({ runId, launch }) };
  };
  const words = (evs: any[]) => evs.filter((e) => e.kind === 'text').map((e) => e.data.text).join('');

  it('the admission of the launch records the executor: the start is `started` at once, no record is asked for, the reader gets the whole answer', async () => {
    const w = await fresh(() => true);
    expect((await w.start()).state).toBe('started');
    expect(w.met.skipped, 'no record was asked of the locked row').toBe(0);
    const row = await execRowOf(w.journal, w.runId);
    expect(['running', 'ending', undefined], 'the row named this execution, or its ending already cleared it').toContain(row?.execStatus);
    const evs = await w.read();
    expect(words(evs)).toBe('done');
    expect(evs.at(-1)).toMatchObject({ kind: 'status', data: { state: 'completed' } });
    expect(w.models(), 'the model was asked once').toBe(1);
  }, 30_000);

  it('a launch that neither bears nor admits the run, on a row that never frees: the caller is told RunBusyError, never `started`; the same start with a launch that admits it then gives the whole answer', async () => {
    let locked = true;
    const w = await fresh(() => locked, (journal, runId) => async () => {
      await birthIfMissing(journal, runId, STAFF, undefined); // a primitive's first write: the row exists, nothing names an executor
      return { fullStream: (async function* () { /* its own loop: nothing to read */ })() };
    });
    await expect(w.start()).rejects.toBeInstanceOf(RunBusyError);
    await vi.waitFor(async () => { if ((await execRowOf(w.journal, w.runId))?.execStatus === 'running') throw new Error('still recorded as running'); }, { timeout: 15_000 });
    expect(w.models(), 'the launch never asked a model').toBe(0);
    locked = false;
    const again = await w.runs.start({ runId: w.runId, launch: w.normal });
    expect(['started', 'attached', 'took-over']).toContain(again.state);
    await vi.waitFor(async () => { if ((await readRunOutcome(w.journal, w.runId))?.status !== 'completed') throw new Error('not completed'); }, { timeout: 15_000 });
    const evs = await w.read();
    expect(words(evs), 'the retry gives its reader the whole answer').toBe('done');
    expect(evs.at(-1)).toMatchObject({ kind: 'status', data: { state: 'completed' } });
    expect(w.models()).toBe(1);
  }, 30_000);

  it('a row that already names another process\'s executor when the launch enters it is not written over by the entry', async () => {
    const w = await fresh(() => false, undefined, async (journal, runId) => { await seedExec(journal, runId, { owner: 'other', hold: 'other-hold', status: 'running', admit: false }); });
    await w.start().catch(() => undefined);
    const after = await execRowOf(w.journal, w.runId);
    expect(after?.holderHoldId, 'the entry did not take the other process\'s record').toBe('other-hold');
    expect(after?.holderProcessId).toBe('other');
  }, 30_000);
});
