// pendingWork — what a store still has in hand — reaches every organization, and a decision about a
// call in doubt is written only over the record it was made on.
import { describe, it, expect } from 'vitest';
import { InMemoryStorage, toJournal, withOrg, pendingWork, declareInDoubtDone, recoverInDoubt, registerOrganizationOnStore } from '../src/index.js';
import { seedModelStep, seedRun, seedRunningCall } from './store-seed.js';
import type { Journal } from '../src/journal.js';

async function seed(j: Journal, runId: string, orgId?: string): Promise<void> {
  // The run, its step that asked for the call, and the call running (a crash left it in doubt) — all through the store.
  const epoch = await seedModelStep(j, runId, { content: [{ type: 'tool-call', toolCallId: 'call-1', toolName: 'charge', input: JSON.stringify({ id: 'A' }) }] }, { end: 'open' });
  await seedRunningCall(j, runId, epoch, 'call-1', { toolName: 'charge', idempotencyKey: `k-${runId}`, claimTtlMs: 1_000, ageMs: 60_000, ...(orgId ? { orgId } : {}) });
}

describe('pendingWork', () => {
  it("lists an organization's call in doubt with its scope, key and arguments", async () => {
    const root = toJournal(new InMemoryStorage().runs);
    await registerOrganizationOnStore(root, 'acme');
    await seed(withOrg(root, 'acme'), 'r1', 'acme');
    const p = await pendingWork(root);
    expect(p.blocking).toBe(true);
    expect(p.inDoubt).toHaveLength(1);
    expect(p.inDoubt[0]).toMatchObject({ scope: 'acme', runId: 'r1', toolCallId: 'call-1', toolName: 'charge', idempotencyKey: 'k-r1', input: { id: 'A' }, status: 'running' });
  });

  it('a declaration is recorded with who made it; a record that moved since the listing is not overwritten', async () => {
    const j = toJournal(new InMemoryStorage().runs);
    await seed(j, 'r2');
    const [call] = (await pendingWork(j)).inDoubt;
    // Another process took the call over meanwhile.
    await seedRunningCall(j, 'r2', await seedRun(j, 'r2'), 'call-1', { toolName: 'charge', idempotencyKey: 'k-r2', claimTtlMs: 1_000, ageMs: 60_000, takeOver: true });
    expect(await declareInDoubtDone(j, call!, { by: 'ops' })).toBe(false);
    expect(await recoverInDoubt(j, call!, { recover: async () => ({ done: true, output: 1 }) })).toBe('moved');
    const [again] = (await pendingWork(j)).inDoubt;
    expect(await declareInDoubtDone(j, again!, { by: 'ops', note: 'seen in the gateway' })).toBe(true);
    const rec = (await j.readRun('r2')).find((e) => e.key === 'r2:tool:call-1')!.value as any;
    expect(rec).toMatchObject({ status: 'succeeded', idempotencyKey: 'k-r2', declaredBy: { by: 'ops', note: 'seen in the gateway' } });
    expect((await pendingWork(j)).inDoubt).toEqual([]);
  });
});
