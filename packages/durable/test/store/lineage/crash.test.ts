// Crash at every statement of "fork a run" and of "hand a run over to its next period" (plan A5c), on every store, by
// the pattern of tool-calls/crash.test.ts: THE STORE LAYER'S FAULT INJECTION stops the operation at statement N, before
// it is sent (`throw`) or after the server ran it (`throw-after`), for EVERY N of the path; the store is closed and the
// database reopened (as after a SIGKILL). Both operations are separate transactions, as today's writes are, so the
// invariant is the design's: a kill leaves a fork its owner holds, and THE SAME CALL AGAIN FINISHES IT, to exactly the
// rows a fork never killed holds (PL59i); a killed handoff leaves at most a born period and no marker pointing at
// nothing, and the same call again gives one next period, the marker on it. N is RECORDED per store from the same
// call in a scratch organization prepared the same way.
import { expect } from 'vitest';
import type { Store } from '../../../src/store/port.js';
import type { Target } from '../harness.js';
import { openRecorded } from '../recorder.js';
import { eachLeg } from '../admission/fixture.js';
import { argsHashOf, countRows, forkSnapshot, rowOf, seedSource } from './fixture.js';

interface Path {
  readonly name: string;
  readonly op: string;
  call(s: Store, orgId: string): Promise<unknown>;
  /** What the store holds after the call, read the same way for the killed and the clean organization. */
  state(s: Store, orgId: string): Promise<unknown>;
}

const seed = async () => ({ messages: [{ role: 'user', content: 'carried' }], inputHash: { hash: 'ab'.repeat(32), form: 'json' as const } });
const PATHS: readonly Path[] = [
  { name: 'fork a run (the birth, three copied rows with W28\'s ROW, the request)', op: 'lineage.forkRun',
    call: (s, o) => s.lineage.forkRun({ orgId: o, sourceRunId: 'src', step: 1, newRunId: 'f1', argsHashOf }),
    state: async (s, o) => {
      // The source's own times differ by organization: the copy's equality with its source is fork.test.ts's case.
      const f = (await forkSnapshot(s, o, 'f1')) as Record<string, any>;
      return { ...f, row: f.row && { ...f.row, renewedAt: undefined }, details: f.details && { ...f.details, input_at: typeof f.details.input_at }, runs: await countRows(s, 'runs', { org_id: o }) };
    } },
  { name: 'hand a run over (the birth with its request, the marker)', op: 'lineage.rolloverRun',
    call: (s, o) => s.lineage.rolloverRun({ orgId: o, sourceRunId: 'src', newRunId: 'p2', seed }),
    state: async (s, o) => ({
      marker: await rowOf(s, 'runs', { org_id: o, run_id: 'src' }, { rolled_over_to: 'text' }),
      period: await rowOf(s, 'runs', { org_id: o, run_id: 'p2' }, { rolled_from_run_id: 'text', owner_kind: 'text', kind: 'text' }),
      input: await rowOf(s, 'run_details', { org_id: o, run_id: 'p2' }, { input: 'json' }),
      runs: await countRows(s, 'runs', { org_id: o }),
    }) },
];

async function killEach(target: Target, path: Path, mode: 'throw' | 'throw-after'): Promise<void> {
  let r = await openRecorded(target);
  const scratch = `${mode}-scratch`;
  await seedSource(r.store, scratch);
  let m = r.mark();
  await path.call(r.store, scratch);
  const N = r.since(path.op, m).length;
  const clean = await path.state(r.store, scratch);
  expect(N).toBeGreaterThanOrEqual(4);
  for (let n = 1; ; n++) {
    const org = `${mode}-${n}`;
    await seedSource(r.store, org);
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
    // A killed handoff never leaves a marker pointing at a period that was not born.
    if (path.op === 'lineage.rolloverRun') {
      const mk = (await rowOf(r.store, 'runs', { org_id: org, run_id: 'src' }, { rolled_over_to: 'text' }))!.rolled_over_to;
      if (mk !== null) expect(await countRows(r.store, 'runs', { org_id: org, run_id: mk as string })).toBe(1);
    }
    await path.call(r.store, org);
    expect(await path.state(r.store, org), `${path.name}: the call again after a kill at ${mode} ${n}`).toEqual(clean);
  }
  await r.store.close();
}

eachLeg('lineage crash', (leg, it) => {
  for (const path of PATHS) {
    for (const mode of ['throw', 'throw-after'] as const) {
      it(`a kill at every statement of ${path.name} (${mode === 'throw' ? 'before it is sent' : 'after it ran'}): the same call again finishes it to a clean call's rows`, async () => {
        if (leg.memory) return; // an in-memory database cannot be reopened; the file leg runs the same case
        await killEach(await leg.fresh(), path, mode);
      }, 600_000);
    }
  }
});
