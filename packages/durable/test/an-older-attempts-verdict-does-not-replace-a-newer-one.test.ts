// A run's outcome is the verdict of its newest attempt. Measured on 0.11.1 with Postgres: worker A's
// model call fails (401), A frees the run, and its 'failed' write is slow; worker B runs the same run
// meanwhile and completes it — then A's write lands and the run reads 'failed', permanently. The
// verdict was dated by the store's clock at the moment it was WRITTEN, so the older attempt's late
// write looked like the newest news. In-memory and Sqlite stores, which have no shared clock, dated
// it when it was decided and were right by accident.
//
// Each verdict now carries the instant its attempt began, on the same clock; an older attempt's
// verdict never replaces a newer attempt's record. Postgres runs when GNL_PG_URL is set.
import { describe, it, expect, afterAll } from 'vitest';
import { InMemoryStorage, runDurable, streamDurable, readRunOutcome, type Storage } from '../src/index.js';
import { completeRunOnStore, failRunOnStore } from '../src/outcome.js';
import { scopeOf } from '../src/store-scope.js';
import { SqliteStorage } from '../src/sqlite-storage.js';
import { PostgresStorage } from '../src/postgres-storage.js';
import { admitIn, STAFF } from '../src/run-identity.js';
import { createMockModel, finalTextResult } from './mock.js';

const ends: Array<() => Promise<unknown>> = [];
afterAll(async () => { for (const e of ends.reverse()) await e(); });

const PG_URL = process.env.GNL_PG_URL;
const STORES: Array<[string, () => Promise<Storage>]> = [
  ['in-memory', async () => new InMemoryStorage()],
  ['sqlite', async () => new SqliteStorage(':memory:')],
];
if (PG_URL) {
  let shared: PostgresStorage | undefined;
  STORES.push(['postgres (real)', async () => {
    if (!shared) { shared = new PostgresStorage({ connectionString: PG_URL }); const s = shared; ends.push(() => s.close()); }
    return shared;
  }]);
}
const unique = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const gate = () => { let open!: () => void; const p = new Promise<void>((r) => { open = r; }); return { p, open }; };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const status = async (s: Storage, runId: string) => (await readRunOutcome(s.runs as never, runId))?.status;
const unauthorized = () => Object.assign(new Error('401 Unauthorized'), { name: 'AI_APICallError', statusCode: 401, isRetryable: false });

/** Worker A's write of its failure: once A has failed, the store's "fail" waits until `release` opens (a slow write, a stall).
 *  `failed` opens when A's model call has thrown: B starts only after it, so A is the older attempt even on a slow machine. */
async function slowAfterFailure(journal: object, release: Promise<void>) {
  const failed = gate();
  const state = { failed: false, fail: () => { state.failed = true; failed.open(); }, hasFailed: failed.p };
  const { store } = await scopeOf(journal, 'slowAfterFailure');
  const real = store.steps.failRun.bind(store.steps);
  store.steps.failRun = (async (i: never) => { await release; return real(i); }) as typeof store.steps.failRun;
  return { view: journal, state };
}

describe.each(STORES)('an older attempt\'s verdict does not replace a newer one, %s', (_n, make) => {
  it('A fails and writes late; B completes the run meanwhile — the run reads completed', async () => {
    const s = await make();
    const runId = `v1-${unique()}`;
    const bDone = gate();
    const a = await slowAfterFailure(s.runs, bDone.p);
    const aRun = runDurable({ runId, journal: a.view, model: createMockModel(async () => { a.state.fail(); throw unauthorized(); }), prompt: 'x', maxRetries: 0 } as never).catch((e: Error) => e);
    await a.state.hasFailed;
    await sleep(200);
    await runDurable({ runId, journal: s.runs, model: createMockModel(async () => finalTextResult('ok')), prompt: 'x' } as never);
    expect(await status(s, runId)).toBe('completed');
    bDone.open();
    expect(await aRun).toBeInstanceOf(Error);
    expect(await status(s, runId)).toBe('completed');
  });

  it('A fails and writes late while B is still running — the run reads running, then completed', async () => {
    const s = await make();
    const runId = `v2-${unique()}`;
    const aWrites = gate(); const bMayFinish = gate();
    const a = await slowAfterFailure(s.runs, aWrites.p);
    const aRun = runDurable({ runId, journal: a.view, model: createMockModel(async () => { a.state.fail(); throw unauthorized(); }), prompt: 'x', maxRetries: 0 } as never).catch((e: Error) => e);
    await a.state.hasFailed;
    await sleep(200);
    const bAsked = gate();
    const bRun = runDurable({ runId, journal: s.runs, model: createMockModel(async () => { bAsked.open(); await bMayFinish.p; return finalTextResult('ok'); }), prompt: 'x' } as never);
    await bAsked.p;
    expect(await status(s, runId)).toBe('running');
    aWrites.open();
    await aRun;
    expect(await status(s, runId), "the older attempt's failure does not end the newer attempt").toBe('running');
    bMayFinish.open();
    await bRun;
    expect(await status(s, runId)).toBe('completed');
  });

  it('the stream path: A\'s stream fails and writes late; B completes — the run reads completed', async () => {
    const s = await make();
    const runId = `v3-${unique()}`;
    const bDone = gate();
    const a = await slowAfterFailure(s.runs, bDone.p);
    const aStream = await streamDurable({ runId, journal: a.view, model: createMockModel(async () => { a.state.fail(); throw unauthorized(); }), prompt: 'x', maxRetries: 0 } as never);
    const aRead = (async () => { try { for await (const _ of aStream.fullStream) { /* drain */ } } catch { /* the failure */ } })();
    await a.state.hasFailed;
    await sleep(200);
    await runDurable({ runId, journal: s.runs, model: createMockModel(async () => finalTextResult('ok')), prompt: 'x' } as never);
    bDone.open();
    await aRead;
    await sleep(100);
    expect(await status(s, runId)).toBe('completed');
  });

  // Decided rule (`completeRunOnStore`, outcome.ts): a whole answer ends a run that another attempt recorded `failed` too (the failure was one
  // call's, the answer is the run's), so an older attempt's late completion answers and the run reads `completed`. A completed answer and a cancel
  // are not replaced.
  async function twoAttempts(s: Storage, runId: string) {
    const j = s.runs as never;
    const first = (await admitIn(j, { runId, caller: STAFF, kind: 'agent', newRun: true })).attemptEpoch;
    const second = (await admitIn(j, { runId, caller: STAFF, kind: 'agent' })).attemptEpoch;
    expect(second).toBeGreaterThan(first);
    return { j, first, second };
  }

  it('an older attempt\'s late whole answer ends a run that a newer attempt recorded failed: it answers and reads completed', async () => {
    const s = await make();
    const runId = `v4-${unique()}`;
    const { j, first, second } = await twoAttempts(s, runId);
    expect(await failRunOnStore(j, runId, second, new Error('x'))).toBe('failed');
    expect(await status(s, runId)).toBe('failed');
    expect(await completeRunOnStore(j, runId, first)).toBe('completed');
    expect(await status(s, runId)).toBe('completed');
  });

  it('an older attempt\'s late failure does not replace a completed answer', async () => {
    const s = await make();
    const runId = `v4b-${unique()}`;
    const { j, first, second } = await twoAttempts(s, runId);
    expect(await completeRunOnStore(j, runId, second)).toBe('completed');
    expect(await failRunOnStore(j, runId, first, new Error('x'))).not.toBe('failed');
    expect(await status(s, runId)).toBe('completed');
  });

  it('a late whole answer of an older attempt does not replace a cancel', async () => {
    const s = await make();
    const runId = `v4c-${unique()}`;
    const { j, first } = await twoAttempts(s, runId);
    const sc = await scopeOf(j, 'cancelCase');
    await sc.store.cancel.cancelRun({ ...sc.at, runId, reason: 'stop' } as never);
    expect(await status(s, runId)).toBe('canceled');
    expect(await completeRunOnStore(j, runId, first)).not.toBe('completed');
    expect(await status(s, runId)).toBe('canceled');
  });

  it('control: a run that failed is resumed and succeeds — it reads completed', async () => {
    const s = await make();
    const runId = `v5-${unique()}`;
    await runDurable({ runId, journal: s.runs, model: createMockModel(async () => { throw unauthorized(); }), prompt: 'x', maxRetries: 0 } as never).catch(() => undefined);
    expect(await status(s, runId)).toBe('failed');
    await runDurable({ runId, journal: s.runs, model: createMockModel(async () => finalTextResult('ok')), prompt: 'x' } as never);
    expect(await status(s, runId)).toBe('completed');
  });
});
