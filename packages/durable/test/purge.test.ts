// Retention/GDPR purge: ALL trace of the target run is deleted, NEIGHBORING runs are untouched.
// Since deletion is destructive, boundaries are specifically tested (prefix neighboring: r-1 vs r-10).
import { describe, it, expect } from 'vitest';
import { readNetworkRecord, seedNetworkRecord } from './fixtures/network-records.js';
import { getNetworkTrace } from '../src/network.js';
import { InMemoryJournal, runKeys, purgeRun, purgeThread, sweepRuns, createGnl, netKeys, mintCallId } from '../src/index.js';
import { SqliteStorage } from '../src/sqlite-storage.js';
import { createMockModel, finalTextResult } from './mock.js';
import { runDurable } from '../src/run.js';
import { readRunInput } from '../src/store-run-view.js';
import { seedModelStep, seedToolCall, readStepRecord } from './store-seed.js';
import { scopeOf, memoryScopeOf } from '../src/store-scope.js';
import { admitIn, STAFF } from '../src/run-identity.js';
import { age } from './store/cancel/fixture.js';
import { rowOf } from './store/admission/fixture.js';

// A workflow run as the registry admits it (no outcome of its own), with its steps and status the workflow's store rows.
async function wfRun(journal: any, runId: string, o: { parentRunId?: string; derived?: boolean; steps?: Record<string, unknown>; status?: 'completed' | 'suspended'; reason?: unknown } = {}) {
  await admitIn(journal, { runId, caller: STAFF, kind: 'workflow', entityName: 'onboarding', writesOutcome: false, newRun: true, ...(o.derived ? { mint: runId } : {}), ...(o.parentRunId ? { parentRunId: o.parentRunId } : {}) });
  const s = await scopeOf(journal, 'wfRun');
  for (const [id, output] of Object.entries(o.steps ?? {})) await s.store.workflow.writeStepOutput({ ...s.at, runId, stepKey: `wf:${id}`, output });
  if (o.status === 'suspended') await s.store.workflow.suspendRun({ ...s.at, runId, stepId: 'review', waitKey: 'manager', reason: o.reason ?? { kind: 'event' }, workflowName: 'onboarding' });
  if (o.status === 'completed') await s.store.workflow.completeRun({ ...s.at, runId, workflowName: 'onboarding' });
}
const wfRead = async (journal: any, runId: string) => {
  const s = await scopeOf(journal, 'wfRead');
  return { steps: await s.store.workflow.readRunSteps({ ...s.at, runId }), status: await s.store.workflow.readStatus({ ...s.at, runId }) };
};

// Runs written as the engine writes them: admitted through the store, the input frozen with the run, steps and calls on the store.
async function seed(journal: any) {
  const model = createMockModel(async () => finalTextResult('done'));
  await runDurable({ journal, runId: 'r-1', model, prompt: 'secret personal data' } as never);
  // NEIGHBORS: the 'r-1' prefix must NOT CAPTURE 'r-10'
  await runDurable({ journal, runId: 'r-10', model, prompt: 'neighbor' } as never);
  await runDurable({ journal, runId: 'other', model, prompt: 'other' } as never);
}

describe.each([
  ['InMemory', () => new InMemoryJournal() as any],
  ['Sqlite', () => new SqliteStorage(':memory:').runs as any],
])('purgeRun (%s)', (_name, make) => {
  it("all trace of the target run is gone; neighbor (r-10) and other runs remain; dropped from listRuns", async () => {
    const journal = make();
    await seed(journal);

    expect(await readRunInput(journal, 'r-1')).toMatchObject({ prompt: 'secret personal data' }); // precondition: the PII is on the store
    const deleted = await purgeRun(journal, 'r-1');
    expect(deleted).toBe(1); // the store removes the run whole and counts runs, not the journal keys the old layout spread it over

    expect(await readStepRecord(journal, 'r-1', 0)).toBeUndefined();
    expect(await journal.readRun('r-1')).toEqual([]);
    expect(await readRunInput(journal, 'r-1')).toBeUndefined(); // PII gone
    // Neighbors intact
    expect(await readStepRecord(journal, 'r-10', 0)).toBeDefined();
    expect(await readStepRecord(journal, 'other', 0)).toBeDefined();
    expect(await readRunInput(journal, 'r-10')).toMatchObject({ prompt: 'neighbor' });

    const runs = await journal.listRuns();
    const ids = (Array.isArray(runs) ? runs : runs.items).map((r: any) => r.runId);
    expect(ids).not.toContain('r-1');
    expect(ids).toContain('r-10');
  });
});

describe('sweepRuns (retention TTL)', () => {
  // The runs are the store's: each is born by the store's admission and answered through its steps; the age of a run is
  // its row's time columns moved into the past (the store's own clock), as the store's tests do.
  const AGE = ['last_activity_at', 'created_at', 'ended_at'] as const;

  it('old completed ones are deleted; fresh, suspended, and (no run is ever timestamp-less) young ones are kept', async () => {
    const j = new InMemoryJournal();
    const sc = await scopeOf(j, 'purge.test');
    const org = sc.at.orgId ?? '';
    await seedModelStep(j, 'old', { content: [] });
    await seedModelStep(j, 'fresh', { content: [] });
    await seedModelStep(j, 'pending', { content: [] }, { end: 'suspended' }); // old BUT suspended
    await seedModelStep(j, 'unclear', { content: [] });                    // the old "age unmeasurable" run: a row always has its time
    await age(sc.store, org, 'old', 10_000, AGE);
    await age(sc.store, org, 'fresh', 1_000, AGE);
    await age(sc.store, org, 'pending', 10_000, AGE);
    for (const id of ['old', 'fresh', 'pending', 'unclear']) {
      const t = await rowOf(sc.store, 'runs', { org_id: org, run_id: id }, { created_at: 'time', last_activity_at: 'time' });
      expect(t?.created_at, `${id} has its time`).not.toBeNull();
      expect(t?.last_activity_at, `${id} has its time`).not.toBeNull();
    }
    const r = await sweepRuns(j as any, { olderThanMs: 5_000 });
    expect(r.purged).toEqual(['old']);
    expect(r.keptSuspended).toBe(1);
    expect(r.keptNoTs).toBe(0); // a run's row always has its time (cancel/types.ts): there is no timestamp-less run to keep
    expect(await readStepRecord(j, 'old', 0)).toBeUndefined();
    expect(await readStepRecord(j, 'fresh', 0)).toBeDefined();
    expect(await readStepRecord(j, 'unclear', 0)).toBeDefined();
    expect((await j.readRun('pending')).length).toBeGreaterThan(0);

    // keepSuspended:false → the suspended-but-old one is deleted too
    const r2 = await sweepRuns(j as any, { olderThanMs: 5_000, keepSuspended: false });
    expect(r2.purged).toEqual(['pending']);
  });
});

describe('purgeRun network cascade', () => {
  // Network sub-agent journals aren't parent-prefixed (`net:<runId>:<i>`) → if not deleted with
  // a separate prefix, they're orphaned in GDPR purge (PII leak). Verifies the cascade actually deletes.
  const route = (agent: string, task: string) => JSON.stringify({ action: 'route', agent, task });
  const final = (answer: string) => JSON.stringify({ action: 'final', answer });

  it("both `<runId>:*` and network nested `net:<runId>:*` keys are deleted", async () => {
    const journal = new InMemoryJournal();
    let i = 0;
    const router = createMockModel(async () => {
      const answers = [route('expert', 'answer the question'), final('result: expert answer')];
      const text = answers[Math.min(i, answers.length - 1)]!;
      i++;
      return finalTextResult(text);
    });
    const gnl = createGnl({
      journal,
      agents: {
        expert: {
          description: 'domain expert',
          model: createMockModel(async () => finalTextResult('answer containing secret personal data')),
        },
      },
      networks: { support: { router, agents: ['expert'] } },
    });

    const res = await gnl.runNetwork('support', { runId: 'n1', task: 'question' });
    expect(res.steps).toHaveLength(1);

    // Precondition: both the parent network decisions (`n1:net:*`) and the sub-agent journal (`net:n1:0:*`) exist.
    const nestedId = netKeys.nestedRunId('n1', 0); // 'net:n1:0'
    const parentTrace = await getNetworkTrace(journal, 'n1');
    const nestedKeys = await journal.readRun(nestedId);
    expect(parentTrace.routes.length).toBeGreaterThan(0);
    expect(parentTrace.steps.length).toBeGreaterThan(0);
    expect(nestedKeys.length).toBeGreaterThan(0);
    expect(await journal.readRun(nestedId)).not.toEqual([]); // sub-agent really ran durably

    const deleted = await purgeRun(journal, 'n1');
    expect(deleted).toBeGreaterThanOrEqual(nestedKeys.length);

    // BOTH parent (`n1:*`) AND network nested (`net:n1:*`) are completely gone.
    expect(await journal.readRun('n1')).toEqual([]);
    expect(await getNetworkTrace(journal, 'n1')).toEqual({ routes: [], steps: [] }); // the network's own records too
    expect(await journal.readRun(nestedId)).toEqual([]);
    expect(await journal.readRun(nestedId)).toEqual([]);
  });
});

describe('purge helpers', () => {
  it('purgeThread deletes the thread\'s messages and leaves another thread\'s; a hand-made journal is refused', async () => {
    const journal = new InMemoryJournal();
    const st = await memoryScopeOf(journal, 'purge.test');
    await st.store.messages.append({ ...st.at, threadId: 'th-1', messages: [{ role: 'user', content: 'personal' }] });
    await st.store.messages.append({ ...st.at, threadId: 'th-2', messages: [{ role: 'user', content: 'stays' }] });
    expect(await st.store.messages.readMessages({ ...st.at, threadId: 'th-1' }), 'the thread has its message').toHaveLength(1);

    expect(await purgeThread(journal, 'th-1')).toBeGreaterThan(0);
    expect(await st.store.messages.readMessages({ ...st.at, threadId: 'th-1' })).toHaveLength(0);
    expect(await st.store.messages.readMessages({ ...st.at, threadId: 'th-2' })).toHaveLength(1);

    const handMade = { get: async () => undefined, put: async () => {} };
    await expect(purgeRun(handMade as any, 'x')).rejects.toThrow(/the store did not make/); // CHANGELOG: 'a hand-made journal ... is refused'
  });
});

describe('purgeRun agent-tool cascade (H5)', () => {
  it('real agent-as-tool flow: purgeRun(parent) also deletes the nested agent:<toolCallId> journal', async () => {
    const journal = new InMemoryJournal();
    // Parent model: calls the agent_expert tool → createAgentTool runs a nested runDurable.
    const { toolCallResult, countToolResults } = await import('./mock.js');
    const parentModel = createMockModel(async ({ prompt }: any) =>
      countToolResults(prompt) === 0
        ? toolCallResult('agent_expert', 'call-uz1', { task: 'process personal data' })
        : finalTextResult('done'),
    );
    const gnl = createGnl({
      journal,
      agents: {
        main: { model: parentModel, agents: ['expert'] },
        expert: { model: createMockModel(async () => finalTextResult('secret PII answer')) },
      },
    });
    await gnl.run('main', { runId: 'p1', prompt: 'task' });

    // Nested journal really got created (agent:<parentRunId>:<toolCallId>).
    const nested = `agent:p1:${mintCallId('call-uz1', 'p1', 0, 0)}`; // the call id is the GNL id minted at the model boundary
    expect((await journal.readRun(nested)).length).toBeGreaterThan(0);

    await purgeRun(journal, 'p1');
    expect(await journal.readRun('p1')).toEqual([]);
    expect(await journal.readRun(nested)).toEqual([]); // cascade: no orphaned PII
    const ids = ((await journal.listRuns()) as any[]).map((r: any) => r.runId ?? r);
    expect(ids, 'the nested run is gone from the run list').not.toContain(nested);
  });

  it('deep chain: parent → agent → agent (grandchild) all deleted; neighboring agent run REMAINS', async () => {
    const journal = new InMemoryJournal();
    // Synthetic three levels (exact schema match): p2's tool is tc1 → agent:tc1's tool is tc2 → agent:tc2.
    // Each run's steps and calls are written through the store, as the engine writes them.
    const e1 = await seedModelStep(journal, 'p2', { content: [] }, { end: 'none' });
    await seedToolCall(journal, 'p2', e1, 'tc1', 1);
    const e2 = await seedModelStep(journal, 'agent:tc1', { content: [] }, { end: 'none', mint: true });
    await seedToolCall(journal, 'agent:tc1', e2, 'tc2', 2);
    await seedModelStep(journal, 'agent:tc2', { content: ['grandchild PII'] }, { end: 'none', mint: true });
    // NEIGHBOR: another parent's child — must not be touched.
    await seedModelStep(journal, 'agent:other', { content: [] }, { end: 'none', mint: true });

    await purgeRun(journal, 'p2', undefined, { allowUnfinished: true }); // the seeded runs have no ending
    expect(await journal.readRun('agent:tc1')).toEqual([]);
    expect(await journal.readRun('agent:tc2')).toEqual([]); // grandchild gone too
    expect((await journal.readRun('agent:other')).length).toBe(1); // neighbor intact
  });

  it('network child\'s agent-tool grandchild is also cascaded (net → agent chain)', async () => {
    const journal = new InMemoryJournal();
    // p3's network step: nested run net:p3:0; that run called an agent-tool (tcX).
    await seedNetworkRecord(journal, 'p3', { kind: 'route', iteration: 0 }, { action: 'route', agent: 'a', task: 't' });
    // The nested runs are written as the engine writes them: steps and calls through the store (0.18's journal
    // keys of such runs reach the store only through `gnl upgrade`, covered by the upgrade tests).
    const en = await seedModelStep(journal, 'net:p3:0', { content: [] }, { end: 'none', mint: true, parentRunId: 'p3' });
    await seedToolCall(journal, 'net:p3:0', en, 'tcX', 1);
    await seedModelStep(journal, 'agent:tcX', { content: ['deep PII'] }, { end: 'none', mint: true, parentRunId: 'net:p3:0' });
    expect((await journal.readRun('agent:tcX')).length).toBe(1); // precondition: the grandchild is there
    expect(await readNetworkRecord(journal, 'p3', { kind: 'route', iteration: 0 }), 'the route record is there').toBeDefined();

    await purgeRun(journal, 'p3', undefined, { allowUnfinished: true }); // the seeded runs have no ending
    expect(await journal.readRun('p3')).toEqual([]);
    expect(await readNetworkRecord(journal, 'p3', { kind: 'route', iteration: 0 })).toBeUndefined();
    expect(await journal.readRun('net:p3:0')).toEqual([]);
    expect(await journal.readRun('agent:tcX')).toEqual([]); // net→agent grandchild gone too
  });

  it('cycle safety: a synthetic chain pointing to itself does not enter an infinite loop', async () => {
    const journal = new InMemoryJournal();
    // agent:tcA's tool is tcA → its child is again agent:tcA (itself). Protected by seen-set.
    const e = await seedModelStep(journal, 'agent:tcA', { content: [] }, { end: 'none', mint: true, parentRunId: 'agent:tcA' });
    await seedToolCall(journal, 'agent:tcA', e, 'tcA', 1);
    expect((await journal.readRun('agent:tcA')).length, 'the run has its rows').toBeGreaterThanOrEqual(1);
    const deleted = await purgeRun(journal, 'agent:tcA', undefined, { allowUnfinished: true }); // the seeded run has no ending
    expect(deleted).toBeGreaterThanOrEqual(1);
    expect(await journal.readRun('agent:tcA')).toEqual([]);
  });
});

describe('purgeRun workflow-as-tool cascade', () => {
  it('workflow-as-tool child (`wf:<parent>:<tcid>`) is cascaded, registry record and all', async () => {
    // The agent cascade above stopped at `agent:` children, so a parent that started a WORKFLOW as a
    // tool was purged around its child: the workflow's step outputs and its top-level `wfrun:` record
    // survived the parent that owned them. @gnldev/durable stays structurally decoupled from
    // @gnldev/workflow (see registry.ts's WorkflowLike JSDoc), so the workflow below writes what the
    // real engine writes — a journaled step output under `<runId>:wf:<stepId>` (workflow.ts's runStep)
    // and the `wfrun:<runId>` status mirror (its putStatus) — without importing that package.
    const journal = new InMemoryJournal();
    const { toolCallResult, countToolResults } = await import('./mock.js');
    const parentModel = createMockModel(async ({ prompt }: any) =>
      countToolResults(prompt) === 0
        ? toolCallResult('workflow_onboarding', 'call-w1', { input: { orderId: '8812' } })
        : finalTextResult('done'),
    );
    const gnl = createGnl({
      journal,
      workflows: {
        onboarding: {
          build: () => [{ id: 'collect' }],
          run: async () => ({}),
          async runResumable(_input: unknown, ctx: { runId: string; journal: any }) {
            // What the real engine writes on the store: a step's output row and the run's status.
            const s = await scopeOf(ctx.journal, 'wf-onboarding');
            await s.store.workflow.writeStepOutput({ ...s.at, runId: ctx.runId, stepKey: 'wf:collect', output: { customer: 'secret personal data' } });
            await s.store.workflow.completeRun({ ...s.at, runId: ctx.runId, workflowName: 'onboarding' });
            return { status: 'completed' as const, output: { shipped: true } };
          },
        },
      },
      agents: { clerk: { model: parentModel, workflows: ['onboarding'] } },
    });
    // NEIGHBORS in the same namespace: an unrelated parent's workflow child, and a runId that merely
    // EXTENDS the child's (the child's id with a `0` after it) — the registry key has no terminator after the
    // runId, so a prefix delete of the child's record would take this one with it.
    const child = `wf:p-wf:${mintCallId('call-w1', 'p-wf', 0, 0)}`;
    await wfRun(journal, 'wf:p-other:call-w1', { derived: true, steps: { collect: { keep: true } }, status: 'completed' });
    await wfRun(journal, `${child}0`, { derived: true, status: 'completed' });

    await gnl.run('clerk', { runId: 'p-wf', prompt: 'onboard order 8812' });

    // Precondition: the workflow really ran durably under the parent-scoped nested id.
    expect((await wfRead(journal, child)).steps, 'the child workflow wrote its step').toHaveLength(1);
    expect((await wfRead(journal, child)).status).toBeDefined();

    await purgeRun(journal, 'p-wf');

    expect(await journal.readRun('p-wf')).toEqual([]);
    expect((await wfRead(journal, child)).steps).toEqual([]); // no orphaned step output
    expect((await wfRead(journal, child)).status).toBeUndefined(); // and it stops advertising itself
    expect((await wfRead(journal, 'wf:p-other:call-w1')).steps).toHaveLength(1);
    expect((await wfRead(journal, 'wf:p-other:call-w1')).status).toBeDefined();
    expect((await wfRead(journal, `${child}0`)).status).toBeDefined(); // r-1 did not take r-10
  });

  it('legacy bare `wf:<toolCallId>` children are cascaded too; another parent\'s child REMAINS', async () => {
    const journal = new InMemoryJournal();
    // Synthetic, exact schema match — the pre-parent-scoping shape still sitting in older journals:
    // p4's tool is tcW → the workflow ran as `wf:tcW`, with a suspend reason in its registry record.
    // The runs are the store's, as the engine writes them (a 0.18 journal's runs reach the store through `gnl upgrade`);
    // the workflow's own step output and registry record are its live journal rows (@gnldev/workflow writes them).
    const e4 = await seedModelStep(journal, 'p4', { content: [] }, { end: 'none' });
    await seedToolCall(journal, 'p4', e4, 'tcW', 1);
    await wfRun(journal, 'wf:tcW', { derived: true, parentRunId: 'p4', steps: { review: { applicant: 'PII in a step output' } }, status: 'suspended', reason: 'needs a manager' });
    // NEIGHBOR: another parent's workflow child — must not be touched.
    await wfRun(journal, 'wf:tcOther', { derived: true, parentRunId: 'p-other', steps: { review: { applicant: 'stays' } }, status: 'completed' });
    expect((await wfRead(journal, 'wf:tcW')).steps, 'the child has its step').toHaveLength(1);
    expect((await wfRead(journal, 'wf:tcW')).status).toMatchObject({ status: 'suspended' });

    await purgeRun(journal, 'p4', undefined, { allowUnfinished: true }); // the runs wait
    expect((await wfRead(journal, 'wf:tcW')).steps).toEqual([]);
    expect((await wfRead(journal, 'wf:tcW')).status).toBeUndefined();
    expect(await journal.readRun('wf:tcW')).toEqual([]);
    expect((await wfRead(journal, 'wf:tcOther')).steps).toHaveLength(1);
    expect((await wfRead(journal, 'wf:tcOther')).status).toBeDefined();
  });

  it('purging a workflow run of its own drops its registry record, without touching the r-10 neighbor', async () => {
    // Same key shape reached from the other direction: `purgeRun` on a TOP-LEVEL workflow run. The
    // record is not under `<runId>:`, so every prefix delete in purgeRun used to miss it and a swept
    // run kept showing up in listWorkflowRuns — with its suspend reason and waitId still readable.
    const journal = new InMemoryJournal();
    await wfRun(journal, 'r-1', { steps: { review: { applicant: 'personal data' } }, status: 'suspended', reason: 'personal data' });
    await wfRun(journal, 'r-10', { status: 'completed' });
    expect((await wfRead(journal, 'r-1')).status, 'the run advertises itself').toMatchObject({ status: 'suspended' });
    expect((await wfRead(journal, 'r-1')).steps).toHaveLength(1);

    await purgeRun(journal, 'r-1', undefined, { allowUnfinished: true }); // the run waits
    expect((await wfRead(journal, 'r-1')).status).toBeUndefined();
    expect((await wfRead(journal, 'r-1')).steps).toEqual([]);
    expect((await wfRead(journal, 'r-10')).status).toBeDefined();
  });
});
