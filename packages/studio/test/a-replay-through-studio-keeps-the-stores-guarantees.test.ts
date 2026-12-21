// Studio's reader is the store Studio's own writes go through — a fork, an approval, a purge. Studio writes only
// through a store the host gave it (the reader carries the store's port): the store's operations keep every
// guarantee (atomic claim, compare-and-set, one clock, exact counters), where a hand-made reader's read-then-put
// kept none. CHANGELOG: "Studio can write when the host gave it a store (the reader carries the store's port), no
// longer when the reader has `get`/`put`: a reader without a port is read-only (the purge, retention, orphan,
// scheduler and workflow-run routes answer 501 "requires a store")."
// Postgres runs when GNL_PG_URL is set.
import { describe, it, expect, afterAll, vi } from 'vitest';
import { InMemoryStorage, toJournal, runOwnerOf, type Storage } from '@gnldev/durable';
import { PostgresStorage } from '../../durable/src/postgres-storage.js';
import { seedModelStep } from '../../durable/test/store-seed.js';
import { createStudioApi } from '../src/server.js';
import { call } from './call.js';

// ONE copy of durable: the journal this file makes (and the helper that seeds it) and the code under test share one store link.
vi.mock('@gnldev/durable', async () => await import('../../durable/src/index.js'));

const ends: Array<() => Promise<unknown>> = [];
afterAll(async () => { for (const e of ends.reverse()) await e(); });
const STORES: Array<[string, () => Storage]> = [['in-memory', () => new InMemoryStorage()]];
if (process.env.GNL_PG_URL) STORES.push(['postgres (real)', () => { const s = new PostgresStorage({ connectionString: process.env.GNL_PG_URL! }); ends.push(() => s.close()); return s; }]);

describe.each(STORES)('a write through Studio keeps the store\'s guarantees, %s', (_n, make) => {
  it('a reader with no store behind it cannot write (501, nothing changed); the store\'s own reader writes through the store', async () => {
    const j = toJournal(make());
    await seedModelStep(j, 'd0', { content: [{ type: 'text', text: 'x' }], finishReason: 'stop' }, { entityName: 'a' });
    expect((await runOwnerOf(j as never, 'd0')).state, 'the run exists before the purge').toBe('owned');

    // A hand-made reader: read members only, no port. It is welcome as a reader …
    const handMade = { listRuns: j.listRuns.bind(j), readRun: j.readRun.bind(j) };
    const readOnly = createStudioApi({ allowOpenAccess: true, reader: handMade } as never);
    // … and refused as a writer: the purge answers 501 and the run is still there.
    const refused = await call(readOnly, '/runs/d0', { method: 'DELETE' });
    expect(refused.status).toBe(501);
    expect((await refused.json()).error).toMatch(/requires a store/);
    expect((await runOwnerOf(j as never, 'd0')).state).toBe('owned');

    // The store's own reader writes, through the store's operations.
    const writer = createStudioApi({ allowOpenAccess: true, reader: j } as never);
    const purged = await call(writer, '/runs/d0', { method: 'DELETE' });
    expect(purged.status).toBe(200);
    expect((await purged.json()).ok).toBe(true);
    expect((await runOwnerOf(j as never, 'd0')).state).toBe('missing');
  });
});
