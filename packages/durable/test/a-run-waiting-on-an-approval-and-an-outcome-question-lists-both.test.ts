// Ruling R20 (K-1 round 4, defect Y1): an open outcome question is listed whatever the run's status and
// whatever the question's form. A run can wait on an approval AND on an outcome question at once: both are
// listed (`pendingWork().awaitingApproval` and `.inDoubt`), `blocking` is true, the outcome question can be
// answered, and after it is answered the sibling's approval finishes the run. The same holds for a journal
// written by 0.18. No run may be in a state where the engine refuses with `OutcomeUnknownError` while
// `pendingWork` lists nothing to answer: that equality is the test (asserted after every turn by
// `turn()` of the sibling harness, and by a dedicated test that walks several continuations).
//
// Scenario (fixtures/outcome-unknown-sibling-*): `pay` (side-effecting) lands its effect in a table with no
// unique constraint and then THROWS (or SIGKILLs its own process); its sibling `ship` (`confirm: true`)
// asks a person. Same step ("parallel") or two steps ("two-step": the shape 0.18 wrote: pay threw, the model
// went on, the run waits on ship). Real Postgres, one database per test, real processes (exact pid).
//
// 0.18 journals: fixtures/outcome-unknown-sibling-journal-018-{two-step,parallel}.json were produced on
// main @ 7cfef901 (0.18.0) by one turn of fixtures/outcome-unknown-sibling-worker.ts (copied untracked into
// that checkout) against a fresh database; each holds the gnl_run_journal and gnl_runs rows of the run and
// the effects count. On 0.18.0 the turn returned the `ship` interrupt (it did not refuse).
//
// PROPOSED SURFACE: none. Everything is today's API: pendingWork(), declareInDoubtDone/NotDone().
import { describe, it, expect, afterEach } from 'vitest';
import {
  PG_BASE, freshDb, turn, effects, listed, shipCall, expectBothListed, expectRefusalIsListed, answer, restore018, describeListed, TERMINAL, type Db, type Entry,
} from './fixtures/outcome-unknown-sibling-harness.js';
import type { SibCfg } from './fixtures/outcome-unknown-sibling-scenario.js';

const dbs: Db[] = [];
afterEach(() => { dbs.splice(0).forEach((d) => d.drop()); });
const newDb = (): Db => { const d = freshDb(); dbs.push(d); return d; };
const T = { timeout: 240_000 };
let ids = 0;
const rid = (tag: string) => `ou-sib-${tag}-${process.pid}-${ids++}`;
const ENTRIES: Entry[] = ['runDurable', 'createGnl', 'resumeRun'];
const THROW: SibCfg = { shape: 'parallel', payFail: 'throw' };
const crashCfg = (runId: string): SibCfg => ({ shape: 'parallel', payFail: 'crash', waitForShipOf: runId });

/** The first turn: pay throws (nobody dies), or pay lands its effect and the process dies once ship's question is on record, then healthy processes continue. */
async function begin(db: Db, runId: string, entry: Entry, mode: 'throw' | 'crash'): Promise<void> {
  if (mode === 'throw') { await turn(db, { runId, entry, cfg: THROW, start: true }); return; }
  const died = await turn(db, { runId, entry, cfg: crashCfg(runId), start: true });
  expect(died.signal, `setup: the body kills its process after the effect: ${died.stderr.slice(-300)}`).toBe('SIGKILL');
  for (let i = 0; i < 2; i++) await turn(db, { runId, entry, cfg: THROW });
}

async function expectCompleted(db: Db, runId: string, want: { pay: number; ship: number }, why: string): Promise<void> {
  const l = await listed(db, runId);
  expect(await effects(db), why).toEqual(want);
  expect(l.status, `the run must finish; ${describeListed(l)}`).toBe('completed');
  expect(l.inDoubt, 'nothing is left to answer').toEqual([]);
  expect(l.awaiting, 'nothing is left to approve').toEqual([]);
}

for (const mode of ['throw', 'crash'] as const) {
  describe.skipIf(!PG_BASE)(`(1:${mode}) pay ${mode === 'throw' ? 'throws after' : 'kills its process after'} its effect; its sibling ship asks in the same step`, () => {
    for (const entry of ENTRIES) {
      it(`${entry}: both questions are listed; "it ran" then approving ship finishes the run — pay 1, ship 1`, T, async () => {
        const db = newDb(); const runId = rid(`${mode}-ran`);
        await begin(db, runId, entry, mode);
        const l = await listed(db, runId);
        expect(await effects(db), 'setup: pay landed once, ship has not run').toEqual({ pay: 1, ship: 0 });
        expectBothListed(l);
        expect(await answer(db, runId, 'ran'), 'the answer must be recorded').toBe(true);
        await turn(db, { runId, entry, cfg: THROW, approvals: { [shipCall(l)]: true } });
        await expectCompleted(db, runId, { pay: 1, ship: 1 }, 'pay must not run again after "it ran"; ship runs once');
      });

      it(`${entry}: both questions are listed; "it did not run" then approving ship finishes the run — pay runs once more (2), ship 1`, T, async () => {
        const db = newDb(); const runId = rid(`${mode}-notdone`);
        await begin(db, runId, entry, mode);
        const l = await listed(db, runId);
        expect(await effects(db), 'setup: pay landed once, ship has not run').toEqual({ pay: 1, ship: 0 });
        expectBothListed(l);
        expect(await answer(db, runId, 'did-not-run'), 'the answer must be recorded').toBe(true);
        await turn(db, { runId, entry, cfg: THROW, approvals: { [shipCall(l)]: true } });
        await expectCompleted(db, runId, { pay: 2, ship: 1 }, 'after "it did not run" pay runs exactly once more; ship runs once');
      });
    }

    // The crash variant of this one is slow (the approving turns wait for the dead holder's claim): one entry.
    for (const entry of mode === 'crash' ? (['runDurable'] as Entry[]) : ENTRIES) {
      // Q1 (architect, round 4) is OPEN: whether an approved sibling runs while another call's outcome question
      // is open is the product owner's decision. This cell asserts neither direction for ship before the answer
      // (only "at most once"); it pins pay, the listing, the invariant and the end state after the answer.
      it(`${entry}: approving ship BEFORE the outcome question is answered never runs pay again and leaves the outcome question listed; after "it ran" each body has run once`, T, async () => {
        const db = newDb(); const runId = rid(`${mode}-early`);
        await begin(db, runId, entry, mode);
        const ship = shipCall(await listed(db, runId));
        await turn(db, { runId, entry, cfg: THROW, approvals: { [ship]: true } });
        await turn(db, { runId, entry, cfg: THROW, approvals: { [ship]: true } });
        const e = await effects(db);
        expect(e.pay, 'approving ship must not run pay again while its outcome is unknown').toBe(1);
        expect(e.ship, 'ship was approved: it runs at most once').toBeLessThanOrEqual(1);
        const l = await listed(db, runId);
        expect(l.inDoubt.some((c) => c.toolCallId?.startsWith('call-pay')), `pay's outcome question must still be listed; ${describeListed(l)}`).toBe(true);
        expect(l.blocking, `blocking stays true while the outcome question is open; ${describeListed(l)}`).toBe(true);
        expect(TERMINAL.has(String(l.status)), `the run must not be over; ${describeListed(l)}`).toBe(false);
        if (e.ship === 0) expect(l.awaiting.some((a) => a.toolCallId?.startsWith('call-ship')), `ship has not run, so its approval question must still be listed; ${describeListed(l)}`).toBe(true);
        expect(await answer(db, runId, 'ran'), 'the answer must be recorded').toBe(true);
        await turn(db, { runId, entry, cfg: THROW, approvals: { [ship]: true } });
        await expectCompleted(db, runId, { pay: 1, ship: 1 }, 'after "it ran" the run finishes with each body run once');
      });
    }
  });
}

describe.skipIf(!PG_BASE)('(2) a journal written by 0.18 (pay failed, a sibling ship waits on its approval) is read by this branch', () => {
  const FILES = [
    ['two-step', 'fixtures/outcome-unknown-sibling-journal-018-two-step.json'],
    ['parallel', 'fixtures/outcome-unknown-sibling-journal-018-parallel.json'],
  ] as const;
  for (const [shape, file] of FILES) {
    const cfg: SibCfg = { shape, payFail: 'throw' };
    for (const how of ['ran', 'did-not-run'] as const) {
      it(`${shape}: both questions are listed; "${how === 'ran' ? 'it ran' : 'it did not run'}" then approving ship finishes the run`, T, async () => {
        const db = newDb();
        const runId = await restore018(db, file);
        expect((await effects(db)).pay, 'setup: the effect 0.18 landed').toBe(1);
        await turn(db, { runId, entry: 'resumeRun', cfg });
        const l = await listed(db, runId);
        expectBothListed(l);
        expect(await answer(db, runId, how), 'the answer must be recorded').toBe(true);
        await turn(db, { runId, entry: 'resumeRun', cfg, approvals: { [shipCall(l)]: true } });
        // T1: in the two-step shape pay's failure is already CONSUMED by a later recorded step (the model went on
        // and ship's question is that step), so "it did not run" does not run pay again: the recorded error
        // answers, the answer stays on the record as history. In the parallel shape no later step is recorded
        // yet, so "it did not run" still lets pay run once more.
        const want = how === 'ran' || shape === 'two-step' ? { pay: 1, ship: 1 } : { pay: 2, ship: 1 };
        const why = how === 'ran' ? 'pay must not run again after "it ran"'
          : shape === 'two-step' ? 'pay stays 1 after "it did not run": its failure was consumed by a later recorded step (T1)'
          : 'pay runs exactly once more after "it did not run"';
        await expectCompleted(db, runId, want, why);
      });
    }
  }
});

describe.skipIf(!PG_BASE)('(3) the invariant: whenever the engine refuses with OutcomeUnknownError, pendingWork lists that call', () => {
  // Q1 is OPEN: ship's body before the answer is bounded (at most once), not asserted either way.
  it('walks the parallel case through continuations — approvals sent again, no approvals, approve ship — and checks the equality after each', T, async () => {
    const db = newDb(); const runId = rid('inv');
    const refusals: string[] = [];
    const step = async (label: string, o: { approvals?: Record<string, boolean>; start?: boolean }) => {
      const t = await turn(db, { runId, entry: 'runDurable', cfg: THROW, ...o }, { skipInvariant: true });
      if (t.result?.name === 'OutcomeUnknownError') refusals.push(label);
      await expectRefusalIsListed(db, runId, t);
      return t;
    };
    await step('first turn', { start: true });
    const ship = shipCall(await listed(db, runId));
    await step('no approvals', {});
    await step('approve ship', { approvals: { [ship]: true } });
    await step('approve ship again', { approvals: { [ship]: true } });
    await step('no approvals', {});
    const l = await listed(db, runId);
    expect(l.inDoubt.some((c) => c.toolCallId?.startsWith('call-pay')), `pay's outcome question was never answered, so it must still be listed after ${refusals.length} refusal(s) (${refusals.join(', ')}); ${describeListed(l)}`).toBe(true);
    const e = await effects(db);
    expect(e.pay, 'pay must never run again while its outcome is unknown').toBe(1);
    expect(e.ship, 'ship was approved: it runs at most once').toBeLessThanOrEqual(1);
    expect(TERMINAL.has(String(l.status))).toBe(false);
  });
});

describe.skipIf(!PG_BASE)('(4) controls: a run with only one open item lists only that item (green today)', () => {
  it('only the approval question open (pay did not throw): awaitingApproval lists ship, inDoubt is empty, blocking stays false; approving ship finishes the run', T, async () => {
    const db = newDb(); const runId = rid('ctl-approval'); const cfg: SibCfg = { shape: 'parallel', payFail: 'none' };
    await turn(db, { runId, entry: 'runDurable', cfg, start: true });
    const l = await listed(db, runId);
    expect(l.inDoubt, `nothing is in doubt; ${describeListed(l)}`).toEqual([]);
    expect(l.awaiting.map((a) => a.toolCallId?.split('.')[0]), describeListed(l)).toEqual(['call-ship']);
    expect(l.blocking, 'an approval question alone does not block a deploy').toBe(false);
    await turn(db, { runId, entry: 'runDurable', cfg, approvals: { [shipCall(l)]: true } });
    await expectCompleted(db, runId, { pay: 1, ship: 1 }, 'each body ran once');
  });

  it('only the outcome question open (no sibling): inDoubt lists pay, no approval is listed, blocking is true', T, async () => {
    const db = newDb(); const runId = rid('ctl-outcome'); const cfg: SibCfg = { shape: 'pay-only', payFail: 'throw' };
    await turn(db, { runId, entry: 'runDurable', cfg, start: true });
    const l = await listed(db, runId);
    expect(l.inDoubt.map((c) => c.toolCallId?.split('.')[0]), describeListed(l)).toEqual(['call-pay']);
    expect(l.awaiting, describeListed(l)).toEqual([]);
    expect(l.blocking, 'an open outcome question blocks').toBe(true);
    expect(await effects(db)).toEqual({ pay: 1, ship: 0 });
  });
});
