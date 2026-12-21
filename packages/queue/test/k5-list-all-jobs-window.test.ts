// k5 (5b) cost test, the measurement it rests on: `listAllJobs` reads no record per job, and the count that
// says so is the store calls made while the listing runs (the store's `reads` and `queue` domains: one `listAllJobs`
// read per page, no `getJob` per job; the work-store `get`s of the old log are gone).
//
// That count is taken by wrapping the store, so the wrapper sees every caller of the store, not only
// the listing. `enqueue` arms a one-shot "no worker is consuming this queue" check for 10 s
// (NO_WORKER_NOTICE_MS); when it fires it reads the store — the job's `getJob` and the workers' `anyWorkerLive`
// (the old `qdone:`, `qfail:`, `qcancel:` and `__qworkers__` gets). Counted by the window alone, those were the listing's: the cost test in
// k5-list-all-jobs.test.ts went red with `expected 4 to be +0` on a loaded CI runner where its fixture and its
// pages took 12.7 s, and was green on a fast one (4.7 s). So a count belongs to the async context of the call
// it measures. Fake timers stand in for the slow store, so nothing here waits or depends on load.
import { AsyncLocalStorage } from 'node:async_hooks';
import { describe, it, expect, afterEach, vi } from 'vitest';
import { InMemoryStorage, toJournal, type Storage, type WorkStore } from '@gnldev/durable';
import { scopeOf } from '../../durable/dist/store-scope.js'; // the built package: the one module instance the queue's `@gnldev/durable` imports share
import * as Q from '../src/index.js';

const q = Q as any;

/** The store calls (`reads.<name>`, `queue.<name>`) while `fn` runs: `own` from `fn`'s async context, `others` from anyone else's. */
async function callsWhile(storage: Storage, fn: () => Promise<void>): Promise<{ own: string[]; others: string[] }> {
  const store: any = (await scopeOf(toJournal(storage.runs), 'callsWhile')).store;
  const measured = new AsyncLocalStorage<true>();
  const own: string[] = [];
  const others: string[] = [];
  const saved: Array<() => void> = [];
  for (const [domain, names] of [['reads', ['getJob', 'listJobs', 'listAllJobs']], ['queue', ['anyWorkerLive', 'takeJob', 'enqueueJob', 'enqueueJobs']]] as const) {
    for (const name of names) {
      const orig = store[domain][name];
      store[domain][name] = (...a: unknown[]) => { (measured.getStore() ? own : others).push(`${domain}.${name}`); return orig.apply(store[domain], a); };
      saved.push(() => { store[domain][name] = orig; });
    }
  }
  try { await measured.run(true, fn); } finally { for (const restore of saved) restore(); }
  return { own, others };
}

async function allPages(work: WorkStore): Promise<number> {
  let n = 0;
  let cursor: string | undefined;
  do {
    const page = await q.listAllJobs(work, { limit: 100, ...(cursor !== undefined ? { cursor } : {}) });
    n += page.items.length;
    cursor = page.nextCursor;
  } while (cursor);
  return n;
}

describe('k5 listAllJobs cost: what the window counts', () => {
  afterEach(() => { vi.useRealTimers(); });

  it('control: a listing that no notice overlaps reads no record per job', async () => {
    vi.useFakeTimers();
    const s = new InMemoryStorage();
    await q.enqueueMany(s.work!, Array.from({ length: 250 }, (_, i) => ({ type: 't', payload: { i } })));
    const { own, others } = await callsWhile(s, async () => { expect(await allPages(s.work!)).toBe(250); });
    expect(own, 'one read per page of 100 — no record read per job').toEqual(['reads.listAllJobs', 'reads.listAllJobs', 'reads.listAllJobs']);
    expect(others).toEqual([]);
  });

  it('a get count around listAllJobs does not include the no-worker notice that fires inside the same window', async () => {
    vi.useFakeTimers();
    const s = new InMemoryStorage();
    await q.enqueueMany(s.work!, Array.from({ length: 250 }, (_, i) => ({ type: 't', payload: { i } })));
    // The fixture took 9.8 s on the slow runner; the window opens before the notice and closes after it.
    await vi.advanceTimersByTimeAsync(q.NO_WORKER_NOTICE_MS - 200);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      let fired = () => {};
      const noticeFired = new Promise<void>((r) => { fired = r; });
      const window = callsWhile(s, async () => {
        expect(await allPages(s.work!)).toBe(250);
        await noticeFired;
      });
      // Advanced from outside the measured call: a fake clock runs a timer in its caller's context.
      await vi.advanceTimersByTimeAsync(400);
      fired();
      const { own, others } = await window;
      // The notice did fire in the window, through the same store...
      expect(warn).toHaveBeenCalledTimes(1);
      expect(others).toEqual(['reads.getJob', 'queue.anyWorkerLive']);
      // ...and the count taken of the listing still says it read nothing per job: its own reads are its pages, whole.
      expect(own, 'the reads the listing made').toEqual(['reads.listAllJobs', 'reads.listAllJobs', 'reads.listAllJobs']);
    } finally { warn.mockRestore(); }
  });
});
