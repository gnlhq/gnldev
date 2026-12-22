// Ruling R27 (K-1, round 4; verifier finding D1): the park/wake race is closed, not covered by the slow safety
// look. When the executor parks a run on a call's outcome question for a person (detached.ts `finish`,
// state 'waiting-outcome', `awaits.person`), it checks whether the call is already settled and THEN writes the
// `parked` record. The two are not atomic: a settlement that lands between the check and the write (a body
// that finished after its time limit and reports its own result — R16; a person's answer) calls
// the wake, which reads the record, does not see `parked`, and returns. The wake is lost; the run then
// sits until the safety look (PERSON_SAFETY_MS, 5 minutes). Measured with a widened window:
// `.verify2/D-R16-toctou-widened.log`. R27: after the `parked` record is written, the settle state is checked
// again (check after write).
//
// Deterministic, no timers as synchronisation: a store hook on THIS process's journal (`storage.runs`, the
// journal createGnl and its executor use) holds the executor's `parked` write for the run — i.e. exactly the
// window after the pre-park check — and, while it is held, lets the settlement land and waits until the wake
// has read the execution record and returned. Only then is the `parked` write let through. A correct engine
// sees the settlement after its write and finishes the run promptly; today the run stays parked.
//
// Two settlements, each its own test:
//  (a) a person answers "it happened" (declareInDoubtDone) for a side-effecting call that threw after its effect;
//  (b) the body of a side-effecting call that outlived `timeouts.toolMs` returns its own result (R16).
// Real Postgres, the run in this process (the store hook needs the process's own journal object).
// Bound asserted: completed within PROMPT_MS of the `parked` write — 10 s, ten executor sweeps of the default
// 1 s, far under the 5-minute safety look.
//
// PROPOSED SURFACE: none beyond today's API.
import { describe, it, expect, afterEach } from 'vitest';
import { z } from 'zod';
import { createGnl, gnlTool, pendingWork, declareInDoubtDone, listRunsArray, storeLiveness, livenessFor } from '../src/index.js';
import { PostgresStorage } from '../src/postgres-storage.js';
import { scopeOf } from '../src/store-scope.js';
import { execRowOf } from './fixtures/exec-store.js';
import { hookCalls } from './fixtures/hook-writes.js';
import { PG_BASE, freshDb, sleep, type Db } from './outcome-unknown/harness.js';

const PROMPT_MS = 10_000;
const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 1, text: 1, reasoning: undefined } };
const model = (): any => ({
  specificationVersion: 'v3', provider: 'scripted', modelId: 'race', supportedUrls: {},
  doGenerate: async ({ prompt }: any) => ((prompt ?? []).some((m: any) => m.role === 'tool')
    ? { content: [{ type: 'text', text: 'paid' }], finishReason: { unified: 'stop', raw: 'stop' }, usage, warnings: [] }
    : { content: [{ type: 'tool-call', toolCallId: 'call-pay', toolName: 'pay', input: JSON.stringify({ order: 'A-1' }) }], finishReason: { unified: 'tool-calls', raw: 'tool-calls' }, usage, warnings: [] }),
});

const dbs: Db[] = [];
const stores: PostgresStorage[] = [];
afterEach(async () => {
  for (const s of stores.splice(0)) await s.close?.().catch(() => {});
  dbs.splice(0).forEach((d) => d.drop());
});

/**
 * Holds the executor's park of `runId` on a call's outcome question (the store's `steps.suspendStep` with an `outcome`
 * park: the park and its re-check of the call's settlement are ONE operation under the run row's lock) before it starts,
 * until `inWindow()` has resolved — the window in which a settlement lands before the park. Resolves `held` when the hold
 * begins; `released` once the park operation has returned.
 */
async function holdThePark(storage: PostgresStorage, runId: string, inWindow: () => Promise<void>) {
  const journal = storage.runs as any;
  const state = { held: false, released: false, parkedAt: 0 };
  let markHeld!: () => void;
  const held = new Promise<void>((r) => { markHeld = r; });
  await hookCalls(journal, async (c, next) => {
    if (c.name === 'steps.suspendStep' && c.input?.runId === runId && (c.input?.park as { kind?: string } | undefined)?.kind === 'outcome' && !state.held) {
      state.held = true;
      markHeld();
      await inWindow();
      const out = await next();
      state.released = true;
      state.parkedAt = Date.now();
      return out;
    }
    return next();
  }, { scopeOf });
  return { state, held };
}

/** Resolves once the call's record of `runId` is settled `succeeded` (a late report or a person's answer landed). */
async function untilCallSettled(storage: PostgresStorage, runId: string): Promise<void> {
  for (let i = 0; i < 300; i++) {
    const entries = await (storage.runs as any).readRun(runId) as Array<{ key: string; value: any }>;
    if (entries.some((e) => e.key.includes(':tool:') && e.value?.status === 'succeeded')) return;
    await sleep(50);
  }
  throw new Error('setup: the call was not settled inside the window');
}

async function statusOf(storage: PostgresStorage, runId: string): Promise<string | undefined> {
  return (await listRunsArray(storage.runs as any)).find((r: any) => r.runId === runId)?.status;
}

async function waitCompleted(storage: PostgresStorage, runId: string, from: number): Promise<{ status: string | undefined; took: number }> {
  let status: string | undefined;
  while (Date.now() - from < PROMPT_MS) {
    status = await statusOf(storage, runId);
    if (status === 'completed') return { status, took: Date.now() - from };
    await sleep(100);
  }
  return { status, took: Infinity };
}

async function newStore(): Promise<PostgresStorage> {
  const db = freshDb(); dbs.push(db);
  const storage = new PostgresStorage({ connectionString: db.url });
  (storage as any).pool?.on?.('error', () => {});
  await (storage as any).init?.();
  stores.push(storage);
  return storage;
}

describe.skipIf(!PG_BASE)('R27 · a settlement that lands between the park check and the park write still wakes the run', () => {
  it('(a) a person answers "it happened" inside the window: the run completes promptly, not at the safety look', { timeout: 60_000 }, async () => {
    const storage = await newStore();
    const runId = 'race-answer';
    let effects = 0;
    const pay = gnlTool({ description: 'Charges an order.', inputSchema: z.object({ order: z.string() }), execute: async () => { effects++; throw new Error('gateway 502 after the charge'); } } as any, { sideEffect: true } as any);
    let answered = false;
    const hook = await holdThePark(storage, runId, async () => {
      if (!livenessFor(storage.runs)) await storeLiveness(storage.runs, { own: () => (storage as any).processLiveness?.() });
      const call = (await pendingWork(storage.runs as any)).inDoubt.find((c) => c.runId === runId && c.toolName === 'pay');
      expect(call, 'setup: while the park write is held, gnl pending lists the call').toBeDefined();
      answered = await declareInDoubtDone(storage.runs as any, call!, { by: 'tester' }); // wakes, and returns after the wake
    });
    const gnl: any = createGnl({ storage, agents: { pay: { model: model(), tools: { pay }, maxSteps: 4 } } } as any);
    const first = await gnl.run('pay', { runId, prompt: 'pay order A-1' }).then(() => 'resolved', (e: any) => e?.name);
    expect(first, 'setup: the caller is told the run waits on the outcome question').toBe('OutcomeUnknownError');
    await hook.held;
    while (!hook.state.released) await sleep(20);
    expect(answered, 'setup: the answer was recorded inside the window').toBe(true);
    const { status, took } = await waitCompleted(storage, runId, hook.state.parkedAt);
    console.log(`[r27a] status=${status} took=${took} ms after the parked write`);
    expect(status, `a person's answer given between the park check and the park write was lost: the run is still '${status}' ${PROMPT_MS} ms after the parked write (it would wait for the 5-minute safety look)`).toBe('completed');
    expect(effects, 'the call is not run again').toBe(1);
  });

  it('(b) a late result after timeouts.toolMs lands inside the window: the run completes promptly, not at the safety look', { timeout: 60_000 }, async () => {
    const storage = await newStore();
    const runId = 'race-late';
    let effects = 0;
    let finishBody!: () => void;
    const bodyMayFinish = new Promise<void>((r) => { finishBody = r; });
    const pay = gnlTool({
      description: 'Charges an order.', inputSchema: z.object({ order: z.string() }),
      execute: async () => { effects++; await bodyMayFinish; return { paid: true }; },
    } as any, { sideEffect: true } as any);
    let wakeSaw: unknown;
    const hook = await holdThePark(storage, runId, async () => {
      finishBody(); // the body reports its own result now: it settles the call, then calls the wake
      await untilCallSettled(storage, runId); // the settlement has landed, and the run is not parked yet
      wakeSaw = (await execRowOf(storage.runs as any, runId))?.execStatus;
    });
    const gnl: any = createGnl({ storage, timeouts: { toolMs: 300 }, agents: { pay: { model: model(), tools: { pay }, maxSteps: 4 } } } as any);
    const first = await gnl.run('pay', { runId, prompt: 'pay order A-1' }).then(() => 'resolved', (e: any) => e?.name);
    expect(first, 'setup: the caller is told the run waits on the outcome question').toBe('OutcomeUnknownError');
    await hook.held;
    while (!hook.state.released) await sleep(20);
    expect(wakeSaw, 'setup: the settlement landed inside the window, before the run was parked').not.toBe('parked');
    const { status, took } = await waitCompleted(storage, runId, hook.state.parkedAt);
    console.log(`[r27b] status=${status} took=${took} ms after the parked write`);
    expect(status, `a late result that landed between the park check and the park write was lost: the run is still '${status}' ${PROMPT_MS} ms after the parked write (it would wait for the 5-minute safety look)`).toBe('completed');
    expect(effects, 'the call is not run again').toBe(1);
  });
});
