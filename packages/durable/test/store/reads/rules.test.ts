// The read side's rules that today's 0.18 suite cannot see (plan A14): ABSENT AGAINST EMPTY OR ZERO (a field absent
// where its column is NULL, a status with no run absent from the counts, an organization with no `org_usage` row read
// as zeros), the NEW rules of the reads (LD9's inbox rule over the `listed` walk; the usage's in-flight part over
// `runs_live`; `pending()`'s `ending` read as `running`, its owner and its rebuilt window key, §9g.1 (9); the metrics row
// read from the run's own row, §9g.1 (8)), and the cursors' refusals. Rows written through the new store's own writes.
import { expect } from 'vitest';
import { StoreValueError } from '../../../src/store/errors.js';
import { withFreshStore } from '../harness.js';
import { answerRecord, ask, claimed, eachLeg, facts, readsOf, runOf, setAwaits, setExec, setParked, setRunState, spend, tick } from './fixture.js';

const O = 'org-r';

eachLeg('reads: rules', (leg, it) => {
  it('a run summary: each field absent where its column is NULL; `agent` only for an agent run; `workKey` from the run\'s details', () => withFreshStore(leg, async (s) => {
    await runOf(s, O, 'plain', 'ann');
    await runOf(s, O, 'wf', 'ann', { kind: 'workflow', entityName: 'flow' });
    await runOf(s, O, 'child', 'ann', { parentRunId: 'plain', parentCallId: 'c1', requestRootId: 'plain', details: { workKey: 'invoice-4471', workKeyHash: Buffer.alloc(32, 0) } });
    const r = readsOf(s);
    const by = Object.fromEntries((await r.listAllRuns({ orgId: O })).map((x) => [x.runId, x]));
    expect(by.plain).toEqual({ runId: 'plain', status: 'running', modelSteps: 0, toolCalls: 0, agent: 'helper', resourceId: 'ann', createdAt: expect.any(Number) });
    expect(by.wf).not.toHaveProperty('agent');
    expect(by.wf).not.toHaveProperty('threadId');
    expect(by.child).toMatchObject({ parentRunId: 'plain', agent: 'helper' });
    // `topLevel` is `parent_run_id IS NULL`.
    expect((await r.listRuns({ orgId: O, topLevel: true })).items.map((x) => x.runId).sort()).toEqual(['plain', 'wf']);
    // An organization with no run: an empty page, no cursor; the counts an empty object, not zeros by status.
    expect(await r.listRuns({ orgId: 'nobody' })).toEqual({ items: [] });
    expect(await r.countRunsByStatus({ orgId: 'nobody' })).toEqual({});
    expect(await r.countRuns({ orgId: 'nobody' })).toBe(0);
    // A filter that matches no status reads nothing.
    expect(await r.listRuns({ orgId: O, status: 'failed', statuses: ['running'] })).toEqual({ items: [] });
  }));

  it('the work key: an exact match through its digest, never a prefix', () => withFreshStore(leg, async (s) => {
    const { createHash } = await import('node:crypto');
    const h = (k: string) => createHash('sha256').update(k).digest();
    await runOf(s, O, 'j1', 'ann', { details: { workKey: 'invoice-4', workKeyHash: h('invoice-4') } });
    await runOf(s, O, 'j2', 'ann', { details: { workKey: 'invoice-4471', workKeyHash: h('invoice-4471') } });
    const r = readsOf(s);
    expect((await r.listRuns({ orgId: O, workKey: 'invoice-4' })).items.map((x) => [x.runId, x.workKey])).toEqual([['j1', 'invoice-4']]);
    expect((await r.listRuns({ orgId: O, workKey: 'invoice' })).items).toEqual([]);
  }));

  it('the usage: no `org_usage` row reads zeros; the in-flight part is the runs\' spend not yet counted (`runs_live`), left out with `strict: false`', () => withFreshStore(leg, async (s) => {
    const r = readsOf(s);
    expect(await r.readUsage({ orgId: O })).toEqual({ runs: 0, runsEnded: 0, tokens: 0, costUsd: '0.000000000' });
    const e = await runOf(s, O, 'live', 'ann');
    await s.steps.claimModelStep({ orgId: O, runId: 'live', step: 0, attemptEpoch: e, holdId: 'm0' });
    await s.steps.answerModelStep({ orgId: O, runId: 'live', step: 0, holdId: 'm0', attemptEpoch: e, claimNo: 1, record: answerRecord('a'), spend: spend(10) });
    expect(await r.readUsage({ orgId: O })).toEqual({ runs: 1, runsEnded: 0, tokens: 20, costUsd: '0.100000000' });
    expect(await r.readUsage({ orgId: O, strict: false })).toEqual({ runs: 1, runsEnded: 0, tokens: 0, costUsd: '0.000000000' });
    // The ending counts it into `org_usage` once; the in-flight part is then empty, and the figures do not move.
    await s.endings.completeRun({ orgId: O, runId: 'live', attemptEpoch: e });
    expect(await r.readUsage({ orgId: O })).toEqual({ runs: 1, runsEnded: 1, tokens: 20, costUsd: '0.100000000' });
    expect(await r.readUsage({ orgId: O, strict: false })).toEqual({ runs: 1, runsEnded: 1, tokens: 20, costUsd: '0.100000000' });
  }));

  it('the metrics rows: read from the run\'s own row; `startTs` and `durationMs` null where their columns are NULL', () => withFreshStore(leg, async (s) => {
    const e = await runOf(s, O, 'm1', 'ann');
    await s.steps.claimModelStep({ orgId: O, runId: 'm1', step: 0, attemptEpoch: e, holdId: 'm0' });
    await s.steps.answerModelStep({ orgId: O, runId: 'm1', step: 0, holdId: 'm0', attemptEpoch: e, claimNo: 1, record: answerRecord('a'), spend: spend(3, 1) });
    const r = readsOf(s);
    const [row] = await r.listMetricsRuns({ orgId: O });
    expect(row).toEqual({ runId: 'm1', status: 'running', modelSteps: 1, toolCalls: 0, startTs: null, durationMs: null, costUsd: '0.030000000', totalTokens: 7 });
  }));

  it('the inbox (LD9): an approval-kind question only while its run is `suspended`; an outcome question whatever its run\'s status; the sentinel\'s args and reason; `answered` stays listed', () => withFreshStore(leg, async (s) => {
    const e1 = await runOf(s, O, 'r1', 'ann');
    const c1 = facts('r1', 't1');
    await s.toolCalls.askPerson(ask(O, 'r1', e1, c1));
    await tick();
    const e2 = await runOf(s, O, 'r2', 'bob');
    const c2 = facts('r2', 't1', { subjectId: 'bob' });
    const h = await claimed(s, O, 'r2', e2, c2);
    await s.toolCalls.askPerson(ask(O, 'r2', e2, c2, { pass: 'time-limit', holder: h, kind: 'outcome', sentinel: { __gnl_suspend: { toolCallId: 't1', toolName: 'charge', kind: 'outcome', outcome: { key: 'r2:tool:t1' } } } }));
    const r = readsOf(s);
    const items = (await r.listInbox({ orgId: O })).items;
    expect(items.map((i) => [i.runId, i.kind, i.status])).toEqual([['r1', 'confirm', 'pending'], ['r2', 'outcome', 'pending']]);
    expect(items[0]).toMatchObject({ toolCallId: 't1', toolName: 'charge', args: { amount: 5 }, reason: 'Charge the card?', owner: 'ann', prompt: { title: 'Charge the card?' }, alerted: false, suspendedAt: expect.any(Number) });
    expect(items[0]).not.toHaveProperty('outcome');
    expect(items[0]).not.toHaveProperty('workKey');
    expect(items[1]).toMatchObject({ outcome: { key: 'r2:tool:t1' }, owner: 'bob' });
    // Answered and not yet resumed: still listed ("answered, waiting to continue").
    await s.toolCalls.answerQuestion({ orgId: O, runId: 'r1', call: c1, decision: true, answeredBy: 'pat', answeredAs: 'confirm' });
    expect((await r.listInbox({ orgId: O })).items.map((i) => [i.runId, i.status])).toEqual([['r1', 'answered'], ['r2', 'pending']]);
    // r1's run leaves `suspended` by a write that does not touch `listed` (a later package's): the approval row is dropped at the read.
    await setRunState(s, O, 'r1', { suspendedCount: 0 });
    // r2's run is canceled: its outcome question stays listed (N4).
    await setRunState(s, O, 'r2', { outcome: 'canceled', canceled: true });
    expect((await r.listInbox({ orgId: O })).items.map((i) => i.runId)).toEqual(['r2']);
  }));

  it('`pending()`: `ending` reads `running`; a parked run\'s owner is its last holder; the awaited call\'s key; `released` is not listed; the quiet time from the store\'s clock', () => withFreshStore(leg, async (s) => {
    for (const id of ['a', 'b', 'c', 'd']) await runOf(s, O, id, 'ann');
    await setExec(s, O, 'a', { status: 'running', processId: 'p1', holdId: 'h1' });
    await setExec(s, O, 'b', { status: 'ending', processId: 'p2', holdId: 'h2' });
    await setParked(s, O, 'c', 'p3', "waiting for a call's outcome");
    await setAwaits(s, O, 'c', 't9');
    await setExec(s, O, 'd', { status: 'released', processId: null });
    const r = readsOf(s);
    const got = await r.pendingExecutions({ via: undefined });
    expect(got.map((x) => [x.runId, x.status, x.owner])).toEqual([['a', 'running', 'p1'], ['b', 'running', 'p2'], ['c', 'parked', 'p3']]);
    expect(got[0]).toMatchObject({ scope: O, holdId: 'h1', awaitsPerson: false });
    expect(got[2]).toMatchObject({ parkedReason: "waiting for a call's outcome", awaitsKey: 'c:tool:t9' });
    expect(got[2]).not.toHaveProperty('holdId');
    expect(got[2]).not.toHaveProperty('quietMs');
    expect(await r.isExecuting({ orgId: O, runId: 'b' })).toBe(true);
    expect(await r.isExecuting({ orgId: O, runId: 'c' })).toBe(false);
    expect(await r.isExecuting({ orgId: O, runId: 'none' })).toBe(false);
  }));

  it('a run\'s events: by `seq` after the cursor, bounded; the last one; `at` the row\'s time; a run with none reads `[]` and `undefined`; a person\'s port the person\'s run only', () => withFreshStore(leg, async (s) => {
    await runOf(s, O, 'ev', 'ann');
    for (const seq of [1, 2, 10, 11]) await s.toolCalls.appendRunEvent({ orgId: O, runId: 'ev', seq, event: { kind: 'text-delta', data: { t: seq }, step: 0 } });
    const r = readsOf(s);
    expect((await r.readRunEvents({ orgId: O, runId: 'ev' })).map((x) => x.seq)).toEqual([1, 2, 10, 11]);
    expect((await r.readRunEvents({ orgId: O, runId: 'ev', after: 2, limit: 1 })).map((x) => [x.seq, x.kind, x.data, x.step, x.v])).toEqual([[10, 'text-delta', { t: 10 }, 0, 1]]);
    expect(await r.lastRunEvent({ orgId: O, runId: 'ev' })).toEqual({ v: 1, seq: 11, kind: 'text-delta', data: { t: 11 }, step: 0, at: expect.any(Number) });
    expect(await r.readRunEvents({ orgId: O, runId: 'none' })).toEqual([]);
    expect(await r.lastRunEvent({ orgId: O, runId: 'none' })).toBeUndefined();
    const { orgView, personView } = await import('../../../src/store/views.js');
    expect(await r.lastRunEvent({ via: personView(orgView(s, O), 'bob'), runId: 'ev' })).toBeUndefined();
    expect((await r.readRunEvents({ via: personView(orgView(s, O), 'ann'), runId: 'ev' })).length).toBe(4);
    expect(await r.readRunEvents({ via: orgView(s, 'org-other'), runId: 'ev' })).toEqual([]);
  }));

  it('the cursors: one of another store kind, a forged one, a row number of 0.10 and today\'s `r1:` are refused, nothing read', () => withFreshStore(leg, async (s) => {
    const r = readsOf(s);
    const forged = (fam: string) => `r1:${Buffer.from(JSON.stringify([fam, '1', 'x'])).toString('base64url')}`;
    for (const cursor of ['12', 'r1:0:3:1:c', forged(s.kind === 'sqlite' ? 'postgres' : 'sqlite'), 'r1:%%%', `r1:${Buffer.from('[1]').toString('base64url')}`]) {
      await expect(r.listRuns({ orgId: O, cursor })).rejects.toThrow(StoreValueError);
    }
    await expect(r.listInbox({ orgId: O, cursor: 'q1:e30' })).rejects.toThrow(StoreValueError);
    await expect(r.listRunsChangedSince({ orgId: O, cursor: 'x' })).rejects.toThrow(StoreValueError);
    await expect(r.listRuns({ orgId: O, limit: -1 })).rejects.toThrow(StoreValueError);
    await expect(r.listInbox({ orgId: O, limit: 0 })).rejects.toThrow(StoreValueError);
    // Today's `limit: 0`: an empty last page.
    expect(await r.listRuns({ orgId: O, limit: 0 })).toEqual({ items: [] });
  }));
});
