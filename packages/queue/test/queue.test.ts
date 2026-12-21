// Phase 12 — @gnldev/queue: durable job. crash mid-job → worker reclaim → side-effect exactly-once;
// two workers, one job; drain.
import { describe, it, expect, vi } from 'vitest';
import { InMemoryStorage, runDurable } from '@gnldev/durable';
import { enqueue, createWorker, retryJob, QueueDepthExceededError, type JobHandler } from '../src/index.js';
import { listAllJobs as listJobs } from './fixtures/k5-list-all.js';
import { storeOf, leaseOf } from './fixtures/queue-store-view.js';

function mockModel(crash: { active: boolean }): any {
  return {
    specificationVersion: 'v2',
    provider: 'mock',
    modelId: 'm',
    supportedUrls: {},
    doGenerate: async ({ prompt }: any) => {
      const done = (prompt ?? []).filter((m: any) => m.role === 'tool').length;
      const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
      if (done === 0) return { content: [{ type: 'tool-call', toolCallId: 'call-charge', toolName: 'charge', input: '{}' }], finishReason: 'tool-calls', usage, warnings: [] };
      if (crash.active && done === 1) throw new Error('CRASH');
      return { content: [{ type: 'text', text: 'ok' }], finishReason: 'stop', usage, warnings: [] };
    },
    doStream: async () => {
      throw new Error('no stream');
    },
  };
}

describe('@gnldev/queue', () => {
  it('crash mid-job → reclaim → side-effect exactly-once (job = durable run)', async () => {
    const storage = new InMemoryStorage();
    const charges = { n: 0 };
    const crash = { active: true };
    const handler: JobHandler = async (payload, { journal: j, runId }) => {
      await runDurable({
        runId, journal: j, model: mockModel(crash),
        tools: { charge: { execute: async () => ({ charged: (charges.n++, payload.amount) }) } },
        prompt: 'do it',
      });
    };
    const worker = createWorker(storage, { refund: handler }, { ttlMs: 50 });
    await enqueue(storage.work, 'refund', { amount: 20 }, { id: 'job-1' });

    // Attempt 1: the charge happens, then the model crashes → runDurable throws → the worker swallows it (pending for retry).
    expect(await worker.runOnce()).toBe(true);
    expect(charges.n).toBe(1);
    expect((await listJobs(storage.work))[0]!.status).toBe('pending');

    // Attempt 2 (crash off): runDurable resumes from RunJournal → the charge is NOT REPEATED.
    crash.active = false;
    expect(await worker.runOnce()).toBe(true);
    expect(charges.n).toBe(1); // exactly-once: only one charge despite the crash + reclaim
    expect((await listJobs(storage.work))[0]!.status).toBe('done');
  });

  it('two workers, one job → the job runs only once (lock)', async () => {
    const storage = new InMemoryStorage();
    const runs = { n: 0 };
    const handler: JobHandler = async () => {
      runs.n++;
      await new Promise((r) => setTimeout(r, 10));
    };
    const w1 = createWorker(storage, { t: handler }, { owner: 'w1', ttlMs: 5000 });
    const w2 = createWorker(storage, { t: handler }, { owner: 'w2', ttlMs: 5000 });
    await enqueue(storage.work, 't', {}, { id: 'j' });

    await Promise.all([w1.runOnce(), w2.runOnce()]);
    expect(runs.n).toBe(1); // only one worker took the job
    expect((await listJobs(storage.work))[0]!.status).toBe('done');
  });

  it('drain: processes all pending jobs', async () => {
    const storage = new InMemoryStorage();
    const seen: string[] = [];
    const worker = createWorker(storage, { t: async (p: any) => void seen.push(p.tag) });
    await enqueue(storage.work, 't', { tag: 'a' }, { id: 'a' });
    await enqueue(storage.work, 't', { tag: 'b' }, { id: 'b' });
    const n = await worker.drain();
    expect(n).toBe(2);
    expect(seen.sort()).toEqual(['a', 'b']);
  });

  // Phase 5.1 — cursor-based drain: no starvation with 50+ jobs (WorkStore.list's default page was
  // 50; previously anything past the first page was never seen) + cursor advances + exactly-once preserved.
  it('50+ jobs: drain processes all of them (no starvation) + cursor advances + exactly-once', async () => {
    const storage = new InMemoryStorage();
    const N = 60; // a number of jobs that exceeds the default page size (50)
    const seen: Record<string, number> = {};
    const worker = createWorker(storage, {
      t: async (p: any) => { seen[p.tag] = (seen[p.tag] ?? 0) + 1; },
    });
    for (let i = 0; i < N; i++) {
      await enqueue(storage.work, 't', { tag: `job-${i}` }, { id: `job-${i}` });
    }

    const n = await worker.drain();
    expect(n).toBe(N); // all processed — job-50..job-59 (past page 1) were not skipped

    for (let i = 0; i < N; i++) {
      expect(seen[`job-${i}`]).toBe(1); // each job EXACTLY ONCE (exactly-once)
    }
    const statuses = await listJobs(storage.work);
    expect(statuses.length).toBe(N);
    expect(statuses.every((s) => s.status === 'done')).toBe(true);

    // k5 E: every finished job has left the ready set — no later poll reads it again.
    expect((await (await storeOf(storage.work)).queue.takeJob({ owner: 'probe', leaseMs: 1 })).job).toBeUndefined();
  });

  it('the cursor does not skip a job awaiting retry; moves to the next job once it goes terminal', async () => {
    const storage = new InMemoryStorage();
    let failOnce = true;
    const order: string[] = [];
    const worker = createWorker(storage, {
      t: async (p: any) => {
        if (p.tag === 'flaky' && failOnce) { failOnce = false; throw new Error('boom'); }
        order.push(p.tag);
      },
    }, { maxAttempts: 5 });
    await enqueue(storage.work, 't', { tag: 'flaky' }, { id: 'j1' });
    await enqueue(storage.work, 't', { tag: 'second' }, { id: 'j2' });

    expect(await worker.runOnce()).toBe(true); // j1 is attempted, fails → still pending (awaiting retry)
    expect((await listJobs(storage.work)).find((j) => j.id === 'j1')!.status).toBe('pending');
    expect(order).toEqual([]); // did not move on to j2 — order preserved

    expect(await worker.runOnce()).toBe(true); // j1 is attempted again, succeeds this time
    expect(order).toEqual(['flaky']);

    expect(await worker.runOnce()).toBe(true); // j1 is now terminal → next up, j2 is processed
    expect(order).toEqual(['flaky', 'second']);
  });

  // Y2 — heartbeat: on a long handler, the lease expiring and letting a second worker take over (the "job
  // double-runs" bug) is prevented by the heartbeat renewing every ttlMs/3.
  // The lease is a row on the STORE's clock, which a fake timer does not move: these cells run on the real clock, with a
  // lease (ttlMs) of 400 ms against a handler of 1200 ms, so a heartbeat tick that is late by 250 ms still keeps it alive.
  it('Y2: short ttl + long handler → heartbeat keeps the lease alive, the second worker cannot take over, the job runs ONCE', async () => {
    const storage = new InMemoryStorage();
    const runs = { n: 0 };
    const handler: JobHandler = async () => {
      runs.n++;
      await new Promise((r) => setTimeout(r, 1200)); // three times the ttl (400)
    };
    // heartbeat option not given → default ON.
    const w1 = createWorker(storage, { t: handler }, { owner: 'w1', ttlMs: 400 });
    const w2 = createWorker(storage, { t: handler }, { owner: 'w2', ttlMs: 400 });
    await enqueue(storage.work, 't', {}, { id: 'j' });

    const w1p = w1.runOnce();
    await new Promise((r) => setTimeout(r, 50)); // w1 holds the job and is in the handler
    const pokes: Promise<boolean>[] = [];
    const leases: number[] = [];
    for (let i = 0; i < 4; i++) { // pokes at ~350/650/950/1250 ms: the first lease would have ended at 400
      await new Promise((r) => setTimeout(r, i === 0 ? 300 : 300));
      const lease = await leaseOf(storage.work, 'job:j'); // explicit lease check, from the store's row
      if (i < 3) {
        expect(lease?.owner, `poke ${i}`).toBe('w1');
        expect(lease!.expiresAt, `poke ${i}`).toBeGreaterThan(Date.now()); // the heartbeat keeps extending it
        leases.push(lease!.expiresAt);
      }
      pokes.push(w2.runOnce());
    }
    await Promise.all([w1p, ...pokes]);

    expect(leases[2]!, 'the lease end moved: it was renewed, not the first one').toBeGreaterThan(leases[0]!);
    expect(runs.n).toBe(1); // heartbeat kept extending the lease → w2 never took over
    expect((await listJobs(storage.work))[0]!.status).toBe('done');
  }, 15_000);

  // Review finding: if a renewal THROWS (a transient network/store hiccup — NOT a lost lease), the worker used to
  // assume the lease lost by mistake → the job's end was never written even when the handler finished, AND a second
  // worker could RE-RUN the job. Only a renewal answering `lost`, or `maxRenewFailures` throws in a row, revokes the
  // handler's right to run (`lease-lost`); one throw is just logged, and the next tick retries.
  it('Y2: renew throws on the first call (transient error), succeeds afterwards → job runs ONCE, is done, the second worker cannot take over', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const storage = new InMemoryStorage();
      const runs = { n: 0 };
      let revoked: boolean | undefined;
      const handler: JobHandler = async (_p, ctx) => {
        runs.n++;
        await new Promise((r) => setTimeout(r, 1200)); // three times the ttl (400) → several renew ticks happen
        revoked = ctx.signal.aborted;
      };
      const q = (await storeOf(storage.work)).queue;
      let renewCalls = 0;
      const origRenew = q.renewJobLease.bind(q);
      vi.spyOn(q, 'renewJobLease').mockImplementation(async (...args: any[]) => {
        renewCalls++;
        if (renewCalls === 1) throw new Error('transient network error'); // only the FIRST renew throws
        return origRenew(...args);
      });
      const w1 = createWorker(storage, { t: handler }, { owner: 'w1', ttlMs: 400 });
      const w2 = createWorker(storage, { t: handler }, { owner: 'w2', ttlMs: 400 });
      await enqueue(storage.work, 't', {}, { id: 'j' });

      const w1p = w1.runOnce();
      await new Promise((r) => setTimeout(r, 50));
      const pokes: Promise<boolean>[] = [];
      for (let i = 0; i < 4; i++) {
        await new Promise((r) => setTimeout(r, 300));
        // EXPLICIT LEASE CHECK: the lease must still be LIVE and OURS at every poke — this is what the test is
        // really about (the single transient renew error must not orphan the lease).
        if (i < 3) {
          const lease = await leaseOf(storage.work, 'job:j');
          expect(lease?.owner).toBe('w1');
          expect(lease!.expiresAt).toBeGreaterThan(Date.now());
        }
        pokes.push(w2.runOnce()); // w2 sees a live lease → no takeover
      }
      await Promise.all([w1p, ...pokes]);
      expect(await w2.runOnce()).toBe(false); // job is terminal → nothing left for w2 to claim

      expect(renewCalls).toBeGreaterThan(1); // the first renew threw, later ones went through
      expect(runs.n).toBe(1); // despite the transient renew error, the job ran only ONCE (w2 did not take over)
      expect(revoked, 'one throw does not revoke the handler\'s right to run').toBe(false);
      expect((await listJobs(storage.work))[0]!.status).toBe('done');
    } finally {
      warn.mockRestore();
    }
  }, 15_000);

  // The FLAKE'S OTHER HALF, pinned: if renew ticks are actually MISSED long enough for the lease to expire on the
  // store's clock, a takeover is LEGITIMATE and the job body runs again (queue runs are at-least-once; exactly-once
  // applies to the EFFECTS of a durable handler). What must NEVER break in that window is RESULT INTEGRITY: the
  // takeover is one atomic claim (no split-brain), one attempt more is counted, and the job's end is ONE result — the
  // CHANGELOG's "a handler that finished after its worker lost the job makes it `done` at once (a fact), whoever holds
  // it": the second end finds it done and writes nothing more. `maxRenewFailures: 1000` isolates the TTL-expiry path.
  it('lease REALLY expires (missed renews) → takeover is atomic, the job re-runs, the job ends done ONCE with its two attempts', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const storage = new InMemoryStorage();
      const runs: string[] = [];
      const handler: JobHandler = async () => {
        runs.push('start');
        await new Promise((r) => setTimeout(r, 400));
      };
      let renewBroken = true; // while true, every renew throws → the lease is never extended
      const q = (await storeOf(storage.work)).queue;
      const origRenew = q.renewJobLease.bind(q);
      vi.spyOn(q, 'renewJobLease').mockImplementation(async (...args: any[]) => {
        if (renewBroken) throw new Error('transient network error');
        return origRenew(...args);
      });
      const written: string[] = [];
      const origEnd = q.endJob.bind(q);
      vi.spyOn(q, 'endJob').mockImplementation(async (...args: any[]) => {
        const a = await origEnd(...args);
        written.push(`${args[0].ending.kind}:${a}`);
        return a;
      });
      const w1 = createWorker(storage, { t: handler }, { owner: 'w1', ttlMs: 60, maxRenewFailures: 1000 });
      const w2 = createWorker(storage, { t: handler }, { owner: 'w2', ttlMs: 60, maxRenewFailures: 1000 });
      await enqueue(storage.work, 't', {}, { id: 'j' });

      const w1p = w1.runOnce();
      await new Promise((r) => setTimeout(r, 150)); // past the lease end (60): the lease is genuinely stale
      const stale = await leaseOf(storage.work, 'job:j');
      expect(stale?.owner).toBe('w1');
      expect(stale!.expiresAt).toBeLessThan(Date.now()); // proof: EXPIRED, not "stolen"
      renewBroken = false;
      const w2p = w2.runOnce(); // takes the job over (reclaim of the expired lease, then its own take)
      await Promise.all([w1p, w2p]);

      expect(runs.length).toBe(2); // at-least-once: the takeover legitimately re-ran the body
      const [job] = await listJobs(storage.work);
      expect(job!.status).toBe('done');
      expect(job!.attempts, 'the takeover counted one attempt, the stale worker none more').toBe(2);
      expect(written.filter((w) => w.startsWith('done:written')).length, `ONE result (${written.join(', ')})`).toBe(1);
      expect(await leaseOf(storage.work, 'job:j'), 'nobody holds the lease of a finished job').toBeUndefined();
    } finally {
      warn.mockRestore();
    }
  }, 15_000);

  // Phase 8 (review leftover): if renew throws `maxRenewFailures` (default 3) times IN A ROW, the lease is assumed lost: the
  // handler's right to run is revoked (`ctx.signal` aborts, reason `lease-lost`). The job's END is not the worker's
  // account of itself: the CHANGELOG's "a handler that finished after its worker lost the job makes it `done` at once (a
  // fact), whoever holds it" — so the handler that returns is `done` (the old "job stays pending" is gone with the qown fence).
  it('renew THROWING 3 times in a row makes the lease assumed lost → the handler\'s signal aborts (lease-lost); the handler that returns is done', async () => {
    const storage = new InMemoryStorage();
    const runs = { n: 0 };
    let aborted: boolean | undefined;
    let reason: unknown;
    const handler: JobHandler = async (_p, ctx) => {
      runs.n++;
      await new Promise((r) => setTimeout(r, 200)); // much longer than ttlMs (30) → many renew ticks
      aborted = ctx.signal.aborted; reason = ctx.signal.reason;
    };
    const q = (await storeOf(storage.work)).queue;
    let renewCalls = 0;
    vi.spyOn(q, 'renewJobLease').mockImplementation(async () => {
      renewCalls++;
      throw new Error('persistent network error'); // EVERY renew throws
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const worker = createWorker(storage, { t: handler }, { owner: 'w1', ttlMs: 30 });
    await enqueue(storage.work, 't', {}, { id: 'j' });

    await worker.runOnce();

    expect(renewCalls).toBeGreaterThanOrEqual(3); // at least 3 consecutive throws happened
    expect(runs.n).toBe(1); // the handler still ran once
    expect(aborted, 'after 3 throws in a row the right to run is revoked').toBe(true);
    expect(String((reason as { message?: string } | undefined)?.message ?? reason)).toMatch(/lease/i);
    expect((await listJobs(storage.work))[0]!.status).toBe('done'); // it finished: a fact
    warn.mockRestore();
  });

  it('renew fails twice in a row + a success in between resets the counter → the right to run is not revoked', async () => {
    const storage = new InMemoryStorage();
    const runs = { n: 0 };
    let aborted: boolean | undefined;
    const handler: JobHandler = async (_p, ctx) => {
      runs.n++;
      await new Promise((r) => setTimeout(r, 200));
      aborted = ctx.signal.aborted;
    };
    let calls = 0;
    const q = (await storeOf(storage.work)).queue;
    const origRenew = q.renewJobLease.bind(q);
    vi.spyOn(q, 'renewJobLease').mockImplementation(async (...args: any[]) => {
      calls++;
      // Pattern: throw, throw, SUCCESS (counter resets), throw, throw, ... — never 3 IN A ROW.
      if (calls % 3 === 0) return origRenew(...args);
      throw new Error('intermittent transient error');
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const worker = createWorker(storage, { t: handler }, { owner: 'w1', ttlMs: 30 });
    await enqueue(storage.work, 't', {}, { id: 'j' });

    await worker.runOnce();
    warn.mockRestore();

    expect(calls).toBeGreaterThanOrEqual(3);
    expect(runs.n).toBe(1);
    expect(aborted, 'never 3 in a row → the right to run stays').toBe(false);
    expect((await listJobs(storage.work))[0]!.status).toBe('done');
  });

  describe('backpressure: enqueue maxDepth (opt-in)', () => {
    it('if maxDepth is not given (default) the queue grows unbounded — current behavior', async () => {
      const storage = new InMemoryStorage();
      for (let i = 0; i < 5; i++) await enqueue(storage.work, 't', { i }, { id: `j${i}` });
      expect((await listJobs(storage.work)).length).toBe(5);
    });

    it('enqueue passes freely while depth is below maxDepth', async () => {
      const storage = new InMemoryStorage();
      await enqueue(storage.work, 't', {}, { id: 'a' });
      await enqueue(storage.work, 't', {}, { id: 'b' });
      // depth 2, maxDepth 3 → free.
      await expect(enqueue(storage.work, 't', {}, { id: 'c', maxDepth: 3 })).resolves.toBe('c');
      expect((await listJobs(storage.work)).length).toBe(3);
    });

    it('enqueue throws QueueDepthExceededError with an English message once depth reaches maxDepth', async () => {
      const storage = new InMemoryStorage();
      await enqueue(storage.work, 't', {}, { id: 'a' });
      await enqueue(storage.work, 't', {}, { id: 'b' });
      // depth already 2, maxDepth 2 → exceeded (>=).
      await expect(enqueue(storage.work, 't', {}, { id: 'c', maxDepth: 2 })).rejects.toThrow(QueueDepthExceededError);
      await expect(enqueue(storage.work, 't', {}, { id: 'c', maxDepth: 2 })).rejects.toThrow(/queue depth limit exceeded/);
      expect((await listJobs(storage.work)).length).toBe(2); // 'c' was not added
    });
  });

  // Read as fragile once and left alone deliberately, so the next reader does not redo the analysis.
  // The framing "160ms of pokes against a 150ms handler, so 10ms of margin" is the wrong measure:
  // what matters is whether ANY poke lands while the lock is stale, and the stale window runs from
  // the 20ms TTL to the handler's end — about seven of the eight pokes fall inside it. Contention
  // also stretches the handler and the poke interval together, so it widens the window rather than
  // closing it. Measured: twelve runs under 64 busy processes at load ~55, all green.
  it('Y2: heartbeat:false → old behavior (documented risk): on a long handler the TTL expires, the second worker can take over', async () => {
    const storage = new InMemoryStorage();
    const runs = { n: 0 };
    const handler: JobHandler = async () => {
      runs.n++;
      await new Promise((r) => setTimeout(r, 150));
    };
    const w1 = createWorker(storage, { t: handler }, { owner: 'w1', ttlMs: 20, heartbeat: false });
    const w2 = createWorker(storage, { t: handler }, { owner: 'w2', ttlMs: 20, heartbeat: false });
    await enqueue(storage.work, 't', {}, { id: 'j' });

    const w1p = w1.runOnce();
    const pokes: Promise<boolean>[] = [];
    for (let i = 0; i < 8; i++) {
      await new Promise((r) => setTimeout(r, 20));
      pokes.push(w2.runOnce());
    }
    await Promise.all([w1p, ...pokes]);

    // heartbeat off → renew is never called, the TTL (20ms) expires mid-way through the 150ms handler →
    // w2 can take over the stale lock and run the handler ONE MORE TIME (the actual bug, documented).
    expect(runs.n).toBeGreaterThanOrEqual(2);
  });

  // Audit: poll storm — with an empty queue, setInterval(200ms) across 1000 workers led to tens of
  // thousands of queries per second. start()/stop() now use a self-rescheduling setTimeout chain; on an
  // empty poll the interval grows ×2 (backoff default ON), resets to pollMs once a job is claimed, and never overlaps.
  describe('poll backoff (poll storm prevention)', () => {
    it('on an empty queue, consecutive poll intervals grow', async () => {
      const storage = new InMemoryStorage();
      const q = (await storeOf(storage.work)).queue;
      const origTake = q.takeJob.bind(q);
      const times: number[] = [];
      vi.spyOn(q, 'takeJob').mockImplementation((...args: any[]) => {
        times.push(Date.now()); // k5 E: one take per poll
        return (origTake as any)(...args);
      });
      const worker = createWorker(storage, {}, { pollMs: 15, maxPollMs: 120 });
      // Virtual time: the assertion is about tick count and gap ratios, unmeasurable on a loaded machine.
      vi.useFakeTimers();
      try {
        worker.start();
        await vi.advanceTimersByTimeAsync(320); // same number, now virtual
        worker.stop();
      } finally {
        vi.useRealTimers();
      }

      expect(times.length).toBeGreaterThanOrEqual(4); // a few ticks must have happened
      const gaps: number[] = [];
      for (let i = 1; i < times.length; i++) gaps.push(times[i]! - times[i - 1]!);
      expect(gaps[1]!).toBeGreaterThan(gaps[0]! * 1.3); // ×2 growth (loose comparison to allow for jitter)
      expect(gaps[2]!).toBeGreaterThan(gaps[1]! * 1.3);
      expect(Math.max(...gaps)).toBeLessThanOrEqual(120 + 40); // the cap (maxPollMs) is not exceeded
    });

    it('the poll interval resets to pollMs once a job is claimed', async () => {
      const storage = new InMemoryStorage();
      const seen: string[] = [];
      const worker = createWorker(
        storage,
        { t: async (p: any) => void seen.push(p.tag) },
        { pollMs: 10, maxPollMs: 80 },
      );
      // Virtual time: this used to need a widened cap + windows (real-clock DEFLAKE) to survive a
      // loaded machine. On the virtual clock the schedule is exact: ticks land at 10,30,70,150
      // (doubling, capped at 80), so 151ms puts us just past the 4th tick with the interval pinned
      // at the 80ms cap and the next tick due at 230.
      vi.useFakeTimers();
      try {
        worker.start();
        await vi.advanceTimersByTimeAsync(151);
        await enqueue(storage.work, 't', { tag: 'a' }, { id: 'a' });
        // The next tick (due at 230, still at the 80ms cap) must still pick up the job — being
        // backed off doesn't mean claims are missed, only that they wait for the next tick.
        await vi.advanceTimersByTimeAsync(90);
        expect(seen).toContain('a');

        seen.length = 0;
        await enqueue(storage.work, 't', { tag: 'b' }, { id: 'b' });
        // If claiming reset the interval to pollMs (10ms), b is caught within a 30ms window (the
        // next tick after reset is due at most 20ms out). If the interval had stayed pinned at the
        // 80ms cap instead, the next tick would land at 310 — well outside this window — and it wouldn't.
        await vi.advanceTimersByTimeAsync(30);
        expect(seen).toContain('b');
        worker.stop();
      } finally {
        vi.useRealTimers();
      }
    });

    // DETERMINISM: fake timers. The real-time version counted ticks in a 205ms WALL-CLOCK window
    // (pollMs=10, expecting ≥15) — under a stalled event loop the loop simply gets fewer turns
    // (observed: 13) even though the interval logic is correct. On the virtual clock the 10ms
    // interval yields exactly 20 ticks, load-independent.
    it('backoff:false → constant poll interval (old behavior)', async () => {
      vi.useFakeTimers();
      try {
        const storage = new InMemoryStorage();
        const q = (await storeOf(storage.work)).queue;
        const origTake = q.takeJob.bind(q);
        let calls = 0;
        vi.spyOn(q, 'takeJob').mockImplementation((...args: any[]) => {
          calls++; // k5 E: one take per poll
          return (origTake as any)(...args);
        });
        const worker = createWorker(storage, {}, { pollMs: 10, backoff: false });
        worker.start();
        await vi.advanceTimersByTimeAsync(205); // ~20-tick window
        worker.stop();
        expect(calls).toBeGreaterThanOrEqual(15); // ticks at a regular constant interval, no backoff
      } finally {
        vi.useRealTimers();
      }
    });

    it('no overlap: a new tick does not start while a slow poll is still running', async () => {
      const storage = new InMemoryStorage();
      const q = (await storeOf(storage.work)).queue;
      const origList = q.takeJob.bind(q);
      let active = 0;
      let maxActive = 0;
      vi.spyOn(q, 'takeJob').mockImplementation(async (...args: any[]) => {
        active++;
        maxActive = Math.max(maxActive, active);
        const res = await (origList as any)(...args);
        await new Promise((r) => setTimeout(r, 60)); // artificially slow down each tick
        active--;
        return res;
      });
      const worker = createWorker(storage, {}, { pollMs: 10 });
      worker.start();
      await new Promise((r) => setTimeout(r, 200));
      worker.stop();
      expect(maxActive).toBeLessThanOrEqual(1); // two ticks never entered the store concurrently
    });
  });

  // Queue retry/dead-letter: re-enqueue a failed (qfail) job with its original type/payload.
  describe('retryJob', () => {
    it('re-enqueues a dead-letter (qfail) job as a new job; the old record/qfail is UNCHANGED', async () => {
      const storage = new InMemoryStorage();
      const worker = createWorker(storage, { t: async () => { throw new Error('always fails'); } }, { maxAttempts: 2 });
      await enqueue(storage.work, 't', { amount: 7 }, { id: 'j1' });
      await worker.runOnce(); // attempt 1 → pending
      await worker.runOnce(); // attempt 2 → reached maxAttempts → qfail (dead-letter)
      expect((await listJobs(storage.work)).find((j) => j.id === 'j1')!.status).toBe('failed');

      const newId = await retryJob(storage.work, 'j1');
      expect(newId).toBeTruthy();
      expect(newId).not.toBe('j1'); // append-only: the same id was not reused, a new record was opened

      const jobs = await listJobs(storage.work);
      expect(jobs.find((j) => j.id === 'j1')!.status).toBe('failed'); // the old dead-letter record REMAINS
      const fresh = jobs.find((j) => j.id === newId);
      expect(fresh).toMatchObject({ type: 't', status: 'pending', attempts: 0 }); // the new copy is fresh/pending

      // the new job can be processed normally (the worker recognizes it, the original payload is preserved)
      const runs: unknown[] = [];
      const worker2 = createWorker(storage, { t: async (p: any) => void runs.push(p) });
      expect(await worker2.runOnce()).toBe(true);
      expect(runs).toEqual([{ amount: 7 }]);
    });

    it('a pending/locked job is not retried (double-run protection) → no-op (null)', async () => {
      const storage = new InMemoryStorage();
      await enqueue(storage.work, 't', {}, { id: 'j1' }); // never ran → status pending
      expect(await retryJob(storage.work, 'j1')).toBeNull();
      expect((await listJobs(storage.work)).length).toBe(1); // a second copy was NOT OPENED
    });

    it('a done job is not retried → no-op (null)', async () => {
      const storage = new InMemoryStorage();
      const worker = createWorker(storage, { t: async () => {} });
      await enqueue(storage.work, 't', {}, { id: 'j1' });
      await worker.runOnce(); // done
      expect((await listJobs(storage.work))[0]!.status).toBe('done');
      expect(await retryJob(storage.work, 'j1')).toBeNull();
      expect((await listJobs(storage.work)).length).toBe(1);
    });

    it('a nonexistent job id → no-op (null)', async () => {
      const storage = new InMemoryStorage();
      expect(await retryJob(storage.work, 'nonexistent-id')).toBeNull();
    });
  });
});
