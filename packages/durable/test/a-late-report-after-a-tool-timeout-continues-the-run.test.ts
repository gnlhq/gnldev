// Ruling R16 (K-1, round 3): when a side-effecting tool's body finishes AFTER its tool-level timeout
// (`timeouts.toolMs`) and reports its own result, that late report wakes the run exactly as a person's answer
// does — the run continues on it, with nobody answering and without waiting for the periodic safety look
// (the executor's slow sweep, minutes).
//
// Scenario: a long-lived `createGnl` app process (fixtures/outcome-unknown-throw-late-app.ts: executor and
// sweep running) begins one run whose tool `pay` is `sideEffect: true`, lands its effect, outlives
// `toolMs` (500 ms), and returns `{ paid: true }` 2.5 s after it started. The test waits for the effect, then
// for the run to be `completed`.
//
// Bound asserted: the run is `completed` within LATE_REPORT_WAKES_WITHIN_MS of the effect landing — 10 s, ten
// sweeps of the executor's default 1 s, far under the 5-minute safety look. Nobody answers anything; the
// effect count stays 1.
//
// PROPOSED SURFACE: none beyond today's API (`timeouts.toolMs` on createGnl's config, R16's text).
import { describe, it, expect, afterEach } from 'vitest';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PG_BASE, freshDb, effects, observe, sleep, type Db } from './fixtures/outcome-unknown-throw-harness.js';
import { startServer, type Server } from './outcome-unknown/harness.js';

const APP = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'outcome-unknown-throw-late-app.ts');
const LATE_REPORT_WAKES_WITHIN_MS = 10_000;
const dbs: Db[] = [];
const servers: Server[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) { s.kill(); await s.died; }
  dbs.splice(0).forEach((d) => d.drop());
});

describe.skipIf(!PG_BASE)('R16 · a late report after a tool timeout continues the run', () => {
  it(`the body outlives timeouts.toolMs and reports its result: the run completes within ${LATE_REPORT_WAKES_WITHIN_MS} ms of the effect, nobody answering, one effect`, { timeout: 120_000 }, async () => {
    const db = freshDb(); dbs.push(db);
    const app = await startServer(APP, db, { toolMs: 500, finishAfterMs: 2500 }); servers.push(app);
    const landed = Date.now() + 30_000;
    let t0 = 0;
    while (Date.now() < landed) { if ((await effects(db)) >= 1) { t0 = Date.now(); break; } await sleep(100); }
    expect(t0, 'setup: the effect landed').toBeGreaterThan(0);
    let status: string | undefined;
    let took = Infinity;
    while (Date.now() - t0 < LATE_REPORT_WAKES_WITHIN_MS) {
      status = (await observe(db, 'late-1')).status;
      if (status === 'completed') { took = Date.now() - t0; break; }
      await sleep(250);
    }
    console.log(`[r16] status=${status} took=${took} ms after the effect landed`);
    expect(status, `the late report must continue the run within ${LATE_REPORT_WAKES_WITHIN_MS} ms of the effect (no answer given, no wait for the safety look)`).toBe('completed');
    expect(await effects(db), 'the effect is not run again').toBe(1);
  });
});
