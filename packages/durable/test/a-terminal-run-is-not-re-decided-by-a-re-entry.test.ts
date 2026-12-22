// Ruling K-1 T4 (round 5; finding O3, Q4/S3 before it): a run that has ENDED is not re-decided by a re-entry.
//
//   completed and canceled — never re-decided: no tool body, no model call, status unchanged, nothing listed,
//     the recorded outcome answers (a completed run its text, a canceled run its cancellation).
//   failed — where an entry re-opens it exactly as `main` (0.18.0) re-opens it, it is an OPEN run again and the
//     R20 invariant holds for it from then on. Where `main` does NOT re-open a failed run, the branch must not
//     either.
//
// MEASURED on main @ 7cfef901 (log `.impl/t5-t4-measure-main.log`; table in the report): for `runDurable` and
// `resumeRun` a failed run is NOT re-opened — the call ends in SideEffectRetryBlockedError, the run stays `failed`,
// nothing is listed, no body runs. (A completed run is clobbered to `failed` by the same call on `main`; the
// ruling says it must not be re-decided at all, so the completed cells pin the ruling, not `main`.)
// On the tip a failed run is re-entered into an open run parked on an OutcomeUnknownError question — RED below.
//
// The states are what 0.18.0 itself left (journals captured from main, restored into a real Postgres database
// per test), then re-entered by this version. Real Postgres because the states are 0.18 rows of the store; no
// process boundary is involved in the re-entry (it is one call), so no extra OS process is started.
// The sibling entries live next to their packages: cli (gnl resume), server (REST resume), queue (retryJob).
//
// PROPOSED SURFACE: none.
import { describe, it, afterEach } from 'vitest';
import {
  PG_BASE, freshDb, restore018, openStore, seen, recordedText, scenario, expectNotRedecided, failedWith, Durable, PROMPT, MAX_STEPS, STATES,
  type Db, type Outcome, type State,
} from './fixtures/a-terminal-run-harness.js';

const dbs: Db[] = [];
afterEach(() => { dbs.splice(0).forEach((d) => d.drop()); });
const T = { timeout: 60_000 };

type Entry = 'runDurable' | 'resumeRun';
async function reEnter(entry: Entry, state: State) {
  const db = freshDb(); dbs.push(db);
  const { runId } = await restore018(db, state);
  const storage = await openStore(db);
  try {
    const recorded = await recordedText(storage, runId);
    const s = scenario();
    let outcome: Outcome;
    try {
      const r: any = entry === 'runDurable'
        ? await Durable.runDurable({ runId, journal: storage.runs as any, model: s.model, tools: s.tools, prompt: PROMPT, maxSteps: MAX_STEPS } as any)
        : await Durable.resumeRun(runId, { journal: storage.runs as any, model: s.model, tools: s.tools, stopWhen: ({ steps }: any) => steps.length >= MAX_STEPS } as any);
      outcome = { ok: true, text: r?.text };
    } catch (e) { outcome = failedWith(e); }
    return { runId, outcome, counts: { ...s.counts }, after: await seen(storage, runId), recorded };
  } finally { await storage.close().catch(() => {}); }
}

describe.skipIf(!PG_BASE)('K-1 T4: a terminal run is not re-decided by runDurable / resumeRun', () => {
  for (const entry of ['runDurable', 'resumeRun'] as const) {
    for (const state of STATES) {
      const kind = state === 'completed' || state === 'canceled' ? 'never re-decided' : 'not re-opened (main does not re-open it on this entry)';
      it(`${entry} · ${state}: ${kind}`, T, async () => {
        const r = await reEnter(entry, state);
        await expectNotRedecided(state, entry, r);
      });
    }
  }
});
