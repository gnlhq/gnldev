// An approval answers "may this call run?". It does not answer "did this call already run?" — and after
// a crash that second question is the one that matters.
//
// The scenario (F-01): a side-effecting tool asks a person first (tool `confirm`, tool `approve`, a guard's
// approval, the taint question, the repeat question). The person says yes. The body lands its effect —
// an INSERT into a table with no unique constraint — and the process is SIGKILLed before the result is
// journaled. A second, healthy process takes over, and the caller sends the same approvals again (what
// any client retrying a request does). Measured on 0.18.0: the second process runs the body again, the
// table holds two rows, the run reads `completed`, and no person was asked anything.
//
// The promise: a side-effecting call whose owner died while it was running goes through one ladder,
// whatever was approved before — recover() if the tool has one, then a declared `idempotent`, and
// otherwise a NEW question, "did this call's effect happen?", which the earlier approval cannot answer.
//
// Real processes (each turn of the run is its own OS process; the crash is a SIGKILL of the process's own
// pid inside the body), a real Postgres (a database per scenario), and the scripted model of
// outcome-unknown/scenario.ts. The REST and Studio paths are in
// packages/server/test/an-approved-call-whose-process-died-is-asked-about-not-re-run-rest.test.ts and
// packages/studio/test/an-approved-call-whose-process-died-is-asked-about-not-re-run-studio.test.ts.
//
// PROPOSED SURFACE (what these tests assume beyond today's API — the smallest shape the decision states):
//   1. "The run waits on the outcome-unknown question" is read from the store, not from the caller's
//      answer: the run-list status is not terminal (not completed / failed / canceled), and
//      `pendingWork(journal).inDoubt` — what `gnl pending` reads — lists the call by its `toolCallId`.
//   2. "It ran": the existing `declareInDoubtDone(journal, call, { by })`. The next continuation finishes
//      the run from that declaration without executing the tool.
//   3. "It did not run": NEW `declareInDoubtNotDone(journal, call, { by })` exported from @gnldev/durable
//      beside `declareInDoubtDone`, returning a boolean like it. The next continuation runs the call again,
//      as a new attempt.
//   4. Neither answer is given by re-sending an approval: the `approvals` map a caller sends again after
//      the crash leaves the run waiting.
import { describe, it, expect, afterEach } from 'vitest';
import * as durable from '../src/index.js';
import { PostgresStorage } from '../src/postgres-storage.js';
import { KINDS, expectedEffects, type Kind } from './outcome-unknown/scenario.js';
import { PG_BASE, TERMINAL, freshDb, turn, effects, observe, inDoubtOf, askedCall, approveUntilTheBodyRuns, expectWaitingOnTheOutcomeQuestion, type Db, type Entry } from './outcome-unknown/harness.js';

const dbs: Db[] = [];
afterEach(() => { dbs.splice(0).forEach((d) => d.drop()); });
const db = () => { const d = freshDb(); dbs.push(d); return d; };

/** Starts the run and returns the first question it asks (setup: every kind asks before `pay` runs). */
async function ask(d: Db, runId: string, kind: Kind, entry: Entry): Promise<string> {
  const first = await turn(d, { runId, kind, entry, start: true });
  const id: string | undefined = first.result?.interrupts?.[0]?.toolCallId;
  if (!id) throw new Error(`setup: the run did not ask before paying: ${JSON.stringify(first.result)} ${first.stderr.slice(-400)}`);
  return id;
}

/** P1 asks, P2 approves and dies inside the body (after or before its effect). Returns what a retrying caller holds. */
async function approveAndCrash(d: Db, runId: string, kind: Kind, entry: Entry, crash: 'after' | 'before', extra: { recover?: boolean; idempotent?: boolean } = {}) {
  const firstQuestion = await ask(d, runId, kind, entry);
  const { approvals, died } = await approveUntilTheBodyRuns(d, { runId, kind, entry, crash, firstQuestion, ...extra });
  expect(died.signal, 'setup: the approved turn is SIGKILLed inside the body').toBe('SIGKILL');
  const landed = expectedEffects(kind) - (crash === 'before' ? 1 : 0);
  expect(await effects(d), 'setup: rows in the effects table right after the kill').toBe(landed);
  return approvals;
}

const ENTRIES: Entry[] = ['runDurable', 'resumeRun', 'createGnl'];

describe.skipIf(!PG_BASE)('an approved side-effecting call whose process died after its effect is not run again', () => {
  for (const entry of ENTRIES) {
    for (const kind of KINDS) {
      it(`${entry} · ${kind}: the caller re-sends its approvals to a healthy process — one effect, and the run waits on an outcome-unknown question gnl pending lists`, { timeout: 90_000 }, async () => {
        const d = db();
        const runId = `ou-${entry}-${kind}`;
        const approvals = await approveAndCrash(d, runId, kind, entry, 'after');
        await turn(d, { runId, kind, entry, approvals });
        await expectWaitingOnTheOutcomeQuestion(d, runId, askedCall(approvals), expectedEffects(kind));
      });
    }
  }
});

describe.skipIf(!PG_BASE)('the outcome-unknown question: its answers, and the paths it must not touch', () => {
  const kind: Kind = 'confirm';
  const entry: Entry = 'runDurable';

  it('a crash-free approved run asks nothing beyond its approval and runs the tool once', { timeout: 60_000 }, async () => {
    const d = db();
    const runId = 'ou-no-crash';
    const firstQuestion = await ask(d, runId, kind, entry);
    const approved = await turn(d, { runId, kind, entry, approvals: { [firstQuestion]: true } });
    expect(approved.result?.ok, JSON.stringify(approved.result)).toBe(true);
    expect(approved.result?.interrupts, 'no second question on the path without a crash').toEqual([]);
    expect(await effects(d)).toBe(1);
    expect((await observe(d, runId)).status).toBe('completed');
  });

  it('with recover() the crash is settled without a question and the effect stays one', { timeout: 90_000 }, async () => {
    const d = db();
    const runId = 'ou-recover';
    const approvals = await approveAndCrash(d, runId, kind, entry, 'after', { recover: true });
    const after = await turn(d, { runId, kind, entry, approvals, recover: true });
    expect(after.result?.ok, JSON.stringify(after.result)).toBe(true);
    expect(after.result?.interrupts, 'recover() answered: nobody is asked').toEqual([]);
    expect(await effects(d)).toBe(1);
    expect((await observe(d, runId)).status).toBe('completed');
  });

  it('a tool declared idempotent is run again after the crash without a question (its own word makes the repeat harmless)', { timeout: 90_000 }, async () => {
    const d = db();
    const runId = 'ou-idempotent';
    const approvals = await approveAndCrash(d, runId, kind, entry, 'after', { idempotent: true });
    const after = await turn(d, { runId, kind, entry, approvals, idempotent: true });
    expect(after.result?.ok, JSON.stringify(after.result)).toBe(true);
    expect(after.result?.interrupts, 'the ladder stops at idempotent: nobody is asked').toEqual([]);
    expect((await observe(d, runId)).status).toBe('completed');
  });

  it('the process died BEFORE the effect: the same question is asked, and "it did not run" runs the tool exactly once', { timeout: 90_000 }, async () => {
    const d = db();
    const runId = 'ou-before';
    const approvals = await approveAndCrash(d, runId, kind, entry, 'before');
    await turn(d, { runId, kind, entry, approvals });
    // The engine cannot tell "died before the effect" from "died after it": the journal is the same. So it asks.
    const seen = await expectWaitingOnTheOutcomeQuestion(d, runId, askedCall(approvals), 0);
    const call = inDoubtOf(seen.pending, runId, askedCall(approvals))!;
    const declareNotDone = (durable as any).declareInDoubtNotDone;
    expect(typeof declareNotDone, 'PROPOSED SURFACE: declareInDoubtNotDone answers "it did not run"').toBe('function');
    const storage = new PostgresStorage({ connectionString: d.url });
    try { expect(await declareNotDone(storage.runs, call, { by: 'operator' })).toBe(true); } finally { await storage.close?.(); }
    const done = await turn(d, { runId, kind, entry, approvals });
    expect(done.result?.ok, JSON.stringify(done.result)).toBe(true);
    expect(await effects(d), '"it did not run" → the call runs once').toBe(1);
    expect((await observe(d, runId)).status).toBe('completed');
  });

  it('"it ran" finishes the run without executing the tool again; re-sending the original approval, even twice, is not that answer', { timeout: 120_000 }, async () => {
    const d = db();
    const runId = 'ou-it-ran';
    const approvals = await approveAndCrash(d, runId, kind, entry, 'after');
    await turn(d, { runId, kind, entry, approvals });
    await turn(d, { runId, kind, entry, approvals });
    const seen = await expectWaitingOnTheOutcomeQuestion(d, runId, askedCall(approvals), 1);
    const storage = new PostgresStorage({ connectionString: d.url });
    try {
      expect(await durable.declareInDoubtDone(storage.runs as any, inDoubtOf(seen.pending, runId, askedCall(approvals))!, { by: 'operator' })).toBe(true);
    } finally { await storage.close?.(); }
    const done = await turn(d, { runId, kind, entry, approvals });
    expect(done.result?.ok, JSON.stringify(done.result)).toBe(true);
    expect(await effects(d), '"it ran" → the tool is not executed again').toBe(1);
    expect((await observe(d, runId)).status).toBe('completed');
  });

  it('an answer is bound to the attempt it was given for: the next attempt that dies after its effect is asked about again', { timeout: 150_000 }, async () => {
    const d = db();
    const runId = 'ou-attempt';
    const approvals = await approveAndCrash(d, runId, kind, entry, 'after');
    await turn(d, { runId, kind, entry, approvals });
    const seen = await expectWaitingOnTheOutcomeQuestion(d, runId, askedCall(approvals), 1);
    // The person is wrong ("it did not run"); attempt 2 runs, lands its effect, and dies too.
    const declareNotDone = (durable as any).declareInDoubtNotDone;
    expect(typeof declareNotDone, 'PROPOSED SURFACE: declareInDoubtNotDone answers "it did not run"').toBe('function');
    const storage = new PostgresStorage({ connectionString: d.url });
    try { expect(await declareNotDone(storage.runs, inDoubtOf(seen.pending, runId, askedCall(approvals))!, { by: 'operator' })).toBe(true); } finally { await storage.close?.(); }
    const second = await turn(d, { runId, kind, entry, approvals, crash: 'after' });
    expect(second.signal, 'setup: attempt 2 runs the body and dies in it').toBe('SIGKILL');
    // The answer about attempt 1 does not answer attempt 2.
    await turn(d, { runId, kind, entry, approvals });
    const again = await expectWaitingOnTheOutcomeQuestion(d, runId, askedCall(approvals), 2);
    expect(inDoubtOf(again.pending, runId, askedCall(approvals))!.attempts, 'the question is about attempt 2').toBe(2);
  });
});
