// "fork a run" and "hand a run over to its next period" (plan A5c) on every store: only what today's 0.18 suite cannot
// catch on the new store (the owner's decision of 29 Nov 2026): the rules the design added (THE BIRTH FIRST as a birth
// record through THE TOMBSTONE CHECK, the first-wins copy that a second fork finishes, the seeds counted only for rows
// a call inserted, W28's ROW copied whole into the fork's own window, the lost birth's refusal before any marker),
// the engine's values (the copied exact time, JSON, bytes), the isolation of organizations and persons, and the lock
// order of the copy's transaction (T-FORK).
import { expect } from 'vitest';
import { observeLocks, type Store } from '../../../src/store/port.js';
import type { LockEntry } from '../../../src/store/lock-record.js';
import { orgView, personView } from '../../../src/store/views.js';
import { withFreshStore } from '../harness.js';
import { eachLeg } from '../admission/fixture.js';
import { hash, xreq } from '../tool-calls/window-fixture.js';
import { O, argsHashOf, countRows, forkSnapshot, rowOf, seedSource } from './fixture.js';

const fork = (s: Store, newRunId: string, step = 1, extra: Record<string, unknown> = {}) => s.lineage.forkRun({ orgId: O, sourceRunId: 'src', step, newRunId, argsHashOf, ...extra });

eachLeg('lineage: fork a run', (leg, it) => {
  it("the fork carries its source's LIMITS as stored (today the fork's `:input` is the source's whole record, `limits` with it, `time-travel.ts:375-376`)", () => withFreshStore(leg, async (s) => {
    await s.admission.admit({ orgId: O, runId: 'lim', caller: { kind: 'user', id: 'ann' } as never, kind: 'agent', startedBy: 'direct', entityName: 'helper',
      details: { limits: { maxCostUsd: 1.25, maxToolCalls: 7, maxSteps: 12, strict: true, loopOnRepeat: 'reflect', sideEffectDuplicates: { mode: 'ask' } as never, limitsSource: 'birth', limitsVersion: 2 } } });
    await s.lineage.forkRun({ orgId: O, sourceRunId: 'lim', step: 0, newRunId: 'lim-f', argsHashOf });
    const cols = { max_tool_calls: 'int', max_steps: 'int', strict: 'bool', loop_on_repeat: 'text', side_effect_duplicates: 'json', limits_source: 'text', limits_version: 'int' } as const;
    const src = await rowOf(s, 'run_details', { org_id: O, run_id: 'lim' }, cols as never);
    expect(src).toMatchObject({ max_tool_calls: 7, max_steps: 12, strict: true, loop_on_repeat: 'reflect', limits_source: 'birth', limits_version: 2 });
    expect(await rowOf(s, 'run_details', { org_id: O, run_id: 'lim-f' }, cols as never)).toEqual(src);
  }));

  it('THE BIRTH FIRST: a birth record (`fork`, its source, the source\'s owner, not admitted, listed `completed`), then the copy with its seeds from the rows it inserted, W28\'s ROW whole in the fork\'s own window, and the request with its exact `input_at`', () => withFreshStore(leg, async (s) => {
    await seedSource(s, O);
    expect(await fork(s, 'f1')).toEqual({ newRunId: 'f1', copiedModel: 1, copiedTool: 2 });
    const snap = (await forkSnapshot(s, O, 'f1')) as Record<string, any>;
    expect(snap.run).toMatchObject({
      started_by: 'fork', forked_from_run_id: 'src', owner_kind: 'user', subject_id: 'ann', admitted_at: null, parent_run_id: null, request_root_id: 'f1', status: 'completed', owner_recorded: true,
      // the unresumed fork lists with its source's thread, agent and kind (PL98e)
      thread_id: 'th-src', entity_name: 'helper', kind: 'agent',
      // step 0, t1, w1: three rows, `next_ord` 3; one model step's usage; every call counted in `tool_calls`; only t1 (call mode) moves the succeeded count and the chain
      next_ord: 3, model_steps: 1, input_tokens: 10, output_tokens: 5, total_tokens: 18, tool_calls: 2, succeeded_tool_calls: 1, loop_last_tool: 'charge', loop_last_args_hash: Buffer.from(hash(7), 'hex'), loop_repeats: 1, loop_reflected: false,
    });
    expect(snap.steps).toMatchObject({ ord: 1, estimate_charged: true });
    expect(snap.steps1).toBe(1);
    expect(snap.t1).toMatchObject({ ord: 2, state: 'succeeded', result: { json: { ok: 't1' } }, run_id: 'f1', call_address: 'f1:tool:t1', seat_state: 'none' });
    expect(snap.w1).toMatchObject({ ord: 3, state: 'succeeded', source_scope_kind: 'request', source_scope_id: 'f1', request_root_id: 'f1' });
    // THE ROW copied whole (`renewed_at` the stored value itself), the source's left as it is.
    const src = (await s.toolCalls.readWindow({ orgId: O, key: xreq('src') }))!;
    expect(snap.row).toEqual({ state: src.state, result: src.result, attempts: src.attempts, renewedAt: src.renewedAt, ownerKind: src.ownerKind });
    expect((await s.toolCalls.readWindow({ orgId: O, key: xreq('f1') }))!.rev).not.toBe(src.rev);
    // The request: the source's input and its time as stored.
    const srcDetails = await rowOf(s, 'run_details', { org_id: O, run_id: 'src' }, { input: 'json', input_at: 'time', actor: 'text', origin: 'text' });
    expect(snap.details).toEqual(srcDetails);
    // "read a run" of the fork: the source's order, step then its calls.
    const read = await s.steps.readRun({ orgId: O, runId: 'f1' });
    expect(read.map((e) => e.key)).toEqual(['f1:model:0', 'f1:tool:t1', 'f1:tool:w1']);
  }));

  it('the first-wins copy: a second fork into the same id inserts only what is missing, so `ord` and the seeds count each row once (PL59i)', () => withFreshStore(leg, async (s) => {
    await seedSource(s, O);
    await fork(s, 'f1', 0);
    const born = (await forkSnapshot(s, O, 'f1')) as Record<string, any>;
    expect(born.run).toMatchObject({ next_ord: 0, model_steps: 0, tool_calls: 0 });
    await fork(s, 'f1', 1);
    const once = await forkSnapshot(s, O, 'f1');
    await fork(s, 'f1', 1);
    expect(await forkSnapshot(s, O, 'f1')).toEqual(once);
    expect((once as any).run).toMatchObject({ next_ord: 3, model_steps: 1, tool_calls: 2, succeeded_tool_calls: 1, loop_repeats: 1 });
  }));

  it('THE TOMBSTONE CHECK at the birth: a swept or erased fork id is refused with nothing written; a compensated or absent source is refused first', () => withFreshStore(leg, async (s) => {
    await seedSource(s, O);
    await s.owners.writeTombstone({ orgId: O, runId: 'swept', kind: 'swept' });
    await s.owners.writeTombstone({ orgId: O, runId: 'gone', kind: 'erased' });
    await expect(fork(s, 'swept')).rejects.toThrow();
    await expect(fork(s, 'gone')).rejects.toThrow();
    expect(await countRows(s, 'runs', { org_id: O, run_id: 'swept' })).toBe(0);
    expect(await countRows(s, 'runs', { org_id: O, run_id: 'gone' })).toBe(0);
    await expect(s.lineage.forkRun({ orgId: O, sourceRunId: 'nobody', step: 1, newRunId: 'f9', argsHashOf })).rejects.toThrow(/does not exist/);
    await s.toolCalls.condemnRun({ orgId: O, runId: 'src' });
    await expect(fork(s, 'f2')).rejects.toThrow();
    expect(await countRows(s, 'runs', { org_id: O, run_id: 'f2' })).toBe(0);
  }));

  it('a lost birth: a fork id another owner holds is refused, nothing copied; the engine\'s candidates give the first free id', () => withFreshStore(leg, async (s) => {
    await seedSource(s, O);
    await s.admission.birthIfMissing({ orgId: O, runId: 'taken', caller: { kind: 'user', id: 'bob' } as never });
    await expect(fork(s, 'taken')).rejects.toThrow();
    expect(await countRows(s, 'steps', { org_id: O, owner_id: 'taken' })).toBe(0);
    const out = await s.lineage.forkRun({ orgId: O, sourceRunId: 'src', step: 1, argsHashOf, candidates: (n) => (n <= 3 ? (n === 1 ? 'taken' : `src#fork-${n}`) : undefined) });
    expect(out.newRunId).toBe('src#fork-2');
  }));

  it('isolation: a person\'s port may not fork; another organization finds no source', () => withFreshStore(leg, async (s) => {
    await seedSource(s, O);
    await expect(s.lineage.forkRun({ via: personView(orgView(s, O), 'ann'), sourceRunId: 'src', step: 1, newRunId: 'p1', argsHashOf })).rejects.toThrow();
    await expect(s.lineage.forkRun({ orgId: 'other', sourceRunId: 'src', step: 1, newRunId: 'p1', argsHashOf })).rejects.toThrow(/does not exist/);
    expect(await countRows(s, 'runs', { run_id: 'p1' })).toBe(0);
  }));

  it('the copy\'s lock order (T-FORK): the fork\'s `runs` FOR UPDATE, its `tool_calls`, the source\'s ROW shared, the fork\'s ROW, the feed last', () => withFreshStore(leg, async (s) => {
    await seedSource(s, O);
    const obs = observeLocks(s);
    try { await fork(s, 'f1'); } finally { obs.stop(); }
    const of = (label: string) => obs.transactions.filter((x) => x.label === label && x.outcome === 'committed').map((x) => x.locks.map((l: LockEntry) => `${l.table}:${l.mode === 'shared' ? 'S' : 'X'}`));
    const copies = of('lineage.forkCopy');
    expect(copies).toEqual([
      ['runs:X', 'steps:X', 'run_changes:X'],
      ['runs:X', 'tool_calls:X', 'run_changes:X'],
      ['runs:X', 'tool_calls:X', 'call_claims:S', 'call_claims:X', 'run_changes:X'],
    ]);
    expect(of('lineage.forkBirth')[0]!.slice(-3)).toEqual(['runs:X', 'org_run_counts:X', 'run_changes:X']);
  }));
});

eachLeg('lineage: hand a run over to its next period', (leg, it) => {
  const seed = async () => ({ messages: [{ role: 'user', content: 'carried' }], inputHash: { hash: 'ab'.repeat(32), form: 'json' as const } });
  it('the birth record of the next period (the source\'s kind, owner, request root; `rolled_from_run_id`; `input_at` the store\'s), then the marker, first wins; a second call returns the decided period', () => withFreshStore(leg, async (s) => {
    await seedSource(s, O);
    const out = await s.lineage.rolloverRun({ orgId: O, sourceRunId: 'src', newRunId: 'p2', seed });
    expect(out).toEqual({ newRunId: 'p2', seededMessages: 1, messages: [{ role: 'user', content: 'carried' }] });
    expect(await rowOf(s, 'runs', { org_id: O, run_id: 'p2' }, { kind: 'text', started_by: 'text', rolled_from_run_id: 'text', owner_kind: 'text', subject_id: 'text', request_root_id: 'text', thread_id: 'text', admitted_at: 'time', owner_recorded: 'bool' }))
      .toEqual({ kind: 'agent', started_by: 'direct', rolled_from_run_id: 'src', owner_kind: 'user', subject_id: 'ann', request_root_id: 'src', thread_id: 'th-src', admitted_at: null, owner_recorded: true });
    const d = (await rowOf(s, 'run_details', { org_id: O, run_id: 'p2' }, { input: 'json', input_hash: 'bytes', input_hash_form: 'text', starter: 'text', input_at: 'time' }))!;
    expect(d).toMatchObject({ input: { json: { messages: [{ role: 'user', content: 'carried' }] } }, input_hash: Buffer.from('ab'.repeat(32), 'hex'), input_hash_form: 'json', starter: null });
    expect(typeof d.input_at).toBe('number');
    expect(await rowOf(s, 'runs', { org_id: O, run_id: 'src' }, { rolled_over_to: 'text' })).toEqual({ rolled_over_to: 'p2' });
    expect((await s.lineage.rolloverRun({ orgId: O, sourceRunId: 'src', newRunId: 'p3', seed })).newRunId).toBe('p2');
    expect(await countRows(s, 'runs', { org_id: O, run_id: 'p3' })).toBe(0);
  }));

  it('a lost birth whose winner the source\'s owner may not act on is refused before any marker; a swept next id is refused at the birth', () => withFreshStore(leg, async (s) => {
    await seedSource(s, O);
    await s.admission.birthIfMissing({ orgId: O, runId: 'p2', caller: { kind: 'user', id: 'bob' } as never });
    await expect(s.lineage.rolloverRun({ orgId: O, sourceRunId: 'src', newRunId: 'p2', seed })).rejects.toThrow();
    expect(await rowOf(s, 'runs', { org_id: O, run_id: 'src' }, { rolled_over_to: 'text' })).toEqual({ rolled_over_to: null });
    await s.owners.writeTombstone({ orgId: O, runId: 'p4', kind: 'swept' });
    await expect(s.lineage.rolloverRun({ orgId: O, sourceRunId: 'src', newRunId: 'p4', seed })).rejects.toThrow();
    expect(await countRows(s, 'runs', { org_id: O, run_id: 'p4' })).toBe(0);
    expect(await rowOf(s, 'runs', { org_id: O, run_id: 'src' }, { rolled_over_to: 'text' })).toEqual({ rolled_over_to: null });
  }));
});
