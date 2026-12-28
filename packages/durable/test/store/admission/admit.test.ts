// "admit a run" (§8) on every store: the rows its transaction writes and the values they carry (the run's owner and
// identity, `owner_recorded`, `outcome = 'running'`, the attempt, `last_activity_at`, the `run_details` upsert with the
// frozen request's fields and the limit columns, the request's `request_totals`, the count, the feed), an admission
// over a birth record and over an admitted run, the owner refusal, the marks, the thread, the caller's lock, the
// no-rebirth after a tombstone, "run a swept id again", R5's status in every combination, and the lock order (R13).
import { expect } from 'vitest';
import { RunActorMismatchError, RunBusyError, RunOwnerMismatchError, RunSweptError, ThreadOwnerMismatchError } from '../../../src/errors.js';
import { RunErasedError } from '../../../src/erasure-fence.js';
import { STAFF, UNKNOWN, user } from '../../../src/contract/identity.js';
import { observeLocks } from '../../../src/store/port.js';
import { RunOwnerDeletedError, RunParentEndedError, StoreValueError, ThreadNotLiveError } from '../../../src/store/errors.js';
import { deriveStatus } from '../../../src/store/admission/rules.js';
import { isMongoFenceUpdate } from '../../../src/store/sql-helpers.js';
import type { AdmitRunInput } from '../../../src/store/admission/types.js';
import { withFreshStore } from '../harness.js';
import { openRecorded } from '../recorder.js';
import { countRows, eachLeg, rowOf, runCounts, setAdoptedRoot, setRunState, setThreadState, storeNowMs, tick } from './fixture.js';

const O = 'org-a';
const ann = user('ann');
const agent = (runId: string, extra: Partial<AdmitRunInput> = {}): AdmitRunInput => ({ orgId: O, runId, caller: ann, kind: 'agent', startedBy: 'direct', entityName: 'helper', ...extra });
const RUN_COLS = { kind: 'text', started_by: 'text', entity_name: 'text', owner_kind: 'text', subject_id: 'text', outcome: 'text', status: 'text', attempt_epoch: 'int', owner_recorded: 'bool', request_root_id: 'text', family_root_id: 'text', created_at: 'time', last_activity_at: 'time', admitted_at: 'time', ended_at: 'time', thread_id: 'text' } as const;

eachLeg('admit a run', (leg, it) => {
  it('a new run: its row, its owner, `owner_recorded`, `running`, attempt 1, its details, its request totals, its count, its feed', () => withFreshStore(leg, async (s) => {
    const before = await storeNowMs(s);
    const out = await s.admission.admit(agent('r1', { details: { actor: 'act-1', starter: 'ann', workKey: 'wk', workKeyHash: 'ab'.repeat(32), workScope: 'ann', workScopeKind: 'resource' } }));
    expect(out).toMatchObject({ outcome: 'born', acting: { kind: 'user', id: 'ann' }, attemptEpoch: 1, status: 'running' });
    const row = (await rowOf(s, 'runs', { org_id: O, run_id: 'r1' }, RUN_COLS))!;
    expect(row).toMatchObject({ kind: 'agent', started_by: 'direct', entity_name: 'helper', owner_kind: 'user', subject_id: 'ann', outcome: 'running', status: 'running', attempt_epoch: 1, owner_recorded: true, request_root_id: 'r1', family_root_id: 'r1', ended_at: null });
    // The store's clock: created_at = last_activity_at, at or after a read of the clock taken before.
    expect(row.last_activity_at).toBe(row.created_at);
    expect(row.created_at as number).toBeGreaterThanOrEqual(before - 1);
    const det = (await rowOf(s, 'run_details', { org_id: O, run_id: 'r1' }, { actor: 'text', starter: 'text', origin: 'text', work_key: 'text', work_scope: 'text', work_scope_kind: 'text', input_at: 'time', created_at: 'time' }))!;
    expect(det).toMatchObject({ actor: 'act-1', starter: 'ann', origin: null, work_key: 'wk', work_scope: 'ann', work_scope_kind: 'resource', input_at: null });
    expect(det.created_at).not.toBeNull();
    expect(await countRows(s, 'request_totals', { org_id: O, request_root_id: 'r1' })).toBe(1);
    expect(await runCounts(s, O)).toEqual({ running: 1 });
    expect(await countRows(s, 'run_changes', { org_id: O, run_id: 'r1' })).toBe(1);
    // A sub-agent of r1 is not a request root: no request_totals row of its own.
    await s.admission.admit(agent('agent:r1:c1', { startedBy: 'sub_agent', parentRunId: 'r1', parentCallId: 'c1', requestRootId: 'r1', familyRootId: 'r1' }));
    expect(await countRows(s, 'request_totals', { org_id: O, request_root_id: 'agent:r1:c1' })).toBe(0);
    expect(await rowOf(s, 'runs', { org_id: O, run_id: 'agent:r1:c1' }, { parent_run_id: 'text', parent_call_id: 'text', request_root_id: 'text' })).toEqual({ parent_run_id: 'r1', parent_call_id: 'c1', request_root_id: 'r1' });
  }));

  it('the limits are written to the limit columns of run_details and read back', () => withFreshStore(leg, async (s) => {
    const limits = { maxCostUsd: 1.25, maxTokens: 5000, maxToolCalls: 7, maxConcurrency: 2, maxSteps: 9, loopMaxRepeats: 3, loopOnRepeat: 'reflect', taintedSideEffects: 'block', taintScope: 'thread', taintLifetime: 'persistent', strict: true, sideEffectDuplicates: { mode: 'refuse', n: 1 }, toolPolicy: 'strict', exclusiveModelStepTtlMs: 30000, exclusiveModelStep: true, replayDisclosure: 'silent', limitsSource: 'birth', limitsVersion: 1 } as const;
    await s.admission.admit(agent('lim', { details: { limits } }));
    expect(await s.admission.readRunLimits({ orgId: O, runId: 'lim' })).toEqual(limits);
    // A run with none: an empty record (every column NULL), and a run with no row: undefined.
    await s.admission.admit(agent('nolim'));
    expect(await s.admission.readRunLimits({ orgId: O, runId: 'nolim' })).toEqual({});
    expect(await s.admission.readRunLimits({ orgId: O, runId: 'ghost' })).toBeUndefined();
  }));

  it('THE WHOLE-NUMBER LIMITS AS TODAY (decision 8): a fraction is refused only for today\'s counts; maxTokens is rounded down, maxConcurrency up, maxCostUsd down to nano-dollars', () => withFreshStore(leg, async (s) => {
    // Today's door refuses a fractional count (limit-values.ts NUMBER_LIMITS, assertStepBound): so does the store.
    for (const limits of [{ maxToolCalls: 2.5 }, { maxSteps: 1.5 }, { loopMaxRepeats: 0.5 }] as const) {
      await expect(s.admission.admit(agent(`frac-${Object.keys(limits)[0]}`, { details: { limits } }))).rejects.toBeInstanceOf(StoreValueError);
    }
    for (const t of ['runs', 'run_details']) expect(await countRows(s, t, {}), t).toBe(0);
    // Today's door takes any finite maxTokens and maxConcurrency above 0: so does the store, as the whole number
    // today's checks treat it as.
    await s.admission.admit(agent('frac-ok', { details: { limits: { maxTokens: 10.7, maxConcurrency: 2.5, maxCostUsd: 0.1234567891234, maxToolCalls: 1e20 } } }));
    expect(await s.admission.readRunLimits({ orgId: O, runId: 'frac-ok' })).toEqual({ maxTokens: 10, maxConcurrency: 3, maxCostUsd: 0.123456789, maxToolCalls: 2_147_483_647 });
    // maxConcurrency: today a slot is taken while `live < cap`; 2.5 and the written 3 admit the same holders.
    for (let live = 0; live <= 5; live++) expect(live < 3).toBe(live < 2.5);
    // maxTokens: today's check after a step trips at `total > cap`; 10.7 and the written 10 trip at the same totals.
    for (let total = 0; total <= 15; total++) expect(total > 10).toBe(total > 10.7);
  }));

  it('an ended workflow entered with a lock (decision 13): the lock is taken first, as today (a live holder refuses), and given back in the same transaction', () => withFreshStore(leg, async (s) => {
    const wf = (token: string, ttlMs = 60_000): AdmitRunInput => ({ orgId: O, runId: 'wl', caller: STAFF, kind: 'workflow', startedBy: 'direct', entityName: 'flow', lock: { owner: 'w', token, ttlMs } });
    expect(await s.admission.admit(wf('t1', 1))).toMatchObject({ outcome: 'born' });
    await setRunState(s, O, 'wl', { outcome: 'completed' });
    // The first entry's lock has ended (1 ms): the next entry takes it over, reads the ending, gives it back.
    await tick(5);
    expect(await s.admission.admit(wf('t2'))).toMatchObject({ outcome: 'final' });
    // Today's entry releases its lock when it ends (registry.ts runWorkflow `finally`): no lock row stays.
    expect(await s.admission.readHold({ orgId: O, runId: 'wl', kind: 'lock' })).toBeUndefined();
    expect(await s.admission.admit(wf('t3'))).toMatchObject({ outcome: 'final' });
    expect(await s.admission.readHold({ orgId: O, runId: 'wl', kind: 'lock' })).toBeUndefined();
    // A lock another acquisition holds live is never given back by an entry: it refuses, as today.
    await s.admission.takeHold({ orgId: O, runId: 'wl', kind: 'lock', owner: 'y', token: 'ty', ttlMs: 60_000 });
    await expect(s.admission.admit(wf('t4'))).rejects.toBeInstanceOf(RunBusyError);
    expect(await s.admission.readHold({ orgId: O, runId: 'wl', kind: 'lock' })).toMatchObject({ token: 'ty' });
  }));

  it('an admission over a birth record sets admitted_at, clears ended_at, writes `running`, keeps the stamp, and moves the count from `pending`', () => withFreshStore(leg, async (s) => {
    expect(await s.admission.birthIfMissing({ orgId: O, runId: 'b1', caller: ann })).toMatchObject({ outcome: 'born' });
    // A record opened ahead of its work and never admitted reads `pending` (CHANGELOG: a run that never started is `pending`).
    expect(await runCounts(s, O)).toEqual({ pending: 1 });
    const birth = (await rowOf(s, 'runs', { org_id: O, run_id: 'b1' }, RUN_COLS))!;
    expect(birth).toMatchObject({ kind: null, outcome: null, status: 'pending', admitted_at: null, attempt_epoch: 0, owner_recorded: true });
    await tick(5);
    const out = await s.admission.admit(agent('b1'));
    expect(out).toMatchObject({ outcome: 'admitted', attemptEpoch: 1, status: 'running' });
    const row = (await rowOf(s, 'runs', { org_id: O, run_id: 'b1' }, RUN_COLS))!;
    expect(row).toMatchObject({ kind: 'agent', outcome: 'running', status: 'running', attempt_epoch: 1, owner_recorded: true, ended_at: null });
    expect(row.admitted_at).not.toBeNull();
    expect(row.last_activity_at as number).toBeGreaterThan(birth.last_activity_at as number);
    expect(await runCounts(s, O)).toEqual({ running: 1 });
    // A birth's actor and starter are written only with the insert of a NEW runs row (as today's birth claim loses).
    await s.admission.admit(agent('b1', { details: { actor: 'late' } }));
    expect((await rowOf(s, 'run_details', { org_id: O, run_id: 'b1' }, { actor: 'text' }))!.actor).toBeNull();
  }));

  it('an admitted run entered again: a new attempt, `running` again, but never over a cancel; a registry workflow writes no outcome; a finished workflow is entered without a write', () => withFreshStore(leg, async (s) => {
    await s.admission.admit(agent('e1'));
    await setRunState(s, O, 'e1', { outcome: 'failed' });
    expect(await s.admission.admit(agent('e1'))).toMatchObject({ outcome: 'entered', attemptEpoch: 2, status: 'running' });
    await setRunState(s, O, 'e1', { outcome: 'canceled', canceled: true });
    expect(await s.admission.admit(agent('e1'))).toMatchObject({ outcome: 'entered', attemptEpoch: 3, status: 'canceled' });
    // A registry-run workflow: no outcome, so its status reads `completed` (PL58a).
    const wf = await s.admission.admit({ orgId: O, runId: 'w1', caller: STAFF, kind: 'workflow', startedBy: 'direct', entityName: 'flow', writesOutcome: false });
    expect(wf).toMatchObject({ outcome: 'born', status: 'completed' });
    expect((await rowOf(s, 'runs', { org_id: O, run_id: 'w1' }, RUN_COLS))!.outcome).toBeNull();
    await setRunState(s, O, 'w1', { outcome: 'completed' });
    const changes = await rowOf(s, 'run_changes', { org_id: O, run_id: 'w1' }, { changed_at: 'time' });
    await tick(5);
    expect(await s.admission.admit({ orgId: O, runId: 'w1', caller: STAFF, kind: 'workflow', startedBy: 'direct', entityName: 'flow' })).toMatchObject({ outcome: 'final', attemptEpoch: 1 });
    expect((await rowOf(s, 'runs', { org_id: O, run_id: 'w1' }, RUN_COLS))!.attempt_epoch).toBe(1);
    expect(await rowOf(s, 'run_changes', { org_id: O, run_id: 'w1' }, { changed_at: 'time' })).toEqual(changes);
  }));

  it('a caller who may not act on the run is refused with today\'s RunOwnerMismatchError; staff acts for the owner', () => withFreshStore(leg, async (s) => {
    await s.admission.admit(agent('o1'));
    await expect(s.admission.admit(agent('o1', { caller: user('bob') }))).rejects.toBeInstanceOf(RunOwnerMismatchError);
    await expect(s.admission.admit(agent('o1', { caller: UNKNOWN }))).rejects.toBeInstanceOf(RunOwnerMismatchError);
    expect((await rowOf(s, 'runs', { org_id: O, run_id: 'o1' }, RUN_COLS))!.attempt_epoch).toBe(1);
    expect(await s.admission.admit(agent('o1', { caller: STAFF }))).toMatchObject({ outcome: 'entered', acting: { kind: 'user', id: 'ann' } });
    // The same id in another organization and in the root scope is another run.
    expect(await s.admission.admit(agent('o1', { orgId: 'org-b', caller: user('bob') }))).toMatchObject({ outcome: 'born' });
    expect(await s.admission.admit(agent('o1', { orgId: '', caller: user('cy') }))).toMatchObject({ outcome: 'born' });
    expect(await countRows(s, 'organizations', { org_id: '' })).toBe(0);
  }));

  it('the owner\'s marks: an erasing person or a purging organization refuses the birth, nothing written', () => withFreshStore(leg, async (s) => {
    await s.owners.beginPersonErasure({ orgId: O, subjectId: 'ann', erasureId: 'e-1' });
    await expect(s.admission.admit(agent('m1'))).rejects.toBeInstanceOf(RunOwnerDeletedError);
    await s.owners.readOwnerMarks({ orgId: 'org-p' });
    await s.owners.beginOrganizationPurge({ orgId: 'org-p' });
    await expect(s.admission.admit(agent('m2', { orgId: 'org-p', caller: STAFF }))).rejects.toBeInstanceOf(RunOwnerDeletedError);
    for (const t of ['runs', 'run_details', 'run_changes', 'org_run_counts', 'request_totals']) expect(await countRows(s, t, {}), t).toBe(0);
  }));

  it('a delegated child of a parent with a final ending is refused', () => withFreshStore(leg, async (s) => {
    await s.admission.admit(agent('p1'));
    await setRunState(s, O, 'p1', { outcome: 'completed' });
    await expect(s.admission.admit(agent('agent:p1:c', { startedBy: 'sub_agent', parentRunId: 'p1' }))).rejects.toBeInstanceOf(RunParentEndedError);
    expect(await countRows(s, 'runs', { org_id: O, run_id: 'agent:p1:c' })).toBe(0);
    // A task is not a delegated kind (W2 names three): its admission is not refused by its launcher's ending here.
    expect(await s.admission.admit(agent('task:p1:c', { startedBy: 'task', parentRunId: 'p1' }))).toMatchObject({ outcome: 'born' });
  }));

  it('the thread: inserted with its owner; a stranger is refused (ThreadOwnerMismatchError); not `live` refuses; staff on a user\'s thread acts for that user', () => withFreshStore(leg, async (s) => {
    await s.admission.admit(agent('t1', { threadId: 'th' }));
    expect(await rowOf(s, 'threads', { org_id: O, thread_id: 'th' }, { state: 'text', owner_kind: 'text', owner_subject_id: 'text', owner_backfilled: 'bool', owner_underivable: 'bool' }))
      .toEqual({ state: 'live', owner_kind: 'user', owner_subject_id: 'ann', owner_backfilled: false, owner_underivable: false });
    await expect(s.admission.admit(agent('t2', { threadId: 'th', caller: user('bob') }))).rejects.toBeInstanceOf(ThreadOwnerMismatchError);
    expect(await countRows(s, 'runs', { org_id: O, run_id: 't2' })).toBe(0);
    expect(await s.admission.admit(agent('t3', { threadId: 'th', caller: STAFF }))).toMatchObject({ outcome: 'born', acting: { kind: 'user', id: 'ann' } });
    expect(await rowOf(s, 'runs', { org_id: O, run_id: 't3' }, { owner_kind: 'text', subject_id: 'text' })).toEqual({ owner_kind: 'user', subject_id: 'ann' });
    // An anonymous thread: staff closes it (both flags), as today.
    await s.admission.admit(agent('t4', { threadId: 'anon', caller: UNKNOWN }));
    expect((await rowOf(s, 'threads', { org_id: O, thread_id: 'anon' }, { owner_kind: 'text' }))!.owner_kind).toBe('anonymous');
    await s.admission.admit(agent('t5', { threadId: 'anon', caller: STAFF }));
    expect(await rowOf(s, 'threads', { org_id: O, thread_id: 'anon' }, { owner_kind: 'text', owner_backfilled: 'bool', owner_underivable: 'bool' })).toEqual({ owner_kind: 'staff', owner_backfilled: true, owner_underivable: true });
    await setThreadState(s, O, 'th', 'deleting');
    await expect(s.admission.admit(agent('t6', { threadId: 'th' }))).rejects.toBeInstanceOf(ThreadNotLiveError);
    expect(await countRows(s, 'runs', { org_id: O, run_id: 't6' })).toBe(0);
  }));

  it('the caller\'s lock: the first write; a live lock refuses a second caller (RunBusyError), nothing written', () => withFreshStore(leg, async (s) => {
    await s.admission.admit(agent('l1', { lock: { owner: 'w1', token: 'tok-1', ttlMs: 60_000 } }));
    expect(await rowOf(s, 'run_holds', { org_id: O, run_id: 'l1', kind: 'lock', holder_slot: '' }, { owner: 'text', token: 'text' })).toEqual({ owner: 'w1', token: 'tok-1' });
    await expect(s.admission.admit(agent('l1', { lock: { owner: 'w2', token: 'tok-2', ttlMs: 60_000 } }))).rejects.toBeInstanceOf(RunBusyError);
    expect((await rowOf(s, 'runs', { org_id: O, run_id: 'l1' }, RUN_COLS))!.attempt_epoch).toBe(1);
  }));

  it('no rebirth after a tombstone written by A2\'s tombstone write: swept → RunSweptError, erased → RunErasedError, nothing written', () => withFreshStore(leg, async (s) => {
    await s.owners.writeTombstone({ orgId: O, runId: 'gone', kind: 'swept' });
    await s.owners.writeTombstone({ orgId: O, runId: 'erased', kind: 'erased' });
    await expect(s.admission.admit(agent('gone'))).rejects.toBeInstanceOf(RunSweptError);
    await expect(s.admission.admit(agent('erased'))).rejects.toBeInstanceOf(RunErasedError);
    await expect(s.admission.birthIfMissing({ orgId: O, runId: 'gone', caller: ann })).rejects.toBeInstanceOf(RunSweptError);
    await expect(s.admission.birthIfMissing({ orgId: O, runId: 'erased', caller: ann })).rejects.toBeInstanceOf(RunErasedError);
    // `'ignore'` does not pass an erased row, nor a swept one for a workflow (an agent run only).
    await expect(s.admission.admit(agent('erased', { tombstonePolicy: 'ignore' }))).rejects.toBeInstanceOf(RunErasedError);
    await expect(s.admission.admit({ orgId: O, runId: 'gone', caller: ann, kind: 'workflow', startedBy: 'direct', tombstonePolicy: 'ignore' })).rejects.toBeInstanceOf(RunSweptError);
    for (const t of ['runs', 'run_details', 'run_changes', 'org_run_counts']) expect(await countRows(s, t, {}), t).toBe(0);
    // The tombstone of another organization does not refuse this one's id.
    expect(await s.admission.admit(agent('gone', { orgId: 'org-b' }))).toMatchObject({ outcome: 'born' });
  }));

  it('run a swept id again: a raw id deletes the organization\'s swept row and births in one transaction; a derived id is refused; a root-scope swept row is passed and left', () => withFreshStore(leg, async (s) => {
    await s.owners.writeTombstone({ orgId: O, runId: 'again', kind: 'swept' });
    expect(await s.admission.admit(agent('again', { tombstonePolicy: 'ignore' }))).toMatchObject({ outcome: 'born', ranAgain: 'deleted' });
    expect(await countRows(s, 'run_tombstones', { org_id: O })).toBe(0);
    const derived = `run1_${'a'.repeat(32)}`;
    await s.owners.writeTombstone({ orgId: O, runId: derived, kind: 'swept' });
    await expect(s.admission.admit(agent(derived, { tombstonePolicy: 'ignore' }))).rejects.toBeInstanceOf(RunSweptError);
    expect(await countRows(s, 'run_tombstones', { org_id: O })).toBe(1);
    // The root scope's row, in an organization that adopted the root.
    await s.owners.readOwnerMarks({ orgId: 'org-r' });
    await setAdoptedRoot(s, 'org-r');
    await s.owners.writeTombstone({ orgId: '', runId: 'rooted', kind: 'swept' });
    await expect(s.admission.admit(agent('rooted', { orgId: 'org-r' }))).rejects.toBeInstanceOf(RunSweptError);
    expect(await s.admission.admit(agent('rooted', { orgId: 'org-r', tombstonePolicy: 'ignore' }))).toMatchObject({ outcome: 'born', ranAgain: 'passed' });
    expect(await countRows(s, 'run_tombstones', { org_id: '' })).toBe(1);
    // A run the organization holds is not refused by a swept row beside it (W29): entered again.
    await s.owners.writeTombstone({ orgId: O, runId: 'again', kind: 'swept' });
    expect(await s.admission.admit(agent('again'))).toMatchObject({ outcome: 'entered' });
  }));

  it('run a swept id again: a kill between the delete and the insert leaves the tombstone in place', async () => {
    const r = await openRecorded(await leg.fresh());
    const s = r.store;
    await s.owners.writeTombstone({ orgId: O, runId: 'k1', kind: 'swept' });
    // Measure the path, then fail the runs insert (the statement right after the tombstone's delete).
    await s.owners.writeTombstone({ orgId: O, runId: 'scratch', kind: 'swept' });
    const m = r.mark();
    await s.admission.admit(agent('scratch', { tombstonePolicy: 'ignore' }));
    const st = r.since('admission.admit', m);
    const del = st.findIndex((x) => x.tables.includes('run_tombstones') && /DELETE|deleteMany/.test(x.text));
    expect(del).toBeGreaterThan(-1);
    const insertN = st[del + 1]!.n;
    expect(st[del + 1]!.tables).toContain('runs');
    r.arm({ operation: 'admission.admit', statement: insertN, mode: { kind: 'throw' } });
    await expect(s.admission.admit(agent('k1', { tombstonePolicy: 'ignore' }))).rejects.toThrow(/injected fault/);
    expect(await countRows(s, 'run_tombstones', { org_id: O })).toBe(1);
    expect(await countRows(s, 'runs', { org_id: O, run_id: 'k1' })).toBe(0);
    await s.close();
  });

  it('R5: `status` for every combination of outcome and suspended_count, derived in one place', () => withFreshStore(leg, async (s) => {
    let n = 0;
    for (const outcome of [null, 'running', 'completed', 'failed', 'canceled']) {
      for (const sc of [0, 2]) {
        const id = `st-${n++}`;
        await s.admission.admit(agent(id));
        await setRunState(s, O, id, { outcome, suspendedCount: sc });
        const want = deriveStatus(outcome, sc, true);
        expect((await rowOf(s, 'runs', { org_id: O, run_id: id }, { status: 'text' }))!.status, `${outcome}/${sc}`).toBe(want);
      }
    }
    expect(deriveStatus(null, 0, true)).toBe('completed');
    expect(deriveStatus('canceled', 3, true)).toBe('canceled');
    // A run that ended reads its own ending even while something under it waits.
    expect(deriveStatus('failed', 1, true)).toBe('failed');
    expect(deriveStatus('completed', 1, true)).toBe('completed');
    expect(deriveStatus(null, 1, true)).toBe('suspended');
    // Never admitted: no outcome reads `pending`; any outcome, or a suspension, still decides as above.
    expect(deriveStatus(null, 0, false)).toBe('pending');
    expect(deriveStatus(undefined, 0, false)).toBe('pending');
    expect(deriveStatus('completed', 0, false)).toBe('completed');
    expect(deriveStatus('failed', 0, false)).toBe('failed');
    expect(deriveStatus('canceled', 3, false)).toBe('canceled');
    expect(deriveStatus(null, 1, false)).toBe('suspended');
  }));

  it('the lock order (R13): the caller\'s lock, the marks, the parent, the run, the thread, then the counts and the feed last; the feed is the last statement', async () => {
    const r = await openRecorded(await leg.fresh());
    const s = r.store;
    await s.admission.admit(agent('par'));
    const locks = observeLocks(s);
    const m = r.mark();
    await s.admission.admit(agent('agent:par:c', { startedBy: 'sub_agent', parentRunId: 'par', threadId: 'th', lock: { owner: 'w', token: 't', ttlMs: 1000 } }));
    locks.stop();
    const tx = locks.transactions.filter((t) => t.label === 'admitRun' && t.outcome === 'committed').at(-1)!;
    const firstAt = (table: string, key?: unknown) => tx.locks.findIndex((l) => l.table === table && (key === undefined || l.key[1] === key));
    const order = [firstAt('run_holds'), firstAt('subjects'), firstAt('organizations'), firstAt('runs', 'par'), firstAt('runs', 'agent:par:c'), firstAt('threads'), firstAt('org_run_counts'), firstAt('run_changes')];
    expect(order.every((x) => x >= 0), JSON.stringify(tx.locks)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(tx.locks.at(-1)!.table).toBe('run_changes');
    expect(tx.locks.find((l) => l.table === 'runs' && l.key[1] === 'par')!.mode).toBe('shared');
    // The statement recorder: `run_changes` is the last statement of every admission transaction that committed.
    const txs = r.transactions('admission.admit', m);
    const last = txs.at(-1)!.statements.at(-1)!;
    expect(last.tables).toEqual(['run_changes']);
    await s.close();
  });

  it('the actor lock reads the frozen request: an operator driving an end user\'s run is refused with RunActorMismatchError and its detail.ownerActor', () => withFreshStore(leg, async (s) => {
    const { refuseActorMismatch } = await import('../../../src/store/admission/rules.js');
    const { freezeInput } = await import('./fixture.js');
    await s.admission.admit(agent('act', { details: { actor: 'end-user-1' } }));
    // Before the freeze the engine's actor lock does not read it (`frozen?.actor` of a frozen request only).
    expect(() => refuseActorMismatch('act', undefined, 'operator')).not.toThrow();
    let frozen = await s.admission.readFrozenRequest({ orgId: O, runId: 'act' });
    expect(() => refuseActorMismatch('act', frozen, 'operator')).not.toThrow();
    await freezeInput(s, O, 'act', { prompt: 'hi' });
    frozen = await s.admission.readFrozenRequest({ orgId: O, runId: 'act' });
    try { refuseActorMismatch('act', frozen, 'operator'); expect.unreachable(); } catch (e) {
      expect(e).toBeInstanceOf(RunActorMismatchError);
      expect((e as RunActorMismatchError).detail).toEqual({ runId: 'act', ownerActor: 'end-user-1', requestedActor: 'operator' });
    }
    expect(() => refuseActorMismatch('act', frozen, 'end-user-1')).not.toThrow();
    expect(() => refuseActorMismatch('act', frozen, 'operator', true)).not.toThrow();
  }));

  it('LAST ACTIVITY and the feed: every statement of A3 that inserts or updates a `runs` row sets `last_activity_at`, and every transaction that writes `runs` ends with `run_changes`', async () => {
    const r = await openRecorded(await leg.fresh());
    const s = r.store;
    const m = r.mark();
    await s.admission.birthIfMissing({ orgId: O, runId: 'la', caller: ann });
    await s.admission.admit(agent('la', { threadId: 'th-la' }));            // a birth record admitted
    await s.admission.admit(agent('la'));                                   // entered again
    await s.admission.admit(agent('la2', { threadId: 'th-la2', caller: ann }));
    await s.admission.admit(agent('la3', { threadId: 'th-la2', caller: STAFF })); // staff on a user's thread: the owner update
    const all = [...r.since('admission.admit', m), ...r.since('admission.birthIfMissing', m)];
    // A write of a `runs` row: SQL's INSERT / UPDATE on `runs`, or a MongoDB write command on the `runs` collection
    // (the recorder names it `runs.<method>`), except the fence write of an exclusive read (MONGODB'S FOR UPDATE),
    // which writes no content of the run.
    const writesRuns = (x: { text: string; tables: readonly string[]; params: readonly unknown[] }) =>
      x.tables[0] === 'runs' && (/^\s*(INSERT|UPDATE)/i.test(x.text)
        || (/^(gnl_)?runs\.(updateOne|updateMany|insertOne|insertMany|replaceOne|findOneAndUpdate|findOneAndReplace|bulkWrite)$/.test(x.text) && !isMongoFenceUpdate(x.params[1])));
    const runWrites = all.filter(writesRuns);
    expect(runWrites.length).toBeGreaterThanOrEqual(6);
    for (const w of runWrites) expect(`${w.text} ${JSON.stringify(w.params, (_k, v) => (typeof v === "bigint" ? String(v) : v))}`, w.text).toMatch(/last_activity_at/);
    for (const t of [...r.transactions('admission.admit', m), ...r.transactions('admission.birthIfMissing', m)]) {
      if (t.statements.some(writesRuns)) expect(t.statements.at(-1)!.tables).toEqual(['run_changes']);
    }
    await s.close();
  });
});
