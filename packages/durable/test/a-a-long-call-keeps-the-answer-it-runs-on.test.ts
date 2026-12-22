// A long call keeps the answer it is running on.
//
// A human may change an answer while the call it answers has not happened — and not once it is
// running: a "deny" landing while an approved call is in its body would leave the journal saying
// "denied" over a call that then succeeds. Whether the call is running is read off its claim, fresh or
// stale. The probe judged freshness by the run-wide threshold (30 s, or `timeouts.claimTtlMs`), while
// the call itself is held by ITS threshold — a tool that declares `timeoutMs: 120_000` holds its claim
// for two minutes. Measured: approved, executing for 40 s, a "deny" arrived; the probe read the claim as
// stale, the deny replaced the approval, the call finished — the journal recorded a refusal for a call
// that ran. The claim now carries its own threshold, and the probe reads it from there.
//
// Postgres runs when GNL_PG_URL is set.
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import { stepCountIs } from 'ai';
import { z } from 'zod';
import { InMemoryStorage, gnlTool, toJournal, mintCallId, type Storage } from '../src/index.js';
import { SqliteStorage } from '../src/sqlite-storage.js';
import { PostgresStorage } from '../src/postgres-storage.js';
import { runDurable, resolveApprovals, hasRunProbe } from '../src/run.js';
import { scopeOf } from '../src/store-scope.js';
import { admitRun, ageClaim, facts } from './store/tool-calls/fixture.js';
import type { Journal } from '../src/journal.js';
import { createMockModel, countToolResults, toolCallResult, finalTextResult } from './mock.js';

beforeAll(() => { vi.spyOn(console, 'warn').mockImplementation(() => {}); });
const ends: Array<() => Promise<unknown>> = [];
afterAll(async () => { for (const e of ends.reverse()) await e(); });

const PG_URL = process.env.GNL_PG_URL;
const STORES: Array<[string, () => Promise<Storage>]> = [
  ['in-memory', async () => new InMemoryStorage()],
  ['sqlite', async () => new SqliteStorage(':memory:')],
];
if (PG_URL) {
  STORES.push(['postgres (real)', async () => {
    const s = new PostgresStorage({ connectionString: PG_URL });
    ends.push(() => s.close());
    return s;
  }]);
}
const unique = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const gate = () => { let open!: () => void; const p = new Promise<void>((r) => { open = r; }); return { p, open }; };

/** The run's recorded decision for an id (the store's `readAnswers`), as a resume merges it. */
async function recorded(journal: Journal, runId: string, id: string): Promise<boolean | undefined> {
  const st = await scopeOf(journal, 'test');
  const rows = (await st.store.toolCalls.readAnswers({ ...st.at, runId })).filter((a) => a.id === id);
  // A kept "no" stands over the question's earlier answer (the resume's merge reads it so).
  return rows.some((a) => a.from === 'denial') ? false : rows.find((a) => a.from === 'question')?.decision;
}

describe.each(STORES)('a long call keeps the answer it runs on — %s', (_name, make) => {
  it('a deny arriving while an approved call that may run for 120 s is in its body does not replace the approval', async () => {
    const storage = await make();
    const journal = toJournal(storage.runs);
    const runId = `r-long-${unique()}`;
    let executions = 0;
    const inBody = gate(); const finish = gate();
    const ship = gnlTool({
      description: 'ship', inputSchema: z.object({}).passthrough(),
      execute: async () => { executions++; inBody.open(); await finish.p; return { shipped: true }; },
    }, { sideEffect: true, confirm: true, timeoutMs: 120_000 } as any);
    const model = createMockModel(async ({ prompt }: any) => countToolResults(prompt) === 0 ? toolCallResult('ship', 'c1', {}) : finalTextResult('done'));
    const run = (approvals?: Record<string, boolean>) =>
      runDurable({ runId, journal, model, tools: { ship }, prompt: 'ship it', stopWhen: stepCountIs(4), ...(approvals ? { approvals } : {}) } as any);

    const asked: any = await run();
    const c1 = mintCallId('c1', runId, 0, 0); // the call's GNL id: the model boundary mints it
    expect(asked.interrupts?.[0]?.toolCallId).toBe(c1);
    const approved = run({ [c1]: true });
    await inBody.p;
    await run({ [c1]: false }).then((v) => v, (e) => e); // the operator's late "deny"
    finish.open();
    await approved;

    expect(executions).toBe(1);
    const st = await scopeOf(journal, 'test');
    expect((await st.store.toolCalls.readCallOf({ ...st.at, runId, toolCallId: c1 }))?.state).toBe('succeeded');
    expect(await recorded(journal, runId, c1)).toBe(true);
  });

  // The claim's liveness is the store's: its renewal stamp plus ITS OWN time limit, by the store's clock (a holder
  // that stopped renewing is aged here; the store decides "has run" under the call row's lock, ruling 4 Dec 2026).
  it('past its own threshold the claim reads as crashed, and the human may still change the answer', async () => {
    const storage = await make();
    const journal = toJournal(storage.runs);
    const runId = `r-stale-${unique()}`;
    const st = await scopeOf(journal, 'test');
    const s = st.store; const O = (st.at as { orgId?: string }).orgId ?? '';
    const e = await admitRun(s, O, runId);
    const c = facts(runId, 'c1');
    await s.toolCalls.askPerson({ orgId: O, runId, attemptEpoch: e, call: c, pass: 'before-claim', kind: 'confirm', needs: 'confirm', questionId: 'c1', prompt: {}, sentinel: { __gnl_suspend: { toolCallId: 'c1', kind: 'confirm', needs: 'confirm' } }, denialReason: 'Confirmation denied.' });
    await resolveApprovals(journal, runId, { c1: true });
    expect(await recorded(journal, runId, 'c1')).toBe(true);
    const seen = (await s.toolCalls.readCall({ orgId: O, callId: c.callId }))!;
    expect(await s.toolCalls.takeClaim({ orgId: O, runId, attemptEpoch: e, call: c, claimTtlMs: 120_000, holdId: 'h-1', over: { state: seen.state, claimEpoch: seen.claimEpoch } })).toMatchObject({ outcome: 'taken' });
    await ageClaim(s, O, c.callId, 40_000);
    expect(await hasRunProbe(journal, runId)('c1')).toBe(true); // live by its own 120 s
    await resolveApprovals(journal, runId, { c1: false });
    expect(await recorded(journal, runId, 'c1'), 'a deny 40 s into a 120 s claim').toBe(true);
    await ageClaim(s, O, c.callId, 90_000);
    expect(await hasRunProbe(journal, runId)('c1')).toBe(false); // 130 s: crashed
    await resolveApprovals(journal, runId, { c1: false });
    expect(await recorded(journal, runId, 'c1')).toBe(false);
  });
}, 60_000);
