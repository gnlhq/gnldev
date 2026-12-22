// A call's outcome has one reader (call-outcome.ts): its record AND the late reports kept beside it,
// found by the record's key. An attempt that finished its body after it lost the call kept its success
// there; every reader that decides what happened to the call reads it — the claim loop of ANOTHER run
// reaching the same window record, the unwind, a background task's ending — and a late success never
// replaces an answer the run was already given (siblings of release audit B5/B6 and its window hypothesis).
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { tool } from 'ai';
import { z } from 'zod';
import { InMemoryStorage, runKeys, compensateRun, streamDurable, installProcessLiveness, processLiveness, type Journal, type ProcessLiveness } from '../../src/index.js';
import { SqliteStorage } from '../../src/sqlite-storage.js';
import { PostgresStorage } from '../../src/postgres-storage.js';
import { scopeOf } from '../../src/store-scope.js';
import { seedRun } from '../store-seed.js';
import { argsHash } from '../../src/hash.js';
import { requestWindow, threadWindow, windowOnStore } from '../store-window-rows.js';
import { wcall } from '../store/tool-calls/window-fixture.js';
import { ageClaim } from '../store/tool-calls/fixture.js';
import { taskOutcome } from '../../src/deferred.js';

beforeAll(() => { vi.spyOn(console, 'warn').mockImplementation(() => {}); });
afterEach(() => installProcessLiveness(undefined));

const ends: Array<() => Promise<unknown>> = [];
afterAll(async () => { for (const e of ends.reverse()) await e(); });
const PG_URL = process.env.GNL_PG_URL;
const STORES: Array<[string, () => Promise<any>]> = [['in-memory', async () => new InMemoryStorage()], ['sqlite', async () => new SqliteStorage(':memory:')]];
if (PG_URL) {
  STORES.push(['postgres (real)', async () => {
    // A real database has a liveness of its own, which the installed stand-in never replaces: the store's liveness IS the test's installed one.
    const liveness = { get id() { return processLiveness()?.id ?? 'none'; }, isAlive: async (x: string) => (await processLiveness()?.isAlive(x)) ?? false, confirm: async () => true, close: async () => {} } as any;
    const s = new PostgresStorage({ connectionString: PG_URL, liveness });
    ends.push(() => s.close());
    await s.init?.();
    return s;
  }]);
}
const TTL = 60_000;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const unique = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
async function until(what: string, ok: () => Promise<boolean> | boolean, ms = 8_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await ok())) { if (Date.now() > end) throw new Error(`timed out: ${what}`); await sleep(15); }
}

/**
 * A call `call-1` of `runId` on the store: attempt A took its claim and went quiet, attempt B took it over and holds it live
 * (A's claim aged past its renewal). `a` and `b` are their holders; `end` is how the store reads and ends the call.
 */
async function twoAttempts(journal: Journal, runId: string, toolName: string, birth: { mint?: boolean } = {}) {
  const s = await scopeOf(journal, 'twoAttempts');
  const epoch = await seedRun(journal, runId, birth); // a task is begun by the engine: its mint mark
  const call = { callId: `c-${runId}-call-1`, toolCallId: 'call-1', toolName, callAddress: `${runId}:tool:call-1`, argsHash: '0000000000000007', sideEffect: true, idempotencyKey: `${runId}:call-1` };
  const take = async (n: number, over?: { state: string; claimEpoch: number }) => {
    const taken: any = await s.store.toolCalls.takeClaim({ ...s.at, runId, attemptEpoch: epoch, call, claimTtlMs: TTL, holdId: `h-${call.callId}-${n}`, ...(over ? { over } : {}) } as never);
    if (taken.outcome !== 'taken') throw new Error(`the claim was not taken: ${JSON.stringify(taken)}`);
    return taken.holder;
  };
  const a = await take(1);
  await ageClaim(s.store, '', call.callId, 2 * TTL);
  const seen: any = await s.store.toolCalls.readCall({ ...s.at, callId: call.callId } as never);
  const b = await take(2, { state: seen.state, claimEpoch: seen.claimEpoch });
  const end = (holder: unknown, ending: unknown) => s.store.toolCalls.endCall({ ...s.at, runId, holder, ending } as never) as Promise<any>;
  const row = () => s.store.toolCalls.readCall({ ...s.at, callId: call.callId } as never) as Promise<any>;
  const lateReports = () => s.store.toolCalls.readLateReports({ ...s.at, callId: call.callId } as never) as Promise<any[]>;
  return { a, b, end, row, lateReports };
}

function liveOnly(id: string): ProcessLiveness {
  return { id, isAlive: async (x) => x === id, confirm: async () => true, close: async () => {} };
}

async function setUp(make: () => any, runId = `r-${unique()}`) {
  const storage = await make();
  const journal = storage.runs as Journal & Record<string, any>;
  return { storage, journal, runId };
}

const charge = (compensated: unknown[]) => ({ sideEffect: true, compensate: async (_i: unknown, out: unknown) => { compensated.push(out); return 'refunded'; } }) as any;

describe.each(STORES)('the one reader of a call (%s)', (_n, make) => {
  it('compensateRun undoes a call whose effect a late report proves — with the reported result, not "uncertain"', async () => {
    const { journal, runId } = await setUp(make);
    // Attempt 2 held the call live when attempt 1 reported late; attempt 2 then failed without a result.
    const call = await twoAttempts(journal, runId, 'charge');
    expect(await call.end(call.a, { state: 'succeeded', result: 'charged ch_1' })).toMatchObject({ outcome: 'late' });
    expect(await call.end(call.b, { state: 'failed', error: 'timeout', sideEffect: true })).toMatchObject({ outcome: 'written' });
    const compensated: unknown[] = [];
    const report = await compensateRun(runId, { journal: journal as any, tools: { charge: charge(compensated) } });
    expect({ compensated, entries: report.entries.map((e) => e.status) }).toEqual({ compensated: ['charged ch_1'], entries: ['compensated'] });
  });

  it('a late success never replaces a person\'s "denied" — it is kept beside it, and the unwind undoes the effect', async () => {
    const { journal, runId } = await setUp(make);
    const call = await twoAttempts(journal, runId, 'charge');
    expect(await call.end(call.b, { state: 'denied', result: { denied: true, reason: 'not now' } })).toMatchObject({ outcome: 'written' });
    const wrote = (await call.end(call.a, { state: 'succeeded', result: 'charged ch_1' })).outcome !== 'late';
    const record = await call.row();
    const late = await call.lateReports();
    const compensated: unknown[] = [];
    await compensateRun(runId, { journal: journal as any, tools: { charge: charge(compensated) } });
    expect({ wrote, status: record.state, kept: late[0]?.result, compensated })
      .toEqual({ wrote: false, status: 'denied', kept: 'charged ch_1', compensated: ['charged ch_1'] });
  });

  it("a background task whose call failed beside a late report ended with the effect's result, not as failed", async () => {
    const parent = `p-${unique()}`;
    const task = `task:${parent}:call-1`;
    const { journal } = await setUp(make);
    const call = await twoAttempts(journal, task, 'research', { mint: true });
    await call.end(call.a, { state: 'succeeded', result: 'report on tides' });
    await call.end(call.b, { state: 'failed', error: 'already exists downstream', sideEffect: true });
    expect(await taskOutcome(journal, task, 'call-1')).toEqual({ state: 'completed', output: 'report on tides' });
  });

  it.each([['thread'], ['run']] as const)('a call reaching the same %s-window record settles from its late report — the effect is not run again', async (window) => {
    const storage = await make();
    const journal = storage.runs as Journal & Record<string, any>;
    const d = liveOnly(`D-${unique()}`);
    const alive = new Set<string>([d.id]);
    installProcessLiveness({ ...d, isAlive: async (x) => alive.has(x) });
    const thread = `t-${unique()}`;
    const r1 = `r1-${unique()}`;
    let effects = 0;
    let release!: () => void;
    let entered = false;
    const effect = Object.assign(tool({
      description: 'a side effect', inputSchema: z.object({ order: z.string() }),
      execute: async ({ order }: { order: string }) => {
        if (!entered) { entered = true; await new Promise<void>((r) => { release = r; }); }
        effects++;
        return `done ${order} by A`;
      },
    }), { sideEffect: true, maxRetries: 3, claimTtlMs: TTL, idempotency: 'args', idempotencyWindow: window });
    const run1 = consume(streamDurable({ journal, runId: r1, threadId: thread, model: echoModel('call-1'), tools: { effect }, prompt: 'do it', resourceId: 'alice' } as any));
    await until('A is in the body', () => entered);
    const key = window === 'thread' ? threadWindow(thread, 'effect', argsHash({ order: 'o-1' })) : requestWindow(r1, 'effect', argsHash({ order: 'o-1' }));
    const claimed = await windowOnStore(journal, key);
    expect(claimed).toMatchObject({ state: 'running' });
    // A loses the call: attempt B (a live process) takes the window's row over, as a second attempt's take does.
    alive.add('B');
    const sc = await scopeOf(journal, 'window cell');
    const owner = { kind: 'system' as const, subjectId: null, orgId: null };
    const rB = `rB-${unique()}`;
    const callB = wcall(rB, await seedRun(journal, rB), 'b1', { toolName: 'effect', argsHash: key.digest as never, sideEffect: true });
    const taken: any = await sc.store.toolCalls.takeWindow({ ...sc.at, call: callB, key, owner, holdId: 'h-B', processId: 'B', claimTtlMs: TTL, over: { rev: claimed!.rev, takeover: true, attempts: claimed!.attempts ?? 1 } } as never);
    expect(taken.outcome).toBe('taken');
    // A's body finishes: its success is kept beside the WINDOW's record (B holds the call live).
    release();
    await run1;
    expect({ effects, kept: (await sc.store.toolCalls.readWindowLateReports({ ...sc.at, key } as never)).length }).toEqual({ effects: 1, kept: 1 });
    // B fails without a result (its body found the effect already there downstream).
    alive.delete('B');
    expect((await sc.store.toolCalls.endWindow({ ...sc.at, call: callB, key, owner, stamp: taken.stamp, ending: { state: 'failed', error: 'already exists downstream', attempts: 2, sideEffect: true } } as never) as any).outcome).toBe('written');
    // Another call on the same window: another run on the thread, or another call of run 1's request.
    const r2 = window === 'thread' ? `r2-${unique()}` : r1;
    const text = await consume(streamDurable({ journal, runId: r2, threadId: thread, model: echoModel(window === 'thread' ? 'call-1' : 'call-2'), tools: { effect }, prompt: 'do it', resourceId: 'alice' } as any));
    expect({ effects, sawTheEffect: text.includes('done o-1 by A'), record: (await windowOnStore(journal, key))?.state })
      .toEqual({ effects: 1, sawTheEffect: true, record: 'succeeded' });
  });
});

async function consume(r: Promise<any>): Promise<string> {
  try {
    const s = await r;
    let text = '';
    for await (const part of s.fullStream) if (part.type === 'text-delta') text += part.text ?? part.delta ?? '';
    return text;
  } catch (e) {
    return `threw ${(e as Error).name}: ${(e as Error).message}`;
  }
}

const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 1, text: 1, reasoning: undefined } };
/** Calls `effect({order:'o-1'})` once under `toolCallId`, then answers with what the call returned. */
function echoModel(toolCallId: string): any {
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
              c.enqueue({ type: 'tool-call', toolCallId, toolName: 'effect', input: JSON.stringify({ order: 'o-1' }) });
              c.enqueue({ type: 'finish', finishReason: { unified: 'tool-calls', raw: 'tool-calls' }, usage });
            } else {
              const out = result.output?.value ?? result.output;
              c.enqueue({ type: 'text-start', id: 't' });
              c.enqueue({ type: 'text-delta', id: 't', delta: `saw ${JSON.stringify(out)}` });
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
