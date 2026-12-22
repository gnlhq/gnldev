// The "torn window" worlds of the K-1 side-record scenarios (a-side-record-is-read-through-its-call-record, AG7), as a REAL
// 0.18 database: today's engine writes a call's side rows and its success in ONE store transaction (`toolCalls.endCall`), so
// the window the 0.18 engine had — side records written in their completed form, the call's `succeeded` record not — cannot
// be reached by killing today's process. It is a state of 0.18 databases, so it is written by 0.18: the published 0.18.0
// engine runs the call (`legacy-018.ts`; its own marker, cross-channel id and record shapes), the run's end and the call's
// `succeeded` record are taken away as a process killed after the side records leaves them, and the call's record is
// the state the scenario reads it in. Then today's `upgrade()` runs, and the D round starts on the upgraded database.
//
// `write` is the journal part, shared with a SQLite world (the same 0.18 journal), so its shapes can be read without a server.
import { z } from 'zod';
import { helperPool } from '../../../../test/support/pg-admin.js';
import { write018Postgres, upgradePostgres } from '../legacy-018-pg.js';
import type { Legacy018 } from '../legacy-018.js';
import { createMockModel, countToolResults, toolCallResult, finalTextResult } from '../mock.js';
import { EFFECTS, RESOURCE, THREAD, type Db } from './harness.js';

/** The state A's call record is read in, or the hand-written change over the engine's completed side records. */
export type TornState = 'open' | 'failed-ended' | 'suspended' | 'denied' | 'given-back' | 'other-runs-call';

export interface TornOptions {
  runId: string;
  action: 'suspend' | 'skip';
  state: TornState;
  /** `other-runs-call`: the id the marker is made to name (the id today's engine mints for D's call). */
  otherRunsCallId?: string;
  /** The effect A's body lands (a row in the scenario's effects table). */
  effect: () => Promise<void>;
}

/** The call record a state writes over A's (0.18 shapes, as the old kill-and-rewrite scenarios wrote them). */
function recordFor(o: TornOptions, state: TornState, was: any, toolCallId: string, now: number): any {
  switch (state) {
    case 'open':
    case 'other-runs-call':
      // The claim of a process that died in the window: the 0.18 running shape (it names its process and its hold, as 0.18's
      // own attempt stamps them), its time limit long past.
      return { status: 'running', startedAt: now - 10 * 60_000, attempts: was.attempts ?? 1, claimTtlMs: 30_000, toolName: 'pay', proc: `${o.runId}-dead-process`, hold: `${o.runId}-dead-hold`, ...(was.idempotencyKey ? { idempotencyKey: was.idempotencyKey } : {}), _v: was._v };
    case 'failed-ended': return { status: 'failed', error: 'pay: the card network refused before charging', attempts: was.attempts ?? 1, sideEffect: true, didNotRun: true, toolName: 'pay', _v: was._v };
    case 'suspended': return { status: 'suspended', toolName: 'pay', output: { __gnl_suspend: { toolCallId, toolName: 'pay', args: { ref: 'F-9', amount: 50 }, reason: 'Approval required for pay', kind: 'approval', needs: 'confirm' } }, _v: was._v };
    case 'denied': return { status: 'denied', toolName: 'pay', output: { __denied: true, reason: 'a person denied it' }, _v: was._v };
    case 'given-back': return { status: 'released', notStarted: true, releasedAt: now, toolName: 'pay', _v: was._v };
  }
}

/**
 * Writes the world through the 0.18 journal `j` (the published 0.18.0's own `toJournal(storage.runs)`).
 * Returns what it left, for the caller's setup checks.
 */
export async function write018Torn(j: any, old: Legacy018, o: TornOptions): Promise<{ callKey: string; markerKey: string; xidKey: string }> {
  const D = old.durable;
  const pay = D.gnlTool({
    description: 'Charges an order.', inputSchema: z.object({ ref: z.string(), amount: z.number() }),
    execute: async () => { await o.effect(); return { paid: true }; },
  } as never, { sideEffect: true, semanticIdentity: { keys: ['ref'], amountFields: ['amount'] } } as never);
  const model = createMockModel(async ({ prompt }: any) => (countToolResults(prompt) === 0 ? toolCallResult('pay', `call-${o.runId}`, { ref: 'F-9', amount: 50 }) : finalTextResult('paid')));
  // The 0.18 engine runs the call: its body lands the effect, its marker and cross-channel id are written completed, its record succeeded.
  await D.runDurable({ runId: o.runId, journal: j, model, tools: { pay }, limits: { sideEffectDuplicates: { action: o.action, scope: 'thread' } }, prompt: 'pay', threadId: THREAD, resourceId: RESOURCE });
  // A process killed after its side records: the run did not end, its last model step and the success record were never written.
  // The run's outcome stays what 0.18 wrote at its start — `running` (a run killed mid-call leaves `gnl_runs.outcome = 'running'`,
  // the one thing the upgrade reads as an open run, which `pendingWork` lists) — it is not removed: a run with no outcome record
  // is a run that completed.
  await j.put(`${o.runId}:outcome`, { status: 'running', at: Date.now() });
  await j.deletePrefix(`${o.runId}:model:1`);
  await j.deletePrefix(`${o.runId}:proc:__gnl_model_claim:1`);
  const callKey = (await j.listKeys(`${o.runId}:tool:`))[0] as string;
  const was = await j.get(callKey);
  const toolCallId = callKey.slice(callKey.indexOf(':tool:') + ':tool:'.length);
  const markerKey = (await j.listKeys('xthr:')).find((k: string) => k.includes(':dup-')) as string;
  const xidKey = (await j.listKeys('xid:'))[0] as string;
  await j.put(callKey, recordFor(o, o.state, was, toolCallId, Date.now()));
  if (o.state === 'other-runs-call') {
    // Two runs' calls with one id (what a reused or colliding provider id leaves): the marker names D's id, run and call key still A's.
    await j.put(markerKey, { ...(await j.get(markerKey)), firstToolCallId: o.otherRunsCallId });
  }
  return { callKey, markerKey, xidKey };
}

/** The world on a Postgres database: written by 0.18, then upgraded by today's `upgrade()`. */
export async function torn018World(db: Db, o: Omit<TornOptions, 'effect'>): Promise<void> {
  const pool = helperPool(db.url);
  try {
    await pool.query(`CREATE TABLE IF NOT EXISTS ${EFFECTS} (id bigserial PRIMARY KEY, run_id text NOT NULL, pid int NOT NULL)`);
    await write018Postgres(db.url, { write: async (storage, old) => {
      await write018Torn(old.toJournal(storage.runs), old, { ...o, effect: async () => { await pool.query(`INSERT INTO ${EFFECTS} (run_id, pid) VALUES ($1, $2)`, [o.runId, process.pid]); } });
    } });
  } finally { await pool.end(); }
  await upgradePostgres(db.url);
}
