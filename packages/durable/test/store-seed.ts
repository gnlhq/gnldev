// Test helper: runs and model steps written through the STORE's own operations (what the engine writes), for tests of
// the operator reads (usage, cost, metrics, budgets) that need a run with a known spend without driving a model.
// A 0.18 journal key (`<run>:model:<n>`) is not read by the engine any more; only the store is.
import { admitIn } from '../src/run-identity.js';
import { STAFF } from '../src/run-identity.js';
import { scopeOf } from '../src/store-scope.js';
import { ageStep } from './store/steps/fixture.js';
import { ageClaim } from './store/tool-calls/fixture.js';
import { afterAll } from 'vitest';
import { SqliteStorage } from '../src/sqlite-storage.js';
import { toJournal } from '../src/storage.js';
import { TEST_KEY } from './store/harness.js';
import { sqliteOptions, write018 } from './store/upgrade/fixture.js';
import { upgradeFrom018 } from '../src/store/upgrade/upgrade.js';
import { completeRunOnStore, failRunOnStore } from '../src/outcome.js';

const epochs = new WeakMap<object, Map<string, number>>();

/** A model step's record with the usage a provider reports (the shape `usageAndCostFromModelValue` reads). */
export const modelRecord = (tokens: number | { input: number; output: number }, extra: Record<string, unknown> = {}) => {
  const input = typeof tokens === 'number' ? tokens / 2 : tokens.input;
  const output = typeof tokens === 'number' ? tokens / 2 : tokens.output;
  return { content: [{ type: 'text', text: 'x' }], finishReason: 'stop', usage: { inputTokens: input, outputTokens: output, totalTokens: input + output }, ...extra };
};

/** Admits `runId` (once per scope: a later call answers the same attempt epoch) and returns the run's attempt epoch. */
export async function seedRun(journal: object, runId: string, who: { caller?: Parameters<typeof admitIn>[1]['caller']; threadId?: string; mint?: boolean; entityName?: string; parentRunId?: string; details?: Parameters<typeof admitIn>[1]['details'] } = {}): Promise<number> {
  const s = await scopeOf(journal, 'seedRun');
  const known = epochs.get(s) ?? new Map<string, number>();
  epochs.set(s, known);
  let epoch = known.get(runId);
  if (epoch === undefined) {
    epoch = (await admitIn(journal, { runId, caller: who.caller ?? STAFF, kind: 'agent', newRun: true, ...(who.mint ? { mint: runId } : {}), ...(who.threadId !== undefined ? { threadId: who.threadId } : {}), ...(who.entityName !== undefined ? { entityName: who.entityName } : {}), ...(who.parentRunId !== undefined ? { parentRunId: who.parentRunId } : {}), ...(who.details ? { details: who.details } : {}) })).attemptEpoch;
    known.set(runId, epoch);
  }
  return epoch;
}

/**
 * Admits `runId` on `journal` (born at step 0) and answers model step `step` with `record` through the store. Then the
 * run ends as the engine's finish ends it (`end: 'completed'`, the default), or waits on an approval as a suspended run
 * does (`end: 'suspended'`), stays open with the write-ahead record (`end: 'open'`), or writes no outcome at all (`end: 'none'`). Returns the run's attempt epoch.
 */
export async function seedModelStep(journal: object, runId: string, record: object, opts: { step?: number; end?: 'completed' | 'suspended' | 'open' | 'none'; reqHash?: string; caller?: Parameters<typeof admitIn>[1]['caller']; threadId?: string; mint?: boolean; entityName?: string; parentRunId?: string; details?: Parameters<typeof admitIn>[1]['details']; outcome?: 'failed' | 'canceled'; spend?: { inputTokens: number; outputTokens: number; costUsd?: string; model?: string } } = {}): Promise<number> {
  const s = await scopeOf(journal, 'seedModelStep');
  const step = opts.step ?? 0;
  const epoch = await seedRun(journal, runId, { ...(opts.caller ? { caller: opts.caller } : {}), ...(opts.mint ? { mint: true } : {}), ...(opts.threadId !== undefined ? { threadId: opts.threadId } : {}), ...(opts.entityName !== undefined ? { entityName: opts.entityName } : {}), ...(opts.parentRunId !== undefined ? { parentRunId: opts.parentRunId } : {}), ...(opts.details ? { details: opts.details } : {}) });
  const holdId = `seed-${runId}-${step}`;
  await s.store.steps.claimModelStep({ ...s.at, runId, step, attemptEpoch: epoch, holdId, ...(opts.reqHash !== undefined ? { reqHash: opts.reqHash } : {}) } as never);
  await s.store.steps.answerModelStep({
    ...s.at, runId, step, holdId, attemptEpoch: epoch, claimNo: 1, record,
    ...(opts.spend ? { spend: { costUsd: '0', ...opts.spend } } : {}),
  } as never);
  const end = opts.end ?? 'completed';
  // The run's admission wrote `running` (the engine's write-ahead record: a suspended run carries it too). A run that
  // completes is ended by the engine's finish; a verdict (a failed run, a canceled one) ends it instead, as the engine's fail and cancel do.
  if (opts.outcome === 'failed') await failRunOnStore(journal as never, runId, epoch, new Error('failed'));
  else if (opts.outcome === 'canceled') await s.store.cancel.cancelRun({ ...s.at, runId } as never);
  else if (end === 'completed') await completeRunOnStore(journal as never, runId, epoch);
  // A suspended run: its tool call `c1` asked a person (an approval), as the engine's gate 'before-claim' does.
  if (end === 'suspended') {
    const call = { callId: `c-${runId}-c1`, toolCallId: 'c1', toolName: 'tool', callAddress: `${runId}:tool:c1`, argsHash: '0000000000000007', sideEffect: false };
    await s.store.toolCalls.askPerson({
      ...s.at, runId, attemptEpoch: epoch, call, pass: 'before-claim', kind: 'confirm', needs: 'confirm', questionId: 'c1',
      prompt: { title: 'ok?' }, sentinel: { __gnl_suspend: { toolCallId: 'c1', toolName: 'tool', kind: 'confirm' } }, denialReason: 'Confirmation denied.',
    } as never);
  }
  return epoch;
}

/** A call-mode tool call of `runId` (admitted by `seedModelStep`, whose epoch it takes), claimed and settled `succeeded` through the store. */
export async function seedToolCall(journal: object, runId: string, epoch: number, toolCallId: string, result: unknown = {}, opts: { failFirst?: boolean } = {}): Promise<void> {
  const s = await scopeOf(journal, 'seedToolCall');
  const call = { callId: `c-${runId}-${toolCallId}`, toolCallId, toolName: 'tool', callAddress: `${runId}:tool:${toolCallId}`, argsHash: '0000000000000007', sideEffect: false };
  const take = async (n: number, over?: { state: string; claimEpoch: number }) => {
    const taken = await s.store.toolCalls.takeClaim({ ...s.at, runId, attemptEpoch: epoch, call, claimTtlMs: 60_000, holdId: `h-${call.callId}-${n}`, ...(over ? { over } : {}) } as never);
    if (taken.outcome !== 'taken') throw new Error(`the claim was not taken: ${JSON.stringify(taken)}`);
    return taken.holder;
  };
  // `failFirst`: an attempt that failed, then a second attempt taken over it that succeeds (the row is written twice).
  if (opts.failFirst) {
    const first = await take(1);
    await s.store.toolCalls.endCall({ ...s.at, runId, holder: first, ending: { state: 'failed', error: 'failed' } } as never);
    const seen = (await s.store.toolCalls.readCall({ ...s.at, callId: call.callId } as never))!;
    const second = await take(2, { state: seen.state, claimEpoch: seen.claimEpoch });
    await s.store.toolCalls.endCall({ ...s.at, runId, holder: second, ending: { state: 'succeeded', result } } as never);
    return;
  }
  const holder = await take(1);
  await s.store.toolCalls.endCall({ ...s.at, runId, holder, ending: { state: 'succeeded', result } } as never);
}

/**
 * Another worker's `running` claim on model step `step` of `runId` (born here), taken through the store. `ageMs` moves its
 * renewal that far into the past (a holder that stopped renewing: the crashed worker's claim). With no `processId` nobody can
 * answer for the holder (the claim carries the `ttlMs` its exclusive taker gave it, default 30s), so its claim's age decides whether it is live (the rule every claim without a known holder meets).
 */
export async function seedModelClaim(journal: object, runId: string, opts: { step?: number; ageMs?: number; processId?: string; ttlMs?: number; orgId?: string; caller?: Parameters<typeof admitIn>[1]['caller'] } = {}): Promise<number> {
  const s = await scopeOf(journal, 'seedModelClaim');
  const step = opts.step ?? 0;
  const epoch = (await admitIn(journal, { runId, caller: opts.caller ?? STAFF, kind: 'agent', newRun: true })).attemptEpoch;
  const taken = await s.store.steps.claimModelStep({ ...s.at, runId, step, attemptEpoch: epoch, holdId: `other-${runId}`, exclusive: { ttlMs: opts.ttlMs ?? 30_000 }, ...(opts.processId !== undefined ? { processId: opts.processId } : {}) } as never);
  if (taken.outcome !== 'taken') throw new Error(`the claim was not taken: ${JSON.stringify(taken)}`);
  if (opts.ageMs) await ageStep(s.store, opts.orgId ?? '', runId, step, opts.ageMs);
  return epoch;
}

/** The store's row of model step `step` of `runId` (its claim's `state`: running, succeeded, failed, released), or undefined. */
export async function readModelStep(journal: object, runId: string, step: number) {
  const s = await scopeOf(journal, 'readModelStep');
  return s.store.steps.readModelStep({ ...s.at, runId, step } as never);
}

/** A run's entry of the call at `<runId>:tool:<id>` as the store reads it (`readRun`), or undefined. */
export async function readToolEntry(journal: { readRun(runId: string): Promise<Array<{ key: string; value: unknown }>> }, runId: string, key: string): Promise<any> {
  return (await journal.readRun(runId)).find((e) => e.key === key)?.value;
}

/**
 * A 0.18 store written by `write` (the published 0.18.0's own journal, as test/store/upgrade does), UPGRADED once, and then a storage class
 * of today over that file (the engine reads only the store, so a test of what 0.18 data means to it runs over this):
 * `journal` is its root journal (`withOrg(journal, '<org>')` for an organization). The storage closes after the file's tests.
 * The 0.18 world is written by the published 0.18.0 (`legacy-018.ts`) into the file, then upgraded in that same file: a storage
 * class keeps its store in its own database.
 */
export async function upgraded018(write: Parameters<typeof write018>[0]): Promise<{ storage: SqliteStorage; journal: any }> {
  const path = await write018(write as never);
  await upgradeFrom018({ store: sqliteOptions(path) });
  // The upgrade's key is the store's claim key: the storage class's process must hold it.
  const had = process.env.GNL_HMAC_KEY;
  process.env.GNL_HMAC_KEY = TEST_KEY;
  afterAll(async () => { if (had === undefined) delete process.env.GNL_HMAC_KEY; else process.env.GNL_HMAC_KEY = had; });
  const storage = new SqliteStorage(path);
  storages.push(storage);
  return { storage, journal: toJournal(storage) };
}
const storages: SqliteStorage[] = [];
afterAll(async () => { for (const s of storages.splice(0)) await s.close().catch(() => undefined); });

/** A call of `runId` that is `running` (its claim taken through the store, never ended): the call in doubt a crash leaves. */
export async function seedRunningCall(journal: object, runId: string, epoch: number, toolCallId: string, opts: { toolName?: string; idempotencyKey?: string; claimTtlMs?: number; ageMs?: number; orgId?: string; takeOver?: boolean } = {}): Promise<void> {
  const s = await scopeOf(journal, 'seedRunningCall');
  const call = { callId: `c-${runId}-${toolCallId}`, toolCallId, toolName: opts.toolName ?? 'tool', callAddress: `${runId}:tool:${toolCallId}`, argsHash: '0000000000000007', sideEffect: true, ...(opts.idempotencyKey !== undefined ? { idempotencyKey: opts.idempotencyKey } : {}) };
  // `takeOver`: another process takes the stale row over (a second attempt), as a resume does.
  const seen = opts.takeOver ? await s.store.toolCalls.readCall({ ...s.at, callId: call.callId } as never) : undefined;
  const taken = await s.store.toolCalls.takeClaim({
    ...s.at, runId, attemptEpoch: epoch, call, claimTtlMs: opts.claimTtlMs ?? 60_000, holdId: `h-${call.callId}${seen ? '-2' : ''}`,
    ...(seen ? { over: { state: seen.state, claimEpoch: seen.claimEpoch } } : {}),
  } as never);
  if (taken.outcome !== 'taken') throw new Error(`the claim was not taken: ${JSON.stringify(taken)}`);
  // The claim's renewal moved into the past: a holder that stopped renewing (the crashed attempt), so the call is in doubt.
  if (opts.ageMs) await ageClaim(s.store, opts.orgId ?? '', call.callId, opts.ageMs);
}

/** Resolves the approval `seedModelStep(..., { end: 'suspended' })` left on `runId`: the person says yes and the call runs (succeeds). */
export async function seedApprove(journal: object, runId: string): Promise<void> {
  const s = await scopeOf(journal, 'seedApprove');
  const call = { callId: `c-${runId}-c1`, toolCallId: 'c1', toolName: 'tool', callAddress: `${runId}:tool:c1`, argsHash: '0000000000000007', sideEffect: false };
  const ans = await s.store.toolCalls.answerQuestion({ ...s.at, runId, call, decision: true, answeredBy: 'pat', answeredAs: 'staff' } as never);
  if ((ans as { outcome: string }).outcome !== 'answered') throw new Error(`the question was not answered: ${JSON.stringify(ans)}`);
  const seen = (await s.store.toolCalls.readCall({ ...s.at, callId: call.callId } as never))!;
  const taken = await s.store.toolCalls.takeClaim({ ...s.at, runId, attemptEpoch: await seedRun(journal, runId), call, claimTtlMs: 60_000, holdId: `h-${call.callId}-approved`, over: { state: seen.state, claimEpoch: seen.claimEpoch } } as never);
  if (taken.outcome !== 'taken') throw new Error(`the claim was not taken: ${JSON.stringify(taken)}`);
  await s.store.toolCalls.endCall({ ...s.at, runId, holder: taken.holder, ending: { state: 'succeeded', result: { ok: true } } } as never);
  // The resumed run finishes, as the engine's finish writes it.
  await completeRunOnStore(journal as never, runId, await seedRun(journal, runId));
}

/** The record of model step `step` of `runId` as the store reads it (`readRun`, the step's own entry), or undefined while it has none. */
export async function readStepRecord(journal: { readRun(runId: string): Promise<Array<{ key: string; value: unknown }>> }, runId: string, step = 0): Promise<any> {
  return (await journal.readRun(runId)).find((e) => e.key === `${runId}:model:${step}`)?.value;
}

/** The claim of model step `step` as the old `__gnl_model_claim` record said it: its `status` is the step row's `state`. */
export async function readStepClaim(journal: object, runId: string, step = 0): Promise<{ status: string } | undefined> {
  const row = await readModelStep(journal, runId, step);
  return row ? { status: row.state } : undefined;
}

/** The swept run's tombstone as the store reads it (`{ at, workKeyHash?, workScope? }`), or undefined when the id has none. */
export async function readTombstoneOnStore(journal: object, runId: string): Promise<{ at: number; workKeyHash?: string; workScope?: string } | undefined> {
  const s = await scopeOf(journal, 'readTombstoneOnStore');
  return (await s.store.owners.readRunTombstone({ ...s.at, runId } as never)) as never;
}

/** A `swept` tombstone for `runId` written on the store (what a sweep's removal leaves), in the journal's scope. */
export async function seedTombstoneOnStore(journal: object, runId: string, atMs?: number): Promise<void> {
  const s = await scopeOf(journal, 'seedTombstoneOnStore');
  await s.store.owners.writeTombstone({ ...s.at, runId, kind: 'swept', ...(atMs !== undefined ? { atMs } : {}) } as never);
}
