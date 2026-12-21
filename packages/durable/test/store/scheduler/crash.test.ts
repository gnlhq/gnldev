// Crash at every statement of the scheduler's multi-statement paths (plan A8, §2.8 "Crash"), on every store, by the
// pattern of queue/crash.test.ts: THE STORE LAYER'S FAULT INJECTION stops the operation at statement N, before it is
// sent (`throw`) or after the server ran it (`throw-after`), for EVERY N of the path; the store is closed and the
// database reopened (as after a SIGKILL). The invariant: THE SAME CALL AGAIN gives exactly the rows of a call never
// killed (one birth per fire: exactly-once). N is RECORDED per store from the same call in a scratch organization.
import { expect } from 'vitest';
import type { Store } from '../../../src/store/port.js';
import type { FireHold, TriggerSeen } from '../../../src/store/scheduler/types.js';
import type { Target } from '../harness.js';
import { openRecorded } from '../recorder.js';
import { setRunState } from '../admission/fixture.js';
import { eachLeg } from '../owners/fixture.js';
import { EXTRA, countRows, entered, every, hold, oneShot, read, ref, register, runRow, setAgo, triggerRow } from './fixture.js';

const held = new Map<string, { hold: FireHold; runId: string; seen: TriggerSeen }>();
const holds = new Map<string, FireHold>();

async function state(s: Store, o: string) {
  const t = await triggerRow(s, ref(o));
  const runs = await countRows(s, 'runs', { org_id: o });
  const run = t ? await runRow(s, `sched:~o~${o}:ann:t:0`, o) : undefined;
  return {
    trigger: t ? { ...t, fire_token: t.fire_token !== null, finished_at: t.finished_at !== null, slot: t.slot !== null } : null,
    runs, fires: await countRows(s, 'trigger_fires', { org_id: o }),
    run: run ? { held: run.held_by_owner, outcome: run.outcome, ended: run.ended_at !== null } : null,
    facts: await countRows(s, 'store_facts', { fact_key: 'trigger_done_horizon_min' }),
  };
}

interface Path { readonly name: string; readonly op: string; seed(s: Store, o: string): Promise<void>; call(s: Store, o: string): Promise<unknown> }

const PATHS: readonly Path[] = [
  { name: 'register a new trigger (the insert, the marks, the floor, the guard)', op: 'scheduler.registerTrigger',
    seed: async () => undefined, call: (s, o) => register(s, ref(o), oneShot(Date.now() - 1000)) },
  { name: 'a fire\'s birth (the row, the marks, runs, tombstones, the birth record, trigger_fires, slot_born)', op: 'scheduler.birthFire',
    seed: async (s, o) => { await register(s, ref(o)); holds.set(o, await hold(s, ref(o))); },
    call: async (s, o) => s.scheduler.birthFire({ ref: ref(o), token: holds.get(o)!.token, seen: (await read(s, ref(o))).seen, ttlMs: 30_000 }) },
  { name: 'a fire commit that ends the fire (the trigger row, then runs)', op: 'scheduler.commitFire',
    seed: async (s, o) => { await register(s, ref(o)); const f = await entered(s, ref(o)); held.set(o, f); await setRunState(s, o, f.runId, { outcome: 'completed' }); },
    call: (s, o) => s.scheduler.commitFire({ ref: ref(o), token: held.get(o)!.hold.token, seen: held.get(o)!.seen, outcome: { kind: 'completed' } }) },
  { name: 'remove a trigger with a born run (the row, the caller\'s lock row, runs, its cancel)', op: 'scheduler.removeTrigger',
    seed: async (s, o) => { await register(s, ref(o)); await entered(s, ref(o)); },
    call: (s, o) => s.scheduler.removeTrigger({ orgId: o, ownerKey: 'ann', triggerId: 't' }) },
  { name: 'the give-up past max_attempts entries (the row, the lock row, runs, the cancel, the hold given back)', op: 'scheduler.commitFire',
    seed: async (s, o) => {
      await register(s, ref(o), every({ maxAttempts: 1 }));
      await entered(s, ref(o));
      await s.scheduler.releaseFireHold({ ref: ref(o) });
      await setAgo(s, 'triggers', { org_id: o, trigger_id: 't' }, 'next_run_at', 1000);
      const h = await hold(s, ref(o));
      const b = await s.scheduler.birthFire({ ref: ref(o), token: h.token, seen: (await read(s, ref(o))).seen, ttlMs: 30_000 });
      if (b.kind !== 'continued') throw new Error(b.kind);
      held.set(o, { hold: h, runId: b.runId, seen: b.seen });
    },
    call: (s, o) => s.scheduler.commitFire({ ref: ref(o), token: held.get(o)!.hold.token, seen: held.get(o)!.seen, outcome: { kind: 'give-up' } }) },
  { name: 'the retention sweep (removed rows, the floor\'s own transaction, done one-shots)', op: 'scheduler.sweepTriggers',
    seed: async (s, o) => {
      await register(s, ref(o));
      await s.scheduler.removeTrigger({ orgId: o, ownerKey: 'ann', triggerId: 't' });
      await setAgo(s, 'triggers', { org_id: o }, 'finished_at', 10 * 3_600_000);
    },
    call: (s, o) => s.scheduler.sweepTriggers({ orgId: o, doneHorizonMs: 3_600_000 }) },
];

async function killEach(target: Target, path: Path, mode: 'throw' | 'throw-after'): Promise<void> {
  let r = await openRecorded(target, EXTRA);
  // A warm call first: the store-wide rows a first call writes (the sweep's floor fact) exist for every N after it.
  await path.seed(r.store, `${mode}-warm`);
  await path.call(r.store, `${mode}-warm`);
  const scratch = `${mode}-scratch`;
  await path.seed(r.store, scratch);
  let m = r.mark();
  await path.call(r.store, scratch);
  const N = r.since(path.op, m).length;
  const clean = await state(r.store, scratch);
  expect(N).toBeGreaterThanOrEqual(2);
  for (let n = 1; ; n++) {
    const org = `${mode}-${n}`;
    await path.seed(r.store, org);
    r.arm({ operation: path.op, statement: n, mode: { kind: mode } });
    m = r.mark();
    const out = await path.call(r.store, org).then((value) => ({ value }), (error: unknown) => ({ error }));
    if ('value' in out) {
      expect(n - 1, `the kill at ${n} did not fire: recorded ${N}`).toBe(N);
      break;
    }
    expect(String(out.error)).toMatch(/injected fault/);
    await r.store.close();
    r = await openRecorded(target, EXTRA);
    await path.call(r.store, org);
    expect(await state(r.store, org), `${path.name}: the call again after a kill at ${mode} ${n}`).toEqual(clean);
  }
  await r.store.close();
}

eachLeg('scheduler crash', (leg, it) => {
  for (const path of PATHS) {
    for (const mode of ['throw', 'throw-after'] as const) {
      it(`a kill at every statement of ${path.name} (${mode === 'throw' ? 'before it is sent' : 'after it ran'}): the same call again gives a clean call's rows`, async () => {
        if (leg.memory) return; // an in-memory database cannot be reopened; the file leg runs the same case
        await killEach(await leg.fresh(), path, mode);
      }, 600_000);
    }
  }
});
