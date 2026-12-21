// A rolling deploy: ANOTHER PROCESS keeps emitting into the log this process's consumer reads.
//
// INVARIANT: an event is delivered whichever process emitted it. The consumer's row records "every event up to here is
// numbered and has its delivery row"; an event emitted by another process after that (not numbered yet) must still be
// numbered behind it and delivered, never skipped. Measured on the first cut of the sequenced cursor (review panel,
// round 2): events appended by 0.9.0's INSERT sorted ahead of every sequenced event. (B13: the position is the consumer's
// `cursor_seq` over the store's numbering, formerly `evtcursor:<topic>:<name>`; the other process is a second
// `SqliteStorage` on the same file: its own connection, the same side store.)
import { describe, it, expect, afterAll } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type Storage } from '@gnldev/durable';
import { SqliteStorage } from '@gnldev/durable/sqlite';
import { emit, createConsumer } from '../src/index.js';
import { consumerOf } from './_store-view.js';

const cleanups: Array<() => void> = [];
afterAll(() => { for (const c of cleanups.splice(0)) c(); });
const tick = () => new Promise((r) => setTimeout(r, 2)); // the log is ordered by the clock: no two events on one millisecond

function shared() {
  const dir = mkdtempSync(join(tmpdir(), 'gnl-ev-rolling-'));
  const file = join(dir, 'shared.db');
  const storage = new SqliteStorage(file) as unknown as Storage;
  const other = new SqliteStorage(file) as unknown as Storage;
  cleanups.push(() => { rmSync(dir, { recursive: true, force: true }); });
  const old09 = other.work!;
  const got: string[] = [];
  const consumer = () => createConsumer(storage.work!, 'tp', async (p: any) => { got.push(p.n); }, { name: 'c' });
  return { storage, old09, got, consumer };
}

describe('events — another process and this process\'s consumer on one SQLite file', () => {
  it('events another process emits after the consumer persisted its position are delivered', async () => {
    const { storage, old09, got, consumer } = shared();
    const c = consumer();
    for (let i = 0; i < 60; i++) await emit(storage.work!, 'tp', { n: `new${i}` });
    await c.poll();
    expect((await consumerOf(storage.work!, 'tp', 'c'))?.cursor_seq).toBeTruthy();
    for (let i = 0; i < 3; i++) { await emit(old09, 'tp', { n: `old${i}` }); await tick(); }
    await c.poll();
    await c.poll();
    expect(got.filter((x) => x.startsWith('old'))).toEqual(['old0', 'old1', 'old2']);
    expect(got).toHaveLength(63);
  });

  it('SIBLING — a restarted consumer (same name) delivers them from the persisted position', async () => {
    const { storage, old09, got, consumer } = shared();
    for (let i = 0; i < 60; i++) await emit(storage.work!, 'tp', { n: `new${i}` });
    await consumer().poll();
    for (let i = 0; i < 3; i++) { await emit(old09, 'tp', { n: `old${i}` }); await tick(); }
    const again = consumer();
    await again.poll();
    await again.poll();
    expect(got.filter((x) => x.startsWith('old'))).toEqual(['old0', 'old1', 'old2']);
  });
});
