// ONE PART'S WORKLOAD, through the public API as an app would (two-part test, slice 1).
//
// A part is a complete installation: one database, its own workers, scheduler, budget and "done once" records. This
// module is handed ONE part's storage and nothing else — it cannot name the other part — and drives, for one
// organization id (the same id in both parts, which is what makes this test different from "two customers"):
//   runs: start → complete; start → suspend (a question) → answer → complete; start → suspend → cancel; list/read;
//   one durable tool call with a work identity shared by both parts (run twice at once: its effect runs ONCE here);
//   queue jobs taken by this part's own worker; one scheduler slot fired by this part's own poller;
//   a thread with messages and working memory; the budget check (this part's spend only);
//   in P1 only: erasing a person (the same person id exists in P2 under Run A).
// Every payload it writes carries `CANARY-<part>`. Run A uses the same ids in both parts on purpose; Run B prefixes
// every id with the part (`xp1-` / `xp2-`), so an id of the other part found in a database is a crossing.
//
// Imports are the published entry points only (one module copy of durable: `@gnldev/*`), so a child process and the
// test process run the same code.
import { z } from 'zod';
import {
  createGnl, scopeConfigToOrg, user, staff, eraseSubject, checkBudget, writeBudget, listRunsArray, withOrg, toJournal, type Storage,
} from '@gnldev/durable';
import { enqueue, createWorker, jobEraser } from '@gnldev/queue';
import { scheduleWorkflow, pollScheduler, triggerEraser, listTriggers } from '@gnldev/scheduler';
import { memoryPreset } from '@gnldev/memory';
import { createMockModel, toolCallResult, finalTextResult } from '../../../durable/test/mock.js';

export type Part = 'P1' | 'P2';
export type Mode = 'A' | 'B';

/** The organization id both parts serve. */
export const ORG = 'org-same';
export const canaryOf = (p: Part) => `CANARY-${p}`;
/** Run B's id prefix of a part; Run A has none (identical ids in both parts on purpose). */
export const idPrefix = (p: Part, mode: Mode) => (mode === 'A' ? '' : `x${p.toLowerCase()}-`);

/** The ids a part writes under. */
export function idsOf(p: Part, mode: Mode) {
  const x = idPrefix(p, mode);
  return {
    alice: `${x}alice`, bob: `${x}bob`,
    runChat: `${x}run-chat`, runAsk: `${x}run-ask`, runCancel: `${x}run-cancel`, runExtra: `${x}run-extra`,
    thread: `${x}thread-1`, threadExtra: `${x}thread-2`,
    jobAlice: `${x}job-alice`, jobBob: `${x}job-bob`, trigger: `${x}trig-1`,
    // The durable tool call's identity: a work key, scoped to the organization. Its run id is DERIVED from (org, key),
    // so under Run A it is the same run id in both parts; under Run B it differs.
    workKey: `${x}charge-42`,
  };
}

export interface PartResult {
  part: Part;
  mode: Mode;
  /** Side effects the tools ran in this part. */
  effects: { refund: number; charge: number };
  /** The part of every job this part's worker took (from the job's payload). */
  jobsTaken: string[];
  /** The canaries of every scheduler fire this part's poller made. */
  fired: string[];
  /** The organization's spend this part's budget check counted, and what this part's own runs spent. */
  budget: { counted: number; ownSpend: number; exceeded: boolean };
  /** Run ids this part's org listing shows (after the workload). */
  listed: string[];
  /** Statuses read back for the runs this part made. */
  statuses: Record<string, string>;
  /** P1 only: what the erasure reported (filled by the caller after the erase phase). */
  erased?: { journalRows: number; workRecords: number; memoryThreads: number };
  /** The org's triggers after the workload. */
  triggers: string[];
}

// ── models: the suite's v4 mock (it streams as well as generates; usage 10 in + 5 out per step) ─────────────────
const TOKENS_PER_STEP = 15;
const toolResults = (prompt: any[]) => (prompt ?? []).filter((m) => m?.role === 'tool').length;
const model = (step: (prompt: any[]) => any) => createMockModel(async ({ prompt }: any) => step(prompt));
const text = (t: string) => finalTextResult(t);
const call = (name: string, id: string, input: object) => toolCallResult(name, id, input);

/**
 * Runs one part's whole workload on `storage` (the part's own, the only one it is given) and reports what it did.
 * `gate`: awaited between phases so two parts in one process interleave (both parts' workloads run at the same time).
 */
export async function runPart(storage: Storage, part: Part, mode: Mode, gate: () => Promise<void> = async () => {}): Promise<{ result: PartResult; erase: () => Promise<NonNullable<PartResult['erased']>> }> {
  const canary = canaryOf(part);
  const ids = idsOf(part, mode);
  const effects = { refund: 0, charge: 0 };
  let modelSteps = 0;
  const counted = (step: (prompt: any[]) => any) => model((p) => { modelSteps++; return step(p); });

  const tools = {
    refund: { description: 'refund an order', inputSchema: z.object({ canary: z.string() }).passthrough(), sideEffect: true,
      execute: async (i: any) => { effects.refund++; return { refunded: true, canary: i.canary }; } },
    charge: { description: 'charge a card', inputSchema: z.object({ canary: z.string() }).passthrough(), sideEffect: true,
      execute: async (i: any) => { effects.charge++; await new Promise((r) => setTimeout(r, 20)); return { charged: true, canary: i.canary }; } },
  };
  const memory = memoryPreset(storage as any, 'chat', { workingMemory: { scope: 'resource' } } as never);
  // The app's registry for the organization (what a door builds for a request of that organization).
  const gnl: any = createGnl(scopeConfigToOrg({
    storage,
    memory,
    agents: {
      chat: { model: counted((p) => (toolResults(p) === 0
        ? call('updateWorkingMemory', 'wm-1', { memory: { note: `${canary} working memory` } })
        : text(`${canary} reply`))), maxSteps: 3 },
      pay: { model: counted((p) => (toolResults(p) === 0 ? call('refund', 'call_0', { canary }) : text(`${canary} refunded`))),
        tools: { refund: tools.refund }, guard: async (c: any) => (c.toolName === 'refund' ? { action: 'require-approval', reason: `${canary} a human decides` } : { action: 'allow' }) },
      once: { model: counted((p) => (toolResults(p) === 0 ? call('charge', 'call_0', { canary }) : text(`${canary} charged`))),
        tools: { charge: tools.charge }, workScope: 'org' },
    },
  } as never, ORG).config as never);
  const alice = user(ids.alice, ORG);
  const bob = user(ids.bob, ORG);
  const statuses: Record<string, string> = {};
  const status = (r: any) => String(r?.status ?? r?.state ?? (r?.interrupts?.length ? 'suspended' : 'completed'));

  // runs: complete (with a thread, its messages and working memory)
  statuses[ids.runChat] = status(await gnl.run('chat', { runId: ids.runChat, prompt: `${canary} hello`, threadId: ids.thread, caller: alice }));
  await gate();
  // runs: suspend → answer → complete
  const asked: any = await gnl.run('pay', { runId: ids.runAsk, prompt: `${canary} refund please`, caller: bob });
  statuses[`${ids.runAsk}#asked`] = status(asked);
  const q = asked?.interrupts?.[0]?.toolCallId;
  if (!q) throw new Error(`${part}: the pay run asked no question: ${JSON.stringify(asked)}`);
  await gate();
  statuses[ids.runAsk] = status(await gnl.run('pay', { runId: ids.runAsk, prompt: `${canary} refund please`, caller: staff(ORG), approvals: { [q]: true } }));
  // runs: suspend → cancel
  statuses[`${ids.runCancel}#asked`] = status(await gnl.run('pay', { runId: ids.runCancel, prompt: `${canary} refund later`, caller: alice }));
  await gate();
  statuses[`${ids.runCancel}#cancel`] = await gnl.cancel(ids.runCancel, { reason: `${canary} changed my mind` });
  // P2 does one run more than P1, so a budget or a listing that counted the other part would be off.
  if (part === 'P2') statuses[ids.runExtra] = status(await gnl.run('chat', { runId: ids.runExtra, prompt: `${canary} again`, threadId: ids.threadExtra, caller: bob }));
  await gate();

  // the durable tool call with one identity, asked twice at once in this part: its effect runs once here
  await Promise.allSettled([
    gnl.run('once', { workKey: ids.workKey, prompt: `${canary} charge`, caller: bob }),
    gnl.run('once', { workKey: ids.workKey, prompt: `${canary} charge`, caller: bob }),
  ]);
  await gnl.run('once', { workKey: ids.workKey, prompt: `${canary} charge`, caller: bob }); // a retry after both settled
  await gate();

  // queue: two jobs, this part's own worker
  const jobsTaken: string[] = [];
  await enqueue((storage as any).work, 'export', { canary, part }, { id: ids.jobAlice, caller: alice });
  await enqueue((storage as any).work, 'export', { canary, part }, { id: ids.jobBob, caller: bob });
  await gate();
  const worker = createWorker(storage as any, { export: async (p: any) => { jobsTaken.push(String(p.part)); } }, { maxAttempts: 2, retryDelayMs: 0 } as never);
  await worker.drain();
  await (worker as any).stop?.();
  await gate();

  // scheduler: one slot, this part's own poller
  const journal: any = toJournal((storage as any).runs);
  const fired: string[] = [];
  const now = Date.now();
  await scheduleWorkflow(journal, { id: ids.trigger, name: 'nightly', at: now, input: { canary }, caller: alice } as never, now);
  await gate();
  // An organization's trigger fires through the runner for its organization (this part's own).
  const runner = { runWorkflow: async (_n: string, input: any) => { fired.push(String(input?.canary)); return { runId: `${ids.trigger}-fire` }; } };
  const polled: any = await pollScheduler(journal, runner as never, Date.now(), { runnerForOrg: () => runner } as never);
  if (polled.fired !== 1) throw new Error(`${part}: the poll fired ${JSON.stringify(polled)}`);
  const triggers = (await listTriggers(withOrg(journal, ORG) as never).catch(() => listTriggers(journal))).map((t: any) => String(t.id));
  await gate();

  // budget: this part's spend only
  const ownSpend = modelSteps * TOKENS_PER_STEP;
  await writeBudget(journal, ORG, { tokenLimit: 100 });
  const check: any = await checkBudget(journal, ORG);
  await gate();

  // list / read
  const listed = (await listRunsArray(withOrg(journal, ORG) as never)).map((r: any) => String(r.runId));

  // erasure (P1 only), as a separate phase: the caller runs it once both parts' workloads are done, so it can read P2's
  // database before and after it.
  const erase = async (): Promise<NonNullable<PartResult['erased']>> => {
    const r: any = await eraseSubject(storage, ids.alice, { orgId: ORG, erasers: [jobEraser(storage as any), triggerEraser(journal)] } as never);
    return { journalRows: r.journalRows, workRecords: r.workRecords, memoryThreads: r.memoryThreads };
  };
  return {
    result: {
      part, mode, effects, jobsTaken, fired, listed, statuses, triggers,
      budget: { counted: Number(check?.usage?.tokens ?? NaN), ownSpend, exceeded: Boolean(check?.exceeded) },
    },
    erase,
  };
}
