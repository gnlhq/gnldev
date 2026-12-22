// PAKET #6 — the two Studio endpoints that had a runId column and no way to say what the run WAS.
//
// A derived runId is `run1_<32 hex>`. Everything readable about a run left the id when package #3
// landed and moved into one field on the run's record (`:input.workKey`, package #2). `GET /runs`
// already carried it for free — `listRuns` reads that same blob and RunSummary has the field — but
// the two endpoints built on top of it dropped it on the floor:
//
//   /metrics/runs   builds its own row shape (materialized fast path + scan fallback) and simply
//                   listed no such field, on either path.
//   /approvals      point-reads `<runId>:input` for the owner and read exactly two keys out of it.
//
// Which meant the Observability table and the approval inbox were the two screens where an operator
// saw nothing but hashes. Both are pinned here, and both paths of /metrics/runs are, because a fix
// applied to only one of them fails exactly when the metrics row happens to exist.
import { describe, it, expect, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { InMemoryJournal } from '@gnldev/durable';
import { user } from '../../durable/src/run-identity.js';
import { scopeOf } from '../../durable/src/store-scope.js';
import { seedModelStep } from '../../durable/test/store-seed.js';
import { createStudioApi } from '../src/server.js';

// ONE copy of durable: the journal this file makes, the helper that seeds it and the code under test that reads it
// must share one store link (a second copy refuses the first copy's journal by design), so `@gnldev/durable` is the
// source copy for the whole module graph of this file.
vi.mock('@gnldev/durable', async () => await import('../../durable/src/index.js'));

const drive = (api: unknown) => api as (r: Request) => Promise<Response>;
const DERIVED = 'run1_0123456789abcdef0123456789abcdef';

/** What the run was admitted with: the work key (and its digest, as admission keeps it), the scope and the actor stamp. */
const detailsOf = (input: { workKey?: string; workScope?: { kind: 'resource' | 'org'; value: string }; actor?: string }) => ({
  ...(input.workKey ? { workKey: input.workKey, workKeyHash: createHash('sha256').update(input.workKey).digest('hex') } : {}),
  ...(input.workScope ? { workScope: input.workScope.value, workScopeKind: input.workScope.kind } : {}),
  ...(input.actor ? { actor: input.actor } : {}),
});

/** A finished run with a model step, admitted and ended through the store (its details carry the declared work key). */
async function seedRun(journal: InMemoryJournal, runId: string, input: { workKey?: string; workScope?: { kind: 'resource' | 'org'; value: string }; agent?: string } = {}, tokens = 42) {
  await seedModelStep(journal, runId, { text: 'ok', finishReason: 'stop' }, {
    spend: { inputTokens: tokens / 2, outputTokens: tokens / 2 },
    ...(input.agent ? { entityName: input.agent } : {}),
    details: detailsOf(input),
  });
}

describe('GET /runs — already carried it, and must keep doing so on both shapes', () => {
  // Nothing was changed here: the route returns `reader.listRuns()` verbatim, and RunSummary grew
  // the field in package #2. Pinned anyway, because it is the query the Inspector's header reads
  // from — a future hand-built row shape on this route would silently blank that badge.
  it('the flat array and the paged envelope both surface the declared workKey', async () => {
    const journal = new InMemoryJournal();
    await seedRun(journal, DERIVED, { workKey: 'invoice-2026-04', agent: 'billing' });
    const api = drive(createStudioApi({ allowOpenAccess: true, reader: journal }));

    const flat = await (await api(new Request('http://s/runs'))).json() as Array<{ runId: string; workKey?: string }>;
    expect(flat.find((r) => r.runId === DERIVED)?.workKey).toBe('invoice-2026-04');

    const paged = await (await api(new Request('http://s/runs?limit=50'))).json() as { items: Array<{ runId: string; workKey?: string }> };
    expect(paged.items.find((r) => r.runId === DERIVED)?.workKey).toBe('invoice-2026-04');
  });
});

describe('GET /metrics/runs — the row says which work it measured', () => {
  /** A reader with no store port (a hand-made object): the seeded runs' summaries and entries, through its list and read only. The metrics endpoints refuse it. */
  const portless = (journal: InMemoryJournal) => ({
    listRuns: () => journal.listRuns(), readRun: (id: string) => journal.readRun(id),
  }) as never;

  it('a journal with no store port is refused loudly with its reason (500, code store_port_missing) — no scan answers in its place', async () => {
    const journal = new InMemoryJournal();
    await seedRun(journal, DERIVED, { workKey: 'invoice-2026-04', workScope: { kind: 'resource', value: 'u-142' } });
    const api = drive(createStudioApi({ allowOpenAccess: true, reader: portless(journal) }));
    const res = await api(new Request('http://s/metrics/runs'));
    expect(res.status).toBe(500);
    const body = await res.json() as { code?: string; error?: string; runs?: unknown };
    expect(body.code).toBe('store_port_missing');
    expect(body.error).toMatch(/did not make .*no port/);
    expect(body.runs).toBeUndefined();
  });

  it('the MATERIALIZED path carries it too — the fast row is about cost, the name is not cost', async () => {
    // The run's metrics row is its own `runs` row on the store, written when the run ends; the workKey is deliberately
    // NOT copied into it (it would be a second home for a fact that already has one): it comes off the run's summary.
    // Which is exactly why this needs its own test: the two paths build two different objects.
    const journal = new InMemoryJournal();
    await seedRun(journal, DERIVED, { workKey: 'nightly-reconciliation' });
    const api = drive(createStudioApi({ allowOpenAccess: true, reader: journal }));
    const body = await (await api(new Request('http://s/metrics/runs'))).json() as { runs: Array<{ runId: string; workKey?: string; totalTokens: number }> };
    const row = body.runs.find((r) => r.runId === DERIVED)!;
    expect(row.totalTokens, 'the fixture must actually hit the store\'s row, or this asserts nothing').toBe(42);
    expect(row.workKey).toBe('nightly-reconciliation');
  });

  it('a run whose caller never declared one carries NO field — absent, not an empty string', async () => {
    // The conditional column in studio-ui keys off exactly this: `undefined` means "nobody here
    // names work" and hides the column; `''` would make it appear, permanently blank.
    const journal = new InMemoryJournal();
    await seedRun(journal, 'plain-1', {});
    const api = drive(createStudioApi({ allowOpenAccess: true, reader: journal }));
    const body = await (await api(new Request('http://s/metrics/runs'))).json() as { runs: Array<{ runId: string; workKey?: string }> };
    expect('workKey' in body.runs.find((r) => r.runId === 'plain-1')!).toBe(false);
  });

  it('…and it is still absent on the MATERIALIZED path — the presence test above has two paths, so this must too', async () => {
    // The absence check only ever ran on the SCAN path, while the presence check runs on both. That
    // asymmetry is the gap: the two paths build two different objects (see the note above), so
    // "hides the column when nobody declares work" was verified for one of them and assumed for the
    // other — and the fast row is the one a real deployment reads, because it is written the moment
    // a run finishes.
    const journal = new InMemoryJournal();
    await seedRun(journal, 'plain-2', {}, 76);
    const api = drive(createStudioApi({ allowOpenAccess: true, reader: journal }));
    const body = await (await api(new Request('http://s/metrics/runs'))).json() as { runs: Array<{ runId: string; workKey?: string; totalTokens: number }> };
    const row = body.runs.find((r) => r.runId === 'plain-2')!;
    expect(row.totalTokens, 'the fixture must actually hit the store\'s row, or this asserts nothing').toBe(76);
    expect('workKey' in row).toBe(false);
  });
});

describe('GET /approvals — the inbox row says WHICH work the question is about', () => {
  /** A run that waits on a person (an approval), admitted through the store as the engine admits it: the person, the actor stamp and the work key are its details. */
  async function seedSuspend(journal: InMemoryJournal, runId: string, input: { resourceId?: string; actor?: string; workKey?: string }) {
    await seedModelStep(journal, runId, { text: 'ok', finishReason: 'stop' }, {
      end: 'suspended', ...(runId.startsWith('batch:') ? { mint: true } : {}), ...(input.resourceId ? { caller: user(input.resourceId) } : {}), details: detailsOf(input),
    });
  }

  it('the workKey rides alongside the owner, out of the same frozen `:input`', async () => {
    const journal = new InMemoryJournal();
    await seedSuspend(journal, DERIVED, { resourceId: 'u-142', actor: 'ayse', workKey: 'invoice-2026-04' });
    const api = drive(createStudioApi({ allowOpenAccess: true, reader: journal }));
    const body = await (await api(new Request('http://s/approvals'))).json() as { items: Array<{ runId: string; owner?: string; ownerActor?: string; workKey?: string }> };
    const row = body.items.find((i) => i.runId === DERIVED)!;
    expect(row.owner).toBe('u-142');
    expect(row.ownerActor, 'the two ownership fields must not have been disturbed').toBe('ayse');
    expect(row.workKey).toBe('invoice-2026-04');
  });

  it('org work with no declared name gets no field at all', async () => {
    const journal = new InMemoryJournal();
    await seedSuspend(journal, 'batch:aylik-1:F-1', {});
    const api = drive(createStudioApi({ allowOpenAccess: true, reader: journal }));
    const body = await (await api(new Request('http://s/approvals'))).json() as { items: Array<{ runId: string; workKey?: string }> };
    expect('workKey' in body.items.find((i) => i.runId === 'batch:aylik-1:F-1')!).toBe(false);
  });

  it('a read-only journal still labels the row — the summary is the source, the point-read only the fallback', async () => {
    // `listRuns` surfaces the workKey from the run's details on its own, so a reader with no `get` (a custom
    // JournalReader, an org-scoped view) keeps the label. The ownership fields degrade here — that
    // is the documented fail-open side of the lock — but the operator can still tell the rows apart.
    const journal = new InMemoryJournal();
    await seedSuspend(journal, DERIVED, { resourceId: 'u-142', actor: 'ayse', workKey: 'invoice-2026-04' });
    // The point read of the frozen request (the store's `readRunRecord`) is shadowed as an own property over the method for
    // the time of the request. The reader stays the store-made journal itself: a journal with no store port is refused by design.
    const { store } = await scopeOf(journal, 'work-key-surfaces');
    const reads = store.reads as { readRunRecord: unknown };
    const real = Object.getOwnPropertyDescriptor(reads, 'readRunRecord');
    Object.defineProperty(reads, 'readRunRecord', { value: async () => undefined, configurable: true, writable: true });
    const api = drive(createStudioApi({ allowOpenAccess: true, reader: journal }));
    try {
      const body = await (await api(new Request('http://s/approvals'))).json() as { items: Array<{ runId: string; workKey?: string; ownerActor?: string }> };
      const row = body.items.find((i) => i.runId === DERIVED)!;
      expect(row.workKey).toBe('invoice-2026-04');
      expect(row.ownerActor).toBeUndefined();
    } finally {
      if (real) Object.defineProperty(reads, 'readRunRecord', real); else delete (reads as Record<string, unknown>).readRunRecord;
    }
  });
});
