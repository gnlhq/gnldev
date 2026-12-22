// AUDIT: the approval decision was not first-class in the journal — `approvals` was passed as an
// EXTERNAL parameter on every call; in the 'approved but crashes before the tool runs' scenario
// (approved but the process died before execute finished) the decision was never PERSISTED
// anywhere — resume would still require the `approvals` parameter, forcing the caller to keep its
// own decision history.
//
// This file locks in the `resolveApprovals` fix in run.ts:
//  - EVERY decision in the parameter is written to the journal via `claim` (idempotent, first decision wins),
//  - if `journal.listKeys` is supported, existing approvals in the journal are MERGED with the parameter,
//  - on conflict, the FIRST decision in the journal wins + console.warn,
//  - if `listKeys` is missing, behavior is unchanged (limited to the parameter) — no regression.
import { describe, it, expect, vi } from 'vitest';
// Kayıt artık imzalı bir nesne; bu testler KARARI sabitliyor, kaydın ŞEKLİNİ değil.
import { resolveApprovals } from '../src/run.js';
import { scopeOf } from '../src/store-scope.js';
import { callRecord, recordedDecision } from './fixtures/recorded-answer.js';
import { ageClaim } from './store/tool-calls/fixture.js';
import { tool, stepCountIs } from 'ai';
import { z } from 'zod';
import { InMemoryJournal, runKeys, runDurable, streamDurable, mintCallId, OutcomeUnknownError, declareInDoubtNotDone, pendingWork } from '../src/index.js';
import type { Journal } from '../src/index.js';
import { createMockModel, countToolResults, toolCallResult, finalTextResult, createMockStreamAgent } from './mock.js';

/** The GNL id of the run's first tool call (model step 0, first distinct provider id). */
const gid = (runId: string, providerId = 'call-1') => mintCallId(providerId, runId, 0, 0);

/** Above CLAIM_TTL_MS (30s) — a 'running' this old is a corpse, not a claim (crash-window.test.ts's twin). */
const STALE_MS = 60_000;

/** The gate every approval story below needs: an amount worth asking a human about. */
const bigChargeGuard = ({ toolName, args }: any) =>
  toolName === 'chargeCard' && (args as any).amount > 1000
    ? { action: 'require-approval' as const, reason: 'large amount' }
    : { action: 'allow' as const };

async function waitFor(cond: () => Promise<boolean>, ms = 2000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < ms) {
    if (await cond()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error('waitFor: condition timed out');
}

// Model that decides based on conversation state: 0 tool results → call chargeCard; then final text.
// (Even if the tool's execute FAILS/throws, the AI SDK converts it to a tool-error — the model still
// counts as having seen a "tool result"; see the `blockedOrThrow` comment at the top of durable-tool.ts.)
function makeModel() {
  return createMockModel(async ({ prompt }: any) => {
    const done = countToolResults(prompt);
    if (done === 0) return toolCallResult('chargeCard', 'call-1', { amount: 5000 });
    return finalTextResult('Done.');
  });
}

// execute THROWS while crash.active is true (crash simulation: tool dies WITHOUT/before completing).
function makeTools(counter: { charges: number }, crash: { active: boolean }) {
  return {
    chargeCard: tool({
      description: 'charge',
      inputSchema: z.object({ amount: z.number() }),
      execute: async ({ amount }) => {
        if (crash.active) throw new Error('CRASH: process died mid-execute');
        counter.charges++;
        return { charged: amount };
      },
    }),
  };
}

describe('first-class approval: approvals journal persistence', () => {
  it('PROOF: approved, then the body crashes → the approval is journaled; after the person says "it did not run", a resume WITHOUT the approvals parameter runs the tool thanks to the journal', async () => {
    const journal = new InMemoryJournal();
    const counter = { charges: 0 };
    const crash = { active: true };
    const args = (approvals?: Record<string, boolean>) => ({
      runId: 'proof-1', journal, model: makeModel(), tools: makeTools(counter, crash), guard: bigChargeGuard,
      prompt: 'charge 5000', ...(approvals ? { approvals } : {}),
    });

    // Run 0: the guard asks (an approval question exists BEFORE the body runs).
    await runDurable(args());
    expect(counter.charges).toBe(0);

    // Run 1: approved — the body THROWS. A side-effecting body that threw has an unknown outcome (K-1/R12): the
    // run waits for the outcome question; the approval answered "may it run?", never "did it run?".
    await expect(runDurable(args({ [gid('proof-1')]: true }))).rejects.toThrow(OutcomeUnknownError);
    expect(counter.charges).toBe(0); // the tool couldn't complete
    expect((await callRecord(journal, 'proof-1', gid('proof-1')))!.status).toBe('failed'); // trace of the crash

    // The approval decision must have been WRITTEN to the journal — INDEPENDENT of the approvals
    // parameter, at the top of run.ts.
    expect(await recordedDecision(journal, 'proof-1', gid('proof-1'))).toBe(true);

    // The person answers the outcome question: it did not run.
    const call = (await pendingWork(journal)).inDoubt.find((c) => c.runId === 'proof-1' && c.toolCallId === gid('proof-1'));
    expect(call, 'the crashed call is listed in doubt').toBeDefined();
    expect(await declareInDoubtNotDone(journal, call!, { by: 'operator' })).toBe(true);

    // Run 2: resume WITHOUT the approvals parameter — no more crash, the tool can complete this time.
    crash.active = false;
    const r2 = await runDurable(args());

    expect(counter.charges).toBe(1); // thanks to the journal approval, the guard did not ask again; the tool ran once
    expect(r2.text).toBe('Done.');
  });

  it('a denial (false) also persists: false is written to the journal approval key', async () => {
    const journal = new InMemoryJournal();
    const counter = { charges: 0 };
    const bigChargeGuard = ({ toolName, args }: any) =>
      toolName === 'chargeCard' && (args as any).amount > 1000
        ? { action: 'require-approval' as const, reason: 'large amount' }
        : { action: 'allow' as const };

    const r = await runDurable({
      runId: 'deny-1',
      journal,
      model: makeModel(),
      tools: makeTools(counter, { active: false }),
      guard: bigChargeGuard,
      approvals: { [gid('deny-1')]: false },
      prompt: 'charge 5000',
    });

    expect(counter.charges).toBe(0); // denied, the tool never ran
    expect(r.text).toBe('Done.');
    // The denial decision was PERSISTED to the journal — not just in the tool's 'denied' terminal
    // state, but also in the separate approval key (so it can be enumerated/observed later via listKeys).
    expect(await recordedDecision(journal, 'deny-1', gid('deny-1'))).toBe(false);
  });

  it('a later DIFFERENT answer wins while the call has not run (the crash must not lose an answer — it must not freeze one either)', async () => {
    const journal = new InMemoryJournal();
    const counter = { charges: 0 };
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    try {
      const args = (approvals?: Record<string, boolean>) => ({
        runId: 'conflict-1', journal, model: makeModel(), tools: makeTools(counter, { active: false }), guard: bigChargeGuard,
        prompt: 'charge 5000', ...(approvals ? { approvals } : {}),
      });
      // Run 0: the guard asks (the question exists). The process then dies after the first answer (TRUE) was
      // written to the journal and BEFORE the body started: the answer is on file, the call has not run.
      await runDurable(args());
      // The first answer recorded (where a resume records it) before the process died: the call has not run.
      await resolveApprovals(journal, 'conflict-1', { [gid('conflict-1')]: true });
      expect(counter.charges).toBe(0);

      // Run 1: a DIFFERENT answer (false) arrives while the call has not run — it is a change of mind, not a
      // conflict: the new answer takes over, the tool never runs, and nothing is warned about.
      await runDurable(args({ [gid('conflict-1')]: false }));
      expect(counter.charges).toBe(0); // ret kazandı → araç KOŞMADI
      expect(await recordedDecision(journal, 'conflict-1', gid('conflict-1'))).toBe(false);
      expect(warnSpy).not.toHaveBeenCalled();
    } finally {
      warnSpy.mockRestore();
    }
  });

  // K-1/R12: once the approved body THREW, the call is no longer a question for approvals at all — its outcome
  // is unknown and only declareInDoubtDone / declareInDoubtNotDone answer. A later approval never re-runs
  // the call, and a yes is ignored (not recorded).
  it('after an approved body threw, a later approval (a no, then a yes) never re-runs it: the outcome question stays open and the call is not re-run', async () => {
    const journal = new InMemoryJournal();
    const counter = { charges: 0 };
    const crash = { active: true };
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    try {
      const args = (approvals?: Record<string, boolean>) => ({
        runId: 'conflict-2', journal, model: makeModel(), tools: makeTools(counter, crash), guard: bigChargeGuard,
        prompt: 'charge 5000', ...(approvals ? { approvals } : {}),
      });
      await runDurable(args());
      await expect(runDurable(args({ [gid('conflict-2')]: true }))).rejects.toThrow(OutcomeUnknownError);
      expect(await recordedDecision(journal, 'conflict-2', gid('conflict-2'))).toBe(true);

      crash.active = false;
      for (const answer of [false, true]) {
        await expect(runDurable(args({ [gid('conflict-2')]: answer }))).rejects.toThrow(OutcomeUnknownError);
        expect(counter.charges, `an approval of ${answer} re-ran the call whose outcome is unknown`).toBe(0);
        // A deny is a plain answer and is journaled (a change of mind); a later yes does not overwrite it.
        expect(await recordedDecision(journal, 'conflict-2', gid('conflict-2')), `after ${answer}`).toBe(false);
      }
      expect((await pendingWork(journal)).inDoubt.some((c) => c.runId === 'conflict-2' && c.toolCallId === gid('conflict-2'))).toBe(true);
    } finally {
      warnSpy.mockRestore();
    }
  });

  // The mind-change window has an END, and it is not the terminal record — it is the moment execute
  // starts. Between those two the tool is holding a live claim and moving money; a second answer that
  // arrives there is not a change of mind, it is a race that already lost. Overwriting the approval
  // with it left the journal saying "reddedildi" next to a tool record saying "succeeded": nothing was
  // double-charged, but the audit trail described a charge that nobody authorised. That contradiction
  // is the ONLY thing these two tests are about — the run's behaviour is identical either way.
  it('a deny that arrives while execute is STILL RUNNING does not rewrite the approval it lost to', async () => {
    const journal = new InMemoryJournal();
    const counter = { charges: 0 };
    let entered = false;
    let release!: () => void;
    const inFlight = new Promise<void>((r) => { release = r; });

    const hangingTools = {
      chargeCard: tool({
        description: 'charge',
        inputSchema: z.object({ amount: z.number() }),
        execute: async ({ amount }) => {
          entered = true;
          await inFlight; // the side effect is underway and has not landed yet
          counter.charges++;
          return { charged: amount };
        },
      }),
    };

    // Run 0: the guard asks (the answer below needs a question). Run 1: approved, execute starts and PARKS mid-flight.
    await runDurable({ runId: 'inflight-1', journal, model: makeModel(), tools: hangingTools, guard: bigChargeGuard, prompt: 'charge 5000' });
    const first = runDurable({
      runId: 'inflight-1',
      journal,
      model: makeModel(),
      tools: hangingTools,
      guard: bigChargeGuard,
      approvals: { [gid('inflight-1')]: true },
      prompt: 'charge 5000',
    });
    await waitFor(async () => entered && (await callRecord(journal, 'inflight-1', gid('inflight-1')))?.status === 'running');

    // Run 2: the operator changes their mind — but the work is already happening. The claim is FRESH,
    // so this call is turned away at the door (RunBusyError), which is exactly the pre-existing
    // behaviour; what must not happen alongside it is a rewritten decision.
    await expect(runDurable({
      runId: 'inflight-1',
      journal,
      model: makeModel(),
      tools: hangingTools,
      guard: bigChargeGuard,
      approvals: { [gid('inflight-1')]: false },
      prompt: 'charge 5000',
    })).rejects.toThrow(/another executor/);
    expect(await recordedDecision(journal, 'inflight-1', gid('inflight-1'))).toBe(true);

    // And when the side effect finally lands, the journal tells one story, not two.
    release();
    await first;
    expect(counter.charges).toBe(1);
    expect((await callRecord(journal, 'inflight-1', gid('inflight-1'))).status).toBe('succeeded');
    expect(await recordedDecision(journal, 'inflight-1', gid('inflight-1'))).toBe(true);
  });

  it('a BAYAT running (the worker died holding the claim) is still re-answerable — the deny wins once the outcome question is answered', async () => {
    const journal = new InMemoryJournal();
    const counter = { charges: 0 };
    // The shape a crash leaves behind: an approval on record and a 'running' marker nobody is
    // standing behind any more. Whether its effect happened is asked first (the outcome question):
    // a deny is not that answer, and writing 'denied' over it would tell the model "it did NOT run"
    // about a call that may have. Once a person says it did not run, the call would be run again —
    // so a human must still be able to say "don't", and the deny wins.
    const args = {
      runId: 'stale-1',
      journal,
      model: makeModel(),
      tools: makeTools(counter, { active: false }),
      guard: bigChargeGuard,
      approvals: { [gid('stale-1')]: false },
      prompt: 'charge 5000',
    };
    // Built as it happens: the guard asks, the yes is recorded, a worker takes the claim and dies (its renewal stamp
    // left past its time limit, by the store's clock).
    await runDurable({ ...args, approvals: undefined } as never);
    await resolveApprovals(journal, 'stale-1', { [gid('stale-1')]: true });
    const st = await scopeOf(journal, 'test');
    const O = (st.at as { orgId?: string }).orgId ?? '';
    const seen = (await st.store.toolCalls.readCallOf({ ...st.at, runId: 'stale-1', toolCallId: gid('stale-1') }))!;
    const epoch = (await st.store.toolCalls.readRunEpoch({ ...st.at, runId: 'stale-1' }))!;
    expect(await st.store.toolCalls.takeClaim({ ...st.at, runId: 'stale-1', attemptEpoch: epoch, claimTtlMs: 30_000, holdId: 'h-dead',
      call: { callId: seen.callId, toolCallId: seen.toolCallId, toolName: seen.toolName, callAddress: runKeys.tool('stale-1', seen.toolCallId), argsHash: seen.argsHash!, sideEffect: true },
      over: { state: seen.state, claimEpoch: seen.claimEpoch } })).toMatchObject({ outcome: 'taken' });
    await ageClaim(st.store, O, seen.callId, STALE_MS);
    await expect(runDurable(args)).rejects.toThrow(OutcomeUnknownError);
    expect(await recordedDecision(journal, 'stale-1', gid('stale-1'))).toBe(false);
    expect((await callRecord(journal, 'stale-1', gid('stale-1'))).status).toBe('running');
    const key = runKeys.tool('stale-1', gid('stale-1'));
    expect(await declareInDoubtNotDone(journal, { runId: 'stale-1', key, status: 'running', attempts: 1, record: await callRecord(journal, 'stale-1', gid('stale-1')) as never }, { by: 'operator' })).toBe(true);

    await runDurable(args);
    expect((await callRecord(journal, 'stale-1', gid('stale-1')))!.status).toBe('denied');
    expect(counter.charges).toBe(0); // the abandoned call was NOT picked back up
  });

  // The mind-change semantics had never been driven through streamDurable — and streaming is the path
  // chat/agui resume on, so it is the path an operator's second click actually arrives by. It carries
  // its own copy of the probe; a parity test is the only thing that keeps the two copies one rule.
  it('STREAM path: approve → crash → deny, and the crashed side effect is NOT pulled a second time (its outcome question stays open)', async () => {
    const journal = new InMemoryJournal();
    const counter = { charges: 0 };
    const crash = { active: true };
    const tools = {
      chargeCard: tool({
        description: 'charge',
        inputSchema: z.object({ amount: z.number() }),
        execute: async ({ amount }) => {
          if (crash.active) throw new Error('CRASH: process died mid-execute');
          counter.charges++;
          return { charged: amount };
        },
      }),
    };
    const askFirst = () => ({ action: 'require-approval' as const, reason: 'a human decides' });
    const id = gid('stream-conflict-1', 'call-charge');

    // Stream 0: the guard asks. Stream 1: the person approves, execute dies → the record is 'failed' and the
    // call's outcome is unknown (K-1/R12): the stream ends on OutcomeUnknownError, the decision is on file.
    await (await streamDurable({
      runId: 'stream-conflict-1', journal, model: createMockStreamAgent(), tools, guard: askFirst, prompt: 'charge 20', stopWhen: stepCountIs(3),
    })).text;
    const s1 = await streamDurable({
      runId: 'stream-conflict-1', journal, model: createMockStreamAgent(), tools, guard: askFirst,
      approvals: { [id]: true }, prompt: 'charge 20', stopWhen: stepCountIs(3),
    });
    await expect(s1.text).rejects.toThrow(OutcomeUnknownError);
    expect(counter.charges).toBe(0);
    expect((await callRecord(journal, 'stream-conflict-1', id)).status).toBe('failed');
    expect(await recordedDecision(journal, 'stream-conflict-1', id)).toBe(true);

    // Stream 2: the operator denies. The outcome is still unknown — a deny does not answer it, and nothing is
    // pulled a second time. Same ending as the generate-path twin: the stream reports it through its terminal promise.
    crash.active = false;
    const blocked: any[] = [];
    const s2 = await streamDurable({
      runId: 'stream-conflict-1', journal, model: createMockStreamAgent(), tools, guard: askFirst,
      approvals: { [id]: false }, prompt: 'charge 20', stopWhen: stepCountIs(3),
      onBlocked: (b) => { blocked.push(b); },
    });
    await expect(s2.text).rejects.toThrow(OutcomeUnknownError);

    expect(counter.charges).toBe(0); // the crashed call did NOT run again
    expect(blocked.map((b) => b.kind)).toContain('OutcomeUnknownError');
    expect((await pendingWork(journal)).inDoubt.some((c) => c.runId === 'stream-conflict-1' && c.toolCallId === id)).toBe(true);
  });
});
