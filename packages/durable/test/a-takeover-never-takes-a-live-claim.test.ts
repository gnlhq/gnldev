// A takeover replaces only the record it judged — never a claim another worker took since.
//
// The reclaim ladder decides on one read (an approved question, a failed attempt, a stale claim) and
// then re-reads the record to use as the compare-and-set operand. Two workers resuming the same run with
// the same approval both judged the 'suspended' record; the first took it over and entered the tool's
// body; the second re-read — now the first one's fresh 'running' claim — and its compare-and-set
// MATCHED it: it replaced a live claim and ran the tool alongside the first. Measured with N processes
// driving the same runs (C+ step E1, raporlar/2026-10-07-db-yapisi/ekler/cplus-e): a side effect
// executed twice on an approved resume, with no crash anywhere. The same holds for two workers that
// both judged a stale claim: the second replaced the first one's takeover.
//
// Today the claim is one store operation (compare-and-set on the row as read), so the second worker is not staged between its read and
// its write any more: both workers start at once and the test asserts the same fact (one body, the second is busy).
// A fresh 'running' claim found at the re-read is a live executor: the call is busy, like a claim that
// lost. Postgres runs when GNL_PG_URL is set. Not on pg-mem: its `ON CONFLICT DO NOTHING` reports a row
// it did not write (critical-wf-lock-forensics.test.ts), so the race cannot be staged there.
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import { durableTool } from '../src/durable-tool.js';
import { InMemoryStorage, RunBusyError, type Storage } from '../src/index.js';
import { SqliteStorage } from '../src/sqlite-storage.js';
import { PostgresStorage } from '../src/postgres-storage.js';
import type { DurableCtx, Journal } from '../src/journal.js';
import { seedModelStep, seedRunningCall } from './store-seed.js';
import { scopeOf } from '../src/store-scope.js';

beforeAll(() => { vi.spyOn(console, 'warn').mockImplementation(() => {}); });
const ends: Array<() => Promise<unknown>> = [];
afterAll(async () => { for (const e of ends.reverse()) await e(); });

const PG_URL = process.env.GNL_PG_URL;
const STORES: Array<[string, () => Promise<Storage>]> = [
  ['in-memory', async () => new InMemoryStorage()],
  ['sqlite', async () => new SqliteStorage(':memory:')],
];
if (PG_URL) {
  // The database GNL_PG_URL names, as it is: every test below uses its own runId, so they share it.
  STORES.push(['postgres (real)', async () => {
    const s = new PostgresStorage({ connectionString: PG_URL });
    ends.push(() => s.close());
    return s;
  }]);
}
const unique = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const gate = () => { let open!: () => void; const p = new Promise<void>((r) => { open = r; }); return { p, open }; };

/** A side effect that holds its body open until `finish` — so the first executor is live when the second arrives. */
function heldCharge() {
  let executions = 0;
  const inBody = gate();
  const finish = gate();
  const tool = { sideEffect: true, execute: async (a: { amount: number }) => { executions++; inBody.open(); await finish.p; return { chargeId: `ch_${executions}`, amount: a.amount }; } };
  return { tool, executions: () => executions, inBody: inBody.p, finish: finish.open };
}

describe.each(STORES)('a takeover and a live claim — %s', (_name, make) => {
  it('two workers resume an approved question: the second does not take over the first one\'s live claim', async () => {
    const storage = await make();
    const runId = `r-approved-${unique()}`;
    // The run waits on a person for call `c1`; the person says yes (the call is approved, not yet taken).
    await seedModelStep(storage.runs, runId, { content: [], finishReason: 'tool-calls' }, { end: 'suspended' });
    const s = await scopeOf(storage.runs, 'test');
    const call = { callId: `c-${runId}-c1`, toolCallId: 'c1', toolName: 'tool', callAddress: `${runId}:tool:c1`, argsHash: '0000000000000007', sideEffect: false };
    const ans = await s.store.toolCalls.answerQuestion({ ...s.at, runId, call, decision: true, answeredBy: 'pat', answeredAs: 'staff' } as never);
    expect((ans as { outcome: string }).outcome, 'setup: the question is answered yes').toBe('answered');
    const { tool, executions, inBody, finish } = heldCharge();
    const ask = () => ({ action: 'require-approval' as const, reason: 'a human decides' });
    const call2 = (journal: Journal) =>
      durableTool(tool as any, { journal, runId, guard: ask, approvals: { c1: true } } as unknown as DurableCtx, 'charge')
        .execute!({ amount: 3 }, { toolCallId: 'c1' } as any);

    // Two workers resume the same approved question at once: one is in the body, the other must not be.
    const aCall = call2(storage.runs);
    await inBody;
    const bCall = call2(storage.runs);
    const bSettled = bCall.then(() => 'returned', (e) => e);
    await Promise.race([bSettled, new Promise((r) => setTimeout(r, 300))]);
    expect(executions()).toBe(1);
    finish();
    expect(await bSettled).toBeInstanceOf(RunBusyError);
    expect(await aCall).toEqual({ chargeId: 'ch_1', amount: 3 });
    expect((await s.store.toolCalls.listRunCalls({ ...s.at, runId })).find((c: any) => c.toolCallId === 'c1')?.state).toBe('succeeded');
    expect(await call2(storage.runs)).toEqual({ chargeId: 'ch_1', amount: 3 }); // and a later resume replays it
    expect(executions()).toBe(1);
  });

  it('two workers judge the same stale claim: the second does not take over the first one\'s takeover', async () => {
    const storage = await make();
    const runId = `r-stale-${unique()}`;
    // A crashed attempt, long expired: a `running` claim whose holder stopped renewing.
    const epoch = await seedModelStep(storage.runs, runId, { content: [], finishReason: 'tool-calls' }, { end: 'open' });
    await seedRunningCall(storage.runs, runId, epoch, 'c1', { toolName: 'charge', ageMs: 3_600_000 });
    const { tool, executions, inBody, finish } = heldCharge();
    Object.assign(tool, { idempotent: true, sideEffect: false }); // repeating a crashed attempt is allowed: the ladder takes it over
    const call = (journal: Journal) =>
      durableTool(tool as any, { journal, runId } as unknown as DurableCtx, 'charge').execute!({ amount: 4 }, { toolCallId: 'c1' } as any);

    const aCall = call(storage.runs);
    await inBody;
    const bCall = call(storage.runs);
    const bSettled = bCall.then(() => 'returned', (e) => e);
    await Promise.race([bSettled, new Promise((r) => setTimeout(r, 300))]);
    expect(executions()).toBe(1);
    finish();
    expect(await bSettled).toBeInstanceOf(RunBusyError);
    expect(await aCall).toEqual({ chargeId: 'ch_1', amount: 4 });
    expect(executions()).toBe(1);
  });
}, 60_000);
