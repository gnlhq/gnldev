// A job whose first attempt fails before it starts its run waits for its retry; it is canceled there. Its run is `canceled`
// from then on, and no door may start its tool: not the handler's own late code, not runDurable, streamDurable or gnl.run
// given the job's run id. A canceled run never continues.
import { describe, it, expect } from 'vitest';
import { createGnl, runDurable, streamDurable, toJournal, user, type Storage } from '@gnldev/durable';
import { createMockModel, finalTextResult, toolCallResult } from '../../durable/test/mock.js';
import { STORES } from '../../durable/test/cancel-test-stores-dist.js';
import { scopeOf } from '../../durable/dist/store-scope.js';
import { enqueue, cancelJob, createWorker, type JobCtx } from '../src/index.js';

const ann = user('ann');

async function rig(make: () => Promise<Storage>) {
  const storage = await make();
  const journal = toJournal(storage.runs as never) as never;
  const scope = await scopeOf(journal as object, 'job-cancel-door-test');
  let ctx: JobCtx | undefined;
  const worker = createWorker(storage, { t: async (_p: unknown, c: JobCtx) => { ctx = c; throw new Error('transient'); } }, { maxAttempts: 3, retryDelayMs: 0, onError: () => undefined } as never);
  const id = await enqueue(storage.work!, 't', {}, { id: 'j', caller: ann });
  expect(await worker.runOnce()).toBe(true);
  expect(ctx).toBeDefined();
  expect(await cancelJob(storage.work!, id)).toBe(true);
  const ran: string[] = [];
  const pay: any = { description: 'Charges.', sideEffect: true, execute: async () => { ran.push('paid'); return 'paid'; } };
  const tools = { pay } as never;
  const model = () => createMockModel(async (o: { prompt: Array<{ role: string }> }) => (o.prompt.some((m) => m.role === 'tool') ? finalTextResult('done') : toolCallResult('pay', 'c1', {})));
  const outcome = async () => (await (scope.store as any).reads.readRunOutcome({ ...scope.at, runId: ctx!.runId }))?.status;
  return { storage, journal, ctx: ctx!, ran, tools, model, outcome };
}

describe.each(STORES)('a job canceled between its attempts never runs its tool — %s', (_name, make) => {
  const doors: Array<[string, (r: Awaited<ReturnType<typeof rig>>) => Promise<unknown>]> = [
    ['the handler\'s own late ctx.run', (r) => r.ctx.run({ prompt: 'x', model: r.model(), tools: r.tools } as never)],
    ['runDurable', (r) => runDurable({ runId: r.ctx.runId, journal: r.journal, prompt: 'x', caller: r.ctx.caller, model: r.model(), tools: r.tools } as never)],
    ['streamDurable', async (r) => (await streamDurable({ runId: r.ctx.runId, journal: r.journal, prompt: 'x', caller: r.ctx.caller, model: r.model(), tools: r.tools, onError() {} } as never)).text],
    ['gnl.run', (r) => (createGnl({ storage: r.storage, agents: { a: { model: r.model(), tools: r.tools } } } as never) as any).run('a', { runId: r.ctx.runId, prompt: 'x', caller: r.ctx.caller })],
  ];
  it.each(doors)('%s: refused or ended canceled, the tool never runs, the record stays canceled', async (_door, enter) => {
    const r = await rig(make);
    expect(await r.outcome()).toBe('canceled');
    await Promise.resolve(enter(r)).then(() => undefined, () => undefined);
    expect(r.ran).toEqual([]);
    expect(await r.outcome()).toBe('canceled');
  });
});
