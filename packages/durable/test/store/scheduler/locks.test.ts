// THE LOCK ORDER of the scheduler's transactions (plan A8, §2.8 "Lock record"; design §5 LOCK ORDER, ruling S7, F4,
// X1, R13): the trigger row FIRST, then the owner's mark (shared), then `runs`; remove, replace and the give-up: the
// trigger row, the born run's caller's lock row (`run_holds`), its `runs` row, then THE ENDING PACKAGE's rows. No
// transaction locks a `runs` row (or a mark) and then a trigger row. Read from A1's lock record, on every store.
import { expect } from 'vitest';
import { observeLocks, type Store } from '../../../src/store/port.js';
import type { LockEntry } from '../../../src/store/lock-record.js';
import { setRunState } from '../admission/fixture.js';
import { eachLeg } from '../owners/fixture.js';
import { O, birth, entered, every, hold, read, ref, register, setAgo, withScheduler } from './fixture.js';

async function locksOf(s: Store, label: string, fn: () => Promise<unknown>): Promise<string[]> {
  const obs = observeLocks(s);
  try { await fn(); } finally { obs.stop(); }
  const t = obs.transactions.filter((x) => x.label === label && x.outcome === 'committed');
  expect(t.length, `${label} committed`).toBeGreaterThanOrEqual(1);
  return t[0]!.locks.map((l: LockEntry) => `${l.table}:${l.mode === 'shared' ? 'S' : 'X'}`).filter((x, i, a) => i === 0 || a[i - 1] !== x);
}

/** The trigger row is first and never taken after a mark or a `runs` row; then the tables in the order given. */
function inOrder(locks: string[], order: readonly string[]): void {
  expect(locks[0]).toBe('triggers:X');
  expect(locks.filter((l) => l.startsWith('triggers:')).length, locks.join(' ')).toBe(1);
  const firsts = order.map((tb) => locks.findIndex((l) => l.startsWith(`${tb}:`)));
  expect(firsts.every((i) => i >= 0), locks.join(' ')).toBe(true);
  expect([...firsts].sort((a, b) => a - b), locks.join(' ')).toEqual(firsts);
}

eachLeg('scheduler: the lock order', (leg, it) => {
  it('registration, the birth, the commit: trigger row → the marks → runs', () => withScheduler(leg, async (s) => {
    const reg = await locksOf(s, 'scheduler.registerTrigger', () => register(s));
    inOrder(reg, ['triggers', 'subjects', 'organizations']);
    const h = await hold(s);
    const b = await locksOf(s, 'scheduler.birthFire', () => birth(s, h));
    inOrder(b, ['triggers', 'subjects', 'organizations', 'runs', 'trigger_fires']);
    expect(b.some((l) => l.startsWith('run_holds'))).toBe(false);
    await s.scheduler.releaseFire({ ref: ref(), token: h.token });
    await setAgo(s, 'triggers', { org_id: O, trigger_id: 't' }, 'next_run_at', 1000);
    const f = await entered(s);
    await setRunState(s, O, f.runId, { outcome: 'completed' });
    inOrder(await locksOf(s, 'scheduler.commitFire', () => s.scheduler.commitFire({ ref: ref(), token: f.hold.token, seen: f.seen, outcome: { kind: 'completed' } })), ['triggers', 'runs']);
  }));

  it('remove, replace and the give-up: trigger row → the caller\'s lock row → runs → THE ENDING PACKAGE', () => withScheduler(leg, async (s) => {
    await register(s, ref(O, 'a'));
    await entered(s, ref(O, 'a'));
    inOrder(await locksOf(s, 'scheduler.removeTrigger', () => s.scheduler.removeTrigger({ orgId: O, ownerKey: 'ann', triggerId: 'a' })), ['triggers', 'run_holds', 'runs']);
    await register(s, ref(O, 'b'));
    await entered(s, ref(O, 'b'));
    inOrder(await locksOf(s, 'scheduler.registerTrigger', () => register(s, ref(O, 'b'), every({ everyMs: 1234 }), { ifExists: 'replace' })), ['triggers', 'subjects', 'organizations', 'run_holds', 'runs']);
    await register(s, ref(O, 'c'), every({ maxAttempts: 1 }));
    const f = await entered(s, ref(O, 'c'));
    expect(await s.scheduler.releaseFireHold({ ref: ref(O, 'c') })).toBe('released');
    await setAgo(s, 'triggers', { org_id: O, trigger_id: 'c' }, 'next_run_at', 1000);
    const h = await hold(s, ref(O, 'c'));
    const b = await birth(s, h);
    if (b.kind !== 'continued') throw new Error(b.kind);
    expect(await s.scheduler.countEntry({ ref: ref(O, 'c'), token: h.token, seen: b.seen, attemptEpoch: b.attemptEpoch! })).toEqual({ kind: 'limit' });
    const g = await locksOf(s, 'scheduler.commitFire', () => s.scheduler.commitFire({ ref: ref(O, 'c'), token: h.token, seen: (b.seen), outcome: { kind: 'give-up' } }));
    inOrder(g, ['triggers', 'run_holds', 'runs']);
    expect((await read(s, ref(O, 'c'))).firesGivenUp).toBe(1);
    expect(f.runId).toBeTruthy();
  }));
});
