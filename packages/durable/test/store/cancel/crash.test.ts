// Crash at every statement of "cancel" with its cascade, of "purge a run" and of retention's `"end-first"` (plan A6), on
// every store, by the pattern of tool-calls/crash.test.ts: THE STORE LAYER'S FAULT INJECTION stops the operation at
// statement N, before it is sent (`throw`) or after the server ran it (`throw-after`), for EVERY N of the path; the
// store is closed and the database reopened (as after a SIGKILL). Each step is its own transaction, so the invariant is
// the design's: a kill rolls back at most the transaction in flight, and THE SAME CALL AGAIN (with the maintenance
// pass for a cascade a kill left PENDING) finishes it, to exactly the rows a call never killed leaves. N is RECORDED per
// store from the same call in a scratch organization prepared the same way.
import { expect } from 'vitest';
import type { Store } from '../../../src/store/port.js';
import type { Target } from '../harness.js';
import { openRecorded } from '../recorder.js';
import { clearData } from '../reset.js';
import { eachLeg, runCounts } from '../admission/fixture.js';
import { TREE, age, cancelCols, leftRows, tombOf, tree } from './fixture.js';

interface Path {
  readonly name: string;
  readonly op: string;
  seed(s: Store, o: string): Promise<void>;
  call(s: Store, o: string): Promise<unknown>;
  state(s: Store, o: string): Promise<unknown>;
}

const canceledState = async (s: Store, o: string) => {
  const runs: Record<string, unknown> = {};
  for (const id of TREE) {
    const r = (await cancelCols(s, o, id))!;
    runs[id] = { outcome: r.outcome, status: r.status, by: r.canceled_by, reason: r.cancel_reason, stamped: r.cancel_cascade_at !== null };
  }
  return { runs, counts: await runCounts(s, o) };
};

const PATHS: readonly Path[] = [
  { name: 'cancel (STEP 1, then the cascade over two levels)', op: 'cancel.cancelRun',
    seed: async (s, o) => { await tree(s, o); },
    call: (s, o) => s.cancel.cancelRun({ orgId: o, runId: 'p', reason: 'stop' }),
    state: canceledState },
  { name: 'purge a run (five runs, children first, each with its tombstone)', op: 'cancel.purgeRun',
    seed: async (s, o) => { await tree(s, o); },
    call: (s, o) => s.cancel.purgeRun({ orgId: o, runId: 'p', allowUnfinished: true }),
    state: async (s, o) => ({ left: await leftRows(s, o, TREE), tombs: await Promise.all(TREE.map((id) => tombOf(s, o, id))) }) },
  { name: 'retention\'s "end-first" (the ending, then the cascade)', op: 'cancel.sweepRuns',
    seed: async (s, o) => { await tree(s, o); await age(s, o, 'p', 3_600_000); },
    call: (s, o) => s.cancel.sweepRuns({ orgId: o, olderThanMs: 60_000, tombstoneTtlMs: 86_400_000 }),
    state: canceledState },
];

async function killEach(target: Target, path: Path, mode: 'throw' | 'throw-after'): Promise<void> {
  let r = await openRecorded(target);
  const scratch = `${mode}-scratch`;
  await path.seed(r.store, scratch);
  let m = r.mark();
  await path.call(r.store, scratch);
  const N = r.since(path.op, m).length;
  const clean = await path.state(r.store, scratch);
  expect(N).toBeGreaterThanOrEqual(4);
  for (let n = 1; ; n++) {
    const org = `${mode}-${n}`;
    // MongoDB: every kill starts from an empty database (see memory/crash.test.ts); a SQL iteration does not grow.
    if (target.leg.name === 'mongodb') await clearData(r.store);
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
    r = await openRecorded(target);
    await path.call(r.store, org);
    // A cascade the kill left PENDING (its run already ended) is the maintenance pass's (THE CASCADE MARK).
    await r.store.cancel.passCascades({ orgId: org });
    expect(await path.state(r.store, org), `${path.name}: the call again after a kill at ${mode} ${n}`).toEqual(clean);
  }
  await r.store.close();
}

eachLeg('cancel crash', (leg, it) => {
  for (const path of PATHS) {
    for (const mode of ['throw', 'throw-after'] as const) {
      it(`a kill at every statement of ${path.name} (${mode === 'throw' ? 'before it is sent' : 'after it ran'}): the same call again finishes it to a clean call's rows`, async () => {
        if (leg.memory) return; // an in-memory database cannot be reopened; the file leg runs the same case
        await killEach(await leg.fresh(), path, mode);
      }, leg.name.startsWith('sqlite') ? 600_000 : 1_800_000); // a server's iteration is a reopen over the network; the cost is in the number of kills
    }
  }
});
