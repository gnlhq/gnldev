// FAZ-1 (dedup-hardening) — write-ahead claim for side-effect steps: the crash window between
// "effect fired" and "output journaled" is no longer invisible. What's tested:
// 1) the claim is written BEFORE the body runs; output journaled; replay cached; no double effect.
// 2) a step WITHOUT sideEffect never writes a claim key (byte-parity with today's path).
// 3) ctx.idempotencyKey is engine-injected and equals the step's journal key (both paths).
// 4) a THROWN attempt stamps the claim `failed` → the resume skips the TTL wait and, without
//    `recover`, the run WAITS for a person's answer (suspended, reason kind 'outcome') instead of re-firing the effect.
// 5) recover {done:true} journals the recovered output and the body does NOT re-run.
// 6) recover {done:false} adopts the claim and the body runs for real.
// 7) a LIVE claim (fresh, no output) → StepRetryBlockedError('in-flight') — concurrent worker guard.
// 8) a STALE claim (process death: no failed stamp, age > ttl) without recover → the run waits for an answer.
// 9) a malformed recover return is never taken for an output: nobody knows, the run waits and says what recover answered.
// 10) a clean suspend stamps `released` → the resume re-runs the step (suspend contract intact).
// Doubt is a wait, not an error: `run()` throws WorkflowSuspended, `runResumable()` answers suspended, the run is not failed.
import { describe, it, expect, vi } from 'vitest';
import {
  workflow,
  step,
  retry,
  suspendWorkflow,
  StepRetryBlockedError,
  WorkflowSuspended,
  type StepCtx,
} from '../src/index.js';
import { RunBusyError } from '../../durable/src/index.js';
import { storeJournal, sqliteJournal, stepRowOf, outputOf, claimAsOtherWorker, ageClaim, landOutput } from './fixtures/store-journal.js';

const casJournal = storeJournal;

const ctxOf = (journal: object, runId: string): StepCtx => ({ runId, journal });

describe('FAZ-1 side-effect write-ahead claim', () => {
  it('claim is written BEFORE the body runs; output journaled; replay cached (no double effect)', async () => {
    const journal = casJournal();
    let fired = 0;
    let claimSeenInsideBody: unknown;
    const wf = workflow<number>().then(
      step(
        'charge',
        async (amount, ctx) => {
          claimSeenInsideBody = await stepRowOf(ctx.journal, ctx.runId, 'charge');
          fired++;
          return { charged: amount };
        },
        { sideEffect: true },
      ),
    );
    const out = await wf.run(10, ctxOf(journal, 'r1'));
    expect(out).toEqual({ charged: 10 });
    expect(claimSeenInsideBody).toMatchObject({ state: 'running' }); // write-AHEAD: visible during the body
    expect(await outputOf(journal, 'r1', 'charge')).toEqual({ output: { charged: 10 } });

    const replay = await wf.run(10, ctxOf(journal, 'r1'));
    expect(replay).toEqual({ charged: 10 });
    expect(fired).toBe(1); // exactly-once
  });

  it('a step WITHOUT sideEffect never writes a claim (no row while its body runs; the output lands in one write)', async () => {
    const journal = casJournal();
    let rowInsideBody: unknown = 'not read';
    const wf = workflow<number>().then(step('pure', async (n, ctx) => { rowInsideBody = await stepRowOf(ctx.journal, ctx.runId, 'pure'); return n + 1; }));
    await wf.run(1, ctxOf(journal, 'r2'));
    expect(rowInsideBody, 'no write-ahead claim while the body runs').toBeUndefined();
    expect((await stepRowOf(journal, 'r2', 'pure'))?.state).toBe('succeeded');
    expect(await outputOf(journal, 'r2', 'pure')).toEqual({ output: 2 });
  });

  it('ctx.idempotencyKey is engine-injected and equals the step journal key (both paths)', async () => {
    const journal = casJournal();
    const seen: Record<string, string | undefined> = {};
    const wf = workflow<number>()
      .then(step('pure', async (n, ctx) => ((seen.pure = ctx.idempotencyKey), n)))
      .then(step('fx', async (n, ctx) => ((seen.fx = ctx.idempotencyKey), n), { sideEffect: true }));
    await wf.run(1, ctxOf(journal, 'r3'));
    expect(seen.pure).toBe('r3:wf:pure');
    expect(seen.fx).toBe('r3:wf:fx');
  });

  it("a thrown attempt stamps `failed` → without recover the run WAITS for an answer ('outcome'), effect NOT re-fired", async () => {
    const journal = casJournal();
    let fired = 0;
    let explode = true;
    const wf = workflow<number>().then(
      step(
        'charge',
        async (amount) => {
          fired++;
          if (explode) throw new Error('provider timeout AFTER the charge may have landed');
          return { charged: amount };
        },
        { sideEffect: true, claimTtlMs: 60_000 }, // ttl deliberately LONG: the failed stamp must bypass it
      ),
    );
    const first = await wf.runResumable(10, ctxOf(journal, 'r4'));
    expect(first).toMatchObject({ status: 'suspended', waitId: 'outcome:wf:charge', reason: { kind: 'outcome', stepId: 'charge', message: expect.stringContaining('provider timeout') } });
    expect((await stepRowOf(journal, 'r4', 'charge'))?.state).toBe('failed');

    explode = false; // even though a retry would now succeed, the engine must not guess
    await expect(wf.run(10, ctxOf(journal, 'r4'))).rejects.toBeInstanceOf(WorkflowSuspended);
    expect(await wf.runResumable(10, ctxOf(journal, 'r4'))).toMatchObject({ status: 'suspended', reason: { kind: 'outcome' } });
    expect(fired).toBe(1);
  });

  it('recover {done:true} journals the recovered output, the body does NOT re-run, idempotencyKey is passed', async () => {
    const journal = casJournal();
    let fired = 0;
    let recoverKey: string | undefined;
    const wf = workflow<number>().then(
      step(
        'charge',
        async (amount) => {
          fired++;
          throw new Error('crash after the effect');
        },
        {
          sideEffect: true,
          recover: async (_amount, { idempotencyKey }) => {
            recoverKey = idempotencyKey;
            return { done: true, output: { charged: 10, via: 'recover' } };
          },
        },
      ),
    );
    // recover() is asked at once: the effect landed, its output is the step's
    const out = await wf.run(10, ctxOf(journal, 'r5'));
    expect(out).toEqual({ charged: 10, via: 'recover' });
    expect(recoverKey).toBe('r5:wf:charge');
    expect(await wf.run(10, ctxOf(journal, 'r5'))).toEqual({ charged: 10, via: 'recover' }); // replayed
    expect(fired).toBe(1); // the body never re-ran
    expect(await outputOf(journal, 'r5', 'charge')).toEqual({ output: { charged: 10, via: 'recover' } }); // journaled → replays forever
  });

  it('recover {done:false} adopts the claim and the body runs for real', async () => {
    const journal = casJournal();
    let fired = 0;
    let explode = true;
    const wf = workflow<number>().then(
      step(
        'charge',
        async (amount) => {
          fired++;
          if (explode) throw new Error('crash BEFORE the effect landed');
          return { charged: amount };
        },
        { sideEffect: true, recover: async () => ({ done: false }) },
      ),
    );
    await expect(wf.run(10, ctxOf(journal, 'r6'))).rejects.toThrow('crash BEFORE');
    explode = false;
    const out = await wf.run(10, ctxOf(journal, 'r6'));
    expect(out).toEqual({ charged: 10 });
    expect(fired).toBe(2); // re-run is CORRECT here: recover certified the effect never landed
  });

  it("a live claim with no output → StepRetryBlockedError('in-flight') — the concurrent-worker guard", async () => {
    const journal = casJournal();
    // Another worker wrote its claim moments ago and is still executing (no output record yet).
    await claimAsOtherWorker(journal, 'r7', 'charge');
    const wf = workflow<number>().then(
      step('charge', async (n) => ({ charged: n }), { sideEffect: true, claimTtlMs: 60_000 }),
    );
    await expect(wf.run(10, ctxOf(journal, 'r7'))).rejects.toSatisfy(
      (e: unknown) => e instanceof StepRetryBlockedError && e.detail.state === 'in-flight',
    );
  });

  it("a stale claim (process death — no stamp, age > ttl) without recover → the run waits for an answer", async () => {
    const journal = casJournal();
    await claimAsOtherWorker(journal, 'r8', 'charge', 100);
    await ageClaim(journal, 'r8', 'charge', 10_000); // the worker died mid-flight
    let fired = 0;
    const wf = workflow<number>().then(
      step('charge', async (n) => (fired++, { charged: n }), { sideEffect: true, claimTtlMs: 100 }),
    );
    expect(await wf.runResumable(10, ctxOf(journal, 'r8'))).toMatchObject({ status: 'suspended', waitId: 'outcome:wf:charge', reason: { kind: 'outcome', stepId: 'charge' } });
    expect(fired).toBe(0); // the engine never guessed
  });

  it('a malformed recover return is never taken for an output: the run waits and says what recover answered (shape discipline)', async () => {
    const journal = casJournal();
    await claimAsOtherWorker(journal, 'r9', 'charge', 100);
    await ageClaim(journal, 'r9', 'charge', 10_000);
    const wf = workflow<number>().then(
      step('charge', async (n) => ({ charged: n }), {
        sideEffect: true,
        claimTtlMs: 100,
        recover: async () => ({ ok: true } as any), // neither {done:true,output} nor {done:false}
      }),
    );
    const got = await wf.runResumable(10, ctxOf(journal, 'r9'));
    expect(got).toMatchObject({ status: 'suspended', reason: { kind: 'outcome', stepId: 'charge', recoverError: expect.stringMatching(/recover\('charge'\) must return/) } });
    expect(await outputOf(journal, 'r9', 'charge')).toBeUndefined();
  });

  it('a clean suspend stamps `released` → the resume re-runs the step (suspend contract intact)', async () => {
    const journal = casJournal();
    let fired = 0;
    const wf = workflow<number>().then(
      step(
        'notify',
        async (n, ctx) => {
          const approval = ctx.resumeData ? await ctx.resumeData('ok') : undefined;
          if (approval === undefined) suspendWorkflow('ok'); // suspends BEFORE the effect — the documented pattern
          fired++;
          return { notified: n, approval };
        },
        { sideEffect: true, claimTtlMs: 60_000 }, // ttl LONG: released stamp must bypass the in-flight guard
      ),
    );
    const first = await wf.runResumable(1, ctxOf(journal, 'r10'));
    expect(first.status).toBe('suspended');
    expect((await stepRowOf(journal, 'r10', 'notify'))?.state).toBe('released');

    const second = await wf.runResumable(1, ctxOf(journal, 'r10'), { resume: { ok: { by: 'op' } } });
    expect(second).toMatchObject({ status: 'completed', output: { notified: 1, approval: { by: 'op' } } });
    expect(fired).toBe(1);
  });
});

// Phase 1 panel findings (blocker + Derya's evidence gaps) — combinator carry-through, retry×sideEffect
// discipline, real concurrency, a CAS-less journal, journal.now(), and the recover output race are all pinned down.
describe('FAZ-1 panel fixes', () => {
  it('parallel and branch legs KEEP durability — the claim is written inside combinators', async () => {
    const journal = casJournal();
    let fired = 0;
    const charge = step(
      'charge',
      async (_n: unknown, ctx: StepCtx) => {
        fired++;
        expect((await stepRowOf(ctx.journal, ctx.runId, ctx.idempotencyKey!.slice(`${ctx.runId}:wf:`.length)))?.state).toBe('running'); // write-AHEAD, inside the leg
        return { charged: true };
      },
      { sideEffect: true },
    );
    const wf = workflow<number>()
      .parallel([charge], 'par')
      .branch(() => true, charge, step('skip', async () => 'skipped'), 'br');
    await wf.run(5, ctxOf(journal, 'r11'));
    expect((await stepRowOf(journal, 'r11', 'par/charge'))?.state, 'the parallel leg was claimed, then answered').toBe('succeeded');
    expect((await stepRowOf(journal, 'r11', 'br/charge'))?.state, 'the branch leg was claimed, then answered').toBe('succeeded');
    expect(fired).toBe(2);
  });

  it('retry+sideEffect WITHOUT recover: the run waits for an answer — no attempt spent, no blind in-process re-fire', async () => {
    const journal = casJournal();
    let fired = 0;
    const wf = workflow<number>().then(
      retry(
        step('charge', async () => { fired++; throw new Error('timeout — effect uncertain'); }, { sideEffect: true }),
        { attempts: 3 },
      ),
    );
    expect(await wf.runResumable(1, ctxOf(journal, 'r12'))).toMatchObject({ status: 'suspended', reason: { kind: 'outcome', message: expect.stringContaining('timeout') } });
    expect(fired).toBe(1); // attempts 2-3 never fired: no honest way to re-run a non-idempotent body blind
    expect((await stepRowOf(journal, 'r12', 'charge'))?.attempts ?? 0).toBe(0); // a doubt spends no attempt
  });

  it('retry+sideEffect WITH recover: attempts consult recover — done:false re-fires, done:true returns the found output', async () => {
    const journal = casJournal();
    let fired = 0;
    const answers: any[] = [{ done: false }, { done: true, output: { charged: 'found-downstream' } }];
    const wf = workflow<number>().then(
      retry(
        step('charge', async () => { fired++; throw new Error('timeout'); }, {
          sideEffect: true,
          recover: async () => answers.shift(),
        }),
        { attempts: 5 },
      ),
    );
    const out = await wf.run(1, ctxOf(journal, 'r13'));
    expect(out).toEqual({ charged: 'found-downstream' });
    expect(fired).toBe(2); // attempt1 + ONE re-fire (after recover certified not-landed); done:true stopped the loop
    expect(await outputOf(journal, 'r13', 'charge')).toEqual({ output: { charged: 'found-downstream' } }); // journaled → replays
  });

  it('two CONCURRENT executions: the effect fires ONCE, the second call is refused as busy', async () => {
    const journal = casJournal();
    let fired = 0;
    let entered!: () => void; const inside = new Promise<void>((r) => { entered = r; });
    let open!: () => void; const gate = new Promise<void>((r) => { open = r; });
    const wf = workflow<number>().then(
      step(
        'charge',
        async (n) => { fired++; entered(); await gate; return { charged: n }; },
        { sideEffect: true, claimTtlMs: 60_000 },
      ),
    );
    const first = wf.run(7, ctxOf(journal, 'r14'));
    await inside;
    const loser = await wf.run(7, ctxOf(journal, 'r14')).then(() => undefined, (e: unknown) => e);
    expect(loser).toBeInstanceOf(RunBusyError);
    open();
    expect(await first).toEqual({ charged: 7 });
    expect(fired).toBe(1);
  });

  it('on the SQLite store too: claim→failed→recover(done:false)→re-run cycle works', async () => {
    // The journal with no compare-and-set no longer exists (a hand-made journal is refused); the same cycle runs on the second world, SQLite.
    const journal = sqliteJournal();
    let fired = 0;
    let explode = true;
    const wf = workflow<number>().then(
      step(
        'charge',
        async (n) => { fired++; if (explode) throw new Error('boom'); return { charged: n }; },
        { sideEffect: true, recover: async () => ({ done: false }) },
      ),
    );
    // recover() says it did not happen: an ordinary failure, the claim stamped `released` for the next start
    await expect(wf.run(3, ctxOf(journal, 'r15'))).rejects.toThrow('boom');
    expect((await stepRowOf(journal, 'r15', 'charge'))?.state).toBe('released');
    explode = false;
    expect(await wf.run(3, ctxOf(journal, 'r15'))).toEqual({ charged: 3 });
    expect(fired).toBe(2);
  });

  it('staleness decides by the store\'s clock, not the wall clock', async () => {
    // CHANGELOG: every view's `now`/liveness reads the store's clock, so a test cannot steer time through the journal any more.
    // The promise still holds the strong way: a fresh claim stays live when the process's wall clock is a year ahead.
    const journal = casJournal();
    await claimAsOtherWorker(journal, 'r16', 'charge', 100);
    await ageClaim(journal, 'r16', 'charge', 50); // 50ms by the store's clock < ttl 100
    const wf = workflow<number>().then(
      step('charge', async (n) => ({ charged: n }), { sideEffect: true, claimTtlMs: 100 }),
    );
    // If the engine leaked Date.now() into the decision, the age would be a year → stale → 'unresolved' (no recover here) instead.
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 365 * 24 * 3600 * 1000 });
    try {
      await expect(wf.run(1, ctxOf(journal, 'r16'))).rejects.toSatisfy(
        (e: unknown) => e instanceof StepRetryBlockedError && e.detail.state === 'in-flight',
      );
    } finally { vi.useRealTimers(); }
  });

  it('recover {done:true} losing the output race returns the WINNER record', async () => {
    const journal = casJournal();
    await claimAsOtherWorker(journal, 'r17', 'charge', 100);
    await ageClaim(journal, 'r17', 'charge', 10_000); // stale → recover path
    const wf = workflow<number>().then(
      step('charge', async (n) => ({ charged: n }), {
        sideEffect: true,
        claimTtlMs: 100,
        recover: async () => {
          await landOutput(journal, 'r17', 'charge', { charged: 'winner' }); // a sibling resume landed first
          return { done: true, output: { charged: 'loser' } };
        },
      }),
    );
    expect(await wf.run(1, ctxOf(journal, 'r17'))).toEqual({ charged: 'winner' }); // single source of truth
  });
});
