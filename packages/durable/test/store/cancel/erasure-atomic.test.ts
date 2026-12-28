// A deletion's rows and its `erased` tombstone are one transaction (erasure-fence.ts, THE TOMBSTONE RULE): a deletion
// killed at ANY statement, before it is sent or after the server ran it, leaves each run of its tree either whole with
// no tombstone, or gone WITH its `erased` tombstone — never gone without it (a worker still running it would write it
// back) and never tombstoned with its rows still there. Checked BEFORE the call is repeated, on every store, by the
// fault injection of crash.test.ts; then the same call again finishes the tree, every run gone and tombstoned.
// Paths: "purge a run" (cancel.purgeRun) and an erasure's run batch (cancel.eraseRuns).
import { expect } from 'vitest';
import type { Store } from '../../../src/store/port.js';
import type { Target } from '../harness.js';
import { openRecorded } from '../recorder.js';
import { clearData } from '../reset.js';
import { eachLeg } from '../admission/fixture.js';
import { TREE, countRows, tombOf, tree } from './fixture.js';

interface Path { readonly name: string; readonly op: string; call(s: Store, o: string): Promise<unknown> }
const PATHS: readonly Path[] = [
  { name: 'purge a run', op: 'cancel.purgeRun', call: (s, o) => s.cancel.purgeRun({ orgId: o, runId: 'p', allowUnfinished: true }) },
  { name: "an erasure's run batch", op: 'cancel.eraseRuns', call: (s, o) => s.cancel.eraseRuns({ orgId: o, runIds: ['p'] }) },
];

/** Per run: whether its `runs` row is there, and its tombstone kind. */
const worldOf = async (s: Store, o: string) => Object.fromEntries(await Promise.all(TREE.map(async (id) => [id, { row: (await countRows(s, 'runs', { org_id: o, run_id: id })) === 1, tomb: await tombOf(s, o, id) }] as const)));

function together(world: Awaited<ReturnType<typeof worldOf>>, what: string): void {
  for (const [id, w] of Object.entries(world)) {
    expect(w.row ? w.tomb : w.tomb ?? 'missing', `${what}: ${id} is whole with no tombstone, or gone with its erased tombstone`).toBe(w.row ? undefined : 'erased');
  }
}

async function killEach(target: Target, path: Path, mode: 'throw' | 'throw-after'): Promise<void> {
  let r = await openRecorded(target);
  await tree(r.store, `${mode}-scratch`);
  let m = r.mark();
  await path.call(r.store, `${mode}-scratch`);
  const N = r.since(path.op, m).length;
  expect(N).toBeGreaterThanOrEqual(2);
  for (let n = 1; ; n++) {
    const org = `${mode}-${n}`;
    if (target.leg.name === 'mongodb') await clearData(r.store);
    await tree(r.store, org);
    r.arm({ operation: path.op, statement: n, mode: { kind: mode } });
    const out = await path.call(r.store, org).then((value) => ({ value }), (error: unknown) => ({ error }));
    if ('value' in out) {
      expect(n - 1, `the kill at ${n} did not fire: recorded ${N}`).toBe(N);
      break;
    }
    expect(String(out.error)).toMatch(/injected fault/);
    await r.store.close();
    r = await openRecorded(target);
    together(await worldOf(r.store, org), `${path.name}, killed at ${mode} ${n}`);
    await path.call(r.store, org);
    const done = await worldOf(r.store, org);
    expect(done, `${path.name}: the call again after the kill at ${mode} ${n}`).toEqual(Object.fromEntries(TREE.map((id) => [id, { row: false, tomb: 'erased' }])));
  }
  await r.store.close();
}

eachLeg('erasure atomicity', (leg, it) => {
  for (const path of PATHS) {
    for (const mode of ['throw', 'throw-after'] as const) {
      it(`${path.name}, killed at every statement (${mode === 'throw' ? 'before it is sent' : 'after it ran'}): each run's rows and its erased tombstone stay together or go together`, async () => {
        if (leg.memory) return; // an in-memory database cannot be reopened; the file leg runs the same case
        await killEach(await leg.fresh(), path, mode);
      }, leg.name.startsWith('sqlite') ? 600_000 : 1_800_000);
    }
  }
});
