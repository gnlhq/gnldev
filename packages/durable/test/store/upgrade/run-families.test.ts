// THE UPGRADE OF A RUN'S OWN FAMILIES (plan A15, "A15b"; the owner's test policy: one test per record SHAPE): a 0.18
// store written through the published 0.18 SqliteStorage and journal, upgraded by the new module, read back through the new
// store's reads and compared with today's answers on the same records (today's `readRun`, the recorded protections,
// `forkRun` + `runOwnerOf`, read on the 0.18 store before the upgrade). Then a kill at every statement of each step
// this package adds or extends resumes to the same rows. SQLite; the other engines run these on the servers.
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { stampFormat } from '../../../src/format.js';
import { argsHash, contentFingerprint, rawInputFingerprint } from '../../../src/hash.js';
import { protectionsOfLegacyRow, protectionsOfRecord } from '../../../src/recorded-protections.js';
import { legacy018 } from '../../legacy-018.js';
import { openStore, type OpenStoreOptions } from '../../../src/store/open.js';
import type { Store } from '../../../src/store/port.js';
import { argsCallId } from '../../../src/store/upgrade/calls.js';
import { STORE_UPGRADE_STEPS } from '../../../src/store/upgrade/names.js';
import { upgradeFrom018 } from '../../../src/store/upgrade/upgrade.js';
import { faultSeams } from '../faults.js';
import { LEGS, legIt, TEST_KEY, type Leg } from '../harness.js';
import { checksumOf, cloneFile, DatabaseSync, legacyRunOwnerOf, openNew, sqliteOptions, write018 } from './fixture.js';

const sha = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex');
const usage = (i: number, o: number) => ({ usage: { inputTokens: i, outputTokens: o, totalTokens: i + o }, response: { modelId: 'gpt-4o-mini' } });
const LIMITS = 'proc:__gnl_limits_counters';
const XREQ = (tool: string, h: string) => `xreq:r-calls:args-${tool}-${h}`;
const H = { mir: 'aaaaaaaaaaaaaaaa', ref: 'bbbbbbbbbbbbbbbb', ptr: 'cccccccccccccccc', book: 'dddddddddddddddd', ok: '0123456789abcdef' };

/** The 0.18 world of this package's families, written through today's journal. */
const world = () => write018(async (j) => {
  // THE RUN'S TOOL RECORDS (U-8's run-scoped rows), with the limits the record was born with.
  await j.put('r-calls:input', stampFormat({ prompt: 'p', resourceId: 'alice', at: 1_000, limits: { maxTokens: 100.7, maxConcurrency: 2.5, maxCostUsd: 0, loopDetection: { maxRepeats: 2, onRepeat: 'reflect' } }, toolPolicy: 'strict', maxSteps: 7 }));
  await j.put('r-calls:model:0', { ...usage(1, 1), content: [
    { type: 'tool-call', toolCallId: 'c-fail', toolName: 'pay', input: '{"amount":5}' },
    { type: 'tool-call', toolCallId: 'c-run', toolName: 'pay', input: { amount: 6 } },
  ] });
  await j.put('r-calls:tool:c-ok', {
    status: 'succeeded', output: 42, argsHash: H.ok, toolName: 'pay', resolvedToolCallIds: ['c-ok'], resolvedBy: [{ runId: 'r-calls', toolCallId: 'c-ok' }],
    idempotencyKey: 'k-1', declaredBy: { by: 'ops', at: 5_000, note: 'seen' }, answers: [{ answer: 'not-done', by: 'ops', at: 4_000, attempts: 1 }], attempts: 2,
  });
  await j.put('r-calls:tool:c-fail', { status: 'failed', error: 'boom', attempts: 2, sideEffect: true, toolName: 'pay', didNotRun: true });
  await j.put('r-calls:tool:c-run', { status: 'running', startedAt: 3_000, attempts: 1, toolName: 'pay', claimTtlMs: 1_000, concludedDead: { at: 3_500 }, declaredNotDone: { by: 'ops', at: 3_600, attempts: 1 } });
  await j.put('r-calls:tool:c-den', { status: 'denied', output: { __denied: true, reason: 'no' }, toolName: 'pay' });
  await j.put('r-calls:tool:c-sus', { status: 'suspended', output: { __gnl_suspend: { kind: 'approve', toolCallId: 'c-sus' } }, toolName: 'pay', attempts: 1 });
  await j.put('r-calls:tool:c-mir', { status: 'succeeded', output: 7, toolName: 'ship', mirrorOf: XREQ('ship', H.mir), ranBy: { runId: 'r-calls', toolCallId: 'c-mir' }, resolvedToolCallIds: ['c-mir'] });
  await j.put('r-calls:proc:__gnl_window_claim:c-mir', { claim: XREQ('ship', H.mir) });
  await j.put('r-calls:tool:c-ref', { status: 'refused', output: 'nope', argsHash: H.ref, toolName: 'ship' });
  await j.put('r-calls:proc:__gnl_window_claim:c-ref', { claim: XREQ('ship', H.ref) });
  await j.put('r-calls:proc:__gnl_window_claim:c-ptr', { claim: XREQ('ship', H.ptr) });
  await j.put(`r-calls:tool:args-book-${H.book}`, { status: 'succeeded', output: 'b', argsHash: H.book, toolName: 'book', resolvedToolCallIds: ['c-x'] });
  await j.put('r-calls:proc:late-c-ok', { late: [{ id: 'L1', attempt: 1, at: 6_000, output: 43, sameAsSettled: false }, { attempt: 2, output: 44 }] });
  await j.put('r-calls:comp:c-ok', { status: 'compensated', output: 'refunded', at: 7_000 });
  await j.put(`r-calls:comp:args-book-${H.book}`, { status: 'running', startedAt: 1_000 });
  await j.put('r-calls:comp:c-gone', { status: 'compensated', output: 1, at: 1 });
  await j.put('r-calls:proc:__gnl_compensated', { at: 8_000 });
  // THE RUN'S LIMITS: the legacy `cfg:limits` row (a record without `limits`), neither, and limits today refuses.
  await j.put('r-legacy:input', stampFormat({ prompt: 'p' }));
  await j.put('r-legacy:cfg:limits', { maxToolCalls: 3, taintedSideEffects: 'warn' });
  await j.put('r-none:input', stampFormat({ prompt: 'p' }));
  await j.put('r-bad:input', stampFormat({ prompt: 'p', limits: { maxTokens: 'many' } }));
  // U-1 A LOSER'S SPEND: the counter charged a racing loser's step that left no record (its totals win).
  await j.put('r-loser:input', stampFormat({ prompt: 'p' }));
  await j.put('r-loser:model:0', usage(10, 10));
  await j.incrBy(`r-loser:${LIMITS}`, { modelStepsSeen: 1, totalTokens: 500, costUsd: 0.5 });
  // U-2: a run broken mid-stream (its last step a partial copy) and one whose counter walked past it.
  await j.put('r-cut:input', stampFormat({ prompt: 'p' }));
  await j.put('r-cut:model:0', usage(2, 2));
  await j.put('r-cut:model:1', { partial: true, parts: [{ type: 'text-delta', delta: 'abcdefgh' }] });
  await j.put('r-past:input', stampFormat({ prompt: 'p' }));
  await j.put('r-past:model:0', { partial: true, parts: [{ type: 'text-delta', delta: 'abcdefgh' }] });
  await j.incrBy(`r-past:${LIMITS}`, { modelStepsSeen: 1, totalTokens: 9, costUsd: 0 });
  // THE TOMBSTONE CHECK AT THE INSERT: a swept id beside a run whose input holds a request (passed, kept); an erased
  // one (refused); a swept one beside a birth record with no request (refused); an organization's tombstone alone.
  await j.put('r-swept:input', stampFormat({ prompt: 'again' }));
  await j.put(`__run_swept__:${sha('r-swept')}`, { at: 9_000, workKeyHash: '00112233aabbccdd', workScope: 'resource' });
  await j.put('r-erased:input', stampFormat({ prompt: 'p' }));
  await j.put(`__run_erased__:${sha('r-erased')}`, { erased: true, at: 9_100 });
  await j.put('r-bare-swept:input', stampFormat({ resourceId: 'zed' }));
  await j.put(`__run_swept__:${sha('r-bare-swept')}`, { at: 9_200 });
  await j.put(`org:acme:__run_swept__:${sha('gone')}`, { at: 9_300 });
  // A WORKFLOW RUN'S RECORDS: the registry record of each status, step outputs, claims, the retry counter's two
  // halves, a fallback marker, a resume payload, the cancel flag.
  await j.put('wf-s:input', stampFormat({ workflow: 'flow', resourceId: 'alice' }));
  await j.put('wfrun:wf-s', { runId: 'wf-s', status: 'suspended', stepId: 'approve', waitId: 'approve', reason: { kind: 'time', untilMs: 99_000 }, workflowName: 'flow', updatedAt: 5_000, suspendSeq: 2 });
  await j.put('wf-s:wf:fetch:_claim', { startedAt: 100 });
  await j.put('wf-s:wf:fetch', { a: 1 });
  await j.put('wf-s:wf:approve:_claim', { startedAt: 200, released: true });
  await j.put('wf-s:wf:pay:_claim', { startedAt: 300, failed: true });
  await j.put('wf-s:wf:pay:attempts', 1);
  await j.incrBy('wf-s:wf:pay:attempts', { n: 3 });
  await j.put('wf-s:wf:pay:_fallback', { __gnlFallback: true, attempts: 3, stepId: 'payAlt' });
  await j.put('wf-s:wf:_resume:later', { ok: true });
  await j.put('wf-f:input', stampFormat({ workflow: 'flow' }));
  await j.put('wfrun:wf-f', { runId: 'wf-f', status: 'forked', forkedFrom: { runId: 'wf-s', fromStepId: 'fetch' }, at: 1 });
  await j.put('wf-c:input', stampFormat({ workflow: 'flow' }));
  await j.put('wf-c:wf:_canceled', { at: 7_000, reason: 'stop' });
  await j.put('wfrun:wf-c', { runId: 'wf-c', status: 'canceled', stepId: 'next', updatedAt: 7_000, suspendSeq: 1 });
  // THE WINDOWS' RECORDS (U-8): a request ROW of each of several states, a thread ROW, cross-run ROWs with and without
  // their owner companion, an owner companion whose record is absent, a window's late reports, an organization's ROW.
  await j.put(XREQ('ship', H.mir), { status: 'succeeded', output: 7, argsHash: H.mir, toolName: 'ship', ranBy: { runId: 'r-calls', toolCallId: 'c-mir' }, resolvedToolCallIds: ['c-mir'], sideRecords: { dup: true }, delegation: true });
  await j.put(XREQ('ship', H.ptr), { status: 'running', startedAt: 2_000, attempts: 1, toolName: 'ship', claimTtlMs: 500, concludedDead: { at: 2_500 }, answers: [{ answer: 'not-done', by: 'ops', at: 1_900, attempts: 1 }] });
  await j.put('xthr:t1:args-pay-eeeeeeeeeeeeeeee', { status: 'suspended', output: { __gnl_suspend: { kind: 'approve', toolCallId: 'c-x', inDoubt: { status: 'unknown' } } }, toolName: 'pay', attempts: 1 });
  await j.put('xrun:args-pay-ffffffffffffffff', { status: 'failed', error: 'x', toolName: 'pay', sideEffect: true, attempts: 1, ranBy: { runId: 'r-calls', toolCallId: 'c-fail' } });
  await j.put('xrun:owner-pay-ffffffffffffffff', { resourceId: 'alice', orgId: 'acme' });
  await j.put('xrun:args-pay-9999999999999999', { status: 'released', notStarted: true, releasedAt: 10, toolName: 'pay' });
  await j.put('xrun:owner-ghost-1111111111111111', { resourceId: 'bob' });
  await j.put('xreq:r-calls:late-ship-aaaaaaaaaaaaaaaa', { late: [{ id: 'WL', attempt: 1, at: 11, output: 8 }] });
  await j.put('org:acme:xreq:r-x:args-x-1212121212121212', { status: 'denied', output: { __denied: true }, toolName: 'x' });
});

const detail = (report: Awaited<ReturnType<typeof upgradeFrom018>>, step: string) => report.steps.find((x) => x.step === step)!.detail as Record<string, any>;
function rows(path: string, sql: string, ...p: unknown[]): Array<Record<string, any>> {
  const db = new DatabaseSync(path);
  try { return db.prepare(sql).all(...(p as never[])) as never; } finally { db.close(); }
}
async function today<T>(path: string, f: (j: any) => Promise<T>): Promise<T> {
  const old = await legacy018();
  const st = new old.SqliteStorage(path);
  try { return await f(old.toJournal(st.runs)); } finally { await st.close(); }
}

describe('the upgrade from 0.18: a run\'s own families (SQLite)', () => {
  it('THE RUN\'S TOOL RECORDS: readRun gives today\'s entries, in today\'s order, for every call shape (call mode, mirror, refused, args mode)', async () => {
    const path = await world();
    const was: any[] = await today(path, (j) => j.readRun('r-calls'));
    await upgradeFrom018({ store: sqliteOptions(path) });
    const s = await openNew(path);
    const now = await s.steps.readRun({ orgId: '', runId: 'r-calls' });
    expect(now.map((e) => [e.key, e.kind])).toEqual(was.map((e: any) => [e.key, e.kind]));
    for (const [n, e] of was.entries()) {
      if (e.kind !== 'tool') continue;
      // Every field today's entry shows, the window's own key (`mirrorOf`) and the stamp aside, reads back equal.
      const { mirrorOf: _m, _v, ...fields } = e.value as Record<string, unknown>;
      expect(now[n]!.value, e.key).toMatchObject(fields);
    }
  });

  it('THE CALL ROWS\' COLUMNS: hashes, the window reference, the pointer, A POINTER ROW, the args row\'s id, late reports, compensation', async () => {
    const path = await world();
    const report = await upgradeFrom018({ store: sqliteOptions(path) });
    const calls = Object.fromEntries(rows(path, `SELECT * FROM gnl_tool_calls WHERE run_id = 'r-calls'`).map((r) => [r.tool_call_id, r]));
    const hex = (b: Uint8Array | null) => (b ? Buffer.from(b).toString('hex') : null);
    // A record without `argsHash` takes the hash of its model step's tool-call part (the JSON text parsed first).
    expect(hex(calls['c-fail'].args_hash)).toBe(argsHash({ amount: 5 }));
    expect(hex(calls['c-run'].args_hash)).toBe(argsHash({ amount: 6 }));
    expect(hex(calls['c-den'].args_hash)).toBeNull();
    // A MIRROR: the hash and the source from `mirrorOf`, its pointer marked; the refused record's source from its pointer.
    expect({ h: hex(calls['c-mir'].args_hash), k: calls['c-mir'].source_scope_kind, id: calls['c-mir'].source_scope_id, t: calls['c-mir'].source_tool_name, p: calls['c-mir'].window_pointed, ran: calls['c-mir'].ran_by_call_id })
      .toEqual({ h: H.mir, k: 'request', id: 'r-calls', t: 'ship', p: 1, ran: calls['c-mir'].call_id });
    expect({ k: calls['c-ref'].source_scope_kind, h: hex(calls['c-ref'].args_hash) }).toEqual({ k: 'request', h: H.ref });
    expect(calls['c-ok'].source_scope_kind).toBeNull();
    // A POINTER ROW: running with no holder, no entry (`ord` NULL), the hash and tool from its claim.
    expect(calls['c-ptr']).toMatchObject({ state: 'running', ord: null, window_pointed: 1, holder_hold_id: null, tool_name: 'ship', dedupe: 'call', claim_epoch: 0 });
    // The legacy args-mode record: one 'args' row under the bounded id, its hash from its id, no source.
    const args = calls[argsCallId('book', H.book)];
    expect(args).toMatchObject({ dedupe: 'args', tool_name: 'book', source_scope_kind: null, comp_state: 'running', comp_claim_epoch: 1, comp_started_at: 1_000 });
    expect(args.comp_provider_key).toBe(`r-calls:comp:args-book-${H.book}`);
    expect(hex(args.args_hash)).toBe(H.book);
    // Compensation: the refund key byte for byte, the result, its time; the run's tombstone on `runs`.
    expect(calls['c-ok']).toMatchObject({ comp_state: 'compensated', comp_result: '{"json":"refunded"}', comp_settled_at: 7_000, comp_provider_key: 'r-calls:comp:c-ok', seat_state: 'counted' });
    expect(rows(path, `SELECT compensated_at FROM gnl_runs WHERE run_id = 'r-calls'`)).toEqual([{ compensated_at: 8_000 }]);
    expect(detail(report, 'legacy-runs').compOrphans).toEqual(['r-calls:comp:c-gone']);
    // The call's late reports: one row each, the id kept or minted, tied to the call's row.
    const late = rows(path, `SELECT report_id, call_id, attempt, result, same_as_settled, reported_at, run_id, subject_id FROM gnl_tool_call_late_reports WHERE run_id IS NOT NULL ORDER BY attempt`);
    expect(late).toHaveLength(2);
    expect(late[0]).toEqual({ report_id: 'L1', call_id: calls['c-ok'].call_id, attempt: 1, result: '{"json":43}', same_as_settled: 0, reported_at: 6_000, run_id: 'r-calls', subject_id: 'alice' });
    expect(late[1]).toMatchObject({ call_id: calls['c-ok'].call_id, attempt: 2, result: '{"json":44}', same_as_settled: null });
    expect(late[1]!.report_id).toMatch(/^u18-[0-9a-f]{32}$/);
    const s = await openNew(path);
    expect(await s.toolCalls.readLateReports({ orgId: '', callId: calls['c-ok'].call_id })).toHaveLength(2);
  });

  it('THE RUN\'S LIMITS: the record\'s (birth), the cfg:limits row (legacy_row), neither (legacy_absent); fractions by V16; unreadable ones listed', async () => {
    const path = await world();
    const was = await today(path, async (j) => {
      const of = async (id: string) => protectionsOfRecord(id, await j.get(`${id}:input`)) ?? protectionsOfLegacyRow(id, await j.get(`${id}:cfg:limits`));
      return { calls: await of('r-calls'), legacy: await of('r-legacy'), none: await of('r-none') };
    });
    const report = await upgradeFrom018({ store: sqliteOptions(path) });
    const s = await openNew(path);
    const lim = (runId: string) => s.admission.readRunLimits({ orgId: '', runId });
    expect(await lim('r-calls')).toEqual({
      maxCostUsd: was.calls!.limits.maxCostUsd, maxTokens: 100, maxConcurrency: 3, loopMaxRepeats: 2, loopOnRepeat: 'reflect', toolPolicy: 'strict', maxSteps: 7, limitsSource: 'birth',
    });
    expect(await lim('r-legacy')).toEqual({ maxToolCalls: was.legacy!.limits.maxToolCalls, taintedSideEffects: 'warn', limitsSource: 'legacy_row' });
    expect(was.none).toBeUndefined();
    expect(await lim('r-none')).toEqual({ limitsSource: 'legacy_absent' });
    // Ruling K2-1: no limit value carried, and the run marked so that every entry refuses it.
    expect(await lim('r-bad')).toEqual({ limitsSource: 'legacy_unreadable' });
    expect(detail(report, 'legacy-runs').limitsUnreadable).toEqual(['r-bad']);
  });

  it('THE TOMBSTONE CHECK AT THE INSERT: swept beside a request passed and kept; erased refused; swept beside no request refused; tombstones carried as stored', async () => {
    const path = await world();
    const report = await upgradeFrom018({ store: sqliteOptions(path) });
    expect(detail(report, 'legacy-tombstones')).toEqual({ swept: 3, erased: 1, legacySwept: 0 });
    expect(detail(report, 'legacy-runs').tombstoned).toEqual([{ runId: 'r-bare-swept', kind: 'swept' }, { runId: 'r-erased', kind: 'erased' }]);
    expect(rows(path, `SELECT run_id FROM gnl_runs WHERE run_id IN ('r-swept', 'r-erased', 'r-bare-swept')`)).toEqual([{ run_id: 'r-swept' }]);
    const tombs = rows(path, `SELECT org_id, hex(run_digest) AS d, kind, digest_alg, key_id, at, work_scope, (CASE WHEN work_key_hash IS NULL THEN NULL ELSE hex(work_key_hash) END) AS w FROM gnl_run_tombstones ORDER BY org_id, at`);
    expect(tombs).toEqual([
      { org_id: '', d: sha('r-swept').toUpperCase(), kind: 'swept', digest_alg: 'sha256', key_id: null, at: 9_000, work_scope: 'resource', w: '00112233AABBCCDD' },
      { org_id: '', d: sha('r-erased').toUpperCase(), kind: 'erased', digest_alg: 'sha256', key_id: null, at: 9_100, work_scope: null, w: null },
      { org_id: '', d: sha('r-bare-swept').toUpperCase(), kind: 'swept', digest_alg: 'sha256', key_id: null, at: 9_200, work_scope: null, w: null },
      { org_id: 'acme', d: sha('gone').toUpperCase(), kind: 'swept', digest_alg: 'sha256', key_id: null, at: 9_300, work_scope: null, w: null },
    ]);
  });

  it('U-1 A LOSER\'S SPEND: the counter\'s totals (the loser\'s spend in them) win; input and output are the records\' sums', async () => {
    const path = await world();
    await upgradeFrom018({ store: sqliteOptions(path) });
    expect(rows(path, `SELECT input_tokens, output_tokens, total_tokens, cost_usd FROM gnl_runs WHERE run_id = 'r-loser'`)).toEqual([{ input_tokens: 10, output_tokens: 10, total_tokens: 500, cost_usd: 500_000_000 }]);
  });

  it('U-2 A RUN BROKEN MID-STREAM, RESUMED AFTER THE UPGRADE: its partial step is charged once, and a step the counter walked past is not charged again', async () => {
    const path = await world();
    await upgradeFrom018({ store: sqliteOptions(path) });
    const s = await openNew(path);
    const before = rows(path, `SELECT total_tokens FROM gnl_runs WHERE run_id = 'r-cut'`)[0]!.total_tokens;
    const first = await s.steps.chargePartialEstimate({ orgId: '', runId: 'r-cut', step: 1 });
    expect(first.outcome).toBe('charged');
    const charged = (first as { totalTokens: number }).totalTokens;
    expect(rows(path, `SELECT total_tokens FROM gnl_runs WHERE run_id = 'r-cut'`)[0]!.total_tokens).toBe(before + charged);
    expect((await s.steps.chargePartialEstimate({ orgId: '', runId: 'r-cut', step: 1 })).outcome).toBe('charged-before');
    expect((await s.steps.chargePartialEstimate({ orgId: '', runId: 'r-past', step: 0 })).outcome).toBe('charged-before');
    expect(rows(path, `SELECT total_tokens FROM gnl_runs WHERE run_id = 'r-past'`)).toEqual([{ total_tokens: 9 }]);
  });

  it('U-3 A FORK OF EACH: the fork of a stamped, an unstamped and a record-less upgraded run has today\'s owner, kind and recorded', async () => {
    const path = await write018(async (j) => {
      await j.put('f-st:input', stampFormat({ prompt: 'p', resourceId: 'alice' }));
      await j.put('f-st:model:0', usage(1, 1));
      await j.put('f-un:input', { id: 'x', at: 2, resourceId: 'mallory', prompt: 'p' });
      await j.put('f-un:model:0', usage(1, 1));
      await j.put('f-bare:model:0', usage(1, 1));
    });
    const old = cloneFile(path);
    const was = await today(old, async (j) => {
      const out: Record<string, any> = {};
      // 0.18's fork copied the source's rows and its `:input` record, so the fork reads as its source reads under 0.18's
      // `runOwnerOf` (the engine's own `forkRun` and `runOwnerOf` now read the store's rows, which this 0.18 file has none of).
      // 0.18's fork wrote its owner record FIRST (`beginFork`, stamped) and then copied the source's input over it when the
      // source had one: a record-less source left the fork with the stamped birth record (the source's owner, recorded).
      for (const id of ['f-st', 'f-un', 'f-bare']) {
        const o = await legacyRunOwnerOf(j, id);
        out[id] = id === 'f-bare' && o.state === 'owned' ? { ...o, recorded: true } : o;
      }
      return out;
    });
    await upgradeFrom018({ store: sqliteOptions(path) });
    const s = await openNew(path);
    for (const id of ['f-st', 'f-un', 'f-bare']) {
      await s.lineage.forkRun({ orgId: '', sourceRunId: id, step: 1, newRunId: `${id}-fork`, argsHashOf: (_t, input) => argsHash(input) });
      const now = await s.admission.runOwnerOf({ orgId: '', runId: `${id}-fork` });
      const w = was[id];
      expect(now.state, id).toBe(w.state);
      if (now.state === 'owned' && w.state === 'owned') {
        expect({ kind: now.owner.kind, id: (now.owner as { id?: string }).id, recorded: now.recorded }, id).toEqual({ kind: w.owner.kind, id: w.owner.id, recorded: w.recorded });
      }
    }
  });

  it('THE DEEP PARENT CHAIN: the request root is looked for 64 runs up; a longer chain is cut there and listed', async () => {
    const path = await write018(async (j) => {
      for (let n = 0; n <= 65; n++) await j.put(`d${n}:input`, stampFormat({ prompt: 'p', ...(n > 0 ? { parentRunId: `d${n - 1}` } : {}) }));
    });
    const report = await upgradeFrom018({ store: sqliteOptions(path) });
    expect(detail(report, 'legacy-runs').deepChains).toEqual(['d65']);
    expect(rows(path, `SELECT run_id, request_root_id FROM gnl_runs WHERE run_id IN ('d64', 'd65') ORDER BY run_id`)).toEqual([
      { run_id: 'd64', request_root_id: 'd0' }, { run_id: 'd65', request_root_id: 'd1' },
    ]);
  });

  it('A WORKFLOW RUN\'S RECORDS: the status of each kind, the wait, the steps (output, claim, the larger retry counter, fallback), the resume payload, the cancel flag', async () => {
    const path = await world();
    await upgradeFrom018({ store: sqliteOptions(path) });
    const s = await openNew(path);
    const { updatedAt: _u, ...sus } = (await s.workflow.readStatus({ orgId: '', runId: 'wf-s' }))!;
    expect(sus).toEqual({ runId: 'wf-s', status: 'suspended', stepId: 'approve', waitId: 'approve', reason: { kind: 'time', untilMs: 99_000 }, workflowName: 'flow', suspendSeq: 2 });
    expect(await s.workflow.readStatus({ orgId: '', runId: 'wf-f' })).toMatchObject({ runId: 'wf-f', status: 'forked', forkedFrom: { runId: 'wf-s', fromStepId: 'fetch' } });
    expect(await s.workflow.readStatus({ orgId: '', runId: 'wf-c' })).toMatchObject({ runId: 'wf-c', status: 'canceled', stepId: 'next', suspendSeq: 1 });
    const step = (k: string) => s.workflow.readStep({ orgId: '', runId: 'wf-s', stepKey: `wf:${k}` });
    expect(await step('fetch')).toMatchObject({ state: 'succeeded', output: { value: { a: 1 } }, attempts: 0 });
    expect(await step('approve')).toMatchObject({ state: 'released', attempts: 0 });
    expect(await step('pay')).toMatchObject({ state: 'failed', attempts: 3, fallbackStepKey: 'wf:payAlt' });
    expect(await s.workflow.readResumePayload({ orgId: '', runId: 'wf-s', waitKey: 'later' })).toEqual({ payload: { ok: true } });
    expect(rows(path, `SELECT wait_key, state, wait_kind, wake_at, suspend_seq FROM gnl_run_waits WHERE run_id = 'wf-s' ORDER BY wait_key`)).toEqual([
      { wait_key: 'approve', state: 'waiting', wait_kind: 'time', wake_at: 99_000, suspend_seq: 2 }, { wait_key: 'later', state: 'ahead', wait_kind: null, wake_at: null, suspend_seq: null },
    ]);
    expect(rows(path, `SELECT canceled_at, cancel_reason, canceled_by, entity_name FROM gnl_runs WHERE run_id = 'wf-c'`)).toEqual([{ canceled_at: 7_000, cancel_reason: '{"json":"stop"}', canceled_by: 'caller', entity_name: 'flow' }]);
  });

  it('THE WINDOWS\' RECORDS (U-8): THE ROW of each state, its owner, a window\'s late reports, the orphan companion listed, the legacy args record adopted', async () => {
    const path = await world();
    const report = await upgradeFrom018({ store: sqliteOptions(path) });
    const s = await openNew(path);
    const win = (scopeKind: 'request' | 'thread' | 'org', scopeId: string, toolName: string, digest: string, orgId = '') => s.toolCalls.readWindow({ orgId, key: { scopeKind, scopeId, toolName, digest } });
    const failedCall = rows(path, `SELECT call_id FROM gnl_tool_calls WHERE run_id = 'r-calls' AND tool_call_id = 'c-fail'`)[0]!.call_id;
    expect(await win('request', 'r-calls', 'ship', H.mir)).toMatchObject({
      state: 'succeeded', result: 7, argsHash: H.mir, ranBy: { runId: 'r-calls', toolCallId: 'c-mir' }, resolvedCallIds: ['c-mir'], sideRecords: { dup: true }, rest: { delegation: true },
      holderCallId: null, ownerKind: 'user', subjectId: null,
    });
    const run = await win('request', 'r-calls', 'ship', H.ptr);
    expect(run).toMatchObject({ state: 'running', holderCallId: null, holderHoldId: null, claimTtlMs: 500, attempts: 1, liveByAge: false, answers: [{ answer: 'not-done', by: 'ops', at: 1_900, attempts: 1 }] });
    expect(await win('thread', 't1', 'pay', 'eeeeeeeeeeeeeeee')).toMatchObject({ state: 'suspended', suspendKind: 'approve', suspendCallId: 'c-x', suspendInDoubt: 'unknown', ownerKind: 'unknown' });
    expect(await win('org', '', 'pay', 'ffffffffffffffff')).toMatchObject({ state: 'failed', error: 'x', sideEffect: true, holderCallId: failedCall, ownerKind: 'user', subjectId: 'alice', ownerOrgId: 'acme' });
    expect(await win('org', '', 'pay', '9999999999999999')).toMatchObject({ state: 'released', notStarted: true, rest: { releasedAt: 10, toolName: 'pay' }, ownerKind: null });
    expect(await win('request', 'r-x', 'x', '1212121212121212', 'acme')).toMatchObject({ state: 'denied', result: { __denied: true } });
    // W1's adoption: the legacy args record becomes THE ROW of its run's request window (none stood there).
    expect(await win('request', 'r-calls', 'book', H.book)).toMatchObject({ state: 'succeeded', result: 'b', resolvedCallIds: ['c-x'] });
    const late = await s.toolCalls.readWindowLateReports({ orgId: '', key: { scopeKind: 'request', scopeId: 'r-calls', toolName: 'ship', digest: H.mir } });
    expect(late).toEqual([expect.objectContaining({ reportId: 'WL', attempt: 1, result: 8, callId: null, runId: null })]);
    expect(detail(report, 'legacy-windows')).toMatchObject({ rows: 6, adopted: 1, lateReports: 1, orphanOwners: ['xrun:owner-ghost-1111111111111111'] });
  });

  for (const step of ['legacy-tombstones', 'legacy-runs', 'legacy-windows'] as const) {
    it(`a kill at every statement of ${step} resumes to the same rows`, async () => {
      const TABLES = ['runs', 'run_details', 'steps', 'run_waits', 'call_claims', 'tool_calls', 'tool_call_late_reports', 'run_tombstones', 'org_run_counts'];
      const strip = (c: Record<string, string>) => Object.fromEntries(Object.entries(c).map(([t, v]) => [t, v.replace(/\\"(updated_at|started_at|finished_at)\\":\d+/g, '').replace(/\\"rev\\":(?:\\")?\d+(?:\\")?/g, '')]));
      const source = await world();
      const clean = cloneFile(source);
      const f0 = faultSeams();
      await upgradeFrom018({ store: sqliteOptions(clean, { seams: { faults: f0.seams } }) });
      const want = strip(checksumOf(clean, TABLES));
      const n = f0.statements.filter((x) => x.operation === `upgrade.${step}`).length;
      expect(n).toBeGreaterThan(0);
      for (let k = 1; k <= n; k++) {
        const path = cloneFile(source);
        const f = faultSeams([{ operation: `upgrade.${step}`, statement: k, mode: { kind: 'throw' } }]);
        await expect(upgradeFrom018({ store: sqliteOptions(path, { seams: { faults: f.seams } }) })).rejects.toThrow();
        await upgradeFrom018({ store: sqliteOptions(path) });
        const got = strip(checksumOf(path, TABLES));
        expect(got, `kill at ${k}`).toEqual(want);
      }
    }, 600_000);
  }
});

// THE INPUT-HASH FORMS (ruling of 3 Dec 2026, "the input-hash forms"): the upgrade writes each 0.18 digest under the
// form the runtime writes it, so `rebuildRecord` gives it back under today's field name. On every store (each test's
// name carries the engine's, the MongoDB leg runs `-t mongodb`): a 0.18 store written through the published 0.18 storage class of
// that engine, upgraded, read back through the new store's `runOwnerOf` (the record the engine's checks read).
describe('the upgrade from 0.18: an upgraded run keeps its input digest under its own field (every store)', () => {
  const FLOW_INPUT = { order: 7 };
  const write = async (leg: Leg): Promise<OpenStoreOptions> => {
    const o = { ...(await leg.fresh()).options, hmacKey: TEST_KEY, warn: () => undefined } as OpenStoreOptions;
    const old = await legacy018();
    let s: any;
    switch (o.kind) {
      case 'sqlite': s = new old.SqliteStorage(o.path); break;
      case 'postgres': s = new ((await old.load('durable', 'postgres-storage.js')).PostgresStorage)({ connectionString: o.connectionString }); break;
      case 'mysql':
      case 'mariadb': s = new ((await old.load('durable', 'mysql-storage.js')).MysqlStorage)({ connectionString: o.connectionString }); break;
      case 'mongodb': s = new ((await old.load('durable', 'mongo-storage.js')).MongoStorage)({ connectionString: o.connectionString, ...(o.database ? { database: o.database } : {}) }); break;
    }
    try {
      await s.init?.();
      const j = old.toJournal(s.runs) as unknown as { put(k: string, v: unknown): Promise<void> };
      // An agent run: 0.18 froze its raw request's fingerprint as `hash` (16 hex, `run.ts` persistInput).
      await j.put('u-agent:input', stampFormat({ prompt: 'hello', resourceId: 'alice', agent: 'helper', at: 1_000, hash: rawInputFingerprint({ prompt: 'hello' }) }));
      // A workflow started with a plain input under the critical preset (`inputArgsHash`, `argsHash`) and a raw-id
      // workflow birth (`inputHash`, the JSON form's fingerprint; and a full 64-hex digest).
      await j.put('u-wf-args:input', stampFormat({ workflow: 'flow', at: 1_000, inputArgsHash: argsHash(FLOW_INPUT) }));
      await j.put('u-wf-json:input', stampFormat({ workflow: 'flow', at: 1_000, inputHash: contentFingerprint(FLOW_INPUT)! }));
      await j.put('u-wf-full:input', stampFormat({ workflow: 'flow', at: 1_000, inputHash: sha('flow-input') }));
    } finally {
      await s.close?.();
    }
    return o;
  };
  for (const leg of LEGS.filter((l) => !l.memory)) {
    legIt(leg, 'an agent run keeps its request fingerprint (form request, the record\'s `hash`); a workflow its `inputArgsHash` (args) and `inputHash` (json)', async () => {
      const o = await write(leg);
      await upgradeFrom018({ store: o });
      const s = await openStore(o);
      try {
        const rec = async (runId: string) => {
          const owner = await s.admission.runOwnerOf({ orgId: '', runId });
          expect(owner.state, runId).toBe('owned');
          return (owner as { record: Record<string, unknown> }).record;
        };
        const form = async (runId: string) => (await s.admission.readFrozenRequest({ orgId: '', runId }))?.inputHashForm;
        // The agent run: the strict input check reads `frozen.hash` beside the frozen prompt (`run.ts`
        // assertRunAdmissible); both are back, so a request with other content is compared and refused under strictInput.
        const agent = await rec('u-agent');
        expect(agent).toMatchObject({ prompt: 'hello', hash: rawInputFingerprint({ prompt: 'hello' }) });
        expect(agent.hash).not.toBe(rawInputFingerprint({ prompt: 'other' }));
        expect(agent).not.toHaveProperty('inputHash');
        expect(await form('u-agent')).toBe('request');
        // The workflows: each digest under the field today's resume comparison reads (`workflowResumeChanged`).
        expect(await rec('u-wf-args')).toMatchObject({ workflow: 'flow', inputArgsHash: argsHash(FLOW_INPUT) });
        expect(await form('u-wf-args')).toBe('args');
        const json = await rec('u-wf-json');
        expect(json).toMatchObject({ workflow: 'flow', inputHash: contentFingerprint(FLOW_INPUT) });
        expect(json).not.toHaveProperty('hash');
        expect(await form('u-wf-json')).toBe('json');
        expect(await rec('u-wf-full')).toMatchObject({ inputHash: sha('flow-input') });
        expect(await form('u-wf-full')).toBe('json');
      } finally {
        await s.close();
      }
    }, undefined, 180_000);
  }
});

describe('the upgrade from 0.18: a background call\'s task spec and condemnation (SQLite)', () => {
  const SPEC = { toolName: 'research', input: { topic: 'tides' }, agent: 'a' };
  const world = () => write018(async (j) => {
    // r-task: launcher call C1 (spec + a condemned task, born or not), C2 (spec, task never condemned).
    await j.put('r-task:input', stampFormat({ prompt: 'p', resourceId: 'alice' }));
    await j.put('r-task:tool:C1', { status: 'succeeded', output: { status: 'started', taskId: 'task:r-task:C1' }, toolName: 'research', argsHash: '0123456789abcdef' });
    await j.put('r-task:task-spec:C1', SPEC);
    await j.put('task:r-task:C1:proc:__gnl_compensated', { at: 4_321 });
    await j.put('r-task:tool:C2', { status: 'succeeded', output: { status: 'started', taskId: 'task:r-task:C2' }, toolName: 'research', argsHash: '0123456789abcdef' });
    await j.put('r-task:task-spec:C2', { ...SPEC, input: { topic: 'winds' } });
    // r-orphan: a spec whose launcher has no tool record: not carried.
    await j.put('r-orphan:input', stampFormat({ prompt: 'p', resourceId: 'alice' }));
    await j.put('r-orphan:task-spec:C9', SPEC);
  });

  it('a spec lands on its launcher\'s row with the task\'s run id, a task tombstone as task_condemned_at; both keys are recorded as moved; a spec with no launcher record is deferred, not moved', async () => {
    const path = await world();
    // Every step but the two that remove the journal rows and the bookkeeping table: what was recorded is still readable.
    const report = await upgradeFrom018({ store: sqliteOptions(path), only: STORE_UPGRADE_STEPS.filter((x) => x !== 'legacy-journal-delete' && x !== 'legacy-drop') });
    const calls = Object.fromEntries(rows(path, `SELECT tool_call_id, task_spec, task_run_id, task_condemned_at FROM gnl_tool_calls WHERE run_id = 'r-task'`).map((r) => [r.tool_call_id, r]));
    expect(JSON.parse(calls.C1.task_spec)).toEqual({ json: SPEC });
    expect({ run: calls.C1.task_run_id, condemned: calls.C1.task_condemned_at }).toEqual({ run: 'task:r-task:C1', condemned: 4_321 });
    expect({ run: calls.C2.task_run_id, condemned: calls.C2.task_condemned_at }).toEqual({ run: 'task:r-task:C2', condemned: null });
    const moved = rows(path, `SELECT key FROM gnl_upgrade_moved_keys`).map((r) => String(r.key));
    expect(moved).toContain('r-task:task-spec:C1');
    expect(moved).toContain('task:r-task:C1:proc:__gnl_compensated');
    expect(moved).toContain('r-task:task-spec:C2');
    expect(moved).not.toContain('r-orphan:task-spec:C9');
    // The orphan spec is counted as deferred and gives no row.
    expect(detail(report, 'legacy-runs').deferred).toEqual({ 'task-spec': 1 });
    expect(rows(path, `SELECT 1 FROM gnl_tool_calls WHERE run_id = 'r-orphan'`)).toEqual([]);
    expect(rows(path, `SELECT key FROM gnl_run_journal WHERE key = 'r-orphan:task-spec:C9'`)).toHaveLength(1);
  });
});
