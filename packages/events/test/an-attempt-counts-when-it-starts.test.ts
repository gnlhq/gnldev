// An attempt is counted when it starts, and the event is held while it runs.
//
// Measured before: an event whose handler took its process down (simulated: a handler that never
// returns, then a fresh consumer of the same name) was started 10 times under maxAttempts 3 and never
// quarantined. Counting at the start alone, as the queue does, was measured too and was wrong here — events
// has no per-delivery lock, so a second process took a running event for a dead one (29 of 30 false "did
// not finish" records). The hold lives in the attempt record's `nextAt`, renewed by a heartbeat.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { InMemoryStorage } from '@gnldev/durable';
import { emit, createConsumer, listDeadEvents } from '../src/index.js';
import { deliveryOf, openedEventsOf } from './_store-view.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const never = () => new Promise<void>(() => {});
afterEach(() => vi.restoreAllMocks());

describe('an attempt counts when it starts', () => {
  it('an event whose process dies while it runs is quarantined after maxAttempts starts', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const work = new InMemoryStorage().work!;
    await emit(work, 't', {}, { id: 'p' });
    let starts = 0;
    // Each loop is a fresh process. Once its handler starts the process is gone: the handler never returns and every store
    // call it would make fails, its heartbeat's included, so its hold runs out. A process's calls are the ones that carry
    // the hold it took (`holdToken`); the events domain of the store is wrapped so those calls reject.
    const ops = (await openedEventsOf(work)) as any;
    const taken = new Set<string>();
    const gone = new Set<string>();
    const origTake = ops.take.bind(ops);
    vi.spyOn(ops, 'take').mockImplementation(async (i: any) => {
      const r = await origTake(i);
      if (r.outcome === 'held') taken.add(r.holder.holdToken);
      return r;
    });
    for (const m of ['renew', 'acknowledge', 'fail', 'giveBack']) {
      const orig = ops[m].bind(ops);
      vi.spyOn(ops, m).mockImplementation((i: any) => (gone.has(i.holder.holdToken) ? Promise.reject(new Error('process gone')) : orig(i)));
    }
    for (let i = 0; i < 6; i++) {
      const c = createConsumer(work, 't', () => { starts++; for (const t of taken) gone.add(t); return never(); }, { name: 'A', maxAttempts: 3, retryDelayMs: 0, leaseMs: 40 });
      void c.poll().catch(() => {});
      await sleep(70);
    }
    expect(starts).toBe(3);
    const [dead] = await listDeadEvents(work, 't', 'A');
    expect(dead).toMatchObject({ status: 'quarantined', attempts: 3 });
    expect(String(dead!.error)).toMatch(/did not finish in 3 attempts/);
  });

  it('while one process runs the event, another under the same name does not start it', async () => {
    const work = new InMemoryStorage().work!;
    await emit(work, 't', {}, { id: 'p' });
    let starts = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const mk = () => createConsumer(work, 't', async () => { starts++; await gate; }, { name: 'A', retryDelayMs: 0, leaseMs: 60 });
    const a = mk(), b = mk();
    const running = a.poll();
    await sleep(10);
    for (let i = 0; i < 5; i++) { expect(await b.poll()).toBe(0); await sleep(30); } // 150 ms: past leaseMs, renewed
    release();
    expect(await running).toBe(1);
    expect(starts).toBe(1);
  });

  it('maxHoldMs: a handler that hangs in a live process is eventually quarantined', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const work = new InMemoryStorage().work!;
    await emit(work, 't', {}, { id: 'p' });
    let starts = 0;
    const c = createConsumer(work, 't', () => { starts++; return never(); }, { name: 'A', maxAttempts: 3, retryDelayMs: 0, leaseMs: 40, maxHoldMs: 80 });
    for (let i = 0; i < 30; i++) { void c.poll(); await sleep(40); }
    expect(starts).toBe(3);
    expect((await listDeadEvents(work, 't', 'A'))[0]).toMatchObject({ status: 'quarantined', attempts: 3 });
  });

  it('a successful delivery shows one attempt; a failure then a success shows two', async () => {
    const work = new InMemoryStorage().work!;
    await emit(work, 't', {}, { id: 'ok' });
    await emit(work, 't', {}, { id: 'flaky' });
    let n = 0;
    const c = createConsumer(work, 't', (_p, ctx) => { if (ctx.id === 'flaky' && n++ === 0) throw new Error('once'); }, { name: 'A', retryDelayMs: 0 });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await c.poll(); await c.poll();
    expect(await deliveryOf(work, 't', 'A', 'ok')).toMatchObject({ attempts: 1 });
    expect(await deliveryOf(work, 't', 'A', 'flaky')).toMatchObject({ attempts: 2 });
  });

  it('leaseMs and maxHoldMs must be positive numbers; leaseMs finite', () => {
    const work = new InMemoryStorage().work!;
    for (const bad of [{ leaseMs: 0 }, { leaseMs: -1 }, { leaseMs: Infinity }, { maxHoldMs: 0 }, { leaseMs: '5' as any }]) {
      expect(() => createConsumer(work, 't', () => {}, { name: 'A', ...bad }), JSON.stringify(bad)).toThrow(/must be/);
    }
  });
});
