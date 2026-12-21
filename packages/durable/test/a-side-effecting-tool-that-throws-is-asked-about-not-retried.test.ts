// Ruling R12 (K-1 round 2): a side-effecting tool that THROWS is an unknown outcome, like one whose process
// died. The framework does not assume "it did not happen" and does not run it again by itself.
//
// The scenario: `pay`, a side-effecting tool, INSERTs its effect into a table with no unique constraint and
// THEN throws — nobody dies. The effect row count is the truth: a second execution is a second row,
// whatever the engine believes. The run goes through every entry (bare runDurable, createGnl().run,
// resumeRun) behind each question kind (none, tool `confirm`, tool `approve`, a guard's `require-approval`),
// every turn in a process of its own on a real Postgres database (one per test). The model is scripted.
// Measured today (and on main): the throw's text reaches the model, the run COMPLETES, and every later
// continuation — the approvals sent again, a restarted caller — runs the body again: 1 -> 2 -> 3 rows, then
// RetryLimitExceededError.
//
// What must hold after the throw (R12 points 1, 2, 5):
//   - the effect count stays 1, however many continuations and resends of the same approvals follow;
//   - the run is not terminal: it waits on the outcome question;
//   - pendingWork(journal).inDoubt (what `gnl pending` reads) lists the call `pay`.
// Answers (point 4): "it ran" -> the run continues, the tool is not executed again (1 row); "it did not
// run" -> exactly one more execution; the answer is bound to the attempt (a second throw after the effect
// asks again: 2 rows, waiting). Point 3: a body that throws the typed "did not run" error, or input that
// fails the schema, is a plain failure given to the model — no question. Point 2's ladder: recover() decides
// first (happened / did not happen / itself throws -> the question); `idempotent` tools are executed again
// with the SAME key and never asked about (point 5/8).
//
// The control the ruling names — "the SAME carrier as a run suspended on an ordinary approval" — is the
// round-1 file; here every cell compares against the ruling's own three observations.
//
// PROPOSED SURFACE (each from the ruling sentence it rests on; nothing else is assumed):
//   - `ToolDidNotRunError`, exported from `@gnldev/durable` (R12 point 3b, accepted as A9). No error a tool
//     body can throw to say this exists today (RunDrainedError and AttemptLost are the framework's own,
//     thrown before the body). `new ToolDidNotRunError(message)`. The sibling test asserts the export and
//     throws the real class, so it is RED until the class exists.
//   - After the throw, the waiting call is listed by pendingWork(journal).inDoubt with toolName 'pay' and
//     can be answered with declareInDoubtDone / declareInDoubtNotDone taken from that listing (R12 point 2:
//     "the SAME ladder ... the separate outcome question"; the brief's answers). `declareInDoubtNotDone`
//     today refuses a call whose status is 'failed'; the tests do not care which status the record carries.
//   - What the throwing turn itself RETURNS is asserted only as EQUAL to what the crash path returns for an
//     open outcome question (A7), measured in the same file (crash after the effect, then a takeover turn).
//   - The preset tests assert only the minimum the ruling states (R12 point 6): see that block.
import { describe, it, expect, afterEach } from 'vitest';
import * as D from '../src/index.js';
import { turn as crashTurn, approveUntilTheBodyRuns } from './outcome-unknown/harness.js';
import {
  PG_BASE, freshDb, effects, observe, turn, keysSeen, othersCount, driveToTheThrow, driveToTheFailure, continueAgain, payInDoubt,
  expectParkedOnTheOutcomeQuestion, statusRightAfterTheThrow, expectWaitedRightAfterTheThrow, answer, waitForEffects, TERMINAL, type Db, type Entry,
} from './fixtures/outcome-unknown-throw-harness.js';
import { THROW_KINDS, type ThrowCfg, type ThrowKind, type Fail } from './fixtures/outcome-unknown-throw-scenario.js';

const dbs: Db[] = [];
afterEach(() => { dbs.splice(0).forEach((d) => d.drop()); });
const newDb = (): Db => { const d = freshDb(); dbs.push(d); return d; };
const ENTRIES: Entry[] = ['runDurable', 'createGnl', 'resumeRun'];
const T = { timeout: 240_000 };
let ids = 0;
const rid = (tag: string) => `ou-throw-${tag}-${process.pid}-${ids++}`;
const tool = (kind: ThrowKind, extra: Partial<ThrowCfg> = {}): ThrowCfg => ({ kind, fail: 'throw', ...extra });

describe.skipIf(!PG_BASE)('R12 · a side-effecting tool that lands its effect and then throws', () => {
  for (const entry of ENTRIES) {
    for (const kind of THROW_KINDS) {
      it(`${entry} · ${kind}: not run again by the framework — one effect, the run waits on the outcome question, gnl pending lists the call`, T, async () => {
        const db = newDb(); const runId = rid('m'); const t = tool(kind);
        const driven = await driveToTheThrow(db, runId, t, entry);
        const early = await statusRightAfterTheThrow(db, runId);
        await continueAgain(db, runId, t, entry, driven.approvals);
        expect(await effects(db), 'the framework executed the tool again on its own: expected 1 effect(s)').toBe(1);
        expectWaitedRightAfterTheThrow(early);
        await expectParkedOnTheOutcomeQuestion(db, runId, 1);
      });
    }
  }

  for (const kind of THROW_KINDS) {
    it(`takeover by another process · ${kind}: createGnl threw it, resumeRun in another process (approvals sent again, and none) does not run it again either`, T, async () => {
      const db = newDb(); const runId = rid('tk'); const t = tool(kind);
      const driven = await driveToTheThrow(db, runId, t, 'createGnl');
      expect(await effects(db), 'setup: one row right after the throw').toBe(1);
      const early = await statusRightAfterTheThrow(db, runId);
      await continueAgain(db, runId, t, 'resumeRun', driven.approvals);
      await continueAgain(db, runId, t, 'createGnl', {});
      expect(await effects(db), 'the framework executed the tool again on its own: expected 1 effect(s)').toBe(1);
      expectWaitedRightAfterTheThrow(early);
      await expectParkedOnTheOutcomeQuestion(db, runId, 1);
    });
  }
});

describe.skipIf(!PG_BASE)('R12 · the person answers the question of a call that threw (point 4)', () => {
  for (const entry of ['runDurable', 'createGnl'] as Entry[]) {
    for (const kind of ['none', 'confirm'] as ThrowKind[]) {
      it(`${entry} · ${kind}: "it ran" — the run continues, the tool is not executed again (1 row), nothing is in doubt any more`, T, async () => {
        const db = newDb(); const runId = rid('ran'); const t = tool(kind);
        const driven = await driveToTheThrow(db, runId, t, entry);
        await expectParkedOnTheOutcomeQuestion(db, runId, 1);
        expect(await answer(db, runId, 'ran'), 'the answer must be recorded').toBe(true);
        await continueAgain(db, runId, t, entry, driven.approvals);
        expect(await effects(db), 'after "it ran" the tool must not be executed again').toBe(1);
        const seen = await observe(db, runId);
        expect(seen.status, 'after "it ran" the run continues to its end').toBe('completed');
        expect(payInDoubt(seen, runId), 'nothing is in doubt after the answer').toBeUndefined();
      });

      it(`${entry} · ${kind}: "it did not run" — the tool is executed exactly once more`, T, async () => {
        const db = newDb(); const runId = rid('notran'); const t = tool(kind); // fails once: the second execution succeeds
        const driven = await driveToTheThrow(db, runId, t, entry);
        await expectParkedOnTheOutcomeQuestion(db, runId, 1);
        expect(await answer(db, runId, 'did-not-run'), 'the answer must be recorded').toBe(true);
        await continueAgain(db, runId, t, entry, driven.approvals);
        expect(await effects(db), 'after "it did not run" the tool runs once more: exactly one more row').toBe(2);
        const seen = await observe(db, runId);
        expect(seen.status).toBe('completed');
        expect(payInDoubt(seen, runId)).toBeUndefined();
      });

      it(`${entry} · ${kind}: the answer is bound to the attempt — a second throw after "it did not run" asks again (2 rows, waiting)`, T, async () => {
        const db = newDb(); const runId = rid('bound'); const t = tool(kind, { failTimes: 2 });
        const driven = await driveToTheThrow(db, runId, t, entry);
        await expectParkedOnTheOutcomeQuestion(db, runId, 1);
        expect(await answer(db, runId, 'did-not-run')).toBe(true);
        await turn(db, { runId, entry, tool: t, approvals: { ...driven.approvals } }); // the one more execution: it throws again
        await expectParkedOnTheOutcomeQuestion(db, runId, 2, 'the answer covered one attempt only');
        await continueAgain(db, runId, t, entry, driven.approvals);
        await expectParkedOnTheOutcomeQuestion(db, runId, 2, 'a continuation ran it again without a new answer');
      });
    }
  }
});

describe.skipIf(!PG_BASE)('R12 · a tool-level timeout (timeouts.toolMs) of a side-effecting tool whose effect lands after it fired (point 2)', () => {
  for (const entry of ['runDurable', 'createGnl'] as Entry[]) {
    it(`${entry}: the effect lands from outside after the timeout — one row eventually, the run waits on the question, no silent re-execution`, T, async () => {
      const db = newDb(); const runId = rid('to'); const t: ThrowCfg = { kind: 'none', fail: 'timeout', toolMs: 300 };
      await turn(db, { runId, entry, tool: t, start: true });
      expect(await waitForEffects(db, 1), 'setup: the outside system lands its effect after the timeout').toBe(1);
      await continueAgain(db, runId, t, entry, {});
      await expectParkedOnTheOutcomeQuestion(db, runId, 1);
    });
  }
});

describe.skipIf(!PG_BASE)('R12 · siblings: what must not change (point 8)', () => {
  it('a tool with NO side effect that throws: the error reaches the model, no question (green today)', T, async () => {
    const db = newDb(); const runId = rid('nse'); const t = tool('none', { sideEffect: false });
    const driven = await driveToTheThrow(db, runId, t, 'runDurable');
    await continueAgain(db, runId, t, 'runDurable', driven.approvals);
    const seen = await observe(db, runId);
    expect(driven.texts.join('|'), 'the thrown error must reach the model').toContain('boom after effect');
    expect(seen.status).toBe('completed');
    expect(payInDoubt(seen, runId), 'no question for a tool with no side effect').toBeUndefined();
  });

  it('input failing the tool\'s schema: never reaches the body, never a question (green today)', T, async () => {
    const db = newDb(); const runId = rid('schema'); const t = tool('none', { badInput: true });
    const first = await turn(db, { runId, entry: 'runDurable', tool: t, start: true });
    await continueAgain(db, runId, t, 'runDurable', {});
    const seen = await observe(db, runId);
    expect(await effects(db), 'the body must never run').toBe(0);
    expect(await keysSeen(db), 'the body must never run').toHaveLength(0);
    expect(payInDoubt(seen, runId), `a schema failure is never an unknown outcome (first turn: ${JSON.stringify(first.result)})`).toBeUndefined();
  });

  it('the body throws the typed "did not run" error ToolDidNotRunError (PROPOSED SURFACE, A9): a plain failure given to the model, no question', T, async () => {
    const Cls = (D as any).ToolDidNotRunError;
    expect(typeof Cls, '@gnldev/durable must export ToolDidNotRunError, a class').toBe('function');
    expect(new Cls('x'), 'ToolDidNotRunError is an Error').toBeInstanceOf(Error);
    const db = newDb(); const runId = rid('dnr'); const t = tool('none', { fail: 'did-not-run' });
    const first = await turn(db, { runId, entry: 'runDurable', tool: t, start: true });
    const seenFirst = await observe(db, runId);
    expect(first.result?.text, 'the failure reaches the model').toContain('pay did not run');
    expect(seenFirst.status, 'a plain failure: the run goes on with it').toBe('completed');
    expect(payInDoubt(seenFirst, runId), 'no question for an error that says "I did not run"').toBeUndefined();
    await continueAgain(db, runId, t, 'runDurable', {});
    expect(payInDoubt(await observe(db, runId), runId), 'still no question after continuations').toBeUndefined();
  });

  // Q6 (answered 2026-11-15): the engine retries an idempotent tool INSIDE the step, at once, with the same key, up to
  // `maxRetries`, before anything is handed to the model. So the three executions happen in ONE turn (no re-drive loop).
  it('an idempotent tool that throws twice then succeeds: executed 3 times inside one step with the SAME idempotency key, never a question', T, async () => {
    const db = newDb(); const runId = rid('idem'); const t = tool('none', { idempotent: true, failTimes: 2 });
    const first = await turn(db, { runId, entry: 'runDurable', tool: t, start: true });
    expect(await effects(db), `executed 3 times inside the one step: two throws, then the success (${JSON.stringify(first.result)})`).toBe(3);
    const keys = await keysSeen(db);
    expect(keys, 'every execution received a key').toHaveLength(3);
    expect(new Set(keys).size, `the three executions must carry ONE idempotency key: ${JSON.stringify(keys)}`).toBe(1);
    expect(keys[0], 'the key is a real one').toBeTruthy();
    const seen = await observe(db, runId);
    expect(payInDoubt(seen, runId), 'an idempotent tool is never asked about').toBeUndefined();
    expect(seen.status).toBe('completed');
  });

  it('recover() answering "happened": no second execution, no question, the run completes (green today)', T, async () => {
    const db = newDb(); const runId = rid('rec-done'); const t = tool('none', { recover: 'done' });
    const driven = await driveToTheThrow(db, runId, t, 'runDurable');
    await continueAgain(db, runId, t, 'runDurable', driven.approvals);
    const seen = await observe(db, runId);
    expect(await effects(db)).toBe(1);
    expect(payInDoubt(seen, runId)).toBeUndefined();
    expect(seen.status).toBe('completed');
  });

  // R22: a plain failure ("did not happen") is NOT a permanent answer — a continuation that MEETS the same call again
  // makes it a new attempt (see a-did-not-run-failure-is-attempted-again-when-the-call-is-met-again.test.ts). Here the
  // run finishes with the failure, so the continuations replay a finished run and meet nothing. The scenario is
  // truthful: the body fails BEFORE its effect, so recover()'s "did not happen" is the truth.
  it('recover() answering "did not happen" (truthfully: nothing landed): a plain failure handed to the model now, no question; a finished run is replayed, not run again', T, async () => {
    const db = newDb(); const runId = rid('rec-notdone'); const t = tool('none', { fail: 'throw-before', recover: 'notdone' });
    const driven = await driveToTheFailure(db, runId, t, 'runDurable');
    const texts = [...driven.texts, ...(await continueAgain(db, runId, t, 'runDurable', driven.approvals))];
    const seen = await observe(db, runId);
    expect(texts.join('|'), 'the failure is handed to the model').toContain('boom before effect');
    expect(payInDoubt(seen, runId), 'recover() answered: no question').toBeUndefined();
    expect(seen.status).toBe('completed');
    expect(await effects(db), 'nothing landed, and the finished run was replayed (it met no call again)').toBe(0);
    expect((await keysSeen(db)).length, 'the body ran once: replaying a finished run starts no attempt').toBe(1);
  });

  it('recover() that itself throws: the next rung — not idempotent, so the outcome question (one effect, waiting)', T, async () => {
    const db = newDb(); const runId = rid('rec-throws'); const t = tool('none', { recover: 'throw' });
    const driven = await driveToTheThrow(db, runId, t, 'runDurable');
    await continueAgain(db, runId, t, 'runDurable', driven.approvals);
    await expectParkedOnTheOutcomeQuestion(db, runId, 1);
  });
});

describe.skipIf(!PG_BASE)('R12 · fake-fix catchers', () => {
  const THROWN: Array<[string, Fail]> = [['a string', 'throw-string'], ['undefined', 'throw-undefined'], ['a rejected promise with a plain object', 'throw-object']];
  for (const [label, fail] of THROWN) {
    for (const kind of ['none', 'confirm'] as ThrowKind[]) {
      it(`the thrown value is ${label} · ${kind}: the rule holds, it is not an Error but it is a throw`, T, async () => {
        const db = newDb(); const runId = rid('nonerr'); const t = tool(kind, { fail });
        const driven = await driveToTheThrow(db, runId, t, 'createGnl');
        await continueAgain(db, runId, t, 'createGnl', driven.approvals);
        await expectParkedOnTheOutcomeQuestion(db, runId, 1);
      });
    }
  }

  for (const kind of ['none', 'confirm'] as ThrowKind[]) {
    it(`one of several calls of ONE model step, issued in parallel, throws · ${kind}: it is asked about; the other calls complete normally, each exactly once`, T, async () => {
      const db = newDb(); const runId = rid('par'); const t = tool(kind, { parallel: true });
      const driven = await driveToTheThrow(db, runId, t, 'runDurable');
      await continueAgain(db, runId, t, 'runDurable', driven.approvals);
      expect(await othersCount(db, 'noteA'), 'the sibling call noteA ran exactly once').toBe(1);
      expect(await othersCount(db, 'noteB'), 'the sibling call noteB ran exactly once').toBe(1);
      await expectParkedOnTheOutcomeQuestion(db, runId, 1);
    });
  }
});

// R12 point 6: "Presets keep their own stricter rules." What each preset does TODAY is printed (look for
// "[preset-today]" in the log). What is asserted, per preset, and why:
//   assistant, headless: they add only the duplicate-call matrix (registry.ts: "YALNIZ tekrar-politikası
//     matrisi"), nothing about a throw — so the default ladder applies: (a) no silent second execution
//     (point 5, the minimum), then (b) the run waits on the question (point 2).
//   critical: refuses a side-effecting tool with no recover() / idempotencyKey at the start (toolPolicy
//     'strict-critical'), before any body runs: asserted as such (0 rows, the refusal names the policy).
//     With recover(): "happened" -> 1 row, completes; "did not happen" -> a plain failure (point 2; the body fails before its effect so
//     the answer is true: 0 rows, the failure handed to the model, no question; R22); recover() that throws -> the question (1 row, waiting). critical's stricter rules may
//     only add to this: none of these three is a weaker outcome than the default ladder gives.
// (The "no silent second execution" cell of assistant/headless was removed: createGnl replays a completed run, so it could not fail for a wrong implementation; the next cell asserts the effect count first and the question after.)
describe.skipIf(!PG_BASE)('R12 · presets × a side-effecting tool that throws after its effect', () => {
  const today = async (label: string, db: Db, runId: string, texts: string[]) => {
    const seen = await observe(db, runId);
    console.log(`[preset-today] ${label}: effects=${await effects(db)} status=${seen.status} inDoubt=${seen.pending.inDoubt.length} texts=${JSON.stringify(texts.map((x) => x.slice(0, 80)))}`);
    return seen;
  };
  for (const preset of ['assistant', 'headless'] as const) {
    for (const kind of ['none', 'confirm'] as ThrowKind[]) {
      const cell = async (landedOnly: boolean) => {
        const db = newDb(); const runId = rid(`p-${preset}`); const t = tool(kind);
        const driven = await driveToTheThrow(db, runId, t, 'createGnl', preset);
        const texts = await continueAgain(db, runId, t, 'createGnl', driven.approvals, preset);
        await today(`${preset}/${kind}`, db, runId, [...driven.texts, ...texts]);
        if (landedOnly) expect(await effects(db), 'no silent second execution of a side-effecting tool, whatever the preset').toBe(1);
        else await expectParkedOnTheOutcomeQuestion(db, runId, 1);
      };
      it(`${preset} · ${kind}: one effect, and the run waits on the outcome question (the light preset adds only the duplicate matrix, so the default ladder applies)`, T, () => cell(false));
    }
  }

  it('critical · no recover(): refused at the start, before any body runs (the stricter rule the preset keeps)', T, async () => {
    const db = newDb(); const runId = rid('p-crit-none'); const t = tool('confirm');
    const first = await turn(db, { runId, entry: 'createGnl', tool: t, start: true, preset: 'critical' });
    console.log(`[preset-today] critical/no-recover: result=${JSON.stringify(first.result)}`);
    expect(await effects(db)).toBe(0);
    expect(String(first.result?.message ?? ''), 'the refusal names the policy').toContain('strict-critical');
  });

  it('critical · recover() answers "happened": one row, the run completes, nothing in doubt', T, async () => {
    const db = newDb(); const runId = rid('p-crit-done'); const t = tool('confirm', { recover: 'done' });
    const driven = await driveToTheThrow(db, runId, t, 'createGnl', 'critical');
    const texts = await continueAgain(db, runId, t, 'createGnl', driven.approvals, 'critical');
    const seen = await today('critical/recover=done', db, runId, [...driven.texts, ...texts]);
    expect(await effects(db), 'no second execution').toBe(1);
    expect(payInDoubt(seen, runId)).toBeUndefined();
    expect(seen.status).toBe('completed');
  });

  // R22: as the default-preset cell above — the scenario is truthful (the body fails before its effect), and the finished
  // run is replayed, so nothing meets the call again here; the "new attempt when met again" cells are in the R22 file.
  it('critical · recover() answers "did not happen" (truthfully: nothing landed): a plain failure to the model, no effect, no question; a finished run is replayed, not run again', T, async () => {
    const db = newDb(); const runId = rid('p-crit-notdone'); const t = tool('confirm', { fail: 'throw-before', recover: 'notdone' });
    const driven = await driveToTheFailure(db, runId, t, 'createGnl', 'critical');
    const texts = await continueAgain(db, runId, t, 'createGnl', driven.approvals, 'critical');
    const seen = await today('critical/recover=notdone', db, runId, [...driven.texts, ...texts]);
    expect([...driven.texts, ...texts].join('|'), 'the failure is handed to the model (a wrong implementation that asks a question instead fails here and below)').toContain('boom before effect');
    expect(await effects(db), 'nothing landed, and the finished run was replayed (it met no call again)').toBe(0);
    expect((await keysSeen(db)).length, 'the body ran once: replaying a finished run starts no attempt').toBe(1);
    expect(payInDoubt(seen, runId)).toBeUndefined();
    expect(TERMINAL.has(String(seen.status)), 'the run ended with the failure handed to the model').toBe(true);
  });

  it('critical · recover() that throws: the outcome question (one row, waiting)', T, async () => {
    const db = newDb(); const runId = rid('p-crit-throws'); const t = tool('confirm', { recover: 'throw' });
    const driven = await driveToTheThrow(db, runId, t, 'createGnl', 'critical');
    const texts = await continueAgain(db, runId, t, 'createGnl', driven.approvals, 'critical');
    await today('critical/recover=throw', db, runId, [...driven.texts, ...texts]);
    await expectParkedOnTheOutcomeQuestion(db, runId, 1);
  });
});

// A7: what the caller gets at the moment of the throw equals what the crash path returns for an open outcome
// question. The crash path is measured here, as round 1 does (the body kills its process after the effect,
// then another process continues the run); the throw path's last turn is compared with it.
describe.skipIf(!PG_BASE)('R12 · what the caller receives at the throw equals what the crash path returns for an open outcome question (A7)', () => {
  for (const entry of ENTRIES) {
    it(`${entry} · confirm: same ok / error name / error code / interrupts as the crash path's response`, T, async () => {
      // Crash path (round-1 scenario): approve, die inside the body after the effect, a takeover turn answers.
      const cdb = newDb(); const crunId = rid('a7c');
      const s0 = await crashTurn(cdb, { runId: crunId, kind: 'confirm', entry, start: true });
      const first = s0.result?.interrupts?.[0]?.toolCallId;
      if (!first) throw new Error(`setup: the crash scenario did not ask: ${JSON.stringify(s0.result)}`);
      const { approvals } = await approveUntilTheBodyRuns(cdb, { runId: crunId, kind: 'confirm', entry, crash: 'after', firstQuestion: first });
      const crash = await crashTurn(cdb, { runId: crunId, kind: 'confirm', entry, approvals: { ...approvals }, crash: 'none' });
      const shape = (r: any) => ({ ok: r?.ok, name: r?.name, code: r?.code, interrupts: (r?.interrupts ?? []).length });
      // Throw path: the turn in which the body ran and threw.
      const tdb = newDb(); const trunId = rid('a7t');
      const driven = await driveToTheThrow(tdb, trunId, tool('confirm'), entry);
      const thrown = driven.turns.at(-1)!;
      expect(shape(thrown.result), `the throw's response must equal the crash path's response for an open question (crash path: ${JSON.stringify(crash.result)})`).toEqual(shape(crash.result));
    });
  }
});
