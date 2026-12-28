// A call whose attempts never reported waits for its outcome; it is not declared failed.
//
// At the retry ceiling a call whose last attempts started their body and never reported was given up
// at once: RetryLimitExceededError, the run `failed`. An attempt judged gone because it was cut off from
// the store (a partition: its sessions terminated) is not necessarily stopped — it can still be in the
// body and land the effect after that verdict. Measured (raporlar/2026-10-12-ag-kopmasi, Postgres, real
// processes, three partitions in a row): recover() said "not done" while the holders were frozen, the
// run ended `failed` 20/20, and the effect then landed once.
//
// The rule: when the tool can still report (recover(), or `idempotent: true`), the call's outcome is
// UNKNOWN at the ceiling, not failed. The run parks (`waiting-outcome`) and continues from the call's
// recorded result whenever one arrives — written by a late attempt, by a later recover(), or by an
// operator. One path settles the call: its record. No attempt is started again (the ceiling holds).
// Postgres runs when GNL_PG_URL is set.
import { describe, it, expect, vi, beforeAll, afterEach } from 'vitest';
import { tool } from 'ai';
import { z } from 'zod';
import {
  InMemoryStorage, DetachedRuns, streamDurable, installProcessLiveness, eraseSubject, mintCallId, pendingWork, runKeys, claimRunOwner, user, readRunEvents,
  type Storage, type ProcessLiveness, type Journal,
} from '../src/index.js';
import { SqliteStorage } from '../src/sqlite-storage.js';
import { PostgresStorage } from '../src/postgres-storage.js';
import { scopeOf } from '../src/store-scope.js';
import { argsHash } from '../src/hash.js';
import { callIdOf } from '../src/call-row.js';
import { execRowOf } from './fixtures/exec-store.js';
import { textOf } from './detached/models.js';
import { mysqlStores, mongoStores } from './real-backends.js';

beforeAll(() => { vi.spyOn(console, 'warn').mockImplementation(() => {}); });
// Each test's executor stops with it: on a shared store (Postgres) another test's sweep would continue
// this test's runs with its own tool.
const perTest: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const e of perTest.splice(0).reverse()) await e();
  installProcessLiveness(undefined);
});

const PG_URL = process.env.GNL_PG_URL;
const STORES: Array<[string, () => Promise<Storage>]> = [
  ['in-memory', async () => new InMemoryStorage()],
  ['sqlite', async () => new SqliteStorage(':memory:')],
];
if (PG_URL) {
  STORES.push(['postgres (real)', async () => {
    // A database of its own: 'D' below answers for no session in the store, so another file's executor reads
    // these runs as dead and takes them, and 'D' reads every other run as dead and takes that.
    const pg = (await import('pg')).default;
    const admin = new pg.Client({ connectionString: PG_URL }); await admin.connect();
    const db = `outcome_${unique()}`;
    await admin.query(`CREATE DATABASE ${db}`);
    const url = new URL(PG_URL); url.pathname = `/${db}`;
    const s = new PostgresStorage({ connectionString: url.toString() });
    // Closed with the test, not the file: each test opens a database, a store (pool of up to 10 + liveness) and an admin session, and left
    // open until afterAll they held ~35 of the server's slots (measured, pg-budget-audit) — past a file's share of the test budget
    // (test/pg-connection-budget.setup.ts), where the file waited on its own idle connections and an 8 s `until` timed out.
    perTest.push(async () => { await s.close(); await admin.query(`DROP DATABASE IF EXISTS ${db}`); await admin.end(); });
    return s;
  }]);
}
const unique = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (what: string, ok: () => Promise<boolean>, ms = 8_000) => {
  const end = Date.now() + ms;
  while (!(await ok())) { if (Date.now() > end) throw new Error(`timed out: ${what}`); await sleep(20); }
};

/** The call's GNL id: what the model boundary mints for the provider's `call-1` (first answer of the run). */
const callId = (runId: string) => mintCallId('call-1', runId, 0, 0);
const MAX = 3;
const TTL = 60_000;
const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 1, text: 1, reasoning: undefined } };

/** Calls `effect` once, then answers with what the call returned — what the model saw. */
function echoModel(): any {
  return {
    specificationVersion: 'v3', provider: 'scripted', modelId: 'echo', supportedUrls: {},
    doGenerate: async () => { throw new Error('stream only'); },
    doStream: async ({ prompt }: any) => {
      const result = (prompt as any[]).flatMap((m) => (m.role === 'tool' ? m.content : [])).find((p: any) => p.type === 'tool-result');
      return {
        stream: new ReadableStream({
          start(c) {
            c.enqueue({ type: 'stream-start', warnings: [] });
            if (!result) {
              c.enqueue({ type: 'tool-call', toolCallId: 'call-1', toolName: 'effect', input: JSON.stringify({ order: 'o-1' }) });
              c.enqueue({ type: 'finish', finishReason: { unified: 'tool-calls', raw: 'tool-calls' }, usage });
            } else {
              c.enqueue({ type: 'text-start', id: 't' });
              c.enqueue({ type: 'text-delta', id: 't', delta: `saw ${JSON.stringify(result.output?.value ?? result.output)}` });
              c.enqueue({ type: 'text-end', id: 't' });
              c.enqueue({ type: 'finish', finishReason: { unified: 'stop', raw: 'stop' }, usage });
            }
            c.close();
          },
        }),
      };
    },
  };
}

/** This process is 'D'. The call's holders 'A' (the first attempt) and 'C' (the last) are judged gone. */
function processD(): ProcessLiveness {
  const d: ProcessLiveness = { id: `D-${unique()}`, isAlive: async (id) => id === d.id, confirm: async () => true, close: async () => {} };
  installProcessLiveness(d);
  return d;
}

/** The provider: whether the effect landed, and how often the body ran here. */
function provider() {
  return { landed: false, executions: 0 };
}

function effectTool(p: ReturnType<typeof provider>, kind: 'recover' | 'idempotent' | 'none') {
  const t = tool({ description: 'a side effect', inputSchema: z.object({ order: z.string() }), execute: async () => { p.executions++; return 'ran again'; } });
  return Object.assign(t, {
    maxRetries: MAX, claimTtlMs: TTL,
    ...(kind === 'recover' ? { sideEffect: true, recover: async () => (p.landed ? { done: true as const, output: 'recovered o-1' } : { done: false as const }) } : {}),
    ...(kind === 'idempotent' ? { idempotent: true } : {}),
    ...(kind === 'none' ? { sideEffect: false } : {}),
  });
}

/** The call's row id on the store (what the engine names the row). */
const storeCallId = (runId: string) => callIdOf(runId, callId(runId));

/** The call's facts as the engine's claim states them (the call `effect` of order o-1). */
const callFacts = (runId: string) => ({
  callId: storeCallId(runId), toolCallId: callId(runId), toolName: 'effect', callAddress: runKeys.tool(runId, callId(runId)),
  argsHash: argsHash({ order: 'o-1' }), sideEffect: true, idempotencyKey: `${runId}:${callId(runId)}`,
});

/** One attempt's claim on the call, taken through the store by process `proc` (over the row as it stands, when there is one). */
async function takeAttempt(journal: Journal, runId: string, proc: string) {
  const sc = await scopeOf(journal, 'attempt');
  const attemptEpoch = (await sc.store.endings.readCompletion({ ...sc.at, runId } as never))!.attemptEpoch;
  const seen = await sc.store.toolCalls.readCall({ ...sc.at, callId: storeCallId(runId) } as never);
  const taken = await sc.store.toolCalls.takeClaim({
    ...sc.at, runId, attemptEpoch, call: callFacts(runId), claimTtlMs: TTL, holdId: `h-${proc}-${seen ? seen.attempt : 0}`, processId: proc,
    ...(seen ? { over: { state: seen.state, claimEpoch: seen.claimEpoch } } : {}),
  } as never);
  if (taken.outcome !== 'taken') throw new Error(`the attempt of '${proc}' was not taken: ${JSON.stringify(taken)}`);
  return taken.holder;
}

/** The call at its ceiling: attempt 3, held by 'C' (gone), started its body and never reported. Each attempt's holder is returned for its late report. */
async function callAtCeiling(journal: Journal, runId: string) {
  await claimRunOwner(journal as any, runId, user('alice'));
  const holderA = await takeAttempt(journal, runId, 'A');
  const holderB = await takeAttempt(journal, runId, 'B');
  const holderC = await takeAttempt(journal, runId, 'C');
  return { key: runKeys.tool(runId, callId(runId)), holders: { A: holderA, B: holderB, C: holderC } };
}

/** A late attempt's report: what the store does with a success written by a holder that lost the call (true: it became the call's record). */
async function lateSuccess(journal: Journal, runId: string, holder: { callId: string; claimEpoch: number; holdId: string; attempt: number }, output: string, live: (row: { processId: string | null }) => boolean = () => false) {
  const sc = await scopeOf(journal, 'late');
  const ended = await sc.store.toolCalls.endCall({ ...sc.at, runId, holder, ending: { state: 'succeeded', result: output }, isLive: live as never } as never);
  return ended.outcome === 'written' || ended.outcome === 'written-over';
}

/** A call's late reports as the store keeps them. */
async function lateReports(journal: Journal, runId: string) {
  const sc = await scopeOf(journal, 'late-reports');
  return sc.store.toolCalls.readLateReports({ ...sc.at, callId: storeCallId(runId) } as never);
}

async function startRun(storage: Storage, runId: string, tool: unknown, d: ProcessLiveness, outcomeAskMs = 40) {
  const journal = storage.runs as unknown as Journal;
  const launch = (signal: AbortSignal) => streamDurable({ journal, runId, model: echoModel(), tools: { effect: tool }, prompt: 'do it', resourceId: 'alice', abortSignal: signal } as any);
  const runs = new DetachedRuns({ journal, liveness: d, resume: () => launch, sweepMs: 25, outcomeAskMs });
  perTest.push(() => runs.close());
  await runs.start({ runId, launch });
  // What a reader of the run sees: its last status, and the answer's text (a retried step discarded).
  const state = async () => {
    const evs = await readRunEvents(journal, runId, 0);
    const st = evs.filter((e) => e.kind === 'status');
    return { last: st[st.length - 1]?.data as any, text: textOf(evs as any), all: evs };
  };
  return { journal, runs, state };
}

describe.each(STORES)('a call at its retry ceiling whose attempts never reported — %s', (_name, make) => {
  it('the run waits for the outcome (not failed); a late attempt reports it; the run continues from it and the model sees it', async () => {
    const storage = await make();
    const runId = `r-out-${unique()}`;
    const d = processD();
    const { key, holders } = await callAtCeiling(storage.runs as unknown as Journal, runId);
    const p = provider();
    // The tool is not asked again in this test (a long first wait): only the late report moves the run.
    const { journal, runs, state } = await startRun(storage, runId, effectTool(p, 'recover'), d, 60_000);

    await until('the run parks on the call', async () => (await state()).last?.state === 'waiting-outcome');
    await until('its execution record is parked on the call', async () => (await execRowOf(journal, runId))?.execStatus === 'parked');
    const parked = await execRowOf(journal, runId);
    expect(parked, 'parked on the call, visible').toMatchObject({ execStatus: 'parked', awaitsKey: key });
    expect((await runs.pending()).map((x) => x.reason).join(), 'pending names it').toMatch(/outcome/);

    // A — the first attempt, frozen and cut off, wakes up: its body lands the effect and it reports.
    p.landed = true;
    expect(await lateSuccess(journal, runId, holders.A, 'done o-1'), 'the late report is recorded over the gone claim').toBe(true);

    await until('the run continues and completes', async () => (await state()).last?.state === 'completed');
    const end = await state();
    expect(end.text, 'the model saw what happened').toContain('done o-1');
    expect(p.executions, 'never started again').toBe(0);
    await until('nothing left parked', async () => (await execRowOf(journal, runId)) === undefined);
  });

  it('nothing reports, but recover() answers "done" later: the run is continued to ask again and completes', async () => {
    const storage = await make();
    const runId = `r-out-${unique()}`;
    const d = processD();
    await callAtCeiling(storage.runs as unknown as Journal, runId);
    const p = provider();
    const { state } = await startRun(storage, runId, effectTool(p, 'recover'), d);
    await until('the run parks on the call', async () => (await state()).last?.state === 'waiting-outcome');
    p.landed = true; // the effect landed; its attempt died before it could report
    await until('recover() is asked again and the run completes', async () => (await state()).last?.state === 'completed');
    expect((await state()).text).toContain('recovered o-1');
    expect(p.executions).toBe(0);
  });

  it('idempotent: true (the key makes a late result stand): parked, then settled by the late attempt', async () => {
    const storage = await make();
    const runId = `r-out-${unique()}`;
    const d = processD();
    const { holders } = await callAtCeiling(storage.runs as unknown as Journal, runId);
    const p = provider();
    const { journal, state } = await startRun(storage, runId, effectTool(p, 'idempotent'), d);
    await until('the run parks on the call', async () => (await state()).last?.state === 'waiting-outcome');
    // C, the last attempt, reports after all.
    expect(await lateSuccess(journal, runId, holders.C, 'done o-1 by C')).toBe(true);
    await until('completes', async () => (await state()).last?.state === 'completed');
    expect((await state()).text).toContain('done o-1 by C');
    expect(p.executions).toBe(0);
  });

  it('a second late report after the call is settled is kept as evidence, not written over the result and not dropped', async () => {
    const storage = await make();
    const runId = `r-out-${unique()}`;
    const d = processD();
    const { holders } = await callAtCeiling(storage.runs as unknown as Journal, runId);
    const p = provider();
    const { journal, state } = await startRun(storage, runId, effectTool(p, 'recover'), d);
    await until('the run parks', async () => (await state()).last?.state === 'waiting-outcome');
    expect(await lateSuccess(journal, runId, holders.A, 'by A')).toBe(true);
    expect(await lateSuccess(journal, runId, holders.B, 'by B')).toBe(false);
    await until('completes', async () => (await state()).last?.state === 'completed');
    expect((await state()).text).toContain('by A');
    expect(await lateReports(journal, runId)).toMatchObject([{ attempt: 2, result: 'by B', sameAsSettled: false }]);
  });

  it('a live claim is never written over by a late report — it is kept as evidence; when that attempt is gone too, the call settles from it (not run again, not given up)', async () => {
    const storage = await make();
    const journal = storage.runs as unknown as Journal;
    const runId = `r-out-${unique()}`;
    const d = processD();
    await claimRunOwner(journal as any, runId, user('alice'));
    // Attempt 2 is held by a process judged live when A reports ('B'); attempt 1 (A) finishes late.
    const holderA = await takeAttempt(journal, runId, 'A');
    await takeAttempt(journal, runId, 'B');
    expect(await lateSuccess(journal, runId, holderA, 'by A', (row) => row.processId === 'B')).toBe(false);
    const sc = await scopeOf(journal, 'read');
    expect(await sc.store.toolCalls.readCall({ ...sc.at, callId: storeCallId(runId) } as never), 'the live claim stands').toMatchObject({ state: 'running', processId: 'B' });
    expect(await lateReports(journal, runId), 'the late success is kept').toMatchObject([{ attempt: 1, result: 'by A' }]);
    // Attempt 2's process dies before it reports (below the ceiling: the ladder would run the call again): the liveness
    // of the executor ('D') answers for no session of 'B'.
    const p = provider();
    const { state } = await startRun(storage, runId, effectTool(p, 'recover'), d);
    await until('completes from the kept report', async () => (await state()).last?.state === 'completed');
    expect((await state()).text).toContain('by A');
    expect(p.executions, 'not run again').toBe(0);
  });

  it('nothing can report (no recover(), no key): the ceiling\'s verdict, as before — failed', async () => {
    const storage = await make();
    const runId = `r-out-${unique()}`;
    const d = processD();
    await callAtCeiling(storage.runs as unknown as Journal, runId);
    const p = provider();
    const { state } = await startRun(storage, runId, effectTool(p, 'none'), d);
    await until('the run fails', async () => (await state()).last?.state === 'failed');
    expect((await state()).last?.error?.code).toBe('retry_limit_exceeded');
  });

  it('the parked run is erased whole: its execution record, the call, the evidence — and a late report revives nothing', async () => {
    const storage = await make();
    const runId = `r-out-${unique()}`;
    const d = processD();
    const { holders } = await callAtCeiling(storage.runs as unknown as Journal, runId);
    const p = provider();
    const { journal, state } = await startRun(storage, runId, effectTool(p, 'recover'), d);
    await until('the run parks', async () => (await state()).last?.state === 'waiting-outcome');
    // A late report kept as evidence beside the call (its writer lost the call to a claim judged live at that moment).
    expect(await lateSuccess(journal, runId, holders.A, 'x', (row) => row.processId === 'C')).toBe(false);
    expect(await lateReports(journal, runId), 'setup: the evidence is there').toHaveLength(1);
    await eraseSubject(storage, 'alice');
    const sc = await scopeOf(journal, 'erased');
    const callRow = () => sc.store.toolCalls.readCall({ ...sc.at, callId: storeCallId(runId) } as never);
    expect(await execRowOf(journal, runId), 'execution record').toBeUndefined();
    expect(await callRow(), 'the call').toBeUndefined();
    expect(await lateReports(journal, runId), 'the evidence').toEqual([]);
    expect(await lateSuccess(journal, runId, holders.A, 'by A'), 'nothing written into an erased run').toBe(false);
    await sleep(200);
    expect(await callRow()).toBeUndefined();
    expect(await execRowOf(journal, runId)).toBeUndefined();
  });

  it('gnl pending lists the call in doubt (blocking), and an operator\'s "done" continues the run', async () => {
    const storage = await make();
    const runId = `r-out-${unique()}`;
    const d = processD();
    await callAtCeiling(storage.runs as unknown as Journal, runId);
    const p = provider();
    const { journal, state } = await startRun(storage, runId, effectTool(p, 'recover'), d);
    await until('the run parks', async () => (await state()).last?.state === 'waiting-outcome');
    const work = await pendingWork(journal);
    const call = work.inDoubt.find((c) => c.runId === runId);
    expect(call, 'in doubt').toBeDefined();
    expect(work.blocking).toBe(true);
    const { declareInDoubtDone } = await import('../src/pending-work.js');
    expect(await declareInDoubtDone(journal, call!, { by: 'ops', note: 'seen in the ledger', output: 'checked by hand' })).toBe(true);
    await until('completes', async () => (await state()).last?.state === 'completed');
    expect((await state()).text).toContain('checked by hand');
    // Who declared it, when and why stay on the call, with a custom output too (the audit trail).
    const entry = (await (journal as unknown as { readRun(id: string): Promise<{ key: string; value: any }[]> }).readRun(runId)).find((e) => e.key.endsWith(`:tool:${call!.toolCallId}`));
    expect(entry?.value.declaredBy).toEqual({ by: 'ops', at: expect.any(Number), note: 'seen in the ledger' });
    expect(p.executions).toBe(0);
  });
});

// The call the run waits for may be answered by the duplicate policy instead (another execution of it found the same work done).
const EVERY_STORE: typeof STORES = [...STORES, ...[...mysqlStores(' (real)'), ...mongoStores(' (real)')].map(([name, make]) => [name.toLowerCase(), async () => { const s = await make(); perTest.push(() => s.close()); return s as unknown as Storage; }] as (typeof STORES)[number])];
describe.each(EVERY_STORE)('a run parked on a call that then ends skipped — %s', (_name, make) => {
  it('wakes and goes on: the model is told the work was already done, the body never runs', async () => {
    const storage = await make();
    const runId = `r-skip-${unique()}`;
    const d = processD();
    await callAtCeiling(storage.runs as unknown as Journal, runId);
    const p = provider();
    // The tool is not asked again in this test (a long first wait): only the call's record moves the run.
    const { journal, state } = await startRun(storage, runId, effectTool(p, 'recover'), d, 60_000);
    await until('its execution record is parked on the call', async () => (await execRowOf(journal, runId))?.execStatus === 'parked');

    const sc = await scopeOf(journal, 'skip');
    const call = (await sc.store.toolCalls.readCall({ ...sc.at, callId: storeCallId(runId) } as never))!;
    const attemptEpoch = (await sc.store.endings.readCompletion({ ...sc.at, runId } as never))!.attemptEpoch;
    const result = { __gnl_skipped: true, notice: 'NOT executed: o-1 was already done' };
    expect(await sc.store.toolCalls.decideCall({ ...sc.at, runId, attemptEpoch, call: callFacts(runId), state: 'skipped', result, over: { state: call.state, claimEpoch: call.claimEpoch } } as never)).toMatchObject({ outcome: 'decided' });

    await until('the run continues and completes', async () => (await state()).last?.state === 'completed');
    expect((await state()).text).toContain('NOT executed: o-1 was already done');
    expect(p.executions).toBe(0);
    expect(await sc.store.toolCalls.readCall({ ...sc.at, callId: storeCallId(runId) } as never)).toMatchObject({ state: 'skipped' });
  });
});
