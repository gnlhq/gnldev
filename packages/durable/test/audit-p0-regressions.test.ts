// Six defects, found by adversarial audit of the unpushed work, each reproduced by MEASUREMENT before
// being fixed. Each block below reconstructs the auditor's measured scenario, so a regression fails
// the same way the audit did — not a paraphrase of the fix, a replay of the attack.
import { describe, it, expect } from 'vitest';
import { runDurable, streamDurable, InMemoryStorage, listRunsArray, readRunOutcome, runKeys, BasicMemory, RunBusyError, sweepRuns, appendLog } from '../src/index.js';
import { durableTool } from '../src/durable-tool.js';
import { admitIn, STAFF } from '../src/run-identity.js';
import { scopeOf } from '../src/store-scope.js';
import { completeRunOnStore, failRunOnStore, currentAttemptEpoch } from '../src/outcome.js';
import { seedModelStep, seedRun } from './store-seed.js';
import { ageClaim } from './store/tool-calls/fixture.js';
import { hookCalls } from './fixtures/hook-writes.js';
import type { DurableCtx } from '../src/journal.js';
import { tool } from 'ai';
import { z } from 'zod';
import { streamFromGenerate } from './mock.js';

const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
const base = { specificationVersion: 'v2', provider: 'scripted', modelId: 'm', supportedUrls: {}, doStream: async function (this: any, o: any) { return streamFromGenerate(this, o); } };
const good = { ...base, doGenerate: async () => ({ content: [{ type: 'text', text: 'ok' }], finishReason: 'stop', usage, warnings: [] }) } as any;

function sideEffectTool(extra: Record<string, unknown> = {}) {
  let executions = 0;
  const outputs: string[] = [];
  const t = {
    sideEffect: true,
    execute: async () => { executions++; const id = `ch_${executions}`; outputs.push(id); return { chargeId: id }; },
    ...extra,
  };
  return { t, executions: () => executions, outputs };
}

describe('AUDIT-1: a takeover must not clobber a terminal record', () => {
  it('returns the slow worker’s success instead of stamping running over it', async () => {
    // The auditor's interleaving, replayed exactly. The FIRST read of the claim shows a stale
    // 'running' — the staleness verdict says "crashed". But the worker was only SLOW: it finishes and
    // writes 'succeeded' BETWEEN that verdict and the takeover's re-read. The old code handed that
    // fresh success to putIfMatch as `expected`, so the CAS MATCHED it, stamped 'running' over a
    // completed call, re-ran the side effect, and the journal ended holding the duplicate's output
    // with ch_ORIGINAL gone. (Seeding 'succeeded' from the start would NOT test this — the
    // exactly-once gate at the top returns before the takeover branch is ever reached.)
    const journal: any = new InMemoryStorage().runs;
    const runId = 'takeover-1';
    // The slow worker's claim: taken through the store, then its renewal moved into the past (a stale `running` claim).
    const epoch = await seedModelStep(journal, runId, { content: [], finishReason: 'tool-calls' }, { end: 'open' });
    const sc = await scopeOf(journal, 'audit-1');
    const call = { callId: `c-${runId}-call-1`, toolCallId: 'call-1', toolName: 'charge', callAddress: `${runId}:tool:call-1`, argsHash: '0000000000000007', sideEffect: false };
    const slow = await sc.store.toolCalls.takeClaim({ ...sc.at, runId, attemptEpoch: epoch, call, claimTtlMs: 30_000, holdId: 'h-slow' } as never);
    if (slow.outcome !== 'taken') throw new Error(`the claim was not taken: ${JSON.stringify(slow)}`);
    await ageClaim(sc.store, '', call.callId, 120_000);

    // After the staleness verdict, just before the takeover's write, the slow worker completes.
    let finished = false;
    await hookCalls(journal, async (c, next) => {
      if (c.name === 'toolCalls.takeClaim' && !finished && (c.input as any)?.over) {
        finished = true;
        await sc.store.toolCalls.endCall({ ...sc.at, runId, holder: slow.holder, ending: { state: 'succeeded', result: { chargeId: 'ch_ORIGINAL' } } } as never);
      }
      return next();
    }, { scopeOf });

    const { t, executions } = sideEffectTool({ idempotent: true, sideEffect: false });
    const ctx: DurableCtx = { journal, runId } as DurableCtx;
    const out = await durableTool(t as any, ctx, 'charge').execute!({ amount: 1 }, { toolCallId: 'call-1' });

    expect(finished, 'the slow worker finished between the verdict and the takeover').toBe(true);
    expect(out, 'the recorded output is served, not recomputed').toEqual({ chargeId: 'ch_ORIGINAL' });
    expect(executions(), 'the side effect must not run a second time').toBe(0);
    const rec: any = await sc.store.toolCalls.readCall({ ...sc.at, callId: call.callId } as never);
    expect(rec?.state, 'the call stays succeeded').toBe('succeeded');
    expect(JSON.stringify(rec, (_k, v) => (typeof v === 'bigint' ? String(v) : v)), 'the original record survives').toContain('ch_ORIGINAL');
  });
});

describe('AUDIT-2: a failed attempt releases the duplicate marker for real', () => {
  const CALL_A = 'dup-a';
  const CALL_B = 'dup-b';

  function failingThenFine() {
    let executions = 0;
    const t = tool({
      description: 'charge',
      inputSchema: z.object({ amount: z.number() }),
      execute: async () => {
        executions++;
        if (executions === 1) throw new Error('ETIMEDOUT before anything posted');
        return { chargeId: `ch_${executions}` };
      },
    });
    Object.assign(t, { sideEffect: true });
    return { t: t as any, executions: () => executions };
  }

  it("a legitimate retry under 'block' executes — exactly-once had become exactly-zero", async () => {
    const journal = new InMemoryStorage().runs;
    const { t, executions } = failingThenFine();
    const ctx: DurableCtx = { journal, runId: 'dupfix-1', limits: { sideEffectDuplicates: 'block' } } as DurableCtx;
    const wrapped = durableTool(t, ctx, 'charge');

    await wrapped.execute!({ amount: 5 }, { toolCallId: CALL_A }).catch(() => { /* first attempt fails */ });
    expect(executions()).toBe(1);

    // The model re-plans with a fresh toolCallId and identical arguments. The audit measured the old
    // release (`put(dupKey, undefined)`) leaving the row behind, so this claim lost forever and the
    // retry was blocked as a "concurrent duplicate" of an attempt that never succeeded.
    const out: any = await wrapped.execute!({ amount: 5 }, { toolCallId: CALL_B });
    expect(out?.chargeId, 'the retry must execute').toBe('ch_2');
    expect(executions()).toBe(2);
  });

  it('a duplicate AFTER a success is still blocked — the release must not weaken first-wins', async () => {
    const journal = new InMemoryStorage().runs;
    const { t, executions } = failingThenFine();
    const ctx: DurableCtx = { journal, runId: 'dupfix-2', limits: { sideEffectDuplicates: 'block' } } as DurableCtx;
    const wrapped = durableTool(t, ctx, 'charge');

    await wrapped.execute!({ amount: 5 }, { toolCallId: 'a1' }).catch(() => {});
    await wrapped.execute!({ amount: 5 }, { toolCallId: 'a2' }); // succeeds, finalizes the marker
    const dup: any = await wrapped.execute!({ amount: 5 }, { toolCallId: 'a3' });

    expect(executions(), 'the third call must not run the effect').toBe(2);
    expect(dup?.__gnl_limit_exceeded?.kind).toBe('duplicateSideEffect');
  });
});

describe('AUDIT-3: an errored stream reads failed, not completed', () => {
  it('onFinish does not overwrite the failure the error path recorded', async () => {
    const journal = new InMemoryStorage().runs;
    const runId = 'stream-err-1';
    // A model whose stream emits an error part and finishes with finishReason 'error' — the shape of
    // a 429/503 mid-stream. The audit measured outcome writes ["failed","completed"]: recorded, then
    // un-recorded by the success write in onFinish.
    const model = {
      ...base,
      doGenerate: async () => { throw new Error('stream-only'); },
      doStream: async () => ({
        stream: new ReadableStream({
          start(c) {
            c.enqueue({ type: 'stream-start', warnings: [] });
            c.enqueue({ type: 'error', error: new Error('429 rate limited mid-stream') });
            c.enqueue({ type: 'finish', finishReason: 'error', usage });
            c.close();
          },
        }),
      }),
    } as any;

    const res = await streamDurable({ runId, journal, model, prompt: 'x' } as any);
    try { for await (const _ of (res as any).fullStream) { /* consume */ } } catch { /* the error */ }
    // Poll for the async onFinish/onError write rather than sleeping a fixed 50ms: what is waited for
    // is the write landing, not a duration. The deadline still fails the test if the write never
    // happens, which is the regression this guards. (Not a reproduced flake — the sibling case in
    // running-status.test.ts was measured and its fixed sleep held even at 1ms under load.)
    const deadline = Date.now() + 5_000;
    let outcome = await readRunOutcome(journal, runId);
    while (outcome?.status !== 'failed' && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
      outcome = await readRunOutcome(journal, runId);
    }
    expect(outcome?.status, 'measured pre-fix: the final record said completed').toBe('failed');
  });
});

describe('AUDIT-4: a stale failure cannot bury a later success', () => {
  it('the newer verdict stands regardless of write order', async () => {
    const journal = new InMemoryStorage().runs;
    const runId = 'race-1';
    // Worker A began the run (attempt 1); worker B resumed it (attempt 2) and its verdict was written…
    const aEpoch = await seedRun(journal, runId);
    const bEpoch = (await admitIn(journal as any, { runId, caller: STAFF, kind: 'agent' })).attemptEpoch;
    expect(bEpoch, 'the resume is a newer attempt').toBeGreaterThan(aEpoch);
    expect(await completeRunOnStore(journal, runId, bEpoch)).toBe('completed');
    const afterSuccess = await readRunOutcome(journal, runId);
    expect(afterSuccess?.status).toBe('completed');

    // …and worker A's 'failed' write, from the attempt that began earlier, finally lands (GC pause,
    // contended DB). Plain last-writer-wins let it stamp a succeeded run failed, permanently — measured
    // in the audit. (an-older-attempts-verdict-does-not-replace-a-newer-one.test.ts drives it through the engine.)
    const late = await failRunOnStore(journal, runId, aEpoch, new Error('401 invalid api key'));
    expect(['stale', 'yielded'], 'the store answers the older verdict without writing it').toContain(late);

    const final = await readRunOutcome(journal, runId);
    expect(final?.status, 'the stale verdict must lose').toBe('completed');
    expect((await listRunsArray(journal)).find((r) => r.runId === runId)?.status).toBe('completed');
  });
});

describe('AUDIT-5: a thread named after a key kind cannot take the memory keyspace down', () => {
  it('rejects the colliding ids at the boundary', async () => {
    const journal = new InMemoryStorage().runs;
    const memory = new BasicMemory(journal as any);
    // Measured: mem:model:messages parsed as run 'mem' → indexed → sweep deleted EVERY thread.
    await expect(memory.append('model', [{ role: 'user', content: 'hi' }])).rejects.toThrow(/collide/);
    await expect(memory.append('tool', [{ role: 'user', content: 'hi' }])).rejects.toThrow(/collide/);
    // The colliding shape is a SEGMENT named after a key kind, wherever it sits.
    await expect(memory.append('a:model:b', [{ role: 'user', content: 'hi' }])).rejects.toThrow(/collide/);
    await expect(memory.append('org:tool', [{ role: 'user', content: 'hi' }])).rejects.toThrow(/collide/);
    // Colons themselves stay legal — sweepThreads' suffix inference has always supported them (a
    // pre-existing test pins it), so the guard must not ban more than the collision.
    await memory.append('org:user-7', [{ role: 'user', content: 'hi' }]);
    expect((await memory.getMessages('org:user-7')).length).toBe(1);
    // And an ordinary thread that merely CONTAINS the word is untouched.
    await memory.append('model-review-chat', [{ role: 'user', content: 'hi' }]);
    expect((await memory.getMessages('model-review-chat')).length).toBe(1);
  });

  it('the sweep leaves ordinary threads alone', async () => {
    const journal = new InMemoryStorage().runs;
    const memory = new BasicMemory(journal as any);
    await memory.append('u1', [{ role: 'user', content: 'precious' }]);
    await runDurable({ runId: 'r1', journal, model: good, prompt: 'x' } as any);

    await sweepRuns(journal as any, { olderThanMs: 0, now: Date.now() + 60_000 });
    expect((await memory.getMessages('u1')).length, 'memory is not run data').toBe(1);
  });
});

describe('AUDIT-6 (adjacent): a mid-flight fence fills the outcome without burying the survivor', () => {
  it('a fenced-out attempt records failed only while no verdict exists', async () => {
    const journal = new InMemoryStorage().runs;
    // The outcome is a run's record: the runs exist (born) before their attempts write it.
    const e1 = await seedRun(journal, 'fence-1');
    const e2 = await seedRun(journal, 'fence-2');

    // Case 1: no verdict yet → the fence-abort fills it (a run that aborted no longer reads completed).
    expect(await readRunOutcome(journal, 'fence-1')).toMatchObject({ status: 'running' });
    expect(await failRunOnStore(journal, 'fence-1', e1, new RunBusyError('fenced mid-flight'))).toBe('failed');
    expect((await readRunOutcome(journal, 'fence-1'))?.status).toBe('failed');

    // Case 2: the survivor already succeeded → the fence-abort must not touch it, even though its
    // wall-clock time is later.
    expect(await completeRunOnStore(journal, 'fence-2', e2)).toBe('completed');
    expect(await failRunOnStore(journal, 'fence-2', e2, new RunBusyError('fenced mid-flight'))).not.toBe('failed');
    expect((await readRunOutcome(journal, 'fence-2'))?.status, "the survivor's verdict stands").toBe('completed');
  });
});
