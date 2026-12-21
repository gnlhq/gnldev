// A worker's write that comes after its job owner's erasure leaves nothing of the person's job. The job's state is rows
// of the store (one transaction per write: the take that counts the attempt, the ending that writes the result), so the
// two moments the erasure can land are the two sides of those writes:
//   · the erasure lands while the holder's handler runs: the holder's result is written after it (it returned: `done` is
//     a fact), and no row of the person's job comes back;
//   · the erasure lands before the worker takes the job: the take finds nothing, the handler does not run at all.
// Either way no row of any table names the person.
import { describe, it, expect } from 'vitest';
import { InMemoryStorage, eraseSubject, type Storage } from '@gnldev/durable';
import { SqliteStorage } from '@gnldev/durable/sqlite';
import { enqueue, createWorker, jobEraser } from '../../src/index.js';
import { everyRow, lineOf } from '../fixtures/every-row.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const namingAlice = async (s: Storage) => (await everyRow(s.work)).map(lineOf).filter((l) => l.includes('alice'));

describe.each([
  ['in-memory', () => new InMemoryStorage() as unknown as Storage],
  ['sqlite', () => new SqliteStorage(':memory:') as unknown as Storage],
] as const)("a worker's write racing its job owner's erasure — %s", (_n, make) => {
  it('the result: written after the erasure, it leaves no row of the person', async () => {
    const storage = make();
    await enqueue(storage.work!, 't', {}, { id: 'x', resourceId: 'alice' });
    let ran = 0;
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    const worker = createWorker(storage, { t: async () => { ran++; await held; } }, { maxAttempts: 3, heartbeat: false });
    const once = worker.runOnce();
    await sleep(100);
    expect(ran, 'the handler runs').toBe(1);
    expect((await namingAlice(storage)).length, 'rows name the person before the erasure').toBeGreaterThan(0);
    await eraseSubject(storage, 'alice', { erasers: [jobEraser(storage)] });
    expect(await namingAlice(storage), 'the erasure took them').toEqual([]);
    release();
    await once;
    await sleep(50);
    expect(await namingAlice(storage), 'the result written after the erasure left none').toEqual([]);
    expect(ran).toBe(1);
  });

  it('the attempt: a job erased before its take is not taken, and the handler does not run', async () => {
    const storage = make();
    await enqueue(storage.work!, 't', {}, { id: 'x', resourceId: 'alice' });
    expect((await namingAlice(storage)).length, 'rows name the person before the erasure').toBeGreaterThan(0);
    await eraseSubject(storage, 'alice', { erasers: [jobEraser(storage)] });
    let ran = 0;
    await createWorker(storage, { t: async () => { ran++; } }, { maxAttempts: 3 }).runOnce();
    expect(ran).toBe(0);
    expect(await namingAlice(storage)).toEqual([]);
  });
});
