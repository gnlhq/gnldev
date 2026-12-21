// A store-made journal for the workflow tests, and the reads they assert through: the run's `steps` rows of kind
// `workflow` as the store answers them (the step id is the stored key without its `wf:`), never a journal key.
import { expect } from 'vitest';
import { InMemoryJournal } from '../../../durable/src/index.js';
import { SqliteStorage } from '../../../durable/src/sqlite-storage.js';
import { toJournal } from '../../../durable/src/storage.js';
import { engineOf } from '../../../durable/src/store/port.js';
import type { SqlEngine } from '../../../durable/src/store/sql-dialect/dialect.js';
import { scopeOf } from '../../../durable/src/store-scope.js';
import { readWorkflowStepOutput } from '../../src/index.js';

export const storeJournal = (): InMemoryJournal => new InMemoryJournal();
/** The same store on SQLite (in memory): a second world for the promises that hold on every backend. */
export const sqliteJournal = (): object => toJournal(new SqliteStorage(':memory:').runs as never);

/** The run's recorded workflow steps, by step id (a step that completed with `undefined` is listed with `undefined`). */
export async function stepsOf(journal: object, runId: string): Promise<Map<string, unknown>> {
  const s = await scopeOf(journal, 'stepsOf');
  const view = await s.store.reads.readWorkflowRun({ ...s.at, runId } as never);
  return new Map(view.steps.map((x) => [x.stepId, x.output]));
}

/** One step's recorded output by step id: `{ output }` when recorded, `undefined` when not. */
export const outputOf = (journal: object, runId: string, stepId: string) => readWorkflowStepOutput(journal, runId, `wf:${stepId}`);

/** The step's row as the engine reads it through the port (its attempt counter, fallback marker, claim state), by step id. */
export async function stepRowOf(journal: object, runId: string, stepId: string): Promise<{ attempts: number; fallbackStepKey?: string; state: string; output?: { value: unknown } } | undefined> {
  const link = (journal as Record<symbol, ((g: unknown) => Record<symbol, unknown>) | undefined>)[Symbol.for('@gnldev/durable.storeLink')];
  const port = link?.(journal);
  const domain = port?.[Symbol.for('@gnldev/durable.storeOps')] as ((d: string) => { readStep(i: { runId: string; stepKey: string }): Promise<any> }) | undefined;
  if (!domain) throw new Error('stepRowOf: the journal carries no store port');
  return domain('workflow').readStep({ runId, stepKey: `wf:${stepId}` });
}

/** A resume payload delivered straight to the store (what `runResumable({ resume })` writes), without a run consuming it. */
export async function putResume(journal: object, runId: string, waitId: string, payload: unknown): Promise<void> {
  const link = (journal as Record<symbol, ((g: unknown) => Record<symbol, unknown>) | undefined>)[Symbol.for('@gnldev/durable.storeLink')];
  const domain = link?.(journal)?.[Symbol.for('@gnldev/durable.storeOps')] as ((d: string) => { putResumePayload(i: { runId: string; waitKey: string; payload: unknown }): Promise<string> }) | undefined;
  if (!domain) throw new Error('putResume: the journal carries no store port');
  expect(await domain('workflow').putResumePayload({ runId, waitKey: waitId, payload })).toBe('written');
}

const workflowOps = (journal: object) => {
  const link = (journal as Record<symbol, ((g: unknown) => Record<symbol, unknown>) | undefined>)[Symbol.for('@gnldev/durable.storeLink')];
  const domain = link?.(journal)?.[Symbol.for('@gnldev/durable.storeOps')] as ((d: string) => any) | undefined;
  if (!domain) throw new Error('the journal carries no store port');
  return domain('workflow');
};

/** Another worker's claim on a step, made through the store as the engine makes it: the run is begun and the step claimed. */
export async function claimAsOtherWorker(journal: object, runId: string, stepId: string, claimTtlMs = 60_000): Promise<void> {
  const ops = workflowOps(journal);
  await ops.beginRun({ runId, caller: { kind: 'unknown' } });
  expect((await ops.claimStep({ runId, stepKey: `wf:${stepId}`, claimTtlMs })).outcome).toBe('claimed');
}

/** The step's claim moved `byMs` into the past on the store's clock (a worker that died `byMs` ago). */
export async function ageClaim(journal: object, runId: string, stepId: string, byMs: number): Promise<void> {
  const s = await scopeOf(journal, 'ageClaim');
  const e = engineOf(s.store) as SqlEngine;
  expect(e.family, 'the aged claim is a SQL store row').toBe('sql');
  const org = (s.at as { orgId?: string }).orgId ?? '';
  const res = await e.query(`UPDATE ${e.dialect.table('steps')} SET claim_started_at = ${e.dialect.plusMs('claim_started_at', String(-byMs))} WHERE org_id = $1 AND owner_kind = 'run' AND owner_id = $2 AND step_key = $3`, [org, runId, `wf:${stepId}`]);
  void res;
}

/** The step's output as a competing resume lands it on the store (first write wins). */
export async function landOutput(journal: object, runId: string, stepId: string, output: unknown): Promise<void> {
  await workflowOps(journal).writeStepOutput({ runId, stepKey: `wf:${stepId}`, output });
}
