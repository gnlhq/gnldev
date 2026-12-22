// gnl fork: forkRunCore (pure) — copies a run's prefix into a new, live-continuable runId.
import { describe, it, expect } from 'vitest';
import * as Durable from '@gnldev/durable';
import { InMemoryJournal, runDurable } from '@gnldev/durable';
import { forkRunCore } from '../src/commands/fork.js';
import { agentModel } from './helpers.js';
import { afterEach } from 'vitest';
import * as DurableSrc from '../../durable/src/index.js';
import { STORE_LEGS, writeRealRun, shape } from './real-run.js';

async function seedTwoStepRun(journal: InMemoryJournal, runId: string): Promise<void> {
  await runDurable({
    runId,
    journal,
    model: agentModel('t', 'c1', { x: 1 }, 'final answer'),
    tools: { t: { execute: async () => ({ ok: true }) } },
    prompt: 'go',
  });
}

describe('forkRunCore', () => {
  it('produces a new runId with the same content, and does not mutate the source', async () => {
    const journal = new InMemoryJournal();
    await seedTwoStepRun(journal, 'src-1');
    const before = await journal.readRun('src-1');

    const result = await forkRunCore({ journal } as any, Durable, 'src-1', { to: 'src-1-fork' });
    expect(result.newRunId).toBe('src-1-fork');
    expect(result.copiedModel).toBeGreaterThan(0);

    const after = await journal.readRun('src-1');
    expect(after).toEqual(before); // source untouched

    const forked = await journal.readRun('src-1-fork');
    expect(forked.length).toBeGreaterThan(0);
  });

  it('auto-generates a runId if --to is not given', async () => {
    const journal = new InMemoryJournal();
    await seedTwoStepRun(journal, 'src-2');
    const result = await forkRunCore({ journal } as any, Durable, 'src-2');
    expect(result.newRunId).not.toBe('src-2');
    expect(result.newRunId).toContain('src-2');
  });

  it('rejects an out-of-range --step', async () => {
    const journal = new InMemoryJournal();
    await seedTwoStepRun(journal, 'src-3');
    await expect(forkRunCore({ journal } as any, Durable, 'src-3', { step: 999 })).rejects.toThrow(/out of range/);
  });

  it('unknown runId -> not found', async () => {
    await expect(forkRunCore({ journal: new InMemoryJournal() } as any, Durable, 'ghost')).rejects.toThrow(/run not found/);
  });
});


const closers: Array<() => Promise<void>> = [];
afterEach(async () => { for (const c of closers.splice(0)) await c(); });

// A REAL run (written by the engine on each store), forked by the command: the copy holds what the source holds — the
// model step and the three calls in their states — and the source is untouched.
describe.each(STORE_LEGS)('forkRunCore on a real run — $name', (leg) => {
  it('copies the model step and the succeeded, suspended and denied calls under the new id; the source stays as it was', async () => {
    const { storage, close } = await leg.make(); closers.push(close);
    const { journal } = await writeRealRun(storage, 'rf-src');
    const before = shape(await journal.readRun('rf-src'), 'rf-src');

    const r = await forkRunCore({ storage } as any, DurableSrc, 'rf-src', { to: 'rf-copy' });
    expect(r).toEqual({ newRunId: 'rf-copy', copiedModel: 1, copiedTool: 3 });

    const copy = await journal.readRun('rf-copy');
    expect(copy.every((e: any) => e.runId === 'rf-copy' && e.key.startsWith('rf-copy:'))).toBe(true);
    // Today's fork keeps each call's idempotency key as the SOURCE wrote it (the call's identity is not re-minted): so a
    // copied succeeded call is answered from its record, not run again. Everything else is the source's, entry for entry.
    const keepsSourceKey = JSON.parse(JSON.stringify(before), (_k, v) => (typeof v === 'string' && v.startsWith('RUN:call-') && !v.includes(':tool:') ? v.replace('RUN:', 'rf-src:') : v));
    expect(shape(copy, 'rf-copy'), 'the copy is the source, entry for entry').toEqual(keepsSourceKey);
    expect(copy.filter((e: any) => e.kind === 'tool').map((e: any) => [e.value.toolName, e.value.status]).sort()).toEqual([['look', 'succeeded'], ['pay', 'suspended'], ['wipe', 'denied']]);
    expect(shape(await journal.readRun('rf-src'), 'rf-src'), 'the source is untouched').toEqual(before);
  });

  it('--step 0 keeps no model step and no call; a step beyond the run is refused', async () => {
    const { storage, close } = await leg.make(); closers.push(close);
    const { journal } = await writeRealRun(storage, 'rf-src0');
    const r = await forkRunCore({ storage } as any, DurableSrc, 'rf-src0', { step: 0, to: 'rf-zero' });
    expect(r).toMatchObject({ newRunId: 'rf-zero', copiedModel: 0, copiedTool: 0 });
    expect(await journal.readRun('rf-zero')).toEqual([]);
    await expect(forkRunCore({ storage } as any, DurableSrc, 'rf-src0', { step: 2 })).rejects.toThrow(/out of range/);
  });
});
