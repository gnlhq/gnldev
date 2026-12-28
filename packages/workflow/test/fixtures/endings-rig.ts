// What the tests of how a run ENDS share (karar-b): a store of the cell, a workflow that asks a person through a delegated agent run
// (so the run waits through its child), a workflow with a side-effect step in doubt, and the reads the tests compare: every run as the
// store lists it, the stored counts, and a recount of both. The store of a cell is closed when the cell ends (cell-stores.ts).
import { createRequire } from 'node:module';
import { workflow, step, type JournalLike } from '../../src/index.js';
import type { Storage } from '../../../durable/src/index.js';
import { createAgentTool, gnlTool, toolContextFor, toJournal, failRunOnStore, currentAttemptEpoch } from '../../../durable/src/index.js';
import { createMockModel, finalTextResult, toolCallResult } from '../../../durable/test/mock.js';
import { scopeOf } from '../../../durable/src/store-scope.js';

// zod is a dependency of the durable package, not of this one: resolved from there.
const { z } = createRequire(new URL('../../../durable/package.json', import.meta.url))('zod') as typeof import('zod');
export const pay = gnlTool({ description: 'pay', inputSchema: z.object({}).passthrough(), execute: async () => 1 } as never, { sideEffect: true, confirm: true });
/** A delegated agent run that asks a person (the tool `pay` needs a confirmation), then ends with text once answered. */
export const asker = (journal: object) => createAgentTool({ journal: journal as never, tools: { pay }, model: createMockModel(async ({ prompt }: any) => (prompt.some((m: any) => m.role === 'tool') ? finalTextResult('done') : toolCallResult('pay', 'k', {}))) } as never);
/** The child run id a workflow step named `ask` makes. */
export const childOf = (runId: string, name = 'ask') => `agent:${runId}:${name}`;
const askStep = (journal: object, name = 'ask') => step(name, async (_i: unknown, c: any) => (await (asker(journal) as any).execute({ task: 't' }, { toolCallId: name, parentRunId: c.runId, gnl: toolContextFor(c.identity), messages: [] })).status);

/** A workflow that asks a person through a child, then ends as `how()` says when it is run: 'failed' throws, anything else returns. */
export const askingFlow = (journal: object, how: () => 'failed' | 'completed' | 'hold', hold?: () => Promise<void>) =>
  workflow<any>().then(askStep(journal)).then(step('end', async () => { const h = how(); if (h === 'hold') await hold!(); if (h === 'failed') throw new Error('boom'); return 1; }));
/** A workflow whose only step is a side-effect step that throws: its effect is in doubt. */
export const doubtfulFlow = () => workflow<any>().then(step('pay', async () => { throw new Error('gateway 504'); }, { sideEffect: true }));
/** The same step beside a leg that fails plainly: the run ends `failed` and the question stays open. */
export const doubtfulAndFailingFlow = () => workflow<any>().parallel([step('pay', async () => { throw new Error('gateway 504'); }, { sideEffect: true }), step('boom', async () => { throw new Error('plain'); })], 'p');

export const settled = (p: Promise<unknown>) => Promise.resolve(p).then((v) => ({ answered: v }), (e: unknown) => ({ threw: e as Error }));

export async function worldOf(make: () => Promise<Storage>) {
  const storage = await make();
  const journal = toJournal(storage.runs as never) as unknown as JournalLike;
  const scope = await scopeOf(journal as object, 'endings-rig');
  const runs = async () => ((await storage.runs.listRuns({ limit: 500 } as never)).items as Array<{ runId: string; status: string; parentRunId?: string; waitingChildren?: number }>);
  const statusOf = async (id: string) => (await runs()).find((r) => r.runId === id)?.status;
  const waitingOf = async (id: string) => (await runs()).find((r) => r.runId === id)?.waitingChildren ?? 0;
  /** The stored counts (`countRunsByStatus`) and the recount of the list; and each run's `waitingChildren` against the children it lists as waiting. */
  const wrongs = async (): Promise<string[]> => {
    const all = await runs(); const bad: string[] = [];
    const recount: Record<string, number> = {}; for (const r of all) recount[r.status] = (recount[r.status] ?? 0) + 1;
    const kept = Object.fromEntries(Object.entries(await (storage.runs as unknown as { countRunsByStatus(): Promise<Record<string, number>> }).countRunsByStatus()).filter(([, n]) => n !== 0));
    const sort = (o: Record<string, number>) => JSON.stringify(Object.entries(o).sort());
    if (sort(kept) !== sort(recount)) bad.push(`counts ${sort(kept)} recount ${sort(recount)}`);
    for (const p of all) {
      const n = all.filter((c) => c.parentRunId === p.runId && c.runId !== p.runId && c.status === 'suspended').length;
      if ((p.waitingChildren ?? 0) !== n) bad.push(`${p.runId}: waitingChildren ${p.waitingChildren ?? 0}, children that wait ${n}`);
    }
    return bad;
  };
  const fail = async (id: string) => failRunOnStore(journal as never, id, await currentAttemptEpoch(journal as never, id), new Error('boom'));
  return { storage, journal, scope, runs, statusOf, waitingOf, wrongs, fail };
}
export type World = Awaited<ReturnType<typeof worldOf>>;
