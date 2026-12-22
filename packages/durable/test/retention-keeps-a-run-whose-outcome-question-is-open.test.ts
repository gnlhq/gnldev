// Ruling R6 (K-1, round 2): retention treats a run with an open outcome question like a run suspended on an
// approval — protected by the same rule — and never deletes it as idle. Measured on the branch (verifier,
// `.verify/D/out/item8-branch.json`): `sweepRuns` deleted a run parked on the outcome question (6 journal
// entries, the question gone from `gnl pending`), while a run awaiting an approval was kept (`keepSuspended`).
//
// Real processes and a real Postgres for the runs (outcome-unknown/harness.ts: the process is SIGKILLed in
// the tool body after its effect, a healthy process takes over and parks the run on the outcome question).
// The sweep runs in the test process with horizons far in the past: the runs' last activity is a day old.
import { describe, it, expect, afterEach } from 'vitest';
import { sweepRuns, declareInDoubtDone, listRunsArray } from '../src/index.js';
import { PostgresStorage } from '../src/postgres-storage.js';
import { PG_BASE, freshDb, turn, observe, inDoubtOf, askedCall, approveUntilTheBodyRuns, type Db } from './outcome-unknown/harness.js';

const dbs: Db[] = [];
afterEach(() => { dbs.splice(0).forEach((d) => d.drop()); });

const DAY = 24 * 60 * 60 * 1000;

/** One store, two runs: `awaiting` suspended on its confirm question; `parked` waiting on the outcome question. */
async function twoRuns() {
  const db = freshDb(); dbs.push(db);
  const awaiting = 'retention-awaiting-approval';
  const asked = await turn(db, { runId: awaiting, kind: 'confirm', entry: 'runDurable', start: true });
  expect(asked.result?.interrupts?.length, 'setup: the control run waits on its approval').toBe(1);

  const parked = 'retention-outcome-question';
  const first = await turn(db, { runId: parked, kind: 'confirm', entry: 'runDurable', start: true });
  const { approvals, died } = await approveUntilTheBodyRuns(db, { runId: parked, kind: 'confirm', entry: 'runDurable', crash: 'after', firstQuestion: first.result.interrupts[0].toolCallId });
  expect(died.signal, 'setup: the approved attempt is SIGKILLed after its effect').toBe('SIGKILL');
  await turn(db, { runId: parked, kind: 'confirm', entry: 'runDurable', approvals });
  const seen = await observe(db, parked);
  expect(inDoubtOf(seen.pending, parked, askedCall(approvals)), 'setup: the run is parked on the outcome question').toBeDefined();
  return { db, awaiting, parked, callId: askedCall(approvals), approvals };
}

async function sweep(db: Db, extra: Record<string, unknown> = {}) {
  const storage = new PostgresStorage({ connectionString: db.url });
  (storage as any).pool?.on?.('error', () => {});
  try {
    const r = await sweepRuns(storage.runs as any, { olderThanMs: 10 * 60 * 1000, now: Date.now() + DAY, ...extra } as any);
    const left = (await listRunsArray(storage.runs as any)).map((x: any) => x.runId);
    return { r, left };
  } finally { await storage.close?.().catch(() => {}); }
}

describe.skipIf(!PG_BASE)('retention keeps a run whose outcome question is open, as it keeps a run awaiting an approval', () => {
  it('a sweep with the default protection (keepSuspended) keeps both runs, and the question stays listed', { timeout: 120_000 }, async () => {
    const { db, awaiting, parked, callId } = await twoRuns();
    const { r, left } = await sweep(db);
    expect(left, 'control: a run awaiting an approval is kept').toContain(awaiting);
    expect(left, `the sweep deleted a run whose outcome question is open (purged: ${JSON.stringify((r as any).purged)}) — the question is lost`).toContain(parked);
    expect(inDoubtOf((await observe(db, parked)).pending, parked, callId), 'gnl pending still lists the call').toBeDefined();
  });

  it('a sweep with a suspended horizon longer than the runs\' age (suspendedTtlMs) keeps both runs', { timeout: 120_000 }, async () => {
    const { db, awaiting, parked } = await twoRuns();
    const { r, left } = await sweep(db, { suspendedTtlMs: 2 * DAY });
    expect(left, 'control: a run awaiting an approval inside its horizon is kept').toContain(awaiting);
    expect(left, `the sweep deleted a run whose outcome question is open inside the same horizon (purged: ${JSON.stringify((r as any).purged)})`).toContain(parked);
  });

  it('once the question is answered and the run has finished, the same sweep deletes it as idle', { timeout: 120_000 }, async () => {
    const { db, parked, callId, approvals } = await twoRuns();
    const storage = new PostgresStorage({ connectionString: db.url });
    try {
      const call = inDoubtOf((await observe(db, parked)).pending, parked, callId)!;
      expect(await declareInDoubtDone(storage.runs as any, call, { by: 'operator' })).toBe(true);
    } finally { await storage.close?.(); }
    await turn(db, { runId: parked, kind: 'confirm', entry: 'runDurable', approvals });
    expect((await observe(db, parked)).status, 'setup: the answered run finished').toBe('completed');
    const { left } = await sweep(db);
    expect(left, 'an answered, finished run is idle and swept').not.toContain(parked);
  });
});
