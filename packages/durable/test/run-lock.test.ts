// M4 — Run-level lock end-to-end: same runId, two concurrent locked runDurable calls →
// one gets RunBusyError, side-effect (charge) stays exactly-once.
//
// The lock is the store's `run_holds` row of kind `lock` (0.18: the journal record `<runId>:lock`), dated and judged
// on the store's clock only: the tests below let real time pass, or age the row, instead of moving a process clock.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { stepCountIs } from 'ai';
import { InMemoryJournal } from '../src/journal.js';
import { runDurable } from '../src/run.js';
import { acquireRunLock } from '../src/run-lock.js';
import { RunBusyError } from '../src/errors.js';
import { createMockModel, countToolResults, toolCallResult, finalTextResult } from './mock.js';
import { ageRunLock, runLockRow } from './fixtures/run-lock-row.js';
import { scopeOf } from '../src/store-scope.js';

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('M4 run-lock', () => {
  it('2 concurrent locked runs → one gets RunBusyError, charge is exactly 1', async () => {
    const journal = new InMemoryJournal();
    const counter = { charges: 0 };
    const tools = () => ({
      charge: {
        execute: async () => {
          counter.charges++;
          await new Promise((r) => setTimeout(r, 15)); // stretch the work a bit → keep the lock held
          return { charged: 20 };
        },
      },
    });
    const model = () =>
      createMockModel(async ({ prompt }: any) =>
        countToolResults(prompt) === 0
          ? toolCallResult('charge', 'call-c', { amount: 20 })
          : finalTextResult('done'),
      );
    const opts = () => ({
      runId: 'r',
      journal,
      model: model(),
      tools: tools(),
      stopWhen: stepCountIs(6),
      prompt: 'x',
      lock: { owner: 'w', ttlMs: 5000 },
    });

    const settled = await Promise.allSettled([runDurable(opts() as any), runDurable(opts() as any)]);
    const busy = settled.filter(
      (s) => s.status === 'rejected' && (s as PromiseRejectedResult).reason instanceof RunBusyError,
    );
    expect(busy.length).toBe(1); // one was rejected by the lock
    expect(counter.charges).toBe(1); // exactly-once: only the winner ran

    // After the lock is released, the same runId can run again (resume) → charge is still 1.
    const res = await runDurable(opts() as any);
    expect(counter.charges).toBe(1);
    expect(res.text).toContain('done');
  });
});

describe('B4 lock heartbeat (renew mid-run)', () => {
  afterEach(() => { vi.useRealTimers(); });

  // The order is the test's, not a clock's: the run stands in its tool until it is let go, its lock's first life is moved into
  // the past on the store's row, and the heartbeat beats when the test says so. (With a 40 ms life and a 90 ms wait a busy
  // machine beat late, the lock had really expired, and the second worker rightly took it.)
  it.each([['after a beat', true], ['with no beat (the control: such a lock is free)', false]] as const)('a run outlives its lock\'s first life; %s', async (_what, beats) => {
    const ttlMs = 60_000;
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const journal = new InMemoryJournal();
    const admission = (await scopeOf(journal, 'run-lock-test')).store.admission as { renewHold(...a: unknown[]): Promise<boolean> };
    const renew = admission.renewHold.bind(admission);
    const renewals: Array<Promise<boolean>> = [];
    admission.renewHold = (...a) => { const r = renew(...a); renewals.push(r); return r; };
    const counter = { charges: 0 };
    let letGo!: () => void;
    const held = new Promise<void>((r) => { letGo = r; });
    let began!: () => void;
    const inTool = new Promise<void>((r) => { began = r; });
    const tools = { charge: { execute: async () => { counter.charges++; began(); await held; return { charged: 20 }; } } };
    const model = createMockModel(async ({ prompt }: any) =>
      countToolResults(prompt) === 0
        ? toolCallResult('charge', 'call-c', { amount: 20 })
        : finalTextResult('done'),
    );
    const running = runDurable({
      runId: 'r-hb', journal, model, tools, stopWhen: stepCountIs(6), prompt: 'x',
      lock: { owner: 'w', ttlMs },
    } as any);
    await inTool;
    await ageRunLock(journal, 'r-hb', 2 * ttlMs); // its first life has passed; the body has not finished
    if (beats) {
      vi.advanceTimersByTime(ttlMs / 2);
      expect(renewals).toHaveLength(1);
      expect(await renewals[0]).toBe(true);
    }
    const takeover = await acquireRunLock(journal, 'r-hb', 'B', ttlMs);
    if (beats) expect(takeover).toBeNull();
    else expect(takeover).not.toBeNull();
    letGo();
    expect((await running).text).toContain('done');
    expect(counter.charges).toBe(1);
  });
});

describe('M4.2 fencing token', () => {
  it('after takeover, the old owner\'s stale release call is a no-op — does not overwrite the new owner\'s record', async () => {
    const journal = new InMemoryJournal();
    const runId = 'r-fence';

    // A acquires the lock with a short TTL.
    const lockA = await acquireRunLock(journal, runId, 'A', 100);
    expect(lockA).not.toBeNull();

    // TTL expired → B (new owner) takes over; a new fencing token is generated.
    await pause(200);
    const lockB = await acquireRunLock(journal, runId, 'B', 5_000);
    expect(lockB).not.toBeNull();
    expect(lockB!.owner).toBe('B');

    const afterTakeover = await runLockRow(journal, runId);
    expect(afterTakeover?.owner).toBe('B');
    expect(afterTakeover?.token).toBe(lockB!.token);

    // Old owner (A) is now stale — even if it calls release(), it must NOT free B's lock (rejected/no-op).
    await lockA!.release();
    expect(await runLockRow(journal, runId)).toEqual(afterTakeover); // A's release changed nothing

    // B (the new/real owner) can still work: someone else (C) cannot acquire the lock at the same time (B keeps it alive).
    const lockC = await acquireRunLock(journal, runId, 'C', 5_000);
    expect(lockC).toBeNull();

    // When B releases its own lock it is genuinely freed (its own fencing token is valid → its row is deleted).
    await lockB!.release();
    expect(await runLockRow(journal, runId)).toBeUndefined();

    // The now-free lock can be acquired by someone else (D).
    const lockD = await acquireRunLock(journal, runId, 'D', 5_000);
    expect(lockD).not.toBeNull();
    expect(lockD!.owner).toBe('D');
  });

  it('happy path: single owner acquire→release behaves the same (no regression vs pre-fencing behavior)', async () => {
    const journal = new InMemoryJournal();
    const runId = 'r-fence-happy';
    const lock = await acquireRunLock(journal, runId, 'solo', 5_000);
    expect(lock).not.toBeNull();
    await lock!.release();
    expect(await runLockRow(journal, runId)).toBeUndefined(); // released: no row is left
    // Once free, the same runId can be acquired again.
    const reacquired = await acquireRunLock(journal, runId, 'solo2', 5_000);
    expect(reacquired).not.toBeNull();
  });
});

describe('Y2 renew (heartbeat)', () => {
  it('happy path: renew extends the duration, the fencing token DOES NOT CHANGE, the lock stays with the owner', async () => {
    const journal = new InMemoryJournal();
    const runId = 'r-renew';
    const lock = await acquireRunLock(journal, runId, 'A', 100); // 100ms TTL, real clock
    expect(lock).not.toBeNull();
    const before = await runLockRow(journal, runId);

    const ok = await lock!.renew(5_000); // extend the duration a lot
    expect(ok).toBe(true);
    const after = await runLockRow(journal, runId);
    expect(after?.token).toBe(before?.token); // same acquisition — token did NOT CHANGE
    expect(after!.expiresMs).toBeGreaterThan(before!.expiresMs); // duration genuinely extended
    expect(after!.acquiredMs).toBe(before!.acquiredMs); // a renewal moves the expiry only

    // Even though the original 100ms TTL has long since passed (wait 150ms), renew(5000) still keeps it alive → B cannot acquire it.
    await new Promise((r) => setTimeout(r, 150));
    expect(await acquireRunLock(journal, runId, 'B', 5_000)).toBeNull();
  });

  it('on token mismatch (after takeover), renew returns false and does NOT CHANGE the record', async () => {
    const journal = new InMemoryJournal();
    const runId = 'r-renew-stale';
    const lockA = await acquireRunLock(journal, runId, 'A', 100);
    expect(lockA).not.toBeNull();

    // TTL expired → B takes over (new fencing token) — A is now stale.
    await pause(200);
    const lockB = await acquireRunLock(journal, runId, 'B', 5_000);
    expect(lockB).not.toBeNull();
    const afterTakeover = await runLockRow(journal, runId);

    const ok = await lockA!.renew(1_000);
    expect(ok).toBe(false); // a lost lock cannot be renewed
    expect(await runLockRow(journal, runId)).toEqual(afterTakeover); // B's row remained UNTOUCHED
  });
});

// The run's lock releases by ONE statement (delete the row WHERE token = mine): no token check apart from the write,
// so no takeover can land between them. Raced for real: a stale owner's release beside a takeover never frees it.
describe('release beside a takeover (the store\'s run lock)', () => {
  it('a stale owner releasing while another takes over never frees the new owner\'s lock (20 rounds)', async () => {
    const journal = new InMemoryJournal();
    for (let round = 0; round < 20; round++) {
      const runId = `r-race-${round}`;
      const lockA = await acquireRunLock(journal, runId, 'A', 30);
      expect(lockA).not.toBeNull();
      await pause(40); // A's life passes
      const [, lockB] = await Promise.all([lockA!.release(), acquireRunLock(journal, runId, 'B', 5_000)]);
      const row = await runLockRow(journal, runId);
      // Either B took over (and A's release, fenced by its token, left B's row) or A's release landed first and B took
      // the free lock: in both orders B holds it now, with its own token.
      expect(lockB).not.toBeNull();
      expect(row?.token).toBe(lockB!.token);
      await lockB!.release();
    }
  });

  it('a release racing its own in-flight renew frees the lock (no row left)', async () => {
    const journal = new InMemoryJournal();
    const lock = await acquireRunLock(journal, 'r2', 'A', 5_000);
    expect(lock).not.toBeNull();
    const renewing = lock!.renew(10_000); // the heartbeat, not awaited
    await lock!.release();
    await renewing; // landed before the delete (then deleted) or after it (matches nothing): never revives the lock
    expect(await runLockRow(journal, 'r2')).toBeUndefined();
    expect(await acquireRunLock(journal, 'r2', 'B', 5_000)).not.toBeNull();
  });
});
