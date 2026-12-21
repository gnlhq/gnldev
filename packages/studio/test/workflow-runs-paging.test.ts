// API-03: GET /workflows/runs?limit= — a bounded scan + a paged {items,nextCursor} envelope (same shape
// GET /runs?limit= already uses, see runs-paging.test.ts). Before this fix the route always `listKeys` +
// `get`-per-key'd EVERY `wfrun:*` record and returned a flat array with no `limit` at all — a 20k-run
// registry meant ~20k reads just to show a handful of suspended rows on every poll. `limit` omitted still
// returns the legacy flat array, unchanged (older callers, e.g. packages/server, never send `limit`).
//
// The registry is the store's workflow rows (CHANGELOG: no journal is read or written by key — `wfrun:` records are
// gone): runs are begun, suspended and completed through the store's workflow domain, and the cost of a page is
// counted in store reads (`workflow.listRuns` once per page, `reads.readRunRecord` once per row that still needs its
// name or work key) instead of a journal's `get`/`getMany` spies.
import { describe, it, expect, vi } from 'vitest';
import { InMemoryStorage, toJournal } from '@gnldev/durable';
import { scopeOf } from '../../durable/src/store-scope.js';
import { admitIn } from '../../durable/src/run-identity.js';
import { STAFF } from '../../durable/src/contract/identity.js';
import { createStudioApi } from '../src/server.js';
import { call } from './call.js';

// ONE copy of durable: the journals this file makes and the code under test that reads them share one store link.
vi.mock('@gnldev/durable', async () => await import('../../durable/src/index.js'));

type Ending = 'suspended' | 'completed' | 'canceled';
const freshJournal = () => toJournal(new InMemoryStorage());

/** Begins a workflow run in the store and ends it as `status` (the registry row the route lists). */
async function workflowRun(journal: object, runId: string, status: Ending, named?: { name: string; workKey?: string }) {
  const s = await scopeOf(journal, 'workflow-runs-paging');
  if (named) {
    await admitIn(journal, {
      runId, caller: STAFF, kind: 'workflow', newRun: true, entityName: named.name,
      ...(named.workKey !== undefined ? { details: { workKey: named.workKey, workKeyHash: 'a'.repeat(64), workScope: 'org', workScopeKind: 'org' } } : {}),
    } as never);
  } else {
    expect(await s.store.workflow.beginRun({ ...s.at, runId, caller: STAFF } as never)).toEqual({ outcome: 'born' });
  }
  if (status === 'suspended') await s.store.workflow.suspendRun({ ...s.at, runId, stepId: 'approve', waitKey: 'approve', reason: { kind: 'resume' } } as never);
  else if (status === 'completed') expect(await s.store.workflow.completeRun({ ...s.at, runId } as never)).toBe(true);
  else expect(await s.store.workflow.cancelRun({ ...s.at, runId } as never)).toBe(true);
}

/** Seeds N runs, run-1 … run-N, begun in that order (so the registry's newest-first order is run-N … run-1). */
async function seedWfRuns(journal: object, n: number, status: Ending = 'completed') {
  for (let i = 1; i <= n; i++) await workflowRun(journal, `run-${i}`, status);
}

describe('GET /workflows/runs pagination (API-03)', () => {
  it('a call without `limit` returns the legacy flat array, unchanged', async () => {
    const journal = freshJournal();
    await seedWfRuns(journal, 3);
    const app = createStudioApi({ allowOpenAccess: true, reader: journal });
    const res = await (await call(app, '/workflows/runs')).json();
    expect(Array.isArray(res)).toBe(true);
    expect(res).toHaveLength(3);
    expect(res.map((r: any) => r.runId)).toEqual(['run-3', 'run-2', 'run-1']); // newest first
  });

  it('`limit` given returns a paged {items,nextCursor} envelope, newest-first, cursor advances correctly', async () => {
    const journal = freshJournal();
    await seedWfRuns(journal, 5);
    const app = createStudioApi({ allowOpenAccess: true, reader: journal });

    const p1 = await (await call(app, '/workflows/runs?limit=2')).json();
    expect(p1.items.map((r: any) => r.runId)).toEqual(['run-5', 'run-4']);
    expect(p1.nextCursor).toBe('2');

    const p2 = await (await call(app, `/workflows/runs?limit=2&cursor=${p1.nextCursor}`)).json();
    expect(p2.items.map((r: any) => r.runId)).toEqual(['run-3', 'run-2']);
    expect(p2.nextCursor).toBe('4');

    const p3 = await (await call(app, `/workflows/runs?limit=2&cursor=${p2.nextCursor}`)).json();
    expect(p3.items.map((r: any) => r.runId)).toEqual(['run-1']);
    expect(p3.nextCursor).toBeUndefined(); // last page
  });

  it('?status=suspended filters correctly within the bounded/paged path', async () => {
    const journal = freshJournal();
    await workflowRun(journal, 's1', 'suspended');
    await workflowRun(journal, 'c1', 'completed');
    await workflowRun(journal, 's2', 'suspended');
    const app = createStudioApi({ allowOpenAccess: true, reader: journal });

    const p = await (await call(app, '/workflows/runs?status=suspended&limit=50')).json();
    expect(p.items.map((r: any) => r.runId).sort()).toEqual(['s1', 's2']);
    expect(p.items.every((r: any) => r.status === 'suspended')).toBe(true);
  });

  it('invalid ?status= still 400s when `limit` is given too', async () => {
    const journal = freshJournal();
    const app = createStudioApi({ allowOpenAccess: true, reader: journal });
    const res = await call(app, '/workflows/runs?status=bogus&limit=10');
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/invalid status/);
  });

  // Counted in store reads (a journal's `get`/`getMany` are gone): ONE `listRuns` for the page, and a row that already
  // carries its name and work key (the store's own columns) costs no further read — never a per-run loop.
  it('named rows: ONE store read for the page, no per-row read', async () => {
    const journal = freshJournal();
    for (let i = 1; i <= 20; i++) await workflowRun(journal, `run-${i}`, 'completed', { name: 'order', workKey: `k-${i}` });
    const s = await scopeOf(journal, 'workflow-runs-paging');
    const listRuns = vi.spyOn(s.store.workflow, 'listRuns');
    const readRunRecord = vi.spyOn(s.store.reads, 'readRunRecord');
    const app = createStudioApi({ allowOpenAccess: true, reader: journal });

    const p = await (await call(app, '/workflows/runs?limit=3')).json();
    expect(p.items.map((r: any) => r.runId)).toEqual(['run-20', 'run-19', 'run-18']);
    expect(p.items.every((r: any) => r.workflowName === 'order' && typeof r.workKey === 'string')).toBe(true);
    expect(listRuns).toHaveBeenCalledTimes(1);
    expect(readRunRecord).not.toHaveBeenCalled();
  });

  // The page's cost tracks the page, never the registry: rows with no name (the worst case) read their run's record once
  // each, for the 3 rows of the page — not for the 20 runs the registry holds.
  it('unnamed rows: the cost is page-shaped (one record read per row of the page), not registry-shaped', async () => {
    const journal = freshJournal();
    await seedWfRuns(journal, 20);
    const s = await scopeOf(journal, 'workflow-runs-paging');
    const listRuns = vi.spyOn(s.store.workflow, 'listRuns');
    const readRunRecord = vi.spyOn(s.store.reads, 'readRunRecord');
    const app = createStudioApi({ allowOpenAccess: true, reader: journal });

    const p = await (await call(app, '/workflows/runs?limit=3')).json();
    expect(p.items).toHaveLength(3);
    expect(p.items.map((r: any) => r.runId)).toEqual(['run-20', 'run-19', 'run-18']);
    expect(listRuns).toHaveBeenCalledTimes(1);
    expect(readRunRecord).toHaveBeenCalledTimes(3);
  });

  // PACKAGE #4 — the name comes from the RECORD, not from the id's text.
  // studio-ui's `deriveWorkflowName` reads `wf-<name>-<ts>` out of a runId; an engine-derived id
  // (`run1_<hex>`) has no such text, so a suspended derived run used to reach the inbox nameless and
  // the operator had to guess which workflow to resume. The run's own record carries the name and the work key.
  it('a derived id carries its workflow name and work key from the run\'s record; a recorded name is never overwritten', async () => {
    const journal = freshJournal();
    const derived = `run1_${'a'.repeat(32)}`;
    await workflowRun(journal, derived, 'suspended', { name: 'order-fulfillment', workKey: 'nightly-reconciliation' });
    await workflowRun(journal, 'wf-invoice-1', 'suspended', { name: 'invoice' });
    const app = createStudioApi({ allowOpenAccess: true, reader: journal });

    const paged = await (await call(app, '/workflows/runs?status=suspended&limit=50')).json();
    const row = paged.items.find((r: any) => r.runId === derived);
    expect(row.workflowName).toBe('order-fulfillment');
    expect(row.workKey).toBe('nightly-reconciliation');
    expect(paged.items.find((r: any) => r.runId === 'wf-invoice-1').workflowName).toBe('invoice');

    // the legacy flat array (no `limit`) gets the same treatment — one route, one answer
    const flat = await (await call(app, '/workflows/runs?status=suspended')).json();
    expect(flat.find((r: any) => r.runId === derived).workflowName).toBe('order-fulfillment');
  });

  it('an unreadable or absent record leaves the row nameless rather than failing the inbox', async () => {
    const journal = freshJournal();
    await workflowRun(journal, 'run-x', 'suspended');
    const s = await scopeOf(journal, 'workflow-runs-paging');
    const readRunRecord = vi.spyOn(s.store.reads, 'readRunRecord').mockRejectedValue(new Error('boom'));
    const app = createStudioApi({ allowOpenAccess: true, reader: journal });
    const res = await call(app, '/workflows/runs?status=suspended&limit=50');
    expect(res.status).toBe(200);
    const p = await res.json();
    expect(readRunRecord, 'the route did try to read the record').toHaveBeenCalled();
    expect(p.items).toHaveLength(1);
    expect(p.items[0].workflowName).toBeUndefined();
  });
});
