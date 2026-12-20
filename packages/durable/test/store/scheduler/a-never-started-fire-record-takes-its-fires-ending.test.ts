// A schedule fire's run record is opened ahead of its work (the fire's birth). Until the run is admitted it reads
// `pending`; a fire that ends without starting its run gives the record its ending (CHANGELOG 0.19, Fixed: "A run
// that never started says so, and takes its job's ending": "a fire that exhausts its retries reads `failed` with its
// last error"). A retry that is not the last keeps it `pending`; a fire whose run was admitted is the run's own.
// Every leg the store suite has.
import { expect } from 'vitest';
import type { Store } from '../../../src/store/port.js';
import { eachLeg, tick } from '../owners/fixture.js';
import { runCounts } from '../admission/fixture.js';
import { O, birth, entered, every, hold, read, ref, register, rowOf, withScheduler } from './fixture.js';

async function record(s: Store, runId: string): Promise<Record<string, unknown> | undefined> {
  const r = await rowOf(s, 'runs', { org_id: O, run_id: runId }, { status: 'text', outcome: 'text', outcome_error: 'json', admitted_at: 'time' });
  if (!r) return r;
  const e = r.outcome_error as { json?: unknown } | null;
  return { ...r, outcome_error: e && typeof e === 'object' && 'json' in e ? e.json : e };
}

/** Held, born (or its retry continued on the same record) and entered, but the run never admitted (the handler failed before it started the run). */
async function bornNotStarted(s: Store) {
  const h = await hold(s);
  const b = await birth(s, h);
  if (b.kind !== 'born' && b.kind !== 'continued') throw new Error(`not born: ${b.kind}`);
  const e = await s.scheduler.countEntry({ ref: ref(), token: h.token, seen: b.seen, attemptEpoch: b.attemptEpoch ?? 0 });
  if (e.kind !== 'entered') throw new Error(`not entered: ${e.kind}`);
  return { token: h.token, runId: b.runId, seen: e.seen };
}

eachLeg('a never-started fire record takes its fire\'s ending', (leg, it) => {
  it('born, it reads `pending`; a retry that is not the last keeps it `pending`; the last one ends it `failed` with its error', () => withScheduler(leg, async (s) => {
    await register(s, ref(), every({ maxAttempts: 2 }));
    const f1 = await bornNotStarted(s);
    expect(await record(s, f1.runId)).toMatchObject({ status: 'pending', outcome: null, admitted_at: null });
    expect(await runCounts(s, O)).toEqual({ pending: 1 });
    expect(await s.scheduler.commitFire({ ref: ref(), token: f1.token, seen: f1.seen, outcome: { kind: 'retry', error: 'first', backoffMs: 0, entered: true } }))
      .toMatchObject({ kind: 'committed', status: 'pending' });
    expect(await record(s, f1.runId)).toMatchObject({ status: 'pending', outcome: null });
    // The same occurrence again (the retry is born on the same record): its last attempt fails.
    await tick(5);
    const f2 = await bornNotStarted(s);
    expect(f2.runId).toBe(f1.runId);
    expect(await s.scheduler.commitFire({ ref: ref(), token: f2.token, seen: f2.seen, outcome: { kind: 'retry', error: 'second', backoffMs: 0, entered: true } }))
      .toMatchObject({ kind: 'committed', status: 'failed' });
    expect((await read(s)).status).toBe('failed');
    expect(await record(s, f1.runId)).toMatchObject({ status: 'failed', outcome: 'failed', outcome_error: { error: 'second' }, admitted_at: null });
    expect(await runCounts(s, O)).toEqual({ failed: 1 });
  }));

  it('a fire committed `canceled` without starting its run → `canceled`', () => withScheduler(leg, async (s) => {
    await register(s);
    const f = await bornNotStarted(s);
    expect(await record(s, f.runId)).toMatchObject({ status: 'pending' });
    expect(await s.scheduler.commitFire({ ref: ref(), token: f.token, seen: f.seen, outcome: { kind: 'canceled' } })).toMatchObject({ kind: 'committed' });
    expect(await record(s, f.runId)).toMatchObject({ status: 'canceled', outcome: 'canceled' });
    expect(await runCounts(s, O)).toEqual({ canceled: 1 });
  }));

  it('a fire whose run was admitted reads `running`, never `pending`', () => withScheduler(leg, async (s) => {
    await register(s);
    const { runId } = await entered(s);
    expect(await record(s, runId)).toMatchObject({ status: 'running', outcome: 'running' });
    expect((await record(s, runId))!.admitted_at).not.toBeNull();
    expect(await runCounts(s, O)).toEqual({ running: 1 });
  }));
});
