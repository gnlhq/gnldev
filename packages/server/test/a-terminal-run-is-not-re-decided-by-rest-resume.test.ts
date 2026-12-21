// Ruling K-1 T4 (round 5; finding O3) through REST `POST /agents/:name/resume`.
//
// MEASURED on main @ 7cfef901 (log `.impl/t5-t4-measure-main.log`): this is the ONE entry where `main` leaves a
// failed run OPEN — the resume answers 409 `side_effect_retry_blocked`, the run is `running` and `pendingWork`
// lists its call (R20 holds on `main` for it). So:
//   completed / canceled — never re-decided (ruling; `main` re-opens a completed run here, the ruling says it must
//     not: pinned as the ruling says); canceled answers 409 `run_canceled`, as on `main`.
//   failed — the branch re-opens it exactly as `main` does (status open, call listed), and from that moment the
//     R20 invariant holds: listed, answerable with declareInDoubtDone / declareInDoubtNotDone, kept by
//     `sweepRuns` on the fast and the slow path. Pinned as parity with `main`: the run IS open afterwards.
//
// Real Postgres (the states are 0.18.0 rows restored by the shared helper); the handler is called in-process
// (`createRestApi`'s fetch handler), no process boundary in the claim.
//
// PROPOSED SURFACE: none.
import { describe, it, afterEach } from 'vitest';
import * as DurableDist from '@gnldev/durable';
import { PostgresStorage as PostgresDist } from '@gnldev/durable/postgres';
import { createRestApi } from '../src/index.js';
import { call } from './call.js';
import {
  PG_BASE, freshDb, restore018, openStore, seen, recordedText, scenario, expectNotRedecided, reopenedFailedRunChecks, STATES, waitUntilIdle,
  type Db, type Outcome, type State, type Copy,
} from '../../durable/test/fixtures/a-terminal-run-harness.js';

// The store is made and read by the SAME copy of durable the server imports (`@gnldev/durable` = dist): a store of
// another copy is refused before the resume decides anything, which would leave the promise untested.
const copy = { PostgresStorage: PostgresDist, Durable: DurableDist } as unknown as Copy;

const dbs: Db[] = [];
afterEach(() => { dbs.splice(0).forEach((d) => d.drop()); });

async function restResume(db: Db, state: State) {
  const { runId } = await restore018(db, state);
  const storage = await openStore(db, copy);
  try {
    const recorded = await recordedText(storage, runId);
    const s = scenario(copy);
    const api = createRestApi({ storage: storage as any, agents: { pay: { model: s.model, tools: s.tools, maxSteps: 6 } } } as any, { allowOpenAccess: true });
    const res = await call(api, '/agents/pay/resume', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ runId, approvals: {} }) });
    const body: any = await res.json().catch(() => ({}));
    const outcome: Outcome = { ok: res.status < 300, name: body.code ?? body.error, text: body.text };
    await waitUntilIdle(storage, runId, state === 'completed' || state === 'canceled' ? state : undefined, 20_000, copy); // the lease is released a moment after the response; read the settled store
    return { runId, outcome, counts: { ...s.counts }, after: await seen(storage, runId, copy), recorded };
  } finally { await storage.close().catch(() => {}); }
}

describe.skipIf(!PG_BASE)('K-1 T4: a terminal run is not re-decided by REST resume', () => {
  for (const state of ['completed', 'canceled'] as const) {
    it(`REST resume · ${state}: never re-decided`, { timeout: 60_000 }, async () => {
      const db = freshDb(); dbs.push(db);
      await expectNotRedecided(state, 'REST resume', await restResume(db, state));
    });
  }
  for (const c of reopenedFailedRunChecks(async (db, state) => { const r = await restResume(db, state); return { runId: r.runId, counts: r.counts }; }, copy)) {
    it(`REST resume · ${c.name}`, { timeout: 90_000 }, async () => { const db = freshDb(); dbs.push(db); await c.run(db); });
  }
});
