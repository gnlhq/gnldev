// gnl run: getRunCore (pure).
import { describe, it, expect } from 'vitest';
import * as Durable from '@gnldev/durable';
import { InMemoryJournal, runDurable } from '@gnldev/durable';
import { getRunCore } from '../src/commands/run.js';
import { agentModel } from './helpers.js';
import { afterEach } from 'vitest';
import * as DurableSrc from '../../durable/src/index.js';
import { STORE_LEGS, writeRealRun } from './real-run.js';

describe('getRunCore', () => {
  it('returns summary/cost/state for a completed run', async () => {
    const journal = new InMemoryJournal();
    await runDurable({
      runId: 'r1',
      journal,
      model: agentModel('t', 'c1', { x: 1 }, 'done'),
      tools: { t: { execute: async () => ({ ok: true }) } },
      prompt: 'go',
    });
    const timeline = await getRunCore({ journal } as any, Durable, 'r1');
    expect(timeline.summary.status).toBe('completed');
    expect(timeline.summary.modelSteps).toBe(2);
    expect(timeline.summary.toolCalls).toBe(1);
    expect(timeline.cost.modelCalls).toBe(2);
    expect(timeline.state.messages.length).toBeGreaterThan(0);
    expect(timeline.entries.length).toBeGreaterThan(0);
  });

  it('throws a clear error for a runId with no trace', async () => {
    await expect(getRunCore({ journal: new InMemoryJournal() } as any, Durable, 'ghost')).rejects.toThrow(/run not found/);
  });

  it('opens a run that is recorded with no steps (its first model call was refused) — by its outcome', async () => {
    const journal = new InMemoryJournal();
    const refused: any = { specificationVersion: 'v2', provider: 'mock', modelId: 'm', supportedUrls: {}, doGenerate: async () => { throw Object.assign(new Error('Not Found'), { statusCode: 404 }); } };
    await runDurable({ runId: 'zero', journal, model: refused, prompt: 'go' }).catch(() => {});
    expect(await journal.readRun('zero')).toHaveLength(0);
    const timeline = await getRunCore({ journal } as any, Durable, 'zero');
    expect(timeline.summary.status).toBe('failed');
    expect(timeline.summary.modelSteps).toBe(0);
    expect(timeline.outcome).toMatchObject({ status: 'failed', error: 'Not Found', errorStatus: 404 });
  });
});


const closers: Array<() => Promise<void>> = [];
afterEach(async () => { for (const c of closers.splice(0)) await c(); });

// A REAL run (written by the engine on each store), opened by the command: summary, cost, state and entries as before
// the entry reader moved, minus the fields J6/J7/J10 name.
describe.each(STORE_LEGS)('getRunCore on a real run — $name', (leg) => {
  it('opens the run suspended on its question: summary, cost, the three calls\' entries and the state', async () => {
    const { storage, close } = await leg.make(); closers.push(close);
    const { journal } = await writeRealRun(storage, 'rr-1');
    const t = await getRunCore({ storage } as any, DurableSrc, 'rr-1');
    expect(t.summary).toMatchObject({ runId: 'rr-1', status: 'suspended', modelSteps: 1, toolCalls: 3 });
    expect(t.cost).toMatchObject({ runId: 'rr-1', inputTokens: 3, outputTokens: 2, totalTokens: 5, modelCalls: 1, toolCalls: 3 });
    expect(t.entries.map((e) => [e.kind, (e.value as any).status ?? null, (e.value as any).toolName ?? null]).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))).toEqual([
      ['model', null, null], ['tool', 'denied', 'wipe'], ['tool', 'succeeded', 'look'], ['tool', 'suspended', 'pay'],
    ]);
    const tool = (n: string) => t.entries.find((e) => (e.value as any).toolName === n)!.value as any;
    expect(tool('look')).toMatchObject({ status: 'succeeded', output: { done: 'look' }, attempts: 1 });
    expect(tool('wipe')).toMatchObject({ status: 'denied', output: { __denied: true, reason: 'never' } });
    expect(tool('pay')).toMatchObject({ status: 'suspended', output: { __gnl_suspend: { reason: 'a human decides', needs: 'approve' } } });
    expect(t.state.step).toBe(4);
    expect(t.state.pending.map((p) => p.toolName)).toEqual(['pay']);
    expect(t.outcome).toBeUndefined();
  });
});
