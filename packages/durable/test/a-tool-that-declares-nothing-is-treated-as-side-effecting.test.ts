// The interim rule for a tool that declares nothing (R13 REVISED, K-1 round 3): until every tool must declare
// its side-effect status (decision K-10, a later task — not tested here), a tool that declares nothing
// (`sideEffect` and `idempotent` both undefined, no confirm/approve) is treated as SIDE-EFFECTING on the
// throw path exactly as on the crash path (`sideEffect = tool.sideEffect ?? tool.idempotent !== true`):
// a throw after its effect waits on the outcome question and is never executed again by the framework.
// Declared tools behave as R12 says: `sideEffect: false` hands its error to the model, `idempotent: true`
// is retried with the same key. A COMPLETED 0.18 run holding a `failed` record (undeclared tool or
// `sideEffect: true`) is not re-decided by a manual resume — it answers with its recorded outcome (Q4) (0.18 wrote `sideEffect: true` on both: the two
// journals in fixtures/outcome-unknown-throw-journal-018-*.json, captured on `main` @ 7cfef901, differ only
// in the run id).
//
// Real Postgres, one database per test; the scenario is packages/durable/test/fixtures/outcome-unknown-throw-*.
// PROPOSED SURFACE: none beyond R12's.
import { describe, it, expect, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { helperPool } from '../../../test/support/pg-admin.js';
import { PostgresStorage } from '../src/postgres-storage.js';
import { restore018Upgraded, type Legacy018Tables } from './legacy-018-pg.js';
import {
  PG_BASE, freshDb, effects, observe, turn, driveToTheThrow, continueAgain, payInDoubt, expectParkedOnTheOutcomeQuestion, TERMINAL, type Db, type Entry,
} from './fixtures/outcome-unknown-throw-harness.js';
import { CREATE_TABLES, type ThrowCfg } from './fixtures/outcome-unknown-throw-scenario.js';

const here = dirname(fileURLToPath(import.meta.url));
const dbs: Db[] = [];
afterEach(() => { dbs.splice(0).forEach((d) => d.drop()); });
const newDb = (): Db => { const d = freshDb(); dbs.push(d); return d; };
const T = { timeout: 240_000 };
let ids = 0;
const rid = (tag: string) => `ou-undecl-${tag}-${process.pid}-${ids++}`;
const undeclared = (extra: Partial<ThrowCfg> = {}): ThrowCfg => ({ kind: 'none', fail: 'throw', undeclared: true, ...extra });

describe.skipIf(!PG_BASE)('(i) a tool that declares nothing and throws after its effect is treated like a sideEffect: true tool', () => {
  for (const entry of ['runDurable', 'createGnl', 'resumeRun'] as Entry[]) {
    it(`${entry}: the run waits on the outcome question, one effect — also after continuations`, T, async () => {
      const db = newDb(); const runId = rid('i'); const t = undeclared();
      const driven = await driveToTheThrow(db, runId, t, entry);
      await continueAgain(db, runId, t, entry, driven.approvals);
      await expectParkedOnTheOutcomeQuestion(db, runId, 1);
    });
  }
});

describe.skipIf(!PG_BASE)('(ii) tools that declare themselves behave as R12 says', () => {
  it('sideEffect: false — the error reaches the model, no question, the run completes', T, async () => {
    const db = newDb(); const runId = rid('nse'); const t: ThrowCfg = { kind: 'none', fail: 'throw', sideEffect: false };
    const driven = await driveToTheThrow(db, runId, t, 'runDurable');
    await continueAgain(db, runId, t, 'runDurable', driven.approvals);
    const seen = await observe(db, runId);
    expect(driven.texts.join('|'), 'the thrown error must reach the model').toContain('boom after effect');
    expect(seen.status).toBe('completed');
    expect(payInDoubt(seen, runId)).toBeUndefined();
  });

  it('idempotent: true — throws twice then succeeds: executed 3 times inside one step, never a question', T, async () => {
    const db = newDb(); const runId = rid('idem'); const t: ThrowCfg = { kind: 'none', fail: 'throw', idempotent: true, failTimes: 2 };
    const first = await turn(db, { runId, entry: 'runDurable', tool: t, start: true });
    expect(await effects(db), `executed 3 times inside the one step: two throws, then the success (${JSON.stringify(first.result)})`).toBe(3);
    const seen = await observe(db, runId);
    expect(payInDoubt(seen, runId), 'an idempotent tool is never asked about').toBeUndefined();
    expect(seen.status).toBe('completed');
  });
});

describe.skipIf(!PG_BASE)('(iii) the existing duplicate net: the same call repeated after a SUCCESS', () => {
  it('a tool that declares nothing (sideEffectDuplicates default): the repeat is asked about by an approval question — 1 row', T, async () => {
    const db = newDb(); const runId = rid('b2');
    const r = await turn(db, { runId, entry: 'createGnl', tool: undeclared({ repeat: true, fail: 'none' }), start: true });
    const seen = await observe(db, runId);
    const asked = r.result?.interrupts?.[0];
    expect(asked?.toolCallId, `the repeat must be asked about (main: interrupt for call-pay-2, needs 'confirm'): ${JSON.stringify(r.result)}`).toMatch(/^call-pay-2/);
    expect(asked?.needs).toBe('confirm');
    expect(await effects(db)).toBe(1);
    expect(TERMINAL.has(String(seen.status))).toBe(false);
  });
});

describe.skipIf(!PG_BASE)('(iii) the crash path: a tool that declares nothing whose process died mid-body owes the outcome question', () => {
  for (const entry of ['runDurable', 'createGnl', 'resumeRun'] as Entry[]) {
    it(`${entry}: dies after its effect, another process takes over — one effect, the run waits, gnl pending lists the call (green today)`, T, async () => {
      const db = newDb(); const runId = rid('d'); const t = undeclared({ fail: 'crash' });
      const died = await turn(db, { runId, entry, tool: t, start: true });
      expect(died.signal, `setup: the body kills its process after the effect: ${died.stderr.slice(-300)}`).toBe('SIGKILL');
      expect(await effects(db), 'setup: one effect landed').toBe(1);
      const taker: ThrowCfg = { ...t, fail: 'none' };
      await turn(db, { runId, entry, tool: taker });
      await turn(db, { runId, entry, tool: taker });
      await expectParkedOnTheOutcomeQuestion(db, runId, 1);
    });
  }
});

// (iv) corrected in round 4 (architect Q4): both fixtures are COMPLETED 0.18 runs. A terminal run is not re-decided
// by a manual resume: it answers with its recorded outcome, runs nothing, and parks on nothing. The R20 invariant holds
// for this entry too: the engine never refuses with OutcomeUnknownError for a call pendingWork does not list.
describe.skipIf(!PG_BASE)('(iv) a COMPLETED 0.18 run holding a `failed` side-effecting record is not re-decided by a manual resumeRun, whether the tool declares nothing or sideEffect: true', () => {
  async function restore018(db: Db, file: string) {
    const fixture = JSON.parse(readFileSync(join(here, 'fixtures', file), 'utf8')) as { runId: string; effects: number; tables: Record<string, unknown[]> };
    // The real 0.18 PostgresStorage makes the 0.18 tables, the captured rows go in, today's upgrade() serves them.
    await restore018Upgraded(db.url, { tables: fixture.tables as Legacy018Tables });
    const pool = helperPool(db.url);
    try {
      for (const sql of CREATE_TABLES) await pool.query(sql);
      for (let i = 0; i < fixture.effects; i++) await pool.query('INSERT INTO outcome_unknown_effects (pid) VALUES (0)');
    } finally { await pool.end(); }
    return fixture.runId;
  }

  /** A manual resume of the terminal run: its recorded answer, no execution, nothing to answer, still completed. */
  async function expectAnsweredFromTheRecord(db: Db, runId: string, tool: ThrowCfg) {
    for (let i = 0; i < 2; i++) {
      const r = await turn(db, { runId, entry: 'resumeRun', tool });
      const seen = await observe(db, runId);
      if (r.result?.name === 'OutcomeUnknownError') {
        expect(payInDoubt(seen, runId), `resumeRun refused with OutcomeUnknownError but pendingWork lists nothing to answer (R20 invariant): ${JSON.stringify(r.result).slice(0, 300)}`).toBeDefined();
      }
      expect(r.result?.ok, `a completed run answers a resume with its recorded outcome, not a refusal: ${JSON.stringify(r.result).slice(0, 300)}`).toBe(true);
      expect(seen.status, 'a terminal run is not re-decided by a resume').toBe('completed');
      expect(payInDoubt(seen, runId), 'a terminal run has no open outcome question').toBeUndefined();
    }
    expect(await effects(db), 'nothing ran again').toBe(1);
  }

  it('the tool declares nothing: resumeRun of the completed 0.18 run answers with its recorded outcome (one effect, completed, nothing listed)', T, async () => {
    const db = newDb();
    const runId = await restore018(db, 'outcome-unknown-throw-journal-018-undeclared.json');
    expect(await effects(db), 'setup: the effect 0.18 landed').toBe(1);
    expect((await observe(db, runId)).status, 'setup: the 0.18 run is completed').toBe('completed');
    await expectAnsweredFromTheRecord(db, runId, undeclared());
  });

  it('the tool declares sideEffect: true: resumeRun of the completed 0.18 run answers with its recorded outcome (one effect, completed, nothing listed)', T, async () => {
    const db = newDb();
    const runId = await restore018(db, 'outcome-unknown-throw-journal-018-declared.json');
    expect(await effects(db), 'setup: the effect 0.18 landed').toBe(1);
    expect((await observe(db, runId)).status, 'setup: the 0.18 run is completed').toBe('completed');
    await expectAnsweredFromTheRecord(db, runId, { kind: 'none', fail: 'throw' });
  });
});
