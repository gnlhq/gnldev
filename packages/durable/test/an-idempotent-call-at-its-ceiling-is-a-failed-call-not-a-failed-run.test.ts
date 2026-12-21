// Ruling X1 (K-1, round 6 continued; replaces and widens W7): an idempotent call that reached its ceiling is a
// FAILED CALL like any other, not a failed run. Whenever its step is executed again before a later step consumed the
// failure (a sibling's approval, a sibling's outcome answer, a kill, a takeover, any re-entry door) it is answered
// with its RECORDED final error (the attempt count in the text), the body does not run, and the run goes on: the
// model receives that error together with the siblings' results. No RetryLimitExceededError reaches the run, and no
// sibling's open outcome question falls out of pending work because of it. A DIRECT caller of
// `durableTool(...).execute` that calls again after the ceiling is still refused with RetryLimitExceededError (W3),
// the recorded error as its cause.
//
// Setup: ONE model step calls `charge` (idempotent: true, every body throws, maxRetries 3 by default) and a sibling.
//  - in-process (InMemoryStorage; nothing crosses a process boundary): the sibling is `pay` with `confirm: true`
//    (approval), or a side-effecting `pay` whose first body throws (it owes the OUTCOME question), answered "it ran",
//    "it did not run", or left unanswered; plus the direct-caller cell.
//  - real processes + real Postgres (fixtures/an-idempotent-ceiling-sibling-worker.ts): the approval case through each
//    re-entry door (runDurable, resumeRun, createGnl) and with a SIGKILL after the approval (the W7 kill variant with
//    a sibling). REST is not built here (no cheap harness for it in this file).
// Asserted per cell: the run completes (or, for the unanswered question, is NOT failed and the question is listed
// and answerable), the model's step saw charge's recorded final error with the attempt count (loose) together with the
// sibling's result, charge ran 3 bodies overall and pay what the cell says.
//
// PROPOSED SURFACE: none. The cause of the direct caller's RetryLimitExceededError is read loosely from
// `error.cause`, then `error.detail.cause` / `detail.error` / `detail.lastError` (the ruling says "as its cause"; where
// it lives is the implementer's: the failure line names what was found).
import { describe, it, expect, afterEach, beforeAll, vi } from 'vitest';
import { z } from 'zod';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  InMemoryStorage, InMemoryJournal, runDurable, gnlTool, pendingWork, listRunsArray, declareInDoubtDone, declareInDoubtNotDone, durableTool, RetryLimitExceededError, type Journal,
} from '../src/index.js';
import { helperPool } from '../../../test/support/pg-admin.js';
import { PG_BASE, freshDb, runProcess, observe, type Db, type Exit } from './outcome-unknown/harness.js';

beforeAll(() => { vi.spyOn(console, 'warn').mockImplementation(() => {}); });
const T = { timeout: 90_000 };
const MAX = 3;
const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 1, text: 1, reasoning: undefined } };
const fin = (u: string) => ({ unified: u, raw: u });
const counted = (text: string) => new RegExp(`attempt[^]{0,80}\\b${MAX}\\b|\\b${MAX}\\b[^]{0,40}attempt`, 'i').test(text);
const call = (id: string, name: string) => ({ type: 'tool-call', toolCallId: id, toolName: name, input: JSON.stringify({ order: 'o-1' }) });

/** Step 1: charge + pay in one step; the next step answers in text. Every prompt's tool results are kept. */
function scriptedModel() {
  const seenBy: Array<Record<string, any>> = [];
  const model: any = {
    specificationVersion: 'v3', provider: 'scripted', modelId: 'x1', supportedUrls: {},
    doGenerate: async ({ prompt }: any) => {
      const results = (prompt ?? []).filter((m: any) => m.role === 'tool').flatMap((m: any) => (Array.isArray(m.content) ? m.content : [])).filter((p: any) => p?.type === 'tool-result');
      if (results.length === 0) return { content: [call('call-charge', 'charge'), call('call-pay', 'pay')], finishReason: fin('tool-calls'), usage, warnings: [] };
      const seen = Object.fromEntries(results.map((r: any) => [r.toolName, r.output]));
      seenBy.push(seen);
      return { content: [{ type: 'text', text: `saw ${JSON.stringify(seen)}` }], finishReason: fin('stop'), usage, warnings: [] };
    },
  };
  return { model, seenBy };
}

let ids = 0;
function world(pay: 'confirm' | 'throws-once') {
  const storage = new InMemoryStorage();
  const journal = storage.runs as unknown as Journal;
  const runId = `x1-${pay}-${process.pid}-${ids++}`;
  const m = scriptedModel();
  const bodies = { charge: 0, pay: 0 };
  const charge = gnlTool({ description: 'Charges.', inputSchema: z.object({ order: z.string() }), execute: async () => { bodies.charge++; throw new Error('charge failed: the provider refused'); } } as any, { idempotent: true } as any);
  const payTool = pay === 'confirm'
    ? gnlTool({ description: 'Pays.', inputSchema: z.object({ order: z.string() }), execute: async () => { bodies.pay++; return { paid: 'bank' }; } } as any, { sideEffect: true, confirm: true } as any)
    : gnlTool({ description: 'Pays.', inputSchema: z.object({ order: z.string() }), execute: async () => { bodies.pay++; if (bodies.pay === 1) throw new Error('pay failed after its effect'); return { paid: 'bank' }; } } as any, { sideEffect: true } as any);
  const drive = async (approvals?: Record<string, boolean>) => {
    try { return { r: (await runDurable({ runId, journal, model: m.model, tools: { charge, pay: payTool }, prompt: 'charge and pay o-1', ...(approvals ? { approvals } : {}) } as any)) as any, err: undefined as any }; } catch (err) { return { r: undefined as any, err }; }
  };
  const status = async () => (await listRunsArray(journal as any)).find((x: any) => x.runId === runId)?.status as string | undefined;
  const inDoubt = async () => (await pendingWork(journal as any)).inDoubt.filter((c) => c.runId === runId);
  return { journal, runId, ...m, bodies, drive, status, inDoubt };
}
const expectGoesOn = (w: ReturnType<typeof world>, run: { r: any; err: any }, what: string) => {
  expect(run.err?.name, `${what}: the run was refused with ${run.err?.name} (X1: the call that reached its ceiling is answered with its recorded error and the run goes on): ${run.err?.message}`).not.toBe('RetryLimitExceededError');
  expect(run.err, `${what}: the continuation ended with an error: ${run.err?.name} ${run.err?.message}`).toBeUndefined();
  expect(run.r?.text, `${what}: the run completed`).toMatch(/^saw /);
  const seen = w.seenBy.at(-1)!;
  expect(JSON.stringify(seen.charge), `${what}: the model received charge's recorded final error: ${JSON.stringify(seen)}`).toMatch(/refused/);
  expect(counted(JSON.stringify(seen.charge)), `${what}: with the attempt count in its text: ${JSON.stringify(seen.charge)}`).toBe(true);
  expect(seen.pay, `${what}: together with pay's result`).toBeDefined();
  expect(w.bodies.charge, `${what}: charge ran ${MAX} bodies in total, none on the continuation`).toBe(MAX);
};

describe('X1 · in-process: a sibling waits in the step where an idempotent call reached its ceiling', () => {
  it('main: the sibling needs an approval; after the approval the run completes, the model gets charge\'s recorded final error (with the count) and pay\'s result; charge 3 bodies, pay 1', T, async () => {
    const w = world('confirm');
    const first = await w.drive();
    expect(first.r?.interrupts?.some((i: any) => String(i.toolCallId).startsWith('call-pay')), `setup: the run suspends on pay's approval after charge's ${MAX} attempts: ${first.err?.message}`).toBe(true);
    const approvalId = first.r.interrupts.find((i: any) => String(i.toolCallId).startsWith('call-pay')).toolCallId;
    expect(w.bodies, 'setup: charge made all its attempts, pay waits').toEqual({ charge: MAX, pay: 0 });
    const second = await w.drive({ [approvalId]: true });
    expectGoesOn(w, second, 'after the approval');
    expect(w.bodies.pay, 'pay ran once').toBe(1);
    expect(await w.status(), 'the run is completed').toBe('completed');
  });

  it('the sibling owes an outcome question (its body threw), answered "it ran": the run completes with charge\'s recorded error and pay\'s declared result; charge 3 bodies, pay 1', T, async () => {
    const w = world('throws-once');
    const first = await w.drive();
    expect(first.err ?? first.r, 'setup: the step waits on pay\'s outcome question').toBeDefined();
    const call_ = (await w.inDoubt()).find((c) => c.toolCallId.startsWith('call-pay'));
    expect(call_, `setup: pay is listed in doubt: ${JSON.stringify((await w.inDoubt()).map((c) => c.toolCallId))}`).toBeDefined();
    expect(await declareInDoubtDone(w.journal, call_ as any, { by: 'ayse-x1' }), 'setup: the answer was recorded').toBe(true);
    const second = await w.drive();
    expectGoesOn(w, second, 'after "it ran"');
    expect(w.bodies.pay, 'pay\'s body does not run again after "it ran"').toBe(1);
  });

  it('the sibling\'s outcome question answered "it did not run": pay runs again once and succeeds, the run completes with charge\'s recorded error; charge 3 bodies, pay 2', T, async () => {
    const w = world('throws-once');
    await w.drive();
    const call_ = (await w.inDoubt()).find((c) => c.toolCallId.startsWith('call-pay'));
    expect(call_, 'setup: pay is listed in doubt').toBeDefined();
    expect(await declareInDoubtNotDone(w.journal, call_ as any, { by: 'ayse-x1' }), 'setup: the answer was recorded').toBe(true);
    const second = await w.drive();
    expectGoesOn(w, second, 'after "it did not run"');
    expect(w.bodies.pay, 'pay ran again (a new attempt) after the answer').toBe(2);
  });

  it('the sibling\'s outcome question left UNANSWERED, the run entered again: the question stays listed and answerable, the run is not `failed`, no RetryLimitExceededError, charge still 3 bodies', T, async () => {
    const w = world('throws-once');
    await w.drive();
    expect((await w.inDoubt()).some((c) => c.toolCallId.startsWith('call-pay')), 'setup: pay is listed').toBe(true);
    const again = await w.drive();
    expect(again.err?.name, `the continuation threw ${again.err?.name} at the run (X1: no RetryLimitExceededError for charge's recorded failure): ${again.err?.message}`).not.toBe('RetryLimitExceededError');
    expect((await w.inDoubt()).some((c) => c.toolCallId.startsWith('call-pay')), `no sibling's open outcome question falls out of pending work: ${JSON.stringify((await w.inDoubt()).map((c) => c.toolCallId))}`).toBe(true);
    expect(await w.status(), 'the run is not failed: it waits on the question').not.toBe('failed');
    expect(w.bodies.charge, 'charge did not run again').toBe(MAX);
    // still answerable, and the answer completes the run
    const call_ = (await w.inDoubt()).find((c) => c.toolCallId.startsWith('call-pay'));
    expect(await declareInDoubtDone(w.journal, call_ as any, { by: 'ayse-x1' }), 'the question can still be answered').toBe(true);
    expectGoesOn(w, await w.drive(), 'after the late answer');
  });
});

describe('X1 · a DIRECT caller of durableTool(...).execute, after the ceiling', () => {
  it('a further call is refused with RetryLimitExceededError and the recorded error as its cause (W3 kept)', T, async () => {
    const journal = new InMemoryJournal();
    let calls = 0;
    const dt = durableTool({ idempotent: true, execute: async () => { calls++; throw new Error('always blows up'); } } as any, { journal, runId: 'x1-direct' } as any);
    await expect(dt.execute!({}, { toolCallId: 'x' } as any)).rejects.toThrow('always blows up');
    expect(calls, 'the first call made maxRetries attempts').toBe(MAX);
    let refused: any;
    try { await dt.execute!({}, { toolCallId: 'x' } as any); } catch (e) { refused = e; }
    expect(refused, 'a further call after the ceiling is refused').toBeInstanceOf(RetryLimitExceededError);
    expect(calls, 'no body ran').toBe(MAX);
    const d = refused?.detail ?? {};
    const cause = refused?.cause ?? d.cause ?? d.error ?? d.lastError;
    expect(String((cause as any)?.message ?? cause ?? ''), `the recorded error is the refusal's cause (looked at error.cause, detail.cause/error/lastError; error keys: ${Object.keys(refused ?? {}).join(',')}; detail keys: ${Object.keys(d).join(',')})`).toMatch(/blows up/);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Real processes, real Postgres: each re-entry door, and a SIGKILL after the approval.
const WORKER = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'an-idempotent-ceiling-sibling-worker.ts');
const dbs: Db[] = [];
afterEach(() => { dbs.splice(0).forEach((d) => d.drop()); });
let seq = 0;
function turn(db: Db, o: { runId: string; entry: 'runDurable' | 'resumeRun' | 'createGnl'; start?: boolean; approvals?: Record<string, boolean>; kill?: boolean }): Promise<Exit> {
  const result = join(db.dir, `sib-${seq++}.json`);
  return runProcess(WORKER, { db: db.url, kill: false, ...o, result }, result);
}
async function read(db: Db, runId: string) {
  const pool = helperPool(db.url);
  try {
    const execs = (await pool.query('SELECT tool FROM sib_execs WHERE run_id = $1', [runId])).rows.map((r: any) => r.tool as string);
    const seen = (await pool.query('SELECT seen FROM sib_seen WHERE run_id = $1 ORDER BY id', [runId])).rows.map((r: any) => String(r.seen));
    return { charge: execs.filter((t) => t === 'charge').length, pay: execs.filter((t) => t === 'pay').length, seen };
  } finally { await pool.end(); }
}
const probe = async (db: Db) => { const p = helperPool(db.url); try { for (const s of ['CREATE TABLE IF NOT EXISTS sib_execs (id bigserial PRIMARY KEY, run_id text NOT NULL, tool text NOT NULL, key text, pid int NOT NULL)', 'CREATE TABLE IF NOT EXISTS sib_seen (id bigserial PRIMARY KEY, run_id text NOT NULL, pid int NOT NULL, seen text NOT NULL)']) await p.query(s); } finally { await p.end(); } };

describe.skipIf(!PG_BASE)('X1 · real processes: the approval of the sibling through each re-entry door, and a kill after it', () => {
  for (const entry of ['runDurable', 'resumeRun', 'createGnl'] as const) {
    for (const kill of [false, true]) {
      it(`${entry}${kill ? ' · SIGKILL after the approval, before the step result is recorded, then a takeover' : ''}: the run completes with charge's recorded final error (with the count) and pay's result; charge ${MAX} bodies, pay 1`, { timeout: 150_000 }, async () => {
        const db = freshDb(); dbs.push(db);
        const runId = `x1p-${entry}-${kill}-${process.pid}-${seq}`;
        const first = await turn(db, { runId, entry: entry === 'resumeRun' ? 'runDurable' : entry, start: true });
        const payId = (first.result?.interrupts ?? []).find((i: string) => i.startsWith('call-pay'));
        expect(payId, `setup: the run suspends on pay's approval: ${JSON.stringify(first.result)} ${first.stderr.slice(-300)}`).toBeDefined();
        await probe(db);
        expect(await read(db, runId), 'setup: charge made all its attempts, pay waits').toMatchObject({ charge: MAX, pay: 0 });
        const approvals = { [payId]: true };
        let last: Exit;
        if (kill) {
          // The process dies in the model call that would receive the step's results (when the engine gets that far:
          // today the continuation is refused before it does, which the assertions below report).
          last = await turn(db, { runId, entry, approvals, kill: true });
          if (last.signal === 'SIGKILL') last = await turn(db, { runId, entry, approvals, kill: true });
        } else {
          last = await turn(db, { runId, entry, approvals });
        }
        const after = await read(db, runId);
        console.log(`[x1p] ${entry} kill=${kill} result=${JSON.stringify(last.result)} charge=${after.charge} pay=${after.pay} seen=${after.seen.at(-1)}`);
        expect(last.result?.name, `the continuation threw ${last.result?.name} at the run (X1): ${last.result?.message}`).not.toBe('RetryLimitExceededError');
        expect(last.result?.ok, `the continuation finishes the run: ${JSON.stringify(last.result)}`).toBe(true);
        const told = after.seen.at(-1) ?? '';
        expect(told, 'the model received charge\'s recorded error').toMatch(/refused/);
        expect(counted(told), `with the attempt count: ${told}`).toBe(true);
        expect(told, 'together with pay\'s result').toMatch(/bank/);
        expect({ charge: after.charge, pay: after.pay }, 'bodies overall').toEqual({ charge: MAX, pay: 1 });
        expect((await observe(db, runId)).status, 'the run is completed').toBe('completed');
      });
    }
  }
});
