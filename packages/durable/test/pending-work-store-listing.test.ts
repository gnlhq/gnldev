// pendingWork is the store's own listing per scope (`reads.pendingWork`), plus what other processes hold:
//   - an organization nobody registered is listed under its own scope with run ids relative to it;
//   - a claim the engine concluded dead is in doubt, never running, even while its age says it is live;
//   - a unit another process holds (its `host` row) is listed as running, with its holder.
import { describe, it, expect } from 'vitest';
import { InMemoryStorage, toJournal, withOrg, pendingWork } from '../src/index.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteStorage } from '../src/sqlite-storage.js';
import { scopeOf } from '../src/store-scope.js';
import { seedModelStep, seedRunningCall } from './store-seed.js';
import type { Journal } from '../src/journal.js';

const toolStep = { content: [{ type: 'tool-call', toolCallId: 'call-1', toolName: 'charge', input: JSON.stringify({ id: 'A' }) }] };

describe('pendingWork lists the store\'s scopes', () => {
  it('an organization nobody registered is listed under its own scope, its run id relative to it, not at the root with a prefix', async () => {
    const root = toJournal(new InMemoryStorage().runs);
    const acme = withOrg(root, 'acme') as Journal;
    const epoch = await seedModelStep(acme, 'r1', toolStep, { end: 'open' });
    await seedRunningCall(acme, 'r1', epoch, 'call-1', { toolName: 'charge', idempotencyKey: 'k-1', claimTtlMs: 1_000, ageMs: 60_000, orgId: 'acme' });
    const p = await pendingWork(root);
    expect(p.inDoubt).toHaveLength(1);
    expect(p.inDoubt[0]).toMatchObject({ scope: 'acme', runId: 'r1', key: 'r1:tool:call-1', toolCallId: 'call-1', idempotencyKey: 'k-1', status: 'running' });
    expect(p.inDoubt.some((c) => c.runId.startsWith('org:') || c.key.startsWith('org:'))).toBe(false);
    expect(p.blocking).toBe(true);
  });

  it('the same call at the root carries no scope, and an unregistered organization\'s run of the same id is its own', async () => {
    const root = toJournal(new InMemoryStorage().runs);
    const acme = withOrg(root, 'acme') as Journal;
    for (const [view, org] of [[root, undefined], [acme, 'acme']] as const) {
      const epoch = await seedModelStep(view, 'same', toolStep, { end: 'open' });
      await seedRunningCall(view, 'same', epoch, 'call-1', { toolName: 'charge', claimTtlMs: 1_000, ageMs: 60_000, ...(org ? { orgId: org } : {}) });
    }
    const p = await pendingWork(root);
    expect(p.inDoubt.map((c) => c.scope ?? '(root)').sort()).toEqual(['(root)', 'acme']);
    expect(p.inDoubt.every((c) => c.runId === 'same')).toBe(true);
  });

  it('a claim the engine concluded dead is in doubt, never running, though its age says live; unmarked, the same claim is running work', async () => {
    const j = toJournal(new InMemoryStorage().runs);
    for (const id of ['marked', 'plain']) {
      const epoch = await seedModelStep(j, id, toolStep, { end: 'open' });
      // A fresh claim with a long time limit: live by age.
      await seedRunningCall(j, id, epoch, 'call-1', { toolName: 'charge', idempotencyKey: `k-${id}`, claimTtlMs: 600_000 });
    }
    const before = await pendingWork(j);
    expect(before.inDoubt).toEqual([]);
    expect(before.running.map((r) => r.runId).sort()).toEqual(['marked', 'plain']);
    const s = await scopeOf(j, 'test');
    const row = await s.store.toolCalls.readCall({ ...s.at, callId: 'c-marked-call-1' } as never);
    expect(await s.store.toolCalls.concludeDead({ ...s.at, callId: 'c-marked-call-1', seen: { claimEpoch: row!.claimEpoch, holdId: 'h-c-marked-call-1', renewedAt: row!.renewedAt } } as never)).toBe('marked');
    const p = await pendingWork(j);
    expect(p.inDoubt.map((c) => c.runId)).toEqual(['marked']);
    expect(p.running.map((r) => r.runId)).toEqual(['plain']);
  });

  it('a unit another process holds is listed as running with its holder; the same unit is not listed twice', async () => {
    // A store other processes reach (a file): an in-memory one has no other process, and its rows are not read.
    const dir = mkdtempSync(join(tmpdir(), 'gnl-pending-'));
    const storage = new SqliteStorage(join(dir, 'p.db'));
    await storage.init?.();
    const j = toJournal(storage.runs) as Journal;
    const s = await scopeOf(j, 'test');
    await s.store.admission.takeHold({ orgId: '', runId: 'held-run', kind: 'host', processId: 'proc-other', owner: 'the run is executing', token: 't-held', ttlMs: 60_000 });
    const p = await pendingWork(j);
    expect(p.running.filter((r) => r.runId === 'held-run')).toHaveLength(1);
    expect(p.running.find((r) => r.runId === 'held-run')).toMatchObject({ what: 'the run is executing', holder: 'proc-other' });
    expect(p.blocking).toBe(true);
    await storage.close?.();
    rmSync(dir, { recursive: true, force: true });
  });
});
