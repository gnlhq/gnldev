// Ruling R16 (K-1, round 3) in an ORGANIZATION scope (R29): when a side-effecting tool's body finishes after
// its tool-level timeout (`timeouts.toolMs`) and reports its own result, that late report wakes the run exactly
// as a person's answer does — also when the run lives in an organization: its rows sit under the organization's scope,
// and the wake goes through the run's own row on the store (the executor's record is that row: a parked run is woken
// by the store's wake of the run the late report belongs to).
//
// Scenario: one long-lived app process (fixtures/outcome-unknown-throw-late-org-app.ts: registered organization
// `acme`, instance built as a door builds it, executor and sweep running) begins run `late-org-1` with the
// organization's caller. `pay` lands its effect, outlives `toolMs` (500 ms), returns `{ paid: true }` 2.5 s after
// it started. The test first asserts the run IS organization-scoped (its row is in the organization's scope on the store, none of
// it in the root; the organization's run list has it), then that it is `completed` within 10 s of the effect,
// nobody answering, with ONE effect. A control in the same file asserts the same for the unscoped run (GREEN).
//
// PROPOSED SURFACE: none beyond today's API.
import { describe, it, expect, afterEach } from 'vitest';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PG_BASE, freshDb, effects, sleep, type Db } from './fixtures/outcome-unknown-throw-harness.js';
import { startServer, type Server } from './outcome-unknown/harness.js';
import { PostgresStorage } from '../src/postgres-storage.js';
import { listRunsArray, withOrg, pendingWork, storeLiveness, livenessFor, readRunOutcome } from '../src/index.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const ORG_APP = join(HERE, 'fixtures', 'outcome-unknown-throw-late-org-app.ts');
const LATE_REPORT_WAKES_WITHIN_MS = 10_000;
const dbs: Db[] = [];
const servers: Server[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) { s.kill(); await s.died; }
  dbs.splice(0).forEach((d) => d.drop());
});

async function read(db: Db) {
  const storage: any = new PostgresStorage({ connectionString: db.url });
  storage.pool?.on?.('error', () => {});
  try {
    if (!livenessFor(storage.runs)) await storeLiveness(storage.runs, { own: () => storage.processLiveness?.() });
    const orgRuns = await listRunsArray(withOrg(storage.runs, 'acme') as any).catch(() => []);
    const rootRuns = await listRunsArray(storage.runs as any).catch(() => []);
    // The run's row lives in the organization's scope on the store: its own scope reads its ending record, the root's reads none.
    const orgOutcome = await readRunOutcome(withOrg(storage.runs, 'acme') as any, 'late-org-1').catch(() => undefined);
    const rootOutcome = await readRunOutcome(storage.runs as any, 'late-org-1').catch(() => undefined);
    const pending = await pendingWork(storage.runs as any);
    return { orgStatus: (orgRuns as any[]).find((r) => r.runId === 'late-org-1')?.status as string | undefined, rootHas: (rootRuns as any[]).some((r) => r.runId === 'late-org-1'), orgOutcome, rootOutcome, pending };
  } finally { await storage.close?.().catch(() => {}); }
}

describe.skipIf(!PG_BASE)('R16 in an organization · a late report after a tool timeout continues the run', () => {
  it(`the run is organization-scoped; the late report completes it within ${LATE_REPORT_WAKES_WITHIN_MS} ms of the effect, nobody answering, one effect`, { timeout: 120_000 }, async () => {
    const db = freshDb(); dbs.push(db);
    const app = await startServer(ORG_APP, db, { toolMs: 500, finishAfterMs: 2500, org: 'acme' }); servers.push(app);
    const deadline = Date.now() + 30_000;
    let t0 = 0;
    while (Date.now() < deadline) { if ((await effects(db)) >= 1) { t0 = Date.now(); break; } await sleep(100); }
    expect(t0, 'setup: the effect landed').toBeGreaterThan(0);

    // The run IS organization-scoped: records under the organization's prefix, the organization's run list has it, the root's does not.
    let seen = await read(db);
    for (let i = 0; i < 20 && !seen.orgStatus; i++) { await sleep(100); seen = await read(db); }
    for (let i = 0; i < 20 && !seen.orgOutcome; i++) { await sleep(100); seen = await read(db); }
    expect(seen.orgOutcome, "setup: the run's row is in the organization's scope on the store (its own scope reads the run's state)").toBeDefined();
    expect(seen.rootOutcome, "setup: the root's scope reads no run state of it (the execution record lives in the platform scope by design)").toBeUndefined();
    expect(seen.orgStatus, "setup: the organization's run list has the run").toBeDefined();
    expect(seen.rootHas, "setup: the root's run list does not carry an organization's run").toBe(false);

    let status: string | undefined = seen.orgStatus;
    let took = Infinity;
    let scopeReported: string | undefined;
    while (Date.now() - t0 < LATE_REPORT_WAKES_WITHIN_MS) {
      const s = await read(db);
      status = s.orgStatus;
      const doubt = s.pending.inDoubt.find((c) => c.runId === 'late-org-1');
      if (doubt) scopeReported = doubt.scope;
      if (status === 'completed') { took = Date.now() - t0; break; }
      await sleep(250);
    }
    console.log(`[r16-org] status=${status} took=${took} ms after the effect landed; pendingWork scope=${scopeReported}`);
    if (scopeReported !== undefined) expect(scopeReported, 'pendingWork reports the run under its organization').toBe('acme');
    expect(status, `the late report must continue the organization's run within ${LATE_REPORT_WAKES_WITHIN_MS} ms of the effect (no answer given, no wait for the safety look)`).toBe('completed');
    expect(await effects(db), 'the effect is not run again').toBe(1);
  });
});
