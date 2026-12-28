// Every late report is written through ONE fenced writer (call-outcome.ts `keepLateReport`): written,
// then the fence is read — the writer's run deleted (its own fence, its parent's: the erasure rule's
// lineage), or the call's record gone (a thread's or a request's deletion took it) — and a report
// written for an erased owner is taken back. And the deletion that takes a window's record takes its
// late reports (siblings of release audit B6).
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { InMemoryStorage, user, purgeRun, purgeThread, type Journal } from '../../src/index.js';
import { SqliteStorage } from '../../src/sqlite-storage.js';
import { PostgresStorage } from '../../src/postgres-storage.js';
import { scopeOf } from '../../src/store-scope.js';
import { seedRun } from '../store-seed.js';
import { requestWindow, threadWindow, windowOnStore } from '../store-window-rows.js';
import { wcall, ageWindow, hash } from '../store/tool-calls/window-fixture.js';
import { ageClaim } from '../store/tool-calls/fixture.js';

beforeAll(() => { vi.spyOn(console, 'warn').mockImplementation(() => {}); });
const unique = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const text = (v: unknown) => JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? String(x) : x));

const ends: Array<() => Promise<unknown>> = [];
afterAll(async () => { for (const e of ends.reverse()) await e(); });
const PG_URL = process.env.GNL_PG_URL;
const STORES: Array<[string, () => Promise<any>]> = [['in-memory', async () => new InMemoryStorage()], ['sqlite', async () => new SqliteStorage(':memory:')]];
if (PG_URL) {
  STORES.push(['postgres (real)', async () => {
    const s = new PostgresStorage({ connectionString: PG_URL });
    ends.push(() => s.close());
    await s.init?.();
    return s;
  }]);
}

const TTL = 60_000;
const owner = { kind: 'system' as const, subjectId: null, orgId: null };

/** A call `call-1` of `runId`: attempt A took its claim and went quiet, attempt B took it over and holds it live. `a` and `b` are their holders. */
async function twoAttempts(journal: Journal, runId: string, birth: { mint?: boolean; parentRunId?: string } = {}) {
  const s = await scopeOf(journal, 'twoAttempts');
  const epoch = await seedRun(journal, runId, birth);
  const call = { callId: `c-${runId}-call-1`, toolCallId: 'call-1', toolName: 'effect', callAddress: `${runId}:tool:call-1`, argsHash: hash(7), sideEffect: true, idempotencyKey: `${runId}:call-1` };
  const take = async (n: number, over?: { state: string; claimEpoch: number }) => {
    const taken: any = await s.store.toolCalls.takeClaim({ ...s.at, runId, attemptEpoch: epoch, call, claimTtlMs: TTL, holdId: `h-${call.callId}-${n}`, ...(over ? { over } : {}) } as never);
    if (taken.outcome !== 'taken') throw new Error(`the claim was not taken: ${text(taken)}`);
    return taken.holder;
  };
  const a = await take(1);
  await ageClaim(s.store, s.at.orgId ?? '', call.callId, 2 * TTL);
  const seen: any = await s.store.toolCalls.readCall({ ...s.at, callId: call.callId } as never);
  const b = await take(2, { state: seen.state, claimEpoch: seen.claimEpoch });
  const end = (runId_: string, holder: unknown, ending: unknown) => s.store.toolCalls.endCall({ ...s.at, runId: runId_, holder, ending } as never) as Promise<any>;
  const row = () => s.store.toolCalls.readCall({ ...s.at, callId: call.callId } as never) as Promise<any>;
  const lateReports = async () => (await s.store.toolCalls.readLateReports({ ...s.at, callId: call.callId } as never) as any[]).map((r) => r.result);
  return { a, b, end, row, lateReports };
}

/** The window `key` taken by each run of `runs` in turn, each later one over the one before (gone quiet). */
async function windowInTurn(journal: Journal, key: ReturnType<typeof requestWindow>, runs: string[]) {
  const s = await scopeOf(journal, 'windowInTurn');
  const held: Array<{ runId: string; call: ReturnType<typeof wcall>; stamp: any }> = [];
  for (const [i, runId] of runs.entries()) {
    const epoch = await seedRun(journal, runId);
    const call = wcall(runId, epoch, 't1', { toolName: key.toolName, argsHash: key.digest as never });
    let over: { rev: bigint; takeover: boolean; attempts: number } | undefined;
    if (i > 0) {
      await ageWindow(s.store, s.at.orgId ?? '', key.toolName, 2 * TTL);
      over = { rev: (await windowOnStore(journal, key))!.rev, takeover: true, attempts: i };
    }
    const taken: any = await s.store.toolCalls.takeWindow({ ...s.at, call, key, owner, holdId: `h-${runId}`, claimTtlMs: TTL, ...(over ? { over } : {}) } as never);
    if (taken.outcome !== 'taken') throw new Error(`the window was not taken by ${runId}: ${text(taken)}`);
    held.push({ runId, call, stamp: taken.stamp });
  }
  const end = (h: (typeof held)[number], ending: unknown) => s.store.toolCalls.endWindow({ ...s.at, call: h.call, key, owner, stamp: h.stamp, ending } as never) as Promise<any>;
  const reports = async () => (await s.store.toolCalls.readWindowLateReports({ ...s.at, key } as never)).map((r: any) => r.result);
  return { held, end, reports };
}

describe.each(STORES)('late reports and erasure (%s)', (_n, make) => {
  it("a background task's late report, written as its parent is erased, is taken back (the erasure rule's lineage)", async () => {
    const storage = await make();
    const journal = storage.runs as Journal & Record<string, any>;
    const s = await scopeOf(journal, 'task');
    const parent = `p-late-${unique()}`;
    const task = `task:${parent}:call-1`;
    await seedRun(journal, parent, { caller: user('alice') });
    const c = await twoAttempts(journal, task, { mint: true, parentRunId: parent }); // the engine begins a task: its mark
    expect(await c.end(task, c.b, { state: 'succeeded', result: 'by B' }), 'setup: B settles the call').toMatchObject({ outcome: 'written' });
    expect((await c.row())?.state, 'setup: the task has its call').toBe('succeeded');
    // The parent's deletion takes the parent and its task with it, before A's report lands.
    await purgeRun(journal as any, parent, undefined, { allowUnfinished: true });
    expect(await c.row(), "the task's call went with its parent").toBeUndefined();
    expect(await c.end(task, c.a, { state: 'succeeded', result: 'secret by A' }), 'the report finds no run to be kept for').toEqual({ outcome: 'no-run' });
    expect(await c.lateReports()).toEqual([]);
    expect(await s.store.toolCalls.listRunCalls({ ...s.at, runId: task } as never)).toEqual([]);
  });

  it("a thread-window call's late report, written as the thread is deleted, leaves nothing of the thread", async () => {
    const storage = await make();
    const journal = storage.runs as Journal & Record<string, any>;
    const thread = `t-late-${unique()}`;
    const key = threadWindow(thread, 'effect', hash(7));
    const { held, end, reports } = await windowInTurn(journal, key, [`r-late-${unique()}`]);
    expect(await windowOnStore(journal, key), 'setup: the thread window row exists').toBeDefined();
    await purgeThread(journal as any, thread, { allowInFlight: true });
    expect(await windowOnStore(journal, key), "the thread's deletion took its window record").toBeUndefined();
    expect(await end(held[0]!, { state: 'succeeded', result: 'secret by A', argsHash: key.digest }), 'the late report finds no record to report on').toEqual({ outcome: 'lost' });
    expect(await reports()).toEqual([]);
    expect(await windowOnStore(journal, key)).toBeUndefined();
  });

  it("a request-window call's late report goes with the request's run", async () => {
    const storage = await make();
    const journal = storage.runs as Journal & Record<string, any>;
    const request = `req-late-${unique()}`;
    const key = requestWindow(request, 'effect', hash(7));
    await seedRun(journal, request, { caller: user('alice') });
    const { held, end, reports } = await windowInTurn(journal, key, [request, `other-${unique()}`]);
    expect(await end(held[1]!, { state: 'succeeded', result: 'by B', argsHash: key.digest }), 'setup: B settles the call').toMatchObject({ outcome: 'written' });
    expect(await end(held[0]!, { state: 'succeeded', result: 'secret by A', argsHash: key.digest })).toMatchObject({ outcome: 'late', reportId: expect.any(String) });
    expect(await reports(), 'setup: the late report is kept beside the record').toEqual(['secret by A']);
    await purgeRun(journal as any, request, undefined, { allowUnfinished: true });
    expect(await windowOnStore(journal, key), "the request's window record is gone").toBeUndefined();
    expect(await reports()).toEqual([]);
  });
});
