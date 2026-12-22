// gnl inspect: inspectRunCore (pure) — the CLI view of time-travel (reconstructState at step N).
import { describe, it, expect } from 'vitest';
import * as Durable from '@gnldev/durable';
import { InMemoryJournal, runDurable } from '@gnldev/durable';
import { inspectRunCore } from '../src/commands/inspect.js';
import { agentModel } from './helpers.js';
import { afterEach } from 'vitest';
import * as DurableSrc from '../../durable/src/index.js';
import { STORE_LEGS, writeRealRun, shape } from './real-run.js';

async function seedTwoStepRun(journal: InMemoryJournal): Promise<void> {
  await runDurable({
    runId: 'ts-1',
    journal,
    model: agentModel('t', 'c1', { x: 1 }, 'final answer'),
    tools: { t: { execute: async () => ({ ok: true }) } },
    prompt: 'go',
  });
}

describe('inspectRunCore', () => {
  it('step 0 shows just the seed (empty materialized state — nothing journaled yet)', async () => {
    const journal = new InMemoryJournal();
    await seedTwoStepRun(journal);
    const { state, max } = await inspectRunCore({ journal } as any, Durable, 'ts-1', 0);
    expect(state.step).toBe(0);
    expect(state.messages).toEqual([]);
    expect(max).toBeGreaterThan(0);
  });

  it('step == max shows the full materialized state (final text present)', async () => {
    const journal = new InMemoryJournal();
    await seedTwoStepRun(journal);
    const entries = await journal.readRun('ts-1');
    const atMax = await inspectRunCore({ journal } as any, Durable, 'ts-1', entries.length);
    expect(atMax.max).toBe(entries.length);
    const hasFinal = atMax.state.messages.some((m: any) => m.content?.some?.((p: any) => p.type === 'text' && p.text === 'final answer'));
    expect(hasFinal).toBe(true);
  });

  it('rejects an out-of-range step', async () => {
    const journal = new InMemoryJournal();
    await seedTwoStepRun(journal);
    await expect(inspectRunCore({ journal } as any, Durable, 'ts-1', 999)).rejects.toThrow(/out of range/);
    await expect(inspectRunCore({ journal } as any, Durable, 'ts-1', -1)).rejects.toThrow(/out of range/);
  });

  it('unknown runId -> not found', async () => {
    await expect(inspectRunCore({ journal: new InMemoryJournal() } as any, Durable, 'ghost', 0)).rejects.toThrow(/run not found/);
  });
});


// A REAL run (written by the engine on each store: a model step, a succeeded, a suspended and a denied call), read by the
// command: the same view the run had before the entry reader moved, minus the fields J6/J7/J10 name.
const closers: Array<() => Promise<void>> = [];
afterEach(async () => { for (const c of closers.splice(0)) await c(); });

describe.each(STORE_LEGS)('inspectRunCore on a real run — $name', (leg) => {
  it('shows the step, the three calls with their states, and the question still pending', async () => {
    const { storage, close } = await leg.make(); closers.push(close);
    const { journal } = await writeRealRun(storage, 'ri-1');
    const entries = await journal.readRun('ri-1');
    const id = (n: string) => String(entries.find((e: any) => e.value?.toolName === n).key).slice('ri-1:tool:'.length);

    const at0 = await inspectRunCore({ storage } as any, DurableSrc, 'ri-1', 0);
    expect(at0.state.messages).toEqual([]);
    expect(at0.max).toBe(4);

    const atMax = await inspectRunCore({ storage } as any, DurableSrc, 'ri-1', 4);
    expect(atMax.max).toBe(4);
    expect(atMax.state.step).toBe(4);
    const [assistant, ...results] = atMax.state.messages as any[];
    expect(assistant.role).toBe('assistant');
    expect(assistant.content.map((p: any) => [p.type, p.toolName, p.toolCallId])).toEqual([
      ['tool-call', 'look', id('look')], ['tool-call', 'pay', id('pay')], ['tool-call', 'wipe', id('wipe')],
    ]);
    const out = (n: string) => results.flatMap((m) => m.content).find((p: any) => p.toolCallId === id(n)).output;
    expect(results).toHaveLength(3);
    expect(out('look')).toEqual({ done: 'look' });
    expect(out('wipe')).toEqual({ __denied: true, reason: 'never' });
    expect(out('pay')).toEqual({ __gnl_suspend: { toolCallId: id('pay'), toolName: 'pay', args: { amount: 5 }, reason: 'a human decides', kind: 'guard', needs: 'approve' } });
    expect(atMax.state.pending).toEqual([{ toolCallId: id('pay'), toolName: 'pay' }]);

    expect(shape(entries, 'ri-1').map((e: any) => [e.kind, e.value.status ?? null, e.value.toolName ?? null]).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))).toEqual([
      ['model', null, null], ['tool', 'denied', 'wipe'], ['tool', 'succeeded', 'look'], ['tool', 'suspended', 'pay'],
    ]);
    await expect(inspectRunCore({ storage } as any, DurableSrc, 'ri-1', 5)).rejects.toThrow(/out of range/);
  });
});
