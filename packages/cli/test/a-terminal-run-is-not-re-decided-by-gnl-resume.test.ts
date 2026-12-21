// Ruling K-1 T4 (round 5; finding O3) through `gnl resume`: a run that has ENDED is not re-decided by it.
// Same pins as packages/durable/test/a-terminal-run-is-not-re-decided-by-a-re-entry.test.ts (see its header for
// the measurement on main @ 7cfef901): completed and canceled — never re-decided; failed — `main` does not re-open
// it through `gnl resume` (SideEffectRetryBlockedError, status stays failed, nothing listed), so the branch must not.
//
// The call is `resumeRunCore`, the function `gnl resume` runs after reading its arguments and config (the same
// one packages/cli/test/resume.test.ts calls); the config is `{ journal, agents }`. Real Postgres: the run states
// are the 0.18.0 rows restored by the shared helper. No process boundary in the claim.
//
// PROPOSED SURFACE: none.
import { describe, it, expect, afterEach } from 'vitest';
import * as DurableDist from '@gnldev/durable';
import { PostgresStorage as PostgresDist } from '@gnldev/durable/postgres';
import { resumeRunCore } from '../src/commands/resume.js';
import {
  PG_BASE, freshDb, restore018, openStore, seen, recordedText, scenario, expectNotRedecided, failedWith, statusOf, STATES,
  type Db, type Outcome, type State, type Copy,
} from '../../durable/test/fixtures/a-terminal-run-harness.js';

// The store is made and read by the SAME copy of durable `resumeRunCore` is given (`@gnldev/durable` = dist): a store
// of another copy is refused before the resume decides anything, which would leave the promise untested.
const copy = { PostgresStorage: PostgresDist, Durable: DurableDist } as unknown as Copy;

const dbs: Db[] = [];
afterEach(() => { dbs.splice(0).forEach((d) => d.drop()); });

async function gnlResume(state: State) {
  const db = freshDb(); dbs.push(db);
  const { runId } = await restore018(db, state);
  const storage = await openStore(db, copy);
  try {
    const recorded = await recordedText(storage, runId);
    const s = scenario(copy);
    const config = { storage, agents: { pay: { model: s.model, tools: s.tools, maxSteps: 6 } } } as any;
    let outcome: Outcome;
    try { const r = await resumeRunCore(config, DurableDist as any, runId, 'pay'); outcome = { ok: true, text: r.text }; } catch (e) { outcome = failedWith(e); }
    return { outcome, counts: { ...s.counts }, after: await seen(storage, runId, copy), recorded };
  } finally { await storage.close().catch(() => {}); }
}

describe.skipIf(!PG_BASE)('K-1 T4: a terminal run is not re-decided by gnl resume', () => {
  for (const state of STATES) {
    it(`gnl resume · ${state}: ${state === 'completed' || state === 'canceled' ? 'never re-decided' : 'not re-opened (main does not re-open it)'}`, { timeout: 60_000 }, async () => {
      const done = await gnlResume(state);
      await expectNotRedecided(state, 'gnl resume', done);
      // The real answer of the resume, not only the absence of a re-decision: a failed run is refused (measured on 0.18.0 `main`:
      // SideEffectRetryBlockedError). A refusal made before the resume decided anything (a foreign store copy: TypeError) is not it.
      if (statusOf(state) === 'failed') expect(done.outcome, `gnl resume on a ${state} run answers with the retry refusal`).toMatchObject({ ok: false, name: 'SideEffectRetryBlockedError' });
    });
  }
});
