// THE READ SIDE'S SECOND PART (plan A14b; design §9g.1 (2), (6), (7), (10), (11); §9g.2 (1), (2)). Only what today's
// 0.18 suite cannot catch later: the isolation of organizations and persons in every read, the order and paging of the
// lists (with the lane order and the fixed start of `listAllJobs`), absent versus empty, and the rules today's code
// does not have (the upgrade's unstamped run, the forked status's own shape). Rows written through the store's own
// operations; the fixture forces only what no operation writes (an upgraded run's `owner_recorded = false`).
import { expect } from 'vitest';
import { ownedName } from '../../../src/contract/owned-name.js';
import { StoreViewRefusedError } from '../../../src/store/errors.js';
import type { Store } from '../../../src/store/port.js';
import { orgView, personView } from '../../../src/store/views.js';
import { withFreshStore } from '../harness.js';
import { storeDay } from '../endings/fixture.js';
import { admitRun, claimed, facts, hash } from '../tool-calls/fixture.js';
import { eachLeg, readsOf, runOf, setRunState, setUnrecorded, tick, user } from './fixture.js';

const A = 'org-a';
const B = 'org-b';

/** A workflow run of `person`: step `a` done, suspended at `b` (wait `b`). */
async function workflowRun(s: Store, orgId: string, runId: string, person: string, suspend = true): Promise<void> {
  expect((await s.workflow.beginRun({ orgId, runId, caller: user(person) })).outcome).toBe('born');
  await s.workflow.writeStepOutput({ orgId, runId, stepKey: 'wf:a', output: { n: 1 } });
  if (suspend) await s.workflow.suspendRun({ orgId, runId, stepId: 'b', waitKey: 'b', reason: { kind: 'resume' }, workflowName: 'order' });
}

eachLeg('reads (A14b): a run\'s own records', (leg, it) => {
  it('every run read answers only through the run\'s organization and, through a person, only the person\'s run', () => withFreshStore(leg, async (s) => {
    // org-a: r1, r3 (ann), r2 (bob); org-b: r1, r3 (bob). Same ids in both organizations.
    const e1 = await runOf(s, A, 'r1', 'ann');
    await runOf(s, A, 'r2', 'bob');
    const eb = await runOf(s, B, 'r1', 'bob');
    for (const [o, e, who] of [[A, e1, 'ann'], [B, eb, 'bob']] as const) {
      expect(await s.messages.freezeInput({ orgId: o, runId: 'r1', attemptEpoch: e, freeze: { input: { messages: [{ role: 'user', content: who }] } } })).toBe('frozen');
      expect((await s.steps.failRun({ orgId: o, runId: 'r1', attemptEpoch: e, error: { error: `boom-${who}` } })).outcome).toBe('failed');
      // The cancel is another run's, still running (a run that has ended is not canceled).
      await runOf(s, o, 'r3', who);
      expect(await s.cancel.cancelRun({ orgId: o, runId: 'r3', reason: `stop-${who}` })).toMatchObject({ outcome: 'canceled', flagged: true });
    }
    await workflowRun(s, A, 'wf-order-1', 'ann');
    await workflowRun(s, B, 'wf-order-1', 'bob', false);
    const r = readsOf(s);
    const va = orgView(s, A);
    const vb = orgView(s, B);
    const own = async (via: unknown, who: string | undefined) => {
      expect((await r.readRunTarget({ via, runId: 'r1' }))?.kind).toBe(who ? 'agent' : undefined);
      const seed = await r.readRunSeed({ via, runId: 'r1' });
      expect((seed.input?.messages as Array<{ content: string }> | undefined)?.[0]?.content).toBe(who);
      expect(await r.isRealRun({ via, runId: 'r1' })).toBe(who !== undefined);
      expect(await r.isRunRecorded({ via, runId: 'r1' })).toBe(who !== undefined);
      expect((await r.readRunOutcome({ via, runId: 'r1' }))?.error).toBe(who ? `boom-${who}` : undefined);
      expect((await r.agentRunCanceled({ via, runId: 'r3' }))?.reason).toBe(who ? `stop-${who}` : undefined);
    };
    await own(va, 'ann');
    await own(personView(va, 'ann'), 'ann');
    await own(personView(va, 'bob'), undefined);
    await own(vb, 'bob');
    await own(personView(vb, 'ann'), undefined);
    await own(personView(personView(va, 'ann'), 'bob'), undefined);
    // The workflow reads: org-a's run has its suspend, org-b's has none; another person sees an empty run.
    expect((await r.readWorkflowRun({ via: va, runId: 'wf-order-1' })).suspend).toEqual({ stepId: 'b', waitId: 'b', reason: { kind: 'resume' } });
    expect((await r.readWorkflowRun({ via: vb, runId: 'wf-order-1' })).suspended).toBe(false);
    expect(await r.readWorkflowRun({ via: personView(va, 'bob'), runId: 'wf-order-1' })).toEqual({ runId: 'wf-order-1', steps: [], suspended: false, suspend: null });
    expect((await r.getWorkflowRunStatus({ via: va, runId: 'wf-order-1' }))?.status).toBe('suspended');
    expect(await r.getWorkflowRunStatus({ via: personView(vb, 'ann'), runId: 'wf-order-1' })).toBeUndefined();
    expect((await r.listWorkflowRunsOfName({ via: va, name: 'order' })).map((x) => x.status)).toEqual(['suspended']);
    expect((await r.listWorkflowRunsOfName({ via: vb, name: 'order' })).map((x) => x.status)).toEqual(['completed']);
    expect(await r.listWorkflowRunsOfName({ via: personView(va, 'bob'), name: 'order' })).toEqual([]);
    // A run read through a bound port for another organization's id is no run, as today (not a refusal).
    expect(await r.readRunOutcome({ via: va, orgId: B, runId: 'r1' })).toBeUndefined();
    expect(await r.readRunTarget({ via: va, orgId: B, runId: 'r1' })).toBeUndefined();
    expect(await r.readRun({ via: va, orgId: B, runId: 'r1' })).toEqual([]);
    expect(await r.isExecuting({ via: va, orgId: B, runId: 'r1' })).toBe(false);
  }));

  it('absent versus empty: no run, a run with no input, no outcome, no cancel, no layout', () => withFreshStore(leg, async (s) => {
    await runOf(s, A, 'bare', 'ann');
    const r = readsOf(s);
    for (const runId of ['bare', 'none']) {
      const seed = await r.readRunSeed({ orgId: A, runId });
      expect('input' in seed).toBe(false);
      expect(seed.entries).toEqual([]);
      // No run reads no outcome; an admitted run that has not ended reads as still running (the admission's write-ahead record).
      if (runId === 'none') expect(await r.readRunOutcome({ orgId: A, runId })).toBeUndefined();
      else expect(await r.readRunOutcome({ orgId: A, runId })).toMatchObject({ status: 'running' });
      expect(await r.agentRunCanceled({ orgId: A, runId })).toBeUndefined();
      expect(await r.getWorkflowRunStatus({ orgId: A, runId })).toBeUndefined();
      expect(await r.readRunThread({ orgId: A, runId })).toBeUndefined();
    }
    expect((await r.readRunMemoryLayout({ orgId: A, runId: 'bare' })).status).toBe('absent');
    expect(await r.readRunMemoryLayout({ orgId: A, runId: 'none' })).toEqual({ status: 'absent', reason: 'no-record' });
    expect(await r.readRunTarget({ orgId: A, runId: 'none' })).toBeUndefined();
    expect(await r.isRealRun({ orgId: A, runId: 'none' })).toBe(false);
    expect(await r.isRunRecorded({ orgId: A, runId: 'none' })).toBe(false);
    expect(await r.readWorkflowRun({ orgId: A, runId: 'none' })).toEqual({ runId: 'none', steps: [], suspended: false, suspend: null });
    // An outcome's attempt is ABSENT when the store wrote none, and every error key absent when absent.
    const e = await runOf(s, A, 'f', 'ann');
    expect((await s.steps.failRun({ orgId: A, runId: 'f', attemptEpoch: e, error: { error: 'x' } })).outcome).toBe('failed');
    const o = (await r.readRunOutcome({ orgId: A, runId: 'f' }))!;
    expect(Object.keys(o).sort()).toEqual(['at', 'error', 'status']);
    expect(Number.isSafeInteger(o.at)).toBe(true);
  }));

  it('the upgrade\'s unstamped run (PL107c): not a real run; recorded only by its details row or its outcome', () => withFreshStore(leg, async (s) => {
    await runOf(s, A, 'g1', 'ann');
    await runOf(s, A, 'g2', 'ann');
    await setUnrecorded(s, A, 'g1', false);
    await setUnrecorded(s, A, 'g2', true);
    await setRunState(s, A, 'g2', { outcome: null });
    const r = readsOf(s);
    expect(await r.isRealRun({ orgId: A, runId: 'g1' })).toBe(false);
    expect(await r.isRealRun({ orgId: A, runId: 'g2' })).toBe(false);
    expect(await r.isRunRecorded({ orgId: A, runId: 'g1' })).toBe(true);
    expect(await r.isRunRecorded({ orgId: A, runId: 'g2' })).toBe(false);
  }));

  it('the memory layout: checked against the frozen input\'s length and the layout\'s own token', () => withFreshStore(leg, async (s) => {
    const e = await runOf(s, A, 'm', 'ann');
    const layout = { layout: { v: 1, n: 2, status: 'resolved', token: 'tok', recent: [0, 2] } };
    expect(await s.messages.freezeInput({ orgId: A, runId: 'm', attemptEpoch: e, freeze: { input: { messages: [{ role: 'user', content: 'a' }, { role: 'user', content: 'b' }] }, memoryLayout: layout } })).toBe('frozen');
    const r = readsOf(s);
    expect(await r.readRunMemoryLayout({ orgId: A, runId: 'm' })).toEqual({ status: 'present', layout: layout.layout });
    expect((await r.readRunMemoryLayout({ via: personView(orgView(s, A), 'bob'), runId: 'm' })).status).toBe('absent');
  }));

  it('a forked workflow run reads today\'s forked record: `at`, and no `updatedAt` or `suspendSeq` (§9g.1 (11))', () => withFreshStore(leg, async (s) => {
    await workflowRun(s, A, 'wf-order-src', 'ann', false);
    await s.workflow.writeStepOutput({ orgId: A, runId: 'wf-order-src', stepKey: 'wf:b', output: 2 });
    await s.workflow.forkRun({ orgId: A, sourceRunId: 'wf-order-src', fromStepId: 'b', topLevelStepIds: ['a', 'b'], dstRunId: 'wf-order-dst' });
    const st = await readsOf(s).getWorkflowRunStatus({ orgId: A, runId: 'wf-order-dst' });
    expect(st).toMatchObject({ runId: 'wf-order-dst', status: 'forked', forkedFrom: { runId: 'wf-order-src', fromStepId: 'b' } });
    expect(Object.keys(st!).sort()).toEqual(['at', 'forkedFrom', 'runId', 'status']);
  }));

  it('a workflow\'s runs: started-at descending then id descending; a longer sibling\'s runs left out; the steps in byte order', () => withFreshStore(leg, async (s) => {
    for (const id of ['wf-order-100', 'wf-order-200', 'wf-order-x', 'wf-order-y', 'wf-order-fulfil-300']) await workflowRun(s, A, id, 'ann', false);
    await runOf(s, A, 'wf-order-agent', 'ann'); // no workflow row: not a workflow's run (today: no `:wf:` key)
    const r = readsOf(s);
    const all = await r.listWorkflowRunsOfName({ orgId: A, name: 'order', siblings: ['order', 'order-fulfil'] });
    expect(all.map((x) => x.runId)).toEqual(['wf-order-200', 'wf-order-100', 'wf-order-y', 'wf-order-x']);
    expect(all[0]).toEqual({ runId: 'wf-order-200', startedAt: 200, steps: 1, status: 'completed', suspended: false });
    expect('startedAt' in all[2]!).toBe(false);
    // No siblings named: the longer prefix's run is listed (its tail is not all digits: last).
    expect((await r.listWorkflowRunsOfName({ orgId: A, name: 'order' })).map((x) => x.runId)).toEqual(['wf-order-200', 'wf-order-100', 'wf-order-y', 'wf-order-x', 'wf-order-fulfil-300']);
    expect((await r.listWorkflowRunsOfName({ orgId: A, name: 'order', limit: 1 })).map((x) => x.runId)).toEqual(['wf-order-200']);
    // Byte order of step keys: 'B' (0x42) before 'a' (0x61) before 'é' (0xC3 0xA9).
    for (const k of ['é', 'a2', 'B']) await s.workflow.writeStepOutput({ orgId: A, runId: 'wf-order-x', stepKey: `wf:${k}`, output: k });
    expect((await r.readWorkflowRun({ orgId: A, runId: 'wf-order-x' })).steps.map((x) => x.stepId)).toEqual(['B', 'a', 'a2', 'é']);
  }));
});

const withJobs = (leg: Parameters<typeof withFreshStore>[0], fn: (s: Store) => Promise<void>) => withFreshStore(leg, fn, { packages: ['queue'] });

/** Jobs: the system lane `''`, org-a (ann, bob, none), org-b (ann), org `B` (byte order before `org-a`'s lower case). */
async function jobs(s: Store): Promise<void> {
  const put = (orgId: string, jobId: string, ownerKey?: string) => s.queue.enqueueJob({ orgId, jobId, ownerKind: ownerKey ? 'user' : 'unknown', ...(ownerKey ? { ownerKey } : {}), kind: 'mail', payload: { jobId } });
  await put('', 'sys1');
  await put(A, 'a1', 'ann');
  await put(A, 'a2', 'bob');
  await put(A, 'a3');
  await put(B, 'b1', 'ann');
  await put('ORG-Z', 'z1');
  await put('', 'sys2');
}

eachLeg('reads (A14b): the job readers', (leg, it) => {
  it('one organization\'s jobs only to it, one person\'s only to that person; every organization\'s only to the raw store', () => withJobs(leg, async (s) => {
    await jobs(s);
    const r = readsOf(s);
    const va = orgView(s, A);
    const ids = async (via: unknown) => (await r.listJobs({ via })).items.map((x) => x.id);
    const a1 = (await r.listJobs({ orgId: A })).items[0]!.id;
    expect(await ids(va)).toHaveLength(3);
    expect((await r.listJobs({ via: personView(va, 'ann') })).items.map((x) => x.resourceId)).toEqual(['ann']);
    expect(await ids(personView(va, 'eve'))).toEqual([]);
    expect((await r.listJobs({ via: orgView(s, B) })).items.map((x) => x.orgId)).toEqual([B]);
    // No organization on the raw store: the jobs with none.
    expect((await r.listJobs({})).items.map((x) => x.id)).toEqual(['sys1', 'sys2']);
    // getJob: the id names its organization and person; a port of another reads nothing.
    expect((await r.getJob({ id: a1 }))?.resourceId).toBe('ann');
    expect((await r.getJob({ via: va, id: a1 }))?.type).toBe('mail');
    expect(await r.getJob({ via: personView(va, 'bob'), id: a1 })).toBeUndefined();
    // An id of another organization through a bound port answers no job, as today.
    expect(await r.getJob({ via: orgView(s, B), id: a1 })).toBeUndefined();
    // listAllJobs is the raw store's read.
    await expect(r.listAllJobs({ via: va })).rejects.toThrow(StoreViewRefusedError);
    await expect(r.listAllJobs({ via: personView(va, 'ann') })).rejects.toThrow(StoreViewRefusedError);
  }));

  it('listJobs pages by `seq` with no repeat and no skip; the last page has no cursor; absent fields stay absent', () => withJobs(leg, async (s) => {
    for (let i = 0; i < 5; i++) await s.queue.enqueueJob({ orgId: A, jobId: `j${i}`, ownerKind: 'unknown', kind: 'k', payload: i });
    await s.queue.enqueueJob({ orgId: A, jobId: 'later', ownerKind: 'unknown', kind: 'k', payload: 0, runAt: Date.now() + 3_600_000 });
    const r = readsOf(s);
    const seen: string[] = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      const p = await r.listJobs({ orgId: A, limit: 2, ...(cursor ? { cursor } : {}) });
      seen.push(...p.items.map((x) => x.id));
      cursor = p.nextCursor;
      pages++;
    } while (cursor);
    expect(seen).toEqual(['j0', 'j1', 'j2', 'j3', 'j4', 'later'].map((n) => ownedName(n, { orgId: A })));
    expect(pages).toBe(3);
    const items = (await r.listJobs({ orgId: A })).items;
    expect(Object.keys(items[0]!).sort()).toEqual(['attempts', 'id', 'orgId', 'status', 'type']);
    expect(items[5]!.status).toBe('pending'); // `waiting` reads `pending`
    expect(items[5]!.notBefore).toBeGreaterThan(Date.now());
    expect(await r.listJobs({ orgId: 'org-none' })).toEqual({ items: [] });
    expect(await r.getJob({ id: 'missing' })).toBeUndefined();
    await expect(r.listJobs({ orgId: A, cursor: 'nope' })).rejects.toThrow(/cursor/);
  }));

  it('listAllJobs: the lane `\'\'` first, then by organization in byte order; fixed at its start; no repeat or skip across lanes', () => withJobs(leg, async (s) => {
    await jobs(s);
    const r = readsOf(s);
    const seen: Array<string | undefined> = [];
    let cursor: string | undefined;
    let first = true;
    do {
      const p = await r.listAllJobs({ limit: 2, ...(cursor ? { cursor } : {}) });
      seen.push(...p.items.map((x) => x.orgId ?? ''));
      cursor = p.nextCursor;
      if (first) {
        // Enqueued after the listing started: the next listing's, whatever its lane.
        await tick(5);
        await s.queue.enqueueJob({ orgId: '', jobId: 'sys-late', ownerKind: 'unknown', kind: 'k', payload: 0 });
        await s.queue.enqueueJob({ orgId: 'AAA', jobId: 'new-lane', ownerKind: 'unknown', kind: 'k', payload: 0 });
        first = false;
      }
    } while (cursor);
    expect(seen).toEqual(['', '', 'ORG-Z', A, A, A, B]);
    expect((await r.listAllJobs({})).items.map((x) => x.orgId ?? '')).toEqual(['', '', '', 'AAA', 'ORG-Z', A, A, A, B]);
    await expect(r.listAllJobs({ cursor: 'nope' })).rejects.toThrow(TypeError);
    await expect(r.listAllJobs({ limit: 0 })).rejects.toThrow(TypeError);
  }));
});

eachLeg('reads (A14b): the metrics records', (leg, it) => {
  it('one organization\'s records only to it; refused through a person; absent versus empty; the fields as today\'s counters', () => withFreshStore(leg, async (s) => {
    for (const [o, id] of [[A, 'm1'], [A, 'm2'], [B, 'm1']] as const) {
      const e = await runOf(s, o, id, 'ann');
      expect((await s.steps.failRun({ orgId: o, runId: id, attemptEpoch: e, error: { error: 'x' } })).outcome).toBe('failed');
    }
    const r = readsOf(s);
    const day = await storeDay(s);
    const a = await r.readMetricsSummary({ via: orgView(s, A) });
    expect(a.all).toEqual({ runs: 2, costUsdMicros: 0, costUsd: 0, tokens: 0, modelSteps: 0, toolCalls: 0, durMs: 0, durLt1s: 2 });
    expect((await r.readMetricsSummary({ via: orgView(s, B), days: 0 })).all?.runs).toBe(1);
    expect(a.byDay).toHaveLength(14);
    expect(a.byDay[13]).toEqual({ day, fields: a.all });
    expect(a.byDay[0]!.fields).toBeUndefined();
    // An organization with no counted run: no record (today's `undefined`), and every day empty.
    const none = await r.readMetricsSummary({ orgId: 'org-none', days: 3 });
    expect(none).toEqual({ all: undefined, byDay: none.byDay.map((x) => ({ day: x.day, fields: undefined })) });
    expect((await r.readMetricsSummary({ orgId: A, days: 0 })).byDay).toEqual([]);
    // The keys: the organization's day and the agent's day; an unknown metrics key is refused.
    expect((await r.readMetricsCounter({ orgId: A, key: `__metrics__:d:${day}` }))?.runs).toBe(2);
    expect((await r.readMetricsCounter({ orgId: A, key: `__metrics__:agent:helper:d:${day}` }))?.runs).toBe(2);
    expect(await r.readMetricsCounter({ orgId: A, key: '__metrics__:d:1999-01-01' })).toBeUndefined();
    // Any other key is a developer's counter, read as today's `readCounter` reads it (the system domain's counters).
    expect(await r.readMetricsCounter({ orgId: A, key: 'mine' })).toBeUndefined();
    await s.system.incrBy({ via: orgView(s, A), key: 'mine', fields: { n: 2 } });
    expect(await r.readMetricsCounter({ orgId: A, key: 'mine' })).toEqual({ n: 2 });
    expect(await r.readMetricsCounter({ via: orgView(s, A), key: 'mine' })).toEqual({ n: 2 });
    expect(await r.readMetricsCounter({ orgId: B, key: 'mine' })).toBeUndefined();
    await expect(r.readMetricsSummary({ via: personView(orgView(s, A), 'ann') })).rejects.toThrow(StoreViewRefusedError);
  }));

  it('the cross-channel id: rebuilt from the row alone; only to its organization and its person', () => withFreshStore(leg, async (s) => {
    const xid = { kind: 'xid' as const, scopeKind: 'subject' as const, scopeId: 'ann', toolName: 'charge', digest: hash(9) };
    const e = await admitRun(s, A, 'r1');
    const h = await claimed(s, A, 'r1', e, facts('r1', 't1'), 60_000);
    expect(await s.toolCalls.claimSide({ orgId: A, runId: 'r1', holder: h, claimTtlMs: 60_000, side: xid, toolCallId: 't1', xid: { identity: { order: '1' }, amounts: { usd: 5 }, channel: 'web' } })).toEqual({ outcome: 'claimed' });
    const r = readsOf(s);
    const q = { resourceId: 'ann', toolName: 'charge', digest: hash(9) };
    const rec = (await r.readXidRecord({ orgId: A, ...q }))!;
    expect(rec).toMatchObject({ v: 1, toolName: 'charge', identity: { order: '1' }, amounts: { usd: 5 }, first: { runId: 'r1', toolCallId: 't1', channel: 'web' }, inFlight: true, ttlMs: 60_000 });
    expect('released' in rec).toBe(false);
    expect(Number.isSafeInteger(rec.first.at)).toBe(true);
    expect(await r.readXidRecord({ via: personView(orgView(s, A), 'ann'), ...q })).toEqual(rec);
    expect(await r.readXidRecord({ via: personView(orgView(s, A), 'bob'), ...q })).toBeUndefined();
    expect(await r.readXidRecord({ via: orgView(s, B), ...q })).toBeUndefined();
    // THE RELEASED FORM: `released`, no lease, `identity` and `amounts` empty, no channel.
    await s.toolCalls.releaseSides({ orgId: A, runId: 'r1', holder: h, sides: [xid] });
    expect(await r.readXidRecord({ orgId: A, ...q })).toEqual({ v: 1, toolName: 'charge', identity: {}, amounts: {}, first: { runId: 'r1', toolCallId: 't1', at: expect.any(Number) }, released: true });
  }));

  it('the upgrade notes: the blocked steps by step, versions as text, absent when not written; the raw store only', () => withFreshStore(leg, async (s) => {
    const r = readsOf(s);
    expect(await r.readUpgradeNotes()).toEqual([]);
    await s.schema.recordDebtNote({ step: 'queue-2', blockedBy: '@gnldev/queue', register: 'registerUpgradeSteps(storage, [queueUpgrade])', dataVersion: '1', packageVersion: '2' });
    await s.schema.recordDebtNote({ step: 'Queue-1', blockedBy: '@gnldev/scheduler' });
    expect(await r.readUpgradeNotes()).toEqual([
      { step: 'Queue-1', due: { by: '@gnldev/scheduler', register: '' } },
      { step: 'queue-2', due: { by: '@gnldev/queue', register: 'registerUpgradeSteps(storage, [queueUpgrade])', dataVersion: '1', packageVersion: '2' } },
    ]);
    await expect(r.readUpgradeNotes({ via: orgView(s, A) })).rejects.toThrow(StoreViewRefusedError);
  }));
});
