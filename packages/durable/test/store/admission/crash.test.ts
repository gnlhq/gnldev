// Crash at every statement of an admission and of a primitive's first write, on every store (plan §2.8 "Crash").
//
// THE KILL HARNESS USED HERE (the smallest that serves; stated): THE STORE LAYER'S FAULT INJECTION (faults.ts) stops
// the operation at statement N — before it is sent (`throw`), or after the server ran it and before its answer
// reaches the store layer (`throw-after`, a connection lost after the work) — for EVERY N of the path; then the store
// is CLOSED and the database REOPENED (a file or a server database: a new connection, as after a SIGKILL) and the
// invariant is read: nothing of the operation is there (no `runs`, `run_details`, `run_holds`, `threads`,
// `request_totals`, `run_changes` row and no count), and the same call then succeeds once. What it does not cover:
// a kill of the process between the commit's send and its answer (the commit is not a statement of the domain's).
//
// EVERY STATEMENT, ON EVERY STORE: how many statements a path issues is the store's own (MySQL/MariaDB's lock-first
// inserts read before they insert; MongoDB's first-use insert reads and inserts only an absent owner; a count row
// that exists is updated), so N is never a fixed number and never the first call of a fresh database. Each path is
// made the SAME at every N: its call runs in an ORGANIZATION OF ITS OWN, prepared the same way (nothing for the
// first admission of an organization; one earlier admission, of a run in the same count shard, for a later one), with
// the same run and thread ids. N is RECORDED (the statement recorder) from that call in a scratch organization; every
// retry after a kill is recorded too and must issue the same N statements (so the kill at n stopped statement n of
// that path); and the kill at N + 1 must NOT fire: the call runs whole with exactly N statements. So the kills cover
// statements 1..N of the path, and N is all of it.
import { expect } from 'vitest';
import { user } from '../../../src/contract/identity.js';
import type { AdmitRunInput } from '../../../src/store/admission/types.js';
import { runShard } from '../../../src/store/admission/rules.js';
import type { Store } from '../../../src/store/port.js';
import type { Target } from '../harness.js';
import { openRecorded } from '../recorder.js';
import { countRows, eachLeg, runCounts } from './fixture.js';

const RUN = 'c-run';
const THREAD = 'th-run';
/** A run in RUN's count shard: after it, RUN's count row exists (the later path). */
const WARM = (() => { for (let i = 0; ; i++) if (runShard(`warm-${i}`) === runShard(RUN)) return `warm-${i}`; })();

const admitInput = (orgId: string, runId: string, threadId: string): AdmitRunInput => ({
  orgId, runId, caller: user('ann'), kind: 'agent', startedBy: 'direct', entityName: 'helper', threadId,
  lock: { owner: 'w', token: `t-${orgId}-${runId}`, ttlMs: 60_000 }, details: { actor: 'a', starter: 'ann', limits: { maxSteps: 3 } },
});
const birthInput = (orgId: string, runId: string) => ({ orgId, runId, caller: user('ann') });

async function nothingOf(s: Store, orgId: string, at: string): Promise<void> {
  for (const [t, k] of [['runs', { run_id: RUN }], ['run_details', { run_id: RUN }], ['run_holds', { run_id: RUN }], ['threads', { thread_id: THREAD }], ['request_totals', { request_root_id: RUN }], ['run_changes', { run_id: RUN }]] as const) {
    expect(await countRows(s, t, { org_id: orgId, ...k }), `${t} after a kill at ${at}`).toBe(0);
  }
}

type Op = 'admission.admit' | 'admission.birthIfMissing';
interface Path {
  readonly name: string;
  readonly op: Op;
  /** The call killed: RUN in `orgId`. */
  call(s: Store, orgId: string): Promise<{ outcome: string }>;
  /** What the organization holds before the call (the same at every N). */
  prepare(s: Store, orgId: string): Promise<void>;
  /** A floor on the recorded N (a path shorter than this is not the path meant). */
  readonly atLeast: number;
}

const PATHS: readonly Path[] = [
  { name: 'the first admission of an organization', op: 'admission.admit', atLeast: 8, call: (s, o) => s.admission.admit(admitInput(o, RUN, THREAD)), prepare: async () => undefined },
  { name: 'a later admission in an organization', op: 'admission.admit', atLeast: 8, call: (s, o) => s.admission.admit(admitInput(o, RUN, THREAD)), prepare: async (s, o) => { await s.admission.admit(admitInput(o, WARM, 'th-warm')); } },
  { name: 'the first primitive\'s write of an organization', op: 'admission.birthIfMissing', atLeast: 3, call: (s, o) => s.admission.birthIfMissing(birthInput(o, RUN)), prepare: async () => undefined },
  { name: 'a later primitive\'s write in an organization', op: 'admission.birthIfMissing', atLeast: 3, call: (s, o) => s.admission.birthIfMissing(birthInput(o, RUN)), prepare: async (s, o) => { await s.admission.birthIfMissing(birthInput(o, WARM)); } },
];

async function killAtEveryStatement(target: Target, path: Path, mode: 'throw' | 'throw-after'): Promise<void> {
  let r = await openRecorded(target);
  // THE PATH'S LENGTH, recorded from the same call on the same path, in a scratch organization.
  const scratch = `${mode}-scratch`;
  await path.prepare(r.store, scratch);
  let m = r.mark();
  expect(await path.call(r.store, scratch)).toMatchObject({ outcome: 'born' });
  const N = r.since(path.op, m).length;
  expect(N).toBeGreaterThan(path.atLeast);
  for (let n = 1; ; n++) {
    const org = `${mode}-${n}`;
    await path.prepare(r.store, org);
    const counts = await runCounts(r.store, org);
    r.arm({ operation: path.op, statement: n, mode: { kind: mode } });
    m = r.mark();
    const out = await path.call(r.store, org).then((value) => ({ value }), (error: unknown) => ({ error }));
    if ('value' in out) {
      // The kill at n did not fire: n is past the path's end. The call ran whole, with exactly the recorded N.
      expect(n - 1, `the kill at ${n} did not fire: the path has ${r.since(path.op, m).length} statements, recorded ${N}`).toBe(N);
      expect(r.since(path.op, m)).toHaveLength(N);
      expect(out.value).toMatchObject({ outcome: 'born' });
      break;
    }
    expect(String(out.error)).toMatch(/injected fault/);
    await r.store.close();
    r = await openRecorded(target);
    await nothingOf(r.store, org, `${mode} ${n}`);
    expect(await runCounts(r.store, org)).toEqual(counts);
    m = r.mark();
    expect(await path.call(r.store, org)).toMatchObject({ outcome: 'born' });
    expect(r.since(path.op, m), `the path run again after the kill at ${n}`).toHaveLength(N);
  }
  await r.store.close();
}

eachLeg('admission crash', (leg, it) => {
  for (const path of PATHS) {
    for (const mode of ['throw', 'throw-after'] as const) {
      it(`a kill at every statement of ${path.name} (${mode === 'throw' ? 'before it is sent' : 'after it ran'}) leaves nothing; the call then succeeds once`, async () => {
        if (leg.memory) return; // an in-memory database cannot be reopened; the file leg runs the same case
        await killAtEveryStatement(await leg.fresh(), path, mode);
      }, 300_000);
    }
  }
});
