// Upgrade from 0.9.0, @gnldev/workflow: runs 0.9.0 suspended after steps that returned nothing (one
// plain, one `sideEffect`) and after a nested workflow (`asStep`), resumed by the current code.
import { describe, expect, it } from 'vitest';
import { toJournal } from '@gnldev/durable';
import * as w from '@gnldev/workflow';
import * as S from '../../generate/shapes.mjs';
import { itMigrates, notes090, openFixture } from '../support.js';

const R = S.WORKFLOW_RUNS;
// A run 0.9.0 wrote has no owner record, so it is staff's: the operator resumes it as staff (CHANGELOG, Breaking).
const staffOf = (runId: string) => ({ kind: 'staff' as const, runId });
/** The step's row as the engine reads it through the store port (the journal's key reads are gone: CHANGELOG, K34), by step id. */
async function stepRowOf(journal: object, runId: string, stepId: string): Promise<{ output?: { value: unknown } } | undefined> {
  const link = (journal as Record<symbol, ((g: unknown) => Record<symbol, unknown>) | undefined>)[Symbol.for('@gnldev/durable.storeLink')];
  const domain = link?.(journal)?.[Symbol.for('@gnldev/durable.storeOps')] as ((d: string) => { readStep(i: { runId: string; stepKey: string }): Promise<any> }) | undefined;
  if (!domain) throw new Error('stepRowOf: the journal carries no store port');
  return domain('workflow').readStep({ runId, stepKey: `wf:${stepId}` });
}

describe('upgrade from 0.9.0 — workflow', () => {
  itMigrates('workflow.db');

  it('the fixture is what it claims: both runs suspended, every step before the wait ran once', () => {
    expect(notes090.workflow.results).toEqual(['suspended', 'suspended']);
    expect(notes090.workflow.callsOn090).toEqual(['notify', 'notifySE', 'pay:check', 'pay:charge']);
  });

  it('0.9.0 runs are listed and read as suspended, waiting where they stopped', async () => {
    const { storage } = await openFixture('workflow.db');
    const j = toJournal(storage.runs);
    expect(await w.getWorkflowRunStatus(j, R.void)).toMatchObject({ status: 'suspended', waitId: 'approve' });
    expect(await w.getWorkflowRunStatus(j, R.nested)).toMatchObject({ status: 'suspended', waitId: 'ship' });
    const listed = (await w.listWorkflowRuns(j)).map((r: { runId: string }) => r.runId);
    expect(listed).toEqual(expect.arrayContaining([R.void, R.nested]));
  });

  it('a 0.9.0 step record reads back unchanged (the step output the engine replays)', async () => {
    const { storage } = await openFixture('workflow.db');
    const j = toJournal(storage.runs);
    expect(await w.readWorkflowStepOutput(j, R.nested, 'wf:pay:check')).toEqual({ output: { amount: 20 } });
  });

  it('resuming the 0.9.0 void-step run: the sideEffect void step does not run again; the plain one re-runs once (documented)', async () => {
    const { storage } = await openFixture('workflow.db');
    const j = toJournal(storage.runs);
    const calls: string[] = [];
    const r = await S.voidWorkflow(w, calls).runResumable(1, { runId: R.void, journal: j, identity: staffOf(R.void) }, { resume: { approve: 'yes' } });
    expect(r).toEqual({ status: 'completed', output: { approved: 'yes' } });
    // CHANGELOG [Unreleased]: "a plain void step re-runs once, as on 0.9.0, and is then rewritten in the new shape".
    expect(calls).toEqual(['notify', 'final']);
    expect(w.isVoidStepRecord((await stepRowOf(j, R.void, 'notify'))?.output?.value)).toBe(true);
  });

  it('after that resume, running the run again runs nothing', async () => {
    const { storage } = await openFixture('workflow.db');
    const j = toJournal(storage.runs);
    await S.voidWorkflow(w, []).runResumable(1, { runId: R.void, journal: j, identity: staffOf(R.void) }, { resume: { approve: 'yes' } });
    const calls: string[] = [];
    const again = await S.voidWorkflow(w, calls).runResumable(1, { runId: R.void, journal: j, identity: staffOf(R.void) }, { resume: { approve: 'yes' } });
    expect(again).toEqual({ status: 'completed', output: { approved: 'yes' } });
    expect(calls).toEqual([]);
  });

  it('resuming the 0.9.0 nested run runs only what comes after the wait', async () => {
    const { storage } = await openFixture('workflow.db');
    const j = toJournal(storage.runs);
    const calls: string[] = [];
    const r = await S.nestedWorkflow(w, calls).runResumable(2, { runId: R.nested, journal: j, identity: staffOf(R.nested) }, { resume: { ship: 'today' } });
    expect(r).toEqual({ status: 'completed', output: { shipped: 'today' } });
    expect(calls).toEqual(['final']);
  });

  it('a 0.9.0 run resumed from a restarted process (a second open of the file) runs nothing twice', async () => {
    const f = await openFixture('workflow.db');
    const calls: string[] = [];
    await S.nestedWorkflow(w, calls).runResumable(2, { runId: R.nested, journal: toJournal(f.storage.runs), identity: staffOf(R.nested) }, { resume: { ship: 'today' } });
    await S.nestedWorkflow(w, calls).runResumable(2, { runId: R.nested, journal: toJournal(f.reopen().runs), identity: staffOf(R.nested) }, { resume: { ship: 'today' } });
    expect(calls).toEqual(['final']);
  });

  it('a 0.9.0 run resumed without an identity is refused, and nothing of it runs (CHANGELOG, Breaking)', async () => {
    const { storage } = await openFixture('workflow.db');
    const j = toJournal(storage.runs);
    const calls: string[] = [];
    await expect(S.voidWorkflow(w, calls).runResumable(1, { runId: R.void, journal: j }, { resume: { approve: 'yes' } }))
      .rejects.toThrow(/belongs to a different subject/);
    expect(calls).toEqual([]);
    expect(await w.getWorkflowRunStatus(j, R.void)).toMatchObject({ status: 'suspended', waitId: 'approve' });
  });
});
