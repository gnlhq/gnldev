// retry combinator — declarative "try N times → fallback" (common workflow retry-config semantics).
// What's tested: success after a transient error, fallback / RetryExhaustedError on exhaustion, the
// attempt counter surviving crash-resume, suspension not consuming an attempt, backoff invocation, replay.
import { describe, it, expect } from 'vitest';
import { workflow, step, retry, RetryExhaustedError, sleep as wfSleep } from '../src/index.js';
import { storeJournal, stepsOf, stepRowOf } from './fixtures/store-journal.js';
import { toJournal } from '../../durable/src/index.js';
import { SqliteStorage } from '../../durable/src/sqlite-storage.js';
import { flows } from '../../durable/test/karar-a/flows.js';
import { child, place } from '../../durable/test/karar-a/spawn.js';

const mkJournal = storeJournal;

const flaky = (failTimes: number, counter: { runs: number }) =>
  step('is', async (n: number) => {
    counter.runs++;
    if (counter.runs <= failTimes) throw new Error(`transient error #${counter.runs}`);
    return n * 2;
  });

describe('retry', () => {
  it('transient error: succeeds on the 2nd attempt; the output is journaled, does not run again on replay', async () => {
    const journal = mkJournal();
    const c = { runs: 0 };
    const wf = workflow<number>().then(retry(flaky(1, c), { attempts: 3 }));
    expect(await wf.run(5, { runId: 'r1', journal })).toBe(10);
    expect(c.runs).toBe(2);
    expect((await stepRowOf(journal, 'r1', 'is'))?.attempts).toBe(1); // 1 failed attempt recorded

    expect(await wf.run(5, { runId: 'r1', journal })).toBe(10); // replay
    expect(c.runs).toBe(2); // the step did NOT run again
  });

  it('fallback runs once exhausted (journaled under its own key) and its output becomes the step output', async () => {
    const journal = mkJournal();
    const c = { runs: 0 };
    const fb = { runs: 0 };
    const wf = workflow<number>().then(
      retry(flaky(99, c), {
        attempts: 2,
        fallback: step('backup', async (n: number) => { fb.runs++; return -n; }),
      }),
    );
    expect(await wf.run(7, { runId: 'r2', journal })).toBe(-7);
    expect(c.runs).toBe(2); // tried exactly `attempts` times
    expect(fb.runs).toBe(1);
    expect((await stepsOf(journal, 'r2')).get('backup')).toBe(-7); // fallback journaled separately

    expect(await wf.run(7, { runId: 'r2', journal })).toBe(-7); // replay: neither runs again
    expect(c.runs).toBe(2);
    expect(fb.runs).toBe(1);
  });

  // The fallback's output is stored under the RETRIED step's id, so the record alone could not say
  // which of the two produced it: a "charged via provider A" step read identically whether it worked
  // first time or failed twice and landed on provider B. `:attempts` sitting next to it does not
  // close that — on a backend with `incrBy` the counter lives in a counter map rather than the
  // field, so a reader that only calls `get` sees nothing.
  it('records that the output came from the fallback, readable with a plain get', async () => {
    const journal = mkJournal();
    const c = { runs: 0 };
    const wf = workflow<number>().then(
      retry(flaky(99, c), { attempts: 2, fallback: step('backup', async (n: number) => -n) }),
    );
    await wf.run(7, { runId: 'r3', journal });

    expect((await stepsOf(journal, 'r3')).get('is')).toBe(-7);
    const row = await stepRowOf(journal, 'r3', 'is');
    expect(row?.attempts).toBe(2);
    expect(row?.fallbackStepKey).toBe('wf:backup');
  });

  it('a step that succeeded on its own carries no fallback marker — including after a retry', async () => {
    const journal = mkJournal();
    const c = { runs: 0 };
    // Fails once, then succeeds: retried, but the output is the step's own.
    const wf = workflow<number>().then(
      retry(flaky(1, c), { attempts: 3, fallback: step('backup', async (n: number) => -n) }),
    );
    expect(await wf.run(5, { runId: 'r4', journal })).toBe(10);
    expect((await stepRowOf(journal, 'r4', 'is'))?.fallbackStepKey, 'a retry is not a substitution').toBeUndefined();
  });

  it('without a fallback, throws RetryExhaustedError (stepId + attempts + cause)', async () => {
    const journal = mkJournal();
    const c = { runs: 0 };
    const wf = workflow<number>().then(retry(flaky(99, c), { attempts: 3 }));
    const err = await wf.run(1, { runId: 'r3', journal }).catch((e) => e);
    expect(err).toBeInstanceOf(RetryExhaustedError);
    expect(err.stepId).toBe('is');
    expect(err.attempts).toBe(3);
    expect(String(err.cause)).toContain('transient error #3');
    expect(c.runs).toBe(3);
  });

  it('a FAILED run started again gives the step its attempts back; with a fallback it goes through the attempts first', async () => {
    const journal = mkJournal();
    const c = { runs: 0 };
    const wf = workflow<number>().then(retry(flaky(99, c), { attempts: 3 }));
    await wf.run(1, { runId: 'r4', journal }).catch(() => {});
    expect(c.runs).toBe(3);
    // the run ended failed: its next start is a new try, three attempts of its own (never more)
    const err = await wf.run(1, { runId: 'r4', journal }).catch((e) => e);
    expect(err).toBeInstanceOf(RetryExhaustedError);
    expect(c.runs).toBe(6);

    const journal2 = mkJournal();
    const c2 = { runs: 0 };
    const mk = (withFb: boolean) => workflow<number>().then(
      retry(flaky(99, c2), { attempts: 2, ...(withFb ? { fallback: step('backup', async () => 0) } : {}) }),
    );
    await mk(false).run(1, { runId: 'r5', journal: journal2 }).catch(() => {});
    expect(c2.runs).toBe(2);
    expect(await mk(true).run(1, { runId: 'r5', journal: journal2 })).toBe(0);
    expect(c2.runs).toBe(4); // started again: its two attempts first, then the fallback
  });

  it('crash-resume: after the process died inside an attempt, the consumed attempts are counted — total N is never exceeded', async () => {
    const f = place();
    const first = child(f, 'retry-crash', 'rc');
    expect(await first.ready).toBe('is-3'); // attempts 1 and 2 failed, the third is in flight
    await first.kill();
    expect(f.count('is')).toBe(3);

    const storage = new SqliteStorage(f.file);
    try {
      const journal = toJournal(storage.runs);
      const err = await flows['retry-crash']!(f.io).run(1, { runId: 'rc', journal } as never).catch((e: unknown) => e);
      expect(err).toMatchObject({ name: 'RetryExhaustedError' }); // the built package's class
      // two attempts had failed before the process died (the third never ended): the resume has the other three, not five again
      expect(f.count('is') - 3).toBe(3);
      expect(await stepRowOf(journal, 'rc', 'is')).toMatchObject({ attempts: 5 });
    } finally { await storage.close(); }
  });

  it('suspension (sleep) does NOT consume an attempt: the suspend propagates as-is, the counter does not increase', async () => {
    const journal = mkJournal();
    const wf = workflow<number>().then(retry(wfSleep('wait', Date.now() + 60_000) as any, { attempts: 2 }));
    const res = await wf.runResumable(1, { runId: 'r6', journal });
    expect(res.status).toBe('suspended');
    expect((await stepRowOf(journal, 'r6', 'wait'))?.attempts ?? 0).toBe(0); // counter was NEVER written
  });

  it('backoff: the function is called with the attempt index after each failed attempt (except the last)', async () => {
    const journal = mkJournal();
    const c = { runs: 0 };
    const seen: number[] = [];
    const wf = workflow<number>().then(
      retry(flaky(99, c), { attempts: 3, backoffMs: (a) => { seen.push(a); return 0; } }),
    );
    await wf.run(1, { runId: 'r7', journal }).catch(() => {});
    expect(seen).toEqual([1, 2]); // not expected after the 3rd attempt (exhaustion)
  });

  it('attempts < 1 → early and clear error', () => {
    expect(() => retry(step('x', async () => 1), { attempts: 0 })).toThrow(/attempts >= 1/);
  });
});
