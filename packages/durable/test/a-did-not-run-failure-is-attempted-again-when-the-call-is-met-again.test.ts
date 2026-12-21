// Ruling R22 (K-1 round 4, defect Y2): a failure that states the effect did NOT happen — recover() answered
// "not done", or the body threw `ToolDidNotRunError` — keeps the 0.18 meaning of `failed`. The error is handed to
// the model now; when the SAME call is met again by a continuation (a job's retry, a resume, a takeover), it is a
// NEW attempt within `maxRetries`, with the ladder consulted first: recover() is asked again BEFORE the body.
// Never more than one effect. Today the failure is a permanent answer: the call is never attempted again, so a
// reply cut BEFORE delivery is lost (packages/channels/test/a-slack-message-is-answered-once.test.ts).
//
// The scenario (real Postgres, real processes, a scripted model): `pay` writes its effect into a table with NO
// unique constraint. The run must NOT finish after the failure: the model step that follows the tool's result
// SIGKILLs its own process on its first call (counted in a table), so the next process — through the same entry —
// replays the run and meets the failed call again. The call log (one serial, rows 'recover' / 'body' / 'model')
// makes the ORDER assertable across processes.
//
//   cut before delivery   recover() truthful ("done" iff an effect row exists), the body throws BEFORE its effect
//                         on its first execution: the model gets the error; on the continuation recover() is
//                         asked first, the body runs once more and lands the effect: ONE effect, run completes.
//   cut after delivery    the body lands the effect THEN throws: recover() says done at once, no failure at all,
//                         no second body (R12's own rule). GREEN today, on purpose: the sibling that must stay green.
//   did-not-run           the body throws ToolDidNotRunError on its first execution (no recover()): new attempt, one effect.
//   did-not-run+recover   the same with a recover(): it is asked before the body of the new attempt.
//   ceiling               a body that ALWAYS throws ToolDidNotRunError and a model step that always crashes:
//                         the body never runs more than maxRetries (default 3) times, and never lands an effect.
//
// Note on the log: at the throw itself the ladder may ask recover() once (it answers "not done"), so the first
// failure shows as `body, recover`; what is asserted is the order that matters — every body AFTER the first is
// directly preceded by a recover() — not an exact log.
//
// No PROPOSED SURFACE: ToolDidNotRunError is exported today (R12 / A9); nothing else new is assumed.
import { describe, it, expect, afterEach } from 'vitest';
import * as D from '../src/index.js';
import {
  PG_BASE, freshDb, effects, observe, turn, keysSeen, callLog, TERMINAL, type Db, type Entry, type Exit,
} from './fixtures/outcome-unknown-throw-harness.js';
import type { ThrowCfg } from './fixtures/outcome-unknown-throw-scenario.js';

const dbs: Db[] = [];
afterEach(() => { dbs.splice(0).forEach((d) => d.drop()); });
const newDb = (): Db => { const d = freshDb(); dbs.push(d); return d; };
const ENTRIES: Entry[] = ['runDurable', 'resumeRun', 'createGnl'];
const T = { timeout: 240_000 };
let ids = 0;
const rid = (tag: string) => `ou-dnr-${tag}-${process.pid}-${ids++}`;
const MAX_RETRIES = 3; // DEFAULT_MAX_RETRIES in durable-tool.ts, read before asserting

const cfgOf = (extra: Partial<ThrowCfg>): ThrowCfg => ({ kind: 'none', fail: 'throw-before', callLog: true, modelCrash: 'once', ...extra });

/** The first turn: the run starts, the tool fails, and the model step after it kills the process. */
async function firstTurn(db: Db, runId: string, t: ThrowCfg, entry: Entry): Promise<Exit> {
  const first = await turn(db, { runId, entry, tool: t, start: true });
  expect(first.signal, `setup: the model step after the failure must kill its process (result=${JSON.stringify(first.result)} stderr=${first.stderr.slice(-300)})`).toBe('SIGKILL');
  return first;
}

/** Continuations through `entry`, each in a process of its own, until the run is over (bounded). */
async function continueUntilOver(db: Db, runId: string, t: ThrowCfg, entry: Entry): Promise<Exit[]> {
  const turns: Exit[] = [];
  for (let i = 0; i < 4; i++) {
    turns.push(await turn(db, { runId, entry, tool: t, start: false }));
    if (TERMINAL.has(String((await observe(db, runId)).status))) break;
  }
  return turns;
}

/** Every body after the first is directly preceded by a recover(): the ladder is consulted before a new attempt. */
function expectRecoverBeforeEveryNewAttempt(log: Array<{ kind: string }>): void {
  const tool = log.filter((l) => l.kind === 'recover' || l.kind === 'body').map((l) => l.kind);
  const bodies = tool.flatMap((k, i) => (k === 'body' ? [i] : []));
  for (const i of bodies.slice(1)) expect(tool[i - 1], `recover() must be asked before the body of a new attempt; tool calls in order: ${tool.join(', ')}`).toBe('recover');
}

describe.skipIf(!PG_BASE)('R22 · a failure that says the effect did NOT happen is attempted again when the call is met again', () => {
  for (const entry of ENTRIES) {
    it(`${entry} · cut BEFORE delivery, recover() truthful: the model gets the error now; the continuation asks recover() first, runs the body once more — ONE effect, the run completes`, T, async () => {
      const db = newDb(); const runId = rid('before'); const t = cfgOf({ recover: 'done' });
      await firstTurn(db, runId, t, entry);
      expect(await effects(db), 'setup: the first execution threw before its effect').toBe(0);
      const seenByModel = (await callLog(db)).filter((l) => l.kind === 'model');
      expect(seenByModel[0]?.detail ?? '', 'the error is handed to the model at once').toContain('boom before effect');
      await continueUntilOver(db, runId, t, entry);
      const log = await callLog(db);
      expect(await effects(db), 'the failed call was never attempted again by the continuation (a permanent answer), or ran more than once').toBe(1);
      expect((await keysSeen(db)).length, 'the body ran exactly twice: the failure, then the new attempt').toBe(2);
      expectRecoverBeforeEveryNewAttempt(log);
      expect(String((await observe(db, runId)).status), 'the run completes').toBe('completed');
    });

    it(`${entry} · cut AFTER delivery (the body landed the effect, then threw), recover() truthful: recover() says done, no second body — ONE effect (R12's rule; GREEN today)`, T, async () => {
      const db = newDb(); const runId = rid('after'); const t = cfgOf({ fail: 'throw', recover: 'done' });
      await firstTurn(db, runId, t, entry);
      await continueUntilOver(db, runId, t, entry);
      expect(await effects(db), 'the effect landed once and must not land again').toBe(1);
      expect((await keysSeen(db)).length, 'no second body').toBe(1);
      expect((await callLog(db)).filter((l) => l.kind === 'recover').length, 'recover() decided').toBeGreaterThanOrEqual(1);
      expect(String((await observe(db, runId)).status)).toBe('completed');
    });

    it(`${entry} · the body threw ToolDidNotRunError, no recover(): the model gets it now; the continuation is a new attempt — ONE effect`, T, async () => {
      expect(typeof (D as any).ToolDidNotRunError, '@gnldev/durable exports ToolDidNotRunError').toBe('function');
      const db = newDb(); const runId = rid('dnr'); const t = cfgOf({ fail: 'did-not-run-first' });
      await firstTurn(db, runId, t, entry);
      expect(await effects(db), 'setup: it did not run').toBe(0);
      expect((await callLog(db)).filter((l) => l.kind === 'model')[0]?.detail ?? '', 'the failure reaches the model at once').toContain('pay did not run');
      await continueUntilOver(db, runId, t, entry);
      expect(await effects(db), 'the call that said "I did not run" was never attempted again (a permanent answer), or ran more than once').toBe(1);
      expect((await keysSeen(db)).length, 'the body ran exactly twice').toBe(2);
      expect(String((await observe(db, runId)).status), 'the run completes').toBe('completed');
    });

    it(`${entry} · ToolDidNotRunError and a recover(): recover() is asked before the body of the new attempt — ONE effect`, T, async () => {
      const db = newDb(); const runId = rid('dnr-rec'); const t = cfgOf({ fail: 'did-not-run-first', recover: 'done' });
      await firstTurn(db, runId, t, entry);
      const before = (await callLog(db)).filter((l) => l.kind === 'recover').length;
      await continueUntilOver(db, runId, t, entry);
      const log = await callLog(db);
      expect(log.filter((l) => l.kind === 'recover').length, 'recover() must be asked again on the continuation, before its body').toBeGreaterThan(before);
      expectRecoverBeforeEveryNewAttempt(log);
      expect(await effects(db), 'one effect').toBe(1);
      expect((await keysSeen(db)).length, 'the body ran exactly twice').toBe(2);
      expect(String((await observe(db, runId)).status), 'the run completes').toBe('completed');
    });

    it(`${entry} · within maxRetries: a body that ALWAYS throws ToolDidNotRunError under a model step that always crashes — new attempts, never more than ${MAX_RETRIES} bodies, never an effect`, T, async () => {
      const db = newDb(); const runId = rid('ceiling'); const t = cfgOf({ fail: 'did-not-run', modelCrash: 'always' });
      await firstTurn(db, runId, t, entry);
      for (let i = 0; i < 6; i++) await turn(db, { runId, entry, tool: t, start: false });
      const bodies = (await keysSeen(db)).length;
      expect(bodies, `the body must never run more than maxRetries (${MAX_RETRIES}) times`).toBeLessThanOrEqual(MAX_RETRIES);
      expect(await effects(db), 'the body never lands an effect').toBe(0);
      expect(bodies, 'the continuations met the call again and attempted it again (a permanent answer would leave 1 body)').toBeGreaterThan(1);
    });
  }
});
