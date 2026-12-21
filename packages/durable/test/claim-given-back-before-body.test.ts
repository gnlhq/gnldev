// A storage error after a tool's claim and before its body: the claim is given back.
//
// A durable tool claims its record ('running') and then does more storage work before it calls the
// tool: the duplicate marker, the cross-run owner, a spent approval. If one of those reads or writes
// failed (a serialization failure under SERIALIZABLE, a dropped connection), the call threw — and the
// 'running' claim stayed. The tool never ran, yet every later attempt on that record was refused as
// "being executed by another executor" until the claim expired, and after that it counted as a crash
// that "MAY have already run", so a side effect needed recover(), idempotent: true or a human.
// Measured on every store: executions 0, record 'running', the retry threw RunBusyError.
//
// The body had provably not started, so nothing can have happened. The claim is now given back: the
// record returns to what it was before this call claimed it (no record reads as none; a failed or
// crashed earlier attempt stays failed or crashed, with its counter), and a retry runs the tool once.
// An error AFTER the body started is the opposite case — the effect may have happened — and is left
// exactly as it was: 'running', never re-run silently. Postgres runs when GNL_PG_URL is set.
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import { durableTool } from '../src/durable-tool.js';
import { InMemoryStorage, RunBusyError, OutcomeUnknownError, declareInDoubtNotDone, type Storage } from '../src/index.js';
import { SqliteStorage } from '../src/sqlite-storage.js';
import { PostgresStorage } from '../src/postgres-storage.js';
import type { DurableCtx, Journal } from '../src/journal.js';
import { scopeOf } from '../src/store-scope.js';
import { hookCalls } from './fixtures/hook-writes.js';
import { readToolEntry } from './store-seed.js';

beforeAll(() => { vi.spyOn(console, 'warn').mockImplementation(() => {}); });
const ends: Array<() => Promise<unknown>> = [];
afterAll(async () => { for (const e of ends.reverse()) await e(); });

const PG_URL = process.env.GNL_PG_URL;
// No pg-mem row. Every scenario here retries over a claim given back, and pg-mem answers `true` to a
// lost `putIfAbsent` (INSERT … ON CONFLICT DO NOTHING reports a row either way — testing.ts
// `exactClaim`): the retry "claimed" a record it never wrote, so 5 of these 6 scenarios passed on a
// claim that did not exist, and the sixth went red whenever its body started late enough for the
// attempt to prove its claim (Attempt.assertHeld) — the proof found the phantom and refused to run.
// Measured: pg-mem red 12/12 under 12 parallel copies, real Postgres green 12/12 under the same load
// (raporlar/2026-10-12-flake). The Postgres row is the real one, run by scripts/check-real-backends.mjs
// and the CI Postgres job.
const STORES: Array<[string, () => Promise<Storage>]> = [
  ['in-memory', async () => new InMemoryStorage()],
  ['sqlite', async () => new SqliteStorage(':memory:')],
];
if (PG_URL) {
  STORES.push(['postgres (real)', async () => {
    const pg = (await import('pg')).default;
    const admin = new pg.Client({ connectionString: PG_URL });
    await admin.connect();
    const db = `claim_back_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    await admin.query(`CREATE DATABASE ${db}`);
    const url = new URL(PG_URL); url.pathname = `/${db}`;
    const s = new PostgresStorage({ connectionString: url.toString() });
    ends.push(async () => { await s.close(); await admin.query(`DROP DATABASE IF EXISTS ${db}`); await admin.end(); });
    return s;
  }]);
}

const KEY = 'call-1';
const serializationFailure = () => Object.assign(new Error('could not serialize access due to read/write dependencies among transactions'), { code: '40001' });

/**
 * ONE injected failure, hooked in place on the journal's store, set AFTER the call's claim landed: `after` names the
 * store operations whose `taken` answer arms the trap (the call row's take, the window row's take), `failOn` picks the
 * store operation that throws, once. (A wrapper around the journal is not a made object and has no store port.)
 */
async function failOnceAfterClaim(journal: Journal, opts: {
  failOn: (name: string, input: Record<string, unknown> | undefined) => boolean;
  after?: readonly string[];
}): Promise<{ journal: Journal; injected: () => number }> {
  const arms = opts.after ?? ['toolCalls.takeClaim', 'toolCalls.takeWindow'];
  let armed = arms.length === 0; // no claim to wait for: the trap is set at once
  let injected = 0;
  await hookCalls(journal, async (c, next) => {
    if (c.source !== 'store') return next();
    if (armed && injected === 0 && opts.failOn(c.name, c.input)) { injected++; throw serializationFailure(); }
    const out = await next();
    if (!armed && arms.includes(c.name) && (out as { outcome?: string } | undefined)?.outcome === 'taken') armed = true;
    return out;
  }, { scopeOf });
  return { journal, injected: () => injected };
}

function charge() {
  let executions = 0;
  const tool = { sideEffect: true, execute: async (args: { amount: number }) => { executions++; return { chargeId: `ch_${executions}`, amount: args.amount }; } };
  return { tool, executions: () => executions };
}

// A call's record as the store keeps it (`readRun`'s entry of the call), its status.
const statusOf = async (journal: Journal, key: string) => ((await readToolEntry(journal as never, key.split(':tool:')[0]!, key)) as { status?: string } | undefined)?.status;

describe.each(STORES)('a storage error between the claim and the body — %s', (_name, make) => {
  it('the duplicate-marker read fails after the claim: the error surfaces, the claim is given back, a retry runs it once', async () => {
    const storage = await make();
    const runId = 'r-dup';
    // The duplicate marker's read on the store, after the claim.
    const f = await failOnceAfterClaim(storage.runs, { failOn: (name) => name === 'toolCalls.readSide' });
    const { tool, executions } = charge();
    const call = (journal: Journal) => durableTool(tool as any, { journal, runId } as DurableCtx, 'charge').execute!({ amount: 20 }, { toolCallId: KEY } as any);

    await expect(call(f.journal)).rejects.toThrow(/could not serialize access/);
    expect(f.injected()).toBe(1);
    expect(executions()).toBe(0);
    expect(await statusOf(storage.runs, `${runId}:tool:${KEY}`)).not.toBe('running');

    expect(await call(storage.runs)).toEqual({ chargeId: 'ch_1', amount: 20 });
    expect(executions()).toBe(1);
    expect(await statusOf(storage.runs, `${runId}:tool:${KEY}`)).toBe('succeeded');
    // And it stays exactly-once: the same call again replays.
    expect(await call(storage.runs)).toEqual({ chargeId: 'ch_1', amount: 20 });
    expect(executions()).toBe(1);
  });

  it('a cross-run claim whose owner write fails: after the claim would have expired, the retry runs it once (not "may have run")', async () => {
    const storage = await make();
    // The cross-run owner is written WITH the window row's take, in one transaction: no step lies between a cross-run claim
    // and its body, and an owner write cannot fail apart from the claim. The storage error lands on the take itself: the
    // transaction is rolled back, so no 'running' claim is left behind to read as a crash that may have run.
    const f = await failOnceAfterClaim(storage.runs, { after: [], failOn: (name) => name === 'toolCalls.takeWindow' });
    const { tool, executions } = charge();
    Object.assign(tool, { idempotencyWindow: 'cross-run', claimTtlMs: 30 });
    const call = (journal: Journal, runId: string, toolCallId: string) =>
      durableTool(tool as any, { journal, runId } as DurableCtx, 'charge').execute!({ amount: 7 }, { toolCallId } as any);

    await expect(call(f.journal, 'r-x1', 'c1')).rejects.toThrow(/could not serialize access/);
    expect(f.injected()).toBe(1);
    expect(executions()).toBe(0);
    await new Promise((r) => setTimeout(r, 60)); // past claimTtlMs: a claim left behind would now read as a crash

    expect(await call(storage.runs, 'r-x2', 'c2')).toEqual({ chargeId: 'ch_1', amount: 7 });
    expect(executions()).toBe(1);
    expect(await call(storage.runs, 'r-x3', 'c3')).toEqual({ chargeId: 'ch_1', amount: 7 });
    expect(executions()).toBe(1);
  });

  it('the deliberate re-run of a FAILED side effect ("not done" declared): a storage error before the body puts the failure back as it was, and the retry runs it once', async () => {
    const storage = await make();
    const runId = 'r-failed';
    const toolKey = `${runId}:tool:${KEY}`;
    // The earlier attempt: a side effect that threw (the engine writes its failed record on the store).
    let failing = true;
    const { tool, executions } = charge();
    const body = tool.execute;
    tool.execute = async (a: { amount: number }) => { if (failing) throw new Error('timeout'); return body(a); };
    const call = (journal: Journal, approvals?: Record<string, boolean>) =>
      durableTool(tool as any, { journal, runId, approvals } as unknown as DurableCtx, 'charge')
        .execute!({ amount: 5 }, { toolCallId: KEY } as any);
    await expect(call(storage.runs)).rejects.toThrow(/timeout/);
    failing = false;
    // The earlier failure asks the outcome question — with or without an approval (R12: an approval is no answer).
    await expect(call(storage.runs)).rejects.toBeInstanceOf(OutcomeUnknownError);
    await expect(call(storage.runs, { [KEY]: true })).rejects.toBeInstanceOf(OutcomeUnknownError);
    expect(executions()).toBe(0);
    // Only the answer "it did not happen" lets the call run again.
    const failed = (await readToolEntry(storage.runs, runId, toolKey)) as any;
    expect(failed.status).toBe('failed');
    expect(await declareInDoubtNotDone(storage.runs, { runId, key: toolKey, status: 'failed', attempts: failed.attempts ?? 1, record: failed }, { by: 'operator' })).toBe(true);
    const before = await readToolEntry(storage.runs, runId, toolKey);
    // The storage error lands on the duplicate marker the attempt claims after the call: between the claim and the body.
    const f = await failOnceAfterClaim(storage.runs, { failOn: (name) => name === 'toolCalls.claimSide' });

    await expect(call(f.journal)).rejects.toThrow(/could not serialize access/);
    expect(f.injected()).toBe(1);
    expect(executions()).toBe(0);
    expect(await readToolEntry(storage.runs, runId, toolKey)).toEqual(before);
    // The answer is still on the record, so the retry runs the call once.
    expect(await call(storage.runs)).toEqual({ chargeId: 'ch_1', amount: 5 });
    expect(executions()).toBe(1);
  });

  it('lookup() says the effect exists and its terminal write fails: the body is NOT run, and a retry still answers from lookup', async () => {
    const storage = await make();
    const runId = 'r-lookup';
    const toolKey = `${runId}:tool:${KEY}`;
    // The terminal write is the store's `endCall` of a success.
    const f = await failOnceAfterClaim(storage.runs, { failOn: (name, input) => name === 'toolCalls.endCall' && (input?.ending as { state?: string } | undefined)?.state === 'succeeded' });
    const { tool, executions } = charge();
    let lookups = 0;
    Object.assign(tool, { lookup: async () => { lookups++; return { exists: true, output: { chargeId: 'ch_existing', amount: 3 } }; } });
    const call = (journal: Journal) => durableTool(tool as any, { journal, runId } as DurableCtx, 'charge').execute!({ amount: 3 }, { toolCallId: KEY } as any);

    await expect(call(f.journal)).rejects.toThrow(/could not serialize access/);
    expect(f.injected()).toBe(1);
    expect(executions()).toBe(0);                 // the effect exists downstream: firing it again is a second charge
    expect(await call(storage.runs)).toEqual({ chargeId: 'ch_existing', amount: 3 });
    expect(executions()).toBe(0);
    expect(lookups).toBe(2);
  });

  it('a concurrent duplicate BLOCKED by the guard leaves no running claim: replayed, it answers the same block, and runs nothing', async () => {
    const storage = await make();
    const runId = 'r-dupblock';
    let executions = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let entered!: () => void;
    const inBody = new Promise<void>((r) => { entered = r; });
    const tool = { sideEffect: true, execute: async (a: { amount: number }) => { executions++; entered(); await gate; return { chargeId: `ch_${executions}`, amount: a.amount }; } };
    const ctx = { journal: storage.runs, runId, limits: { sideEffectDuplicates: 'block' } } as unknown as DurableCtx;
    const call = (toolCallId: string) => durableTool(tool as any, ctx, 'charge').execute!({ amount: 4 }, { toolCallId } as any);
    const first = call('c-first');
    await inBody;                                                   // the first holds the duplicate marker, in its body
    const blocked = await call('c-twin');
    expect((blocked as { __gnl_limit_exceeded?: { kind: string } }).__gnl_limit_exceeded?.kind).toBe('duplicateSideEffect');
    release();
    await first;
    expect(executions).toBe(1);
    expect(await statusOf(storage.runs, `${runId}:tool:c-twin`)).not.toBe('running');
    const again = await call('c-twin');                             // a resume replays the twin's call
    expect((again as { __gnl_limit_exceeded?: unknown }).__gnl_limit_exceeded).toBeDefined();
    expect(executions).toBe(1);
  });

  it('an error AFTER the body started: the claim stays, nothing is re-run, the success lands once the store takes it', async () => {
    const storage = await make();
    const runId = 'r-after';
    const toolKey = `${runId}:tool:${KEY}`;
    // The success is the store's `endCall` over the attempt's own claim.
    const f = await failOnceAfterClaim(storage.runs, { failOn: (name, input) => name === 'toolCalls.endCall' && (input?.ending as { state?: string } | undefined)?.state === 'succeeded' });
    const { tool, executions } = charge();
    const call = (journal: Journal) => durableTool(tool as any, { journal, runId } as DurableCtx, 'charge').execute!({ amount: 9 }, { toolCallId: KEY } as any);

    // The effect happened and its record did not land: not a failed call (liveness-audit D3). The call leaves
    // as LivenessUnavailableError (a detached run is released, the model is not told the tool failed), the
    // store's error its `cause`, and the success is kept being written until it lands.
    const err = await call(f.journal).then(() => undefined, (e: unknown) => e as Error & { cause?: Error });
    expect(err?.name).toBe('LivenessUnavailableError');
    expect(String(err?.cause?.message)).toMatch(/could not serialize access/);
    expect(f.injected()).toBe(1);
    expect(executions()).toBe(1);
    for (let i = 0; i < 200 && (await statusOf(storage.runs, toolKey)) !== 'succeeded'; i++) await new Promise((r) => setTimeout(r, 25));
    expect(await statusOf(storage.runs, toolKey), 'the success landed').toBe('succeeded');
    // The call is answered from its record: never re-run.
    await call(storage.runs);
    expect(executions()).toBe(1);
  });
}, 60_000);
