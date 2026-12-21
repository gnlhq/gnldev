// K2-15 (decision K-2, round 3; mutations M17 and M18 of k2-dogrulama-1.md): two protections a call gives a run are
// recorded with its birth and must be READ BACK by a later entry that does not pass them — here an embedded
// `resumeRun` that names neither:
//   - `exclusiveModelStep`: two entries that continue the same run at once do not both call the model for one step
//     (the loser is refused with RunBusyError); without it, both call it.
//   - `replayDisclosure: 'explain'`: when a call is answered by another run's record (the idempotency window of the
//     thread), the model is told so in the next step (a `[gnl]` note); without it, it is not.
// Each has a control born WITHOUT the protection, so the test shows it can tell the two apart.
//
// On e174197b these are green: they pin what the record gives back. They exist because nothing failed when the
// read-back of either field was deleted (M17, M18 — "caught: no").
// Real stores: a SQLite file and a Postgres database (GNL_PG_URL).
import { describe, it, expect, afterAll } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { tool, stepCountIs } from 'ai';
import { z } from 'zod';
import { runDurable, resumeRun, toJournal, STAFF } from '../src/index.js';
import { mintCallId } from '../src/call-identity.js';
import { SqliteStorage } from '../src/sqlite-storage.js';
import { PostgresStorage } from '../src/postgres-storage.js';
import { createDatabaseSync, dropDatabaseSync } from '../../../test/support/pg-admin.js';
import { createMockModel, countToolResults, toolCallResult, finalTextResult } from './mock.js';

const PG = process.env.GNL_PG_URL;
const dbs: string[] = [];
afterAll(() => { dbs.forEach(dropDatabaseSync); });
const STORES: Array<[string, boolean, () => any]> = [
  ['sqlite', true, () => new SqliteStorage(join(mkdtempSync(join(tmpdir(), 'k2-readback-')), 'runs.db'))],
  ['postgres', !!PG, () => { const n = `k2rb_${process.pid}_${Date.now().toString(36)}_${dbs.length}`; dbs.push(n); return new PostgresStorage({ connectionString: createDatabaseSync(n) }); }],
];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Step 0 asks a person (the `gate` tool needs an approval): the run is born, parked, and continued by a resume. */
const guard = (c: any) => (c.toolName === 'gate' ? { action: 'require-approval' as const } : { action: 'allow' as const });
const gateTool = () => tool({ description: 'gate', inputSchema: z.object({}), execute: async () => ({ ok: true }) });

describe.each(STORES)('a resume that names no protections keeps the ones the run was born with (%s)', (_kind, on, mk) => {
  const gate = it.skipIf(!on);

  /** Born with or without exclusiveModelStep, parked at the gate; then two resumes at once. Model calls made by the resumes. */
  async function concurrentResumes(storage: any, runId: string, born: Record<string, unknown>): Promise<{ modelCalls: number; busy: number; outcomes: string[] }> {
    const journal = toJournal(storage.runs);
    let resumed = false; let modelCalls = 0;
    // Slow, so the second resume reaches the step while the first one's claim on it is fresh.
    const model = () => createMockModel(async ({ prompt }: any) => {
      if (resumed) { modelCalls++; await sleep(150); }
      return countToolResults(prompt) === 0 ? toolCallResult('gate', 'call-g', {}) : toolCallResult('charge', 'call-c', { n: 1 });
    });
    const tools = () => ({ gate: gateTool(), charge: tool({ description: 'charge', inputSchema: z.object({ n: z.number() }), execute: async () => ({ ok: true }) }) });
    const r: any = await runDurable({ runId, journal, model: model(), tools: tools(), guard, prompt: 'x', stopWhen: stepCountIs(2), caller: STAFF, ...born } as any);
    expect(r.interrupts?.length, 'the run waits at the gate').toBe(1);
    resumed = true;
    // The gate is DENIED: nothing executes for it, so the two resumes meet first at the model step that follows.
    const approvals = { [mintCallId('call-g', runId, 0, 0)]: false };
    const settled = await Promise.allSettled([0, 1].map(() => resumeRun(runId, { journal, model: model(), tools: tools(), guard, approvals, stopWhen: stepCountIs(2), caller: STAFF } as any)));
    const outcomes = settled.map((s) => (s.status === 'fulfilled' ? 'ok' : `${(s.reason as Error)?.name}`));
    return { modelCalls, busy: outcomes.filter((o) => o === 'RunBusyError').length, outcomes };
  }

  gate('control: born WITHOUT exclusiveModelStep, two resumes at once both call the model for the same step', { timeout: 60_000 }, async () => {
    const storage = mk();
    try {
      const o = await concurrentResumes(storage, 'ex-off', {});
      expect(o.modelCalls, `model calls by the two resumes (${o.outcomes.join(', ')})`).toBeGreaterThanOrEqual(2);
    } finally { await storage.close?.(); }
  });

  gate('born WITH exclusiveModelStep, two resumes at once that name none: the model is called once for the step, the other resume is refused busy', { timeout: 60_000 }, async () => {
    const storage = mk();
    try {
      const o = await concurrentResumes(storage, 'ex-on', { exclusiveModelStep: {} });
      expect(o.modelCalls, `model calls by the two resumes (${o.outcomes.join(', ')})`).toBe(1);
      expect(o.busy, `resumes refused as busy (${o.outcomes.join(', ')})`).toBe(1);
    } finally { await storage.close?.(); }
  });

  /** A first run places an order; a second run on the same thread, born with or without the disclosure, parks at the gate and is resumed. */
  async function replayedOrder(storage: any, runId: string, born: Record<string, unknown>): Promise<{ orders: number; lastPrompt: string }> {
    const journal = toJournal(storage.runs);
    const state = { n: 0 };
    const tools = () => ({
      gate: gateTool(),
      order: { description: 'order', sideEffect: true, idempotency: 'args' as const, idempotencyWindow: 'thread' as const, recover: async () => ({ done: false as const }), inputSchema: z.object({ sku: z.string() }), execute: async () => { state.n += 1; return { ok: true }; } },
    });
    const prompts: string[] = [];
    // First run: orders straight away. Second run: gate, then the SAME order (answered from the first run's record), then text.
    const first = createMockModel(async ({ prompt }: any) => (countToolResults(prompt) === 0 ? toolCallResult('order', 'o1', { sku: 'abc' }) : finalTextResult('done')));
    await runDurable({ runId: `${runId}-first`, journal, model: first, tools: tools() as any, prompt: 'order abc', threadId: `th-${runId}`, stopWhen: stepCountIs(4), caller: STAFF } as any);
    const second = () => createMockModel(async ({ prompt }: any) => {
      prompts.push(JSON.stringify(prompt));
      const done = countToolResults(prompt);
      return done === 0 ? toolCallResult('gate', 'g1', {}) : done === 1 ? toolCallResult('order', 'o2', { sku: 'abc' }) : finalTextResult('done');
    });
    const r: any = await runDurable({ runId, journal, model: second(), tools: tools() as any, guard, prompt: 'order abc again', threadId: `th-${runId}`, stopWhen: stepCountIs(4), caller: STAFF, ...born } as any);
    expect(r.interrupts?.length, 'the second run waits at the gate').toBe(1);
    await resumeRun(runId, { journal, model: second(), tools: tools() as any, guard, approvals: { [mintCallId('g1', runId, 0, 0)]: true }, stopWhen: stepCountIs(4), caller: STAFF } as any);
    return { orders: state.n, lastPrompt: prompts[prompts.length - 1] ?? '' };
  }

  gate("control: born WITHOUT replayDisclosure, the step after the replayed order carries no [gnl] note", { timeout: 60_000 }, async () => {
    const storage = mk();
    try {
      const o = await replayedOrder(storage, 'rd-off', {});
      expect(o.orders, 'the order ran once (the second was answered from the record)').toBe(1);
      expect(o.lastPrompt).not.toContain('[gnl] The result(s) of');
    } finally { await storage.close?.(); }
  });

  gate("born WITH replayDisclosure: 'explain', resumed by a resume that names none: the step after the replayed order carries the [gnl] note", { timeout: 60_000 }, async () => {
    const storage = mk();
    try {
      const o = await replayedOrder(storage, 'rd-on', { replayDisclosure: 'explain' });
      expect(o.orders, 'the order ran once (the second was answered from the record)').toBe(1);
      expect(o.lastPrompt, 'the model is told the result is the record of earlier work').toContain('[gnl] The result(s) of');
    } finally { await storage.close?.(); }
  });
});
