// Plan A8's behaviour tests, ONLY for the rules today's scheduler does not have (the owner's tests policy): a
// canceled fire and a deleted run end the fire and the calendar goes on (F6, J3); the entry is counted before the
// run and a fire past `max_attempts` entries is given up with its run canceled (TR14, SP1, SN4); a failed run seen at
// the continuation is the retry outcome without running (TR3) and the epoch tells a fresh failure (SP15); two runners
// of one fire, the second fences the first (J1); the one-shot floor (S2, F3, U3) and the `done` sweep of one-shots
// only (SR9); a fire's run held against `purgeRun` with the owner kind, its `trigger_fires` row going with the run
// (B19, BL6–BL8, BL13); remove and replace cancel the born run and its delegated children (BL9, F1, S6); "release
// held runs" (N7); the reads of §9g.2 (6) and (10) against rows written by the new store's own writes; isolation.
import { expect } from 'vitest';
import { user } from '../../../src/contract/identity.js';
import { RunHeldByOwnerError, TriggerDefinitionConflictError } from '../../../src/store/errors.js';
import { continueDecision } from '../../../src/store/scheduler/rules.js';
import { eachLeg } from '../owners/fixture.js';
import { child, setFlag } from '../cancel/fixture.js';
import { setRunState } from '../admission/fixture.js';
import { admitRun } from '../tool-calls/fixture.js';
import { O, ageRows, birth, countRows, deleteRow, entered, every, hold, oneShot, read, ref, register, runRow, setAgo, triggerRow, withScheduler } from './fixture.js';

eachLeg('scheduler: the rules of A8', (leg, it) => {
  it('a fire is born once, its run held by the fire, its occurrence read back by scheduledForOf', () => withScheduler(leg, async (s) => {
    expect(await register(s)).toEqual({ outcome: 'inserted' });
    const due = await s.scheduler.dueTriggers();
    expect(due.map((r) => r.triggerId)).toEqual(['t']);
    const h = await hold(s);
    expect(await s.scheduler.dueTriggers()).toEqual([]);
    const b = await birth(s, h);
    expect(b.kind).toBe('born');
    if (b.kind !== 'born') return;
    expect(b.runId).toBe(`sched:~o~${O}:ann:t:0`);
    expect(await runRow(s, b.runId)).toMatchObject({ held_by_owner: true });
    const at = await s.scheduler.scheduledForOf({ orgId: O, runId: b.runId });
    expect(at).toBe(b.seen.slot ? (await read(s)).slotMs : undefined);
    expect(await s.scheduler.scheduledForOf({ orgId: 'other', runId: b.runId })).toBeUndefined();
  }));

  it('completed: the calendar goes on from the frozen resume_at, the run goes back to retention', () => withScheduler(leg, async (s) => {
    await register(s);
    const f = await entered(s);
    const before = await read(s);
    await setRunState(s, O, f.runId, { outcome: 'completed' });
    const c = await s.scheduler.commitFire({ ref: ref(), token: f.hold.token, seen: f.seen, outcome: { kind: 'completed' } });
    expect(c).toEqual({ kind: 'committed', as: 'completed', status: 'pending' });
    const after = await read(s);
    expect(after).toMatchObject({ fireCount: 1, attempts: 0, fireEntries: 0, slotBorn: false, bornNext: null, fireToken: null, nextRunAtMs: before.resumeAtMs });
    expect(await runRow(s, f.runId)).toMatchObject({ held_by_owner: false });
  }));

  it('F6, J3: a canceled run and a deleted run end the fire without an attempt; a one-shot becomes canceled', () => withScheduler(leg, async (s) => {
    await register(s, ref(O, 'a'), oneShot(Date.now() - 5000));
    const f = await entered(s, ref(O, 'a'));
    await setRunState(s, O, f.runId, { outcome: 'canceled' });
    const b = await birth(s, f.hold);
    expect(b).toMatchObject({ kind: 'continued', decision: 'commit-canceled' });
    const c = await s.scheduler.commitFire({ ref: ref(O, 'a'), token: f.hold.token, seen: f.seen, outcome: { kind: 'canceled' } });
    expect(c).toMatchObject({ kind: 'committed', status: 'canceled' });
    expect(await triggerRow(s, ref(O, 'a'))).toMatchObject({ status: 'canceled', attempts: 0, last_error: "the fire's run was canceled" });

    await register(s, ref(O, 'b'));
    const g = await entered(s, ref(O, 'b'));
    await s.scheduler.releaseFire({ ref: ref(O, 'b'), token: g.hold.token });
    // The run is deleted (a release-held and retention): the continuation reads no `runs` row.
    expect((await s.scheduler.releaseHeldRuns({ orgId: O, owner: 'scheduler', runIds: [g.runId] })).refused).toEqual([g.runId]);
    await deleteRow(s, 'runs', { org_id: O, run_id: g.runId });
    const h2 = await hold(s, ref(O, 'b'));
    const b2 = await birth(s, h2);
    expect(b2).toMatchObject({ kind: 'continued', decision: 'commit-run-deleted' });
    if (b2.kind !== 'continued') return;
    expect(await s.scheduler.commitFire({ ref: ref(O, 'b'), token: h2.token, seen: b2.seen, outcome: { kind: 'run-deleted' } })).toMatchObject({ kind: 'committed', status: 'pending' });
    expect(await triggerRow(s, ref(O, 'b'))).toMatchObject({ status: 'pending', fire_count: 1, attempts: 0, slot_born: false });
    expect((await triggerRow(s, ref(O, 'b')))!.last_error).toMatch(/run_deleted/);
  }));

  it('TR14, SP1, SN4: the entries are counted; past max_attempts entries the fire is given up and its run canceled, the trigger stays', () => withScheduler(leg, async (s) => {
    await register(s, ref(), every({ maxAttempts: 2 }));
    let f = await entered(s);
    for (let i = 0; i < 2; i++) {
      // The process dies: the hold is freed by the operator's release, the next poll continues the run.
      expect(await s.scheduler.releaseFireHold({ ref: ref() })).toBe('released');
      await setAgo(s, 'triggers', { org_id: O, trigger_id: 't' }, 'next_run_at', 1000);
      const h = await hold(s);
      const b = await birth(s, h);
      expect(b).toMatchObject({ kind: 'continued', decision: 'enter' });
      if (b.kind !== 'continued') return;
      const e = await s.scheduler.countEntry({ ref: ref(), token: h.token, seen: b.seen, attemptEpoch: b.attemptEpoch! });
      if (i === 0) { expect(e.kind).toBe('entered'); if (e.kind === 'entered') f = { hold: h, runId: f.runId, seen: e.seen }; continue; }
      expect(e).toEqual({ kind: 'limit' });
      const c = await s.scheduler.commitFire({ ref: ref(), token: h.token, seen: b.seen, outcome: { kind: 'give-up' } });
      expect(c).toMatchObject({ kind: 'committed', as: 'give-up', status: 'pending', canceledRun: f.runId });
    }
    expect(await triggerRow(s)).toMatchObject({ status: 'pending', fire_count: 1, attempts: 0, fire_entries: 0, fires_given_up: 1, slot_born: false });
    expect(await runRow(s, f.runId)).toMatchObject({ held_by_owner: false, outcome: 'canceled' });
  }));

  it('TR3, SP15: a failure seen at the continuation is committed as the retry without running; the epoch tells it from the old one', () => withScheduler(leg, async (s) => {
    expect(continueDecision({ outcome: 'failed', attemptEpoch: 3 }, 'continue', 2)).toBe('commit-retry');
    expect(continueDecision({ outcome: 'failed', attemptEpoch: 2 }, 'continue', 2)).toBe('enter');
    expect(continueDecision({ outcome: 'failed', attemptEpoch: 3 }, 'continue', null)).toBe('enter');
    expect(continueDecision({ outcome: 'failed', attemptEpoch: 9 }, 'retry', 2)).toBe('enter');
    expect(continueDecision(undefined, 'continue', 2)).toBe('commit-run-deleted');
    await register(s);
    const f = await entered(s);
    await setRunState(s, O, f.runId, { outcome: 'failed' });
    expect(await s.scheduler.releaseFireHold({ ref: ref() })).toBe('released');
    await setAgo(s, 'triggers', { org_id: O, trigger_id: 't' }, 'next_run_at', 1000);
    const h = await hold(s);
    const b = await birth(s, h);
    expect(b).toMatchObject({ kind: 'continued', decision: 'commit-retry' });
    if (b.kind !== 'continued') return;
    // A person resumed the run first (its outcome cleared): the conditional commit rolls back.
    await setRunState(s, O, f.runId, { outcome: null });
    expect(await s.scheduler.commitFire({ ref: ref(), token: h.token, seen: b.seen, outcome: { kind: 'retry', error: 'x', backoffMs: 1000, entered: false } })).toEqual({ kind: 'moved' });
    await setRunState(s, O, f.runId, { outcome: 'failed' });
    expect(await s.scheduler.commitFire({ ref: ref(), token: h.token, seen: b.seen, outcome: { kind: 'retry', error: 'x', backoffMs: 1000, entered: false } }))
      .toMatchObject({ kind: 'committed', as: 'retry' });
    expect(await triggerRow(s)).toMatchObject({ attempts: 1, born_next: 'retry', slot_born: true, fire_count: 0 });
  }));

  it('J1: a second runner let in by the operator\'s release fences the first: the first runner\'s commit and renewal lose', () => withScheduler(leg, async (s) => {
    await register(s);
    const first = await entered(s, ref(), { processId: 'p1' });
    expect(await s.scheduler.releaseFireHold({ ref: ref() })).toBe('released');
    await setAgo(s, 'triggers', { org_id: O, trigger_id: 't' }, 'next_run_at', 1000);
    const second = await entered(s, ref(), { processId: 'p2' });
    expect(await s.scheduler.renewFire({ ref: ref(), token: first.hold.token, ttlMs: 30_000 })).toBe(false);
    expect(await s.scheduler.commitFire({ ref: ref(), token: first.hold.token, seen: first.seen, outcome: { kind: 'completed' } })).toEqual({ kind: 'lost' });
    expect(await s.scheduler.commitFire({ ref: ref(), token: second.hold.token, seen: second.seen, outcome: { kind: 'completed' } })).toMatchObject({ kind: 'committed' });
    expect(await triggerRow(s)).toMatchObject({ fire_count: 1 });
  }));

  it('the reclaim pass frees a dead process\'s hold and an expired hold that names no process, with the crash backoff', () => withScheduler(leg, async (s) => {
    await register(s, ref(O, 'a'));
    await register(s, ref(O, 'b'));
    const a = await entered(s, ref(O, 'a'), { processId: 'dead' });
    await hold(s, ref(O, 'b'));
    await ageRows(s, 'triggers', { org_id: O, trigger_id: 'b' }, 'fire_expires_at', 3_600_000);
    const r = await s.scheduler.reclaimFires({ isDead: async (p) => p === 'dead', crashBackoffMs: () => 3_600_000 });
    expect(r.freed.map((x) => x.triggerId).sort()).toEqual(['a', 'b']);
    // A crash re-entry waits its backoff: `a` was entered, so it is not due again at once.
    expect((await s.scheduler.dueTriggers()).map((x) => x.triggerId)).toEqual(['b']);
    expect((await read(s, ref(O, 'a'))).slotBorn).toBe(true);
    expect(await s.scheduler.renewFire({ ref: ref(O, 'a'), token: a.hold.token, ttlMs: 1000 })).toBe(false);
  }));

  it('S2, F3, U3: once a done horizon swept, a one-shot older than it is registered done and missed; the floor only rises by the command', () => withScheduler(leg, async (s) => {
    await expect(s.scheduler.sweepTriggers({ orgId: O, doneHorizonMs: 1000 })).rejects.toThrow(/one hour/);
    // Before any sweep: a passed one-shot fires once (KEEP 8).
    expect(await register(s, ref(O, 'old'), oneShot(Date.now() - 10 * 3_600_000))).toEqual({ outcome: 'inserted' });
    // A done one-shot and a done recurring trigger (the upgrade's), both finished long ago.
    await register(s, ref(O, 'gone'), oneShot(Date.now() - 50 * 3_600_000));
    const f = await entered(s, ref(O, 'gone'));
    await s.scheduler.commitFire({ ref: ref(O, 'gone'), token: f.hold.token, seen: f.seen, outcome: { kind: 'completed' } });
    await register(s, ref(O, 'rec'));
    await s.scheduler.removeTrigger({ orgId: O, ownerKey: 'ann', triggerId: 'rec' });
    await ageRows(s, 'triggers', { org_id: O }, 'finished_at', 40 * 3_600_000);
    expect(await s.scheduler.sweepTriggers({ orgId: O, doneHorizonMs: 2 * 3_600_000 })).toBe(2);
    expect(await countRows(s, 'triggers', { org_id: O, trigger_id: 'gone' })).toBe(0);
    expect(await register(s, ref(O, 'gone'), oneShot(Date.now() - 50 * 3_600_000))).toEqual({ outcome: 'missed' });
    expect(await triggerRow(s, ref(O, 'gone'))).toMatchObject({ status: 'done' });
    expect(await register(s, ref(O, 'soon'), oneShot(Date.now() - 1000))).toEqual({ outcome: 'inserted' });
    expect(await s.scheduler.raiseDoneFloor({ ms: 1_000 }).catch((e: Error) => e.name)).toBe('StoreValueError');
    expect(await s.scheduler.raiseDoneFloor({ ms: 100 * 3_600_000 })).toBe(true);
    expect(await s.scheduler.raiseDoneFloor({ ms: 10 * 3_600_000 })).toBe(false);
  }));

  it('B19, BL6–BL8, BL13: purgeRun of a fire\'s run is refused with the owner kind; after the fire ends it goes, its trigger_fires row with it', () => withScheduler(leg, async (s) => {
    await register(s);
    const f = await entered(s);
    const err = await s.cancel.purgeRun({ orgId: O, runId: f.runId }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RunHeldByOwnerError);
    expect((err as RunHeldByOwnerError).held).toEqual([{ runId: f.runId, owner: 'fire' }]);
    expect(await countRows(s, 'trigger_fires', { org_id: O, run_id: f.runId })).toBe(1);
    await setRunState(s, O, f.runId, { outcome: 'completed' });
    await s.scheduler.commitFire({ ref: ref(), token: f.hold.token, seen: f.seen, outcome: { kind: 'completed' } });
    expect((await s.cancel.purgeRun({ orgId: O, runId: f.runId })).deleted).toEqual([f.runId]);
    expect(await countRows(s, 'trigger_fires', { org_id: O, run_id: f.runId })).toBe(0);
    // BL13: retention of the next fire's ended run leaves no `trigger_fires` row.
    await setAgo(s, 'triggers', { org_id: O, trigger_id: 't' }, 'next_run_at', 1000);
    const g = await entered(s);
    await setRunState(s, O, g.runId, { outcome: 'completed' });
    await s.scheduler.commitFire({ ref: ref(), token: g.hold.token, seen: g.seen, outcome: { kind: 'completed' } });
    for (const col of ['ended_at', 'last_activity_at']) await setAgo(s, 'runs', { org_id: O, run_id: g.runId }, col, 10 * 86_400_000);
    await s.cancel.sweepRuns({ orgId: O, olderThanMs: 86_400_000, tombstoneTtlMs: 86_400_000 });
    expect(await countRows(s, 'runs', { org_id: O, run_id: g.runId })).toBe(0);
    expect(await countRows(s, 'trigger_fires', { org_id: O })).toBe(0);
  }));

  it('BL9, F1, S6: remove and replace cancel the born run, then its delegated children; a removed trigger re-registered is a new pending one', () => withScheduler(leg, async (s) => {
    await register(s);
    const f = await entered(s);
    await child(s, O, `${f.runId}.c`, f.runId, f.runId);
    const r = await s.scheduler.removeTrigger({ orgId: O, ownerKey: 'ann', triggerId: 't' });
    expect(r).toEqual({ removed: true, canceledRun: f.runId });
    expect(await runRow(s, f.runId)).toMatchObject({ held_by_owner: false, outcome: 'canceled' });
    expect(await runRow(s, `${f.runId}.c`)).toMatchObject({ outcome: 'canceled' });
    expect(await s.scheduler.commitFire({ ref: ref(), token: f.hold.token, seen: f.seen, outcome: { kind: 'completed' } })).toEqual({ kind: 'lost' });
    expect(await register(s)).toEqual({ outcome: 'revived' });
    expect(await triggerRow(s)).toMatchObject({ status: 'pending', fire_count: 0, slot_born: false });

    const g = await entered(s);
    await expect(register(s, ref(), every({ everyMs: 5000 }))).rejects.toBeInstanceOf(TriggerDefinitionConflictError);
    // The error names what differs, as today's message does: the schedule first, then the fields.
    await expect(register(s, ref(), every({ everyMs: 5000, workflowName: 'other', maxAttempts: 9 }))).rejects.toMatchObject({
      detail: { differs: ['the every value', 'name', 'maxAttempts'] },
      message: expect.stringContaining('(differs in the every value, name, maxAttempts)'),
    });
    await expect(register(s, ref(), oneShot(5000))).rejects.toMatchObject({ detail: { differs: expect.arrayContaining(['the schedule (every → at)']) } });
    expect(await register(s, ref(), every({ everyMs: 5000 }), { ifExists: 'keep' })).toEqual({ outcome: 'kept' });
    expect(await register(s, ref(), every({ everyMs: 5000 }), { ifExists: 'replace' })).toEqual({ outcome: 'replaced', canceledRun: g.runId });
    expect(await runRow(s, g.runId)).toMatchObject({ held_by_owner: false, outcome: 'canceled' });
    expect(await s.scheduler.commitFire({ ref: ref(), token: g.hold.token, seen: g.seen, outcome: { kind: 'completed' } })).toEqual({ kind: 'lost' });
    // A replace leaves the hold as it was: the lost commit releases it (statement 6).
    expect(await s.scheduler.releaseFire({ ref: ref(), token: g.hold.token })).toBe(true);
    // NEVER COLLIDES (S3): the revived row kept `fire_count` 0, so its fire skipped the removed one's id; the replace
    // keeps `fire_count` too, and its next fire skips the replaced one's.
    expect(g.runId).toBe(`sched:~o~${O}:ann:t:1`);
    expect(await triggerRow(s)).toMatchObject({ fire_count: 1, slot_born: false, status: 'pending' });
    const n = await entered(s);
    expect(n.runId).toBe(`sched:~o~${O}:ann:t:2`);
  }));

  it('N7: "release held runs" is refused while the fire is live and clears the flag otherwise', () => withScheduler(leg, async (s) => {
    await register(s);
    const f = await entered(s);
    expect(await s.scheduler.releaseHeldRuns({ orgId: O, owner: 'scheduler' })).toEqual({ released: [], refused: [f.runId] });
    // A fire's run whose trigger has no fire in flight (its package's rows gone): the flag is cleared.
    await admitRun(s, O, `sched:~o~${O}:ann:x:0`, { caller: user('ann', O), kind: 'workflow', startedBy: 'fire' });
    await setFlag(s, O, `sched:~o~${O}:ann:x:0`, 'held_by_owner', true);
    expect(await s.scheduler.releaseHeldRuns({ orgId: O, owner: 'scheduler' })).toEqual({ released: [`sched:~o~${O}:ann:x:0`], refused: [f.runId] });
    expect(await runRow(s, `sched:~o~${O}:ann:x:0`)).toMatchObject({ held_by_owner: false });
    // The queue's owner: a held run with no live job is released; with one, refused.
    await admitRun(s, O, 'r-q');
    await s.queue.enqueueJob({ orgId: O, ownerKind: 'staff', jobId: 'j', kind: 'mail', payload: 1, runId: 'r-q' });
    expect(await s.scheduler.releaseHeldRuns({ orgId: O, owner: 'queue' })).toEqual({ released: [], refused: ['r-q'] });
    await s.queue.cancelJob({ orgId: O, jobId: 'j' });
    await setFlag(s, O, 'r-q', 'held_by_owner', true);
    expect(await s.scheduler.releaseHeldRuns({ orgId: O, owner: 'queue' })).toEqual({ released: ['r-q'], refused: [] });
  }));

  it('§9g.2 (6): the list from rows the new store wrote: removed rows absent, deferrals absent at 0, lastError only when failed, sorted by the rebuilt id', () => withScheduler(leg, async (s) => {
    await register(s, ref('', 'sys', ''), every({ ownerKind: 'unknown' }));
    await register(s, ref(O, 'b'));
    await register(s, ref(O, 'gone'));
    await s.scheduler.removeTrigger({ orgId: O, ownerKey: 'ann', triggerId: 'gone' });
    const f = await entered(s, ref(O, 'b'));
    await s.scheduler.commitFire({ ref: ref(O, 'b'), token: f.hold.token, seen: f.seen, outcome: { kind: 'busy-skip', at: { plusMs: 60_000 } } });
    const list = await s.scheduler.listTriggers();
    expect(list.map((x) => x.id)).toEqual(['sys', `~o~${O}:ann:b`].sort((a, b) => a.localeCompare(b)));
    const b = list.find((x) => x.id !== 'sys')!;
    expect(b).toMatchObject({ status: 'pending', deferrals: 1, resourceId: 'ann', orgId: O, misfire: 'latest', kind: 'every', value: 60_000 });
    expect(b.lastDeferralAt).toBeTypeOf('number');
    const sys = list.find((x) => x.id === 'sys')!;
    expect('deferrals' in sys || 'lastError' in sys || 'resourceId' in sys || 'orgId' in sys).toBe(false);
  }));

  it('isolation: one trigger id in two organizations and in the root scope never mix', () => withScheduler(leg, async (s) => {
    for (const o of [O, 'org-2', '']) await register(s, ref(o, 't', o === '' ? '' : 'ann'), every({ ownerKind: o === '' ? 'unknown' : 'user' }));
    const f = await entered(s, ref(O));
    expect(await s.scheduler.commitFire({ ref: ref('org-2'), token: f.hold.token, seen: f.seen, outcome: { kind: 'completed' } })).toEqual({ kind: 'lost' });
    await s.scheduler.pauseTrigger({ orgId: 'org-2', ownerKey: 'ann', triggerId: 't' });
    expect((await read(s, ref(O))).status).toBe('pending');
    expect((await read(s, ref('', 't', ''))).status).toBe('pending');
    expect(await s.scheduler.scheduledForOf({ orgId: 'org-2', runId: f.runId })).toBeUndefined();
    expect((await s.scheduler.releaseHeldRuns({ orgId: 'org-2', owner: 'scheduler' })).refused).toEqual([]);
    expect(await s.scheduler.sweepTriggers({ orgId: 'org-2', failedHorizonMs: 0 })).toBe(0);
    expect(await countRows(s, 'triggers', {})).toBe(3);
  }));
});
