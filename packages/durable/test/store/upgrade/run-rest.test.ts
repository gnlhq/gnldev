// THE UPGRADE OF A RUN'S REMAINING FAMILIES (plan A15, "A15c"; the owner's test policy: one test per record SHAPE): a
// 0.18 store written through the published 0.18 SqliteStorage and journal, upgraded by the new module, read back through the
// new store's reads (and its rows where no read exists yet) and compared with 0.18's records on the same file. Then a
// kill at every statement of each step this file covers resumes to the same rows. SQLite; the other engines run these
// on the servers.
import { describe, expect, it } from 'vitest';
import { argsHash } from '../../../src/hash.js';
import { stampFormat } from '../../../src/format.js';
import { execKey } from '../../../src/exec-record.js';
import { legacy018 } from '../../legacy-018.js';
import { upgradeFrom018 } from '../../../src/store/upgrade/upgrade.js';
import { upgradedCallId } from '../../../src/store/upgrade/calls.js';
import { faultSeams } from '../faults.js';
import { checksumOf, cloneFile, DatabaseSync, openNew, sqliteOptions, write018 } from './fixture.js';

const usage = (i: number, o: number) => ({ usage: { inputTokens: i, outputTokens: o, totalTokens: i + o }, response: { modelId: 'gpt-4o-mini' } });
const D = { dup: '1111111111111111', thr: '2222222222222222', dec: '3333333333333333', nud: '4444444444444444', sem: '5555555555555555', p: '6666666666666666', n: '7777777777777777', park: '8888888888888888' };
const IDENTITY = { orderId: 'o-1' };
const XID_D = argsHash(IDENTITY);
const call = (runId: string, c: string) => upgradedCallId('', runId, c);

/** The 0.18 world of this file's families, written through today's journal. */
const world = () => write018(async (j, storage) => {
  // A run with every question shape, a call-mode record carrying its planned side records, and its kept request total.
  await j.put('r-q:input', stampFormat({ prompt: 'p', resourceId: 'alice', threadId: 't1' }));
  await j.put('r-q:model:0', usage(4, 4));
  await j.put('r-q:tool:c-side', { status: 'succeeded', output: 1, argsHash: D.dup, toolName: 'pay', sideRecords: { dup: { scope: 'request' } }, sideRecordsDue: true });
  await j.put('r-q:tool:c-ask', { status: 'suspended', toolName: 'pay', output: { __gnl_suspend: { toolCallId: 'c-ask', toolName: 'pay', args: { a: 1 }, reason: 'approve', kind: 'approve', needs: 'approve' } } });
  await j.put('r-q:approval:c-ask', { v: 1, decision: true, at: 2_000, actor: 'ops-actor', answeredBy: 'operator:ops', answeredAs: 'staff', grants: 'approve', requestHash: 'abcd' });
  await j.put('r-q:tool:c-conf', { status: 'suspended', toolName: 'pay', output: { __gnl_suspend: { toolCallId: 'c-conf~q2', toolName: 'pay', args: {}, kind: 'duplicate', twin: 'completed', semPair: { priorHash: D.p } } } });
  await j.put('r-q:tool:c-old', { status: 'suspended', toolName: 'pay', output: { __gnl_suspend: { toolCallId: 'c-old', toolName: 'pay', args: {}, reason: 'policy' } } });
  await j.put('r-q:tool:c-out', { status: 'suspended', toolName: 'pay', output: { __gnl_suspend: { toolCallId: 'c-out', toolName: 'pay', args: {}, outcome: { key: 'r-q:tool:c-out' }, inDoubt: { status: 'running' } } } });
  await j.put('r-q:tool:c-nest', { status: 'suspended', toolName: 'agent', output: { __gnl_suspend: { toolCallId: 'c-nest', toolName: 'agent', args: {}, kind: 'nested', nested: { runId: 'x', interrupts: [] } } } });
  await j.put('r-q:approval:c-no', { v: 1, decision: false, at: 3_000, answeredBy: 'operator:ops', answeredAs: 'staff' });
  await j.put('r-q:approval:c-yes', { v: 1, decision: true, at: 3_100 });
  await j.incrBy('r-q:proc:__gnl_limits_request', { created: 1, totalTokens: 77, costUsd: 0.25, succeededToolCalls: 3 });
  // A request with no kept total (an earlier version's): its root and its sub-agent, summed.
  await j.put('r-walk:input', stampFormat({ prompt: 'p' }));
  await j.put('r-walk:model:0', usage(5, 5));
  await j.put('r-walk-c:input', stampFormat({ prompt: 'p', parentRunId: 'r-walk' }));
  await j.put('r-walk-c:model:0', usage(1, 2));
  // THE SIDE AND MARK ROWS: the duplicate marker of each scope, the declined mark, the nudges, the cross-channel id, the
  // semantic record and the thread's two pair records.
  await j.put(`r-q:proc:dup-pay-${D.dup}`, { firstToolCallId: 'c-side', firstRunId: 'r-q', callKey: 'r-q:tool:c-side', at: 1_500, nudged: true, completedBy: { runId: 'r-q', toolCallId: 'c-side', at: 1_600, nonce: 'n1' } });
  await j.put(`xthr:t1:dup-pay-${D.thr}`, { firstToolCallId: 'c-ghost', firstRunId: 'r-gone', callKey: `xthr:t1:args-pay-${D.thr}`, at: 1_700, inFlight: true, ttlMs: 900, proc: 'p-old', hold: 'h-old', priorHolder: { runId: 'r-q', toolCallId: 'c-side', at: 1_650 } });
  await j.put(`r-q:proc:dupdeclined-pay-${D.dec}`, { at: 1_800, toolCallId: 'c-side' });
  await j.put(`r-q:proc:dupnudge-pay-${D.nud}`, { at: 1_900, toolCallId: 'c-side' });
  await j.put(`r-q:proc:taintnudge-pay-${D.nud}`, { at: 1_950, toolCallId: 'c-missing' });
  await j.put(`xid:res:alice:pay:${XID_D}`, { v: 1, toolName: 'pay', identity: IDENTITY, amounts: { total: 5 }, first: { runId: 'r-q', toolCallId: 'c-side', at: 2_100, channel: 'web' } });
  await j.put(`xthr:t1:sem-pay-${D.sem}`, {
    v: 1, toolName: 'pay', argsHash: D.sem, embedModelId: 'm1', templateVersion: '1', canonical: 'pay: o-1', vecB64: 'AAAA', identity: IDENTITY, amounts: {}, discriminators: { kind: 'buy' },
    firstToolCallId: 'c-side', firstRunId: 'r-q', provisional: true, committed: true, at: 2_200,
  });
  await j.put(`xthr:t1:semtomb-pay-${D.p}-${D.n}`, { at: 2_300 });
  await j.put(`xthr:t1:semjudge-pay-${D.p}-${D.n}`, { v: 1, verdict: 'different', judgeModelId: 'jm', judgePromptVersion: 'jp', rulesetVersion: 'rs', fixtureSetId: 'f', score: 0.1, toolCallId: 'c-side', at: 2_400 });
  // THE EXECUTOR'S RECORDS (the platform journal): a run parked on a window key (A PARK ROW), a running one, a released one.
  await j.put('r-park:input', stampFormat({ prompt: 'p' }));
  const exec = (await legacy018()).toJournal(storage.runs);
  await exec.put(execKey(undefined, 'r-park'), { v: 1, runId: 'r-park', owner: 'p-1', status: 'parked', at: 4_000, reason: 'waiting-outcome', from: 3, awaits: { key: `xreq:r-park:args-ship-${D.park}`, toolCallId: 'c-park', asks: 2, nextAt: 9_000, person: true } });
  await exec.put(execKey(undefined, 'r-q'), { v: 1, runId: 'r-q', owner: 'p-2', hold: 'h-2', status: 'running', at: 4_100 });
  await exec.put(execKey(undefined, 'r-walk'), { v: 1, runId: 'r-walk', owner: 'p-3', status: 'released', at: 4_200 });
  await exec.put(execKey(undefined, 'r-nowhere'), { v: 1, runId: 'r-nowhere', owner: 'p-4', status: 'running', at: 4_300 });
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

describe('the upgrade from 0.18: a run\'s remaining families (SQLite)', () => {
  it('A CALL-MODE RECORD\'S PLANNED SIDE RECORDS: tool_calls.side_records holds today\'s sideRecords as stored', async () => {
    const path = await world();
    const was: any = await today(path, (j) => j.get('r-q:tool:c-side'));
    await upgradeFrom018({ store: sqliteOptions(path) });
    const [r] = rows(path, `SELECT side_records, side_records_due FROM gnl_tool_calls WHERE run_id = 'r-q' AND tool_call_id = 'c-side'`);
    // What 0.18's record already named wins (its `dup` plan, as stored, still due); the step adds the part naming each side
    // row the holder holds, keyed exactly as the row (0beb8827): the dup marker, the cross-channel id, the semantic record.
    expect(was.sideRecords).toEqual({ dup: { scope: 'request' } });
    expect({ side: JSON.parse(r!.side_records), due: r!.side_records_due }).toEqual({
      side: {
        ...was.sideRecords,
        by: { runId: 'r-q', toolCallId: 'c-side' },
        dupKey: `r-q:proc:dup-pay-${D.dup}`,
        dupSide: { scopeKind: 'request', scopeId: 'r-q', toolName: 'pay', digest: D.dup },
        xid: { resourceId: 'alice', toolName: 'pay', identity: IDENTITY, amounts: { total: 5 }, channel: 'web' },
        sem: { threadId: 't1', toolName: 'pay', argsHash: D.sem, embedModelId: 'm1', canonical: 'pay: o-1', identity: IDENTITY, amounts: {}, discriminators: { kind: 'buy' }, vecB64: 'AAAA' },
      },
      due: 1,
    });
  });

  it('THE SIDE AND MARK ROWS: each shape read back through readSide / readMark, its holder mapped or NULL, windowed_call by its call key', async () => {
    const path = await world();
    const was = await today(path, async (j) => ({ dup: await j.get(`r-q:proc:dup-pay-${D.dup}`), xid: await j.get(`xid:res:alice:pay:${XID_D}`), sem: await j.get(`xthr:t1:sem-pay-${D.sem}`) }));
    const report = await upgradeFrom018({ store: sqliteOptions(path) });
    const s = await openNew(path);
    const side = (kind: 'dup' | 'xid' | 'sem', scopeKind: any, scopeId: string, digest: string) => s.toolCalls.readSide({ orgId: '', kind, scopeKind, scopeId, toolName: 'pay', digest });
    const dup = await side('dup', 'request', 'r-q', D.dup);
    expect(dup).toMatchObject({
      state: 'succeeded', holderCallId: call('r-q', 'c-side'), nudged: was.dup.nudged, windowedCall: false, ownerKind: 'user', subjectId: 'alice',
      completedBy: { callId: call('r-q', 'c-side'), nonce: 'n1' }, rest: { firstToolCallId: 'c-side', firstRunId: 'r-q', callKey: 'r-q:tool:c-side', completedBy: { runId: 'r-q', toolCallId: 'c-side' } },
    });
    expect(dup!.at.raw).toBe(BigInt(was.dup.at));
    // An in-flight marker of a run that is gone: its holder NULL (PL122c), its lease stale (no renewal), windowed by its key.
    expect(await side('dup', 'thread', 't1', D.thr)).toMatchObject({
      state: 'in_flight', holderCallId: null, holderProcessId: 'p-old', holderHoldId: 'h-old', claimTtlMs: 900, renewedAt: null, liveByAge: false, windowedCall: true, threadId: 't1',
      ownerKind: 'unknown', priorHolder: { callId: call('r-q', 'c-side') }, rest: { firstToolCallId: 'c-ghost', firstRunId: 'r-gone', priorHolder: { runId: 'r-q', toolCallId: 'c-side' } },
    });
    expect(await side('xid', 'subject', 'alice', XID_D)).toMatchObject({
      state: 'succeeded', holderCallId: call('r-q', 'c-side'), channel: was.xid.first.channel, identity: was.xid.identity, amounts: was.xid.amounts, windowedCall: false,
      rest: { first: { runId: 'r-q', toolCallId: 'c-side' } },
    });
    expect(await side('sem', 'thread', 't1', D.sem)).toMatchObject({
      state: 'provisional', committed: true, runId: 'r-q', canonical: was.sem.canonical, embedding: was.sem.vecB64, embedModelId: 'm1', templateVersion: '1',
      identity: IDENTITY, discriminators: { kind: 'buy' }, holderCallId: call('r-q', 'c-side'), rest: { firstToolCallId: 'c-side', argsHash: D.sem },
    });
    const mark = (kind: 'declined' | 'dup_nudge' | 'taint_nudge', digest: string) => s.toolCalls.readMark({ orgId: '', kind, scopeId: 'r-q', toolName: 'pay', digest });
    expect(await mark('declined', D.dec)).toMatchObject({ holderCallId: call('r-q', 'c-side'), toolCallId: 'c-side' });
    expect(await mark('dup_nudge', D.nud)).toMatchObject({ holderCallId: call('r-q', 'c-side'), toolCallId: 'c-side' });
    // A mark whose call has no row is still copied (a dropped nudge would nudge again).
    expect(await mark('taint_nudge', D.nud)).toMatchObject({ holderCallId: null, toolCallId: 'c-missing' });
    // The pair records: a tomb in its order, a judge read by today's question (either order of the two digests).
    const judge = await s.toolCalls.readJudgeVerdict({ orgId: '', threadId: 't1', toolName: 'pay', digests: [s.keys.claimDigest(D.n).toString('hex'), s.keys.claimDigest(D.p).toString('hex')], stamp: { judgeModel: 'jm', promptVersion: 'jp', rulesetVersion: 'rs' } });
    expect(judge).toEqual({ state: 'fresh', verdict: 'different' });
    const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');
    const tomb = rows(path, `SELECT prior_digest, new_digest, at FROM gnl_semantic_pairs WHERE kind = 'tomb'`);
    expect(tomb.map((x) => ({ p: hex(x.prior_digest), n: hex(x.new_digest), at: x.at }))).toEqual([{ p: s.keys.claimDigest(D.p).toString('hex'), n: s.keys.claimDigest(D.n).toString('hex'), at: 2_300 }]);
    expect(detail(report, 'legacy-sides')).toEqual({
      byKind: { declined: 1, dup_nudge: 1, taint_nudge: 1, dup: 2, xid: 1, sem: 1, tomb: 1, judge: 1 },
      unmappedHolders: [`r-q:proc:taintnudge-pay-${D.nud}`, `xthr:t1:dup-pay-${D.thr}`],
    });
  });

  it('THE EXECUTOR\'S RECORDS: the park (awaits as stored, A PARK ROW from its window key), a running record\'s holder, a released record\'s last holder', async () => {
    const path = await world();
    const report = await upgradeFrom018({ store: sqliteOptions(path) });
    const run = (id: string) => rows(path, `SELECT exec_status, exec_at, events_from_seq, holder_process_id, holder_hold_id, exec_last_holder, parked_reason, awaits_call_id, awaits_asks, awaits_next_at, awaits_person, awaits_woken FROM gnl_runs WHERE run_id = ?`, id)[0];
    expect(run('r-park')).toEqual({ exec_status: 'parked', exec_at: 4_000, events_from_seq: 3, holder_process_id: null, holder_hold_id: null, exec_last_holder: 'p-1', parked_reason: 'waiting-outcome', awaits_call_id: 'c-park', awaits_asks: 2, awaits_next_at: 9_000, awaits_person: 1, awaits_woken: 0 });
    expect(run('r-q')).toMatchObject({ exec_status: 'running', holder_process_id: 'p-2', holder_hold_id: 'h-2', exec_last_holder: null, awaits_call_id: null, awaits_person: 0 });
    expect(run('r-walk')).toMatchObject({ exec_status: 'released', holder_process_id: null, exec_last_holder: 'p-3' });
    const park = rows(path, `SELECT state, ord, window_pointed, tool_name, hex(args_hash) AS h, source_scope_kind, source_scope_id, source_tool_name, request_root_id FROM gnl_tool_calls WHERE run_id = 'r-park' AND tool_call_id = 'c-park'`);
    expect(park).toEqual([{ state: 'running', ord: null, window_pointed: 0, tool_name: 'ship', h: D.park.toUpperCase(), source_scope_kind: 'request', source_scope_id: 'r-park', source_tool_name: 'ship', request_root_id: 'r-park' }]);
    expect(detail(report, 'legacy-executions')).toEqual({ carried: 3, existed: 0, parkRows: 1, unplaced: [execKey(undefined, 'r-nowhere')] });
  });

  it('QUESTIONS AND DENIALS: each suspended call\'s question by today\'s kind, needs and id; its answer; LD8\'s listed; a "no" with no question kept; a nested suspension carried as its never-listed proxy row; a bare yes not carried', async () => {
    const path = await world();
    const report = await upgradeFrom018({ store: sqliteOptions(path) });
    const s = await openNew(path);
    const q = (c: string) => s.toolCalls.readQuestions({ orgId: '', runId: 'r-q', callAddress: `r-q:tool:${c}` });
    expect(await q('c-ask')).toEqual([{ questionNo: 1, questionId: 'c-ask', kind: 'approve', status: 'answered', needs: 'approve', listed: true, decision: true, grants: 'approve', requestHash: 'abcd', answer: { actor: 'ops-actor' }, answeredBy: 'operator:ops', answeredAs: 'staff', prompt: { toolCallId: 'c-ask', toolName: 'pay', args: { a: 1 }, reason: 'approve', kind: 'approve', needs: 'approve' } }]);
    // A re-ask's id; a duplicate question is a confirm one (needsOfSuspend); a kind-less one by its needs; an outcome question.
    expect(await q('c-conf')).toMatchObject([{ questionId: 'c-conf~q2', kind: 'duplicate', needs: 'confirm', status: 'pending' }]);
    expect(await q('c-old')).toMatchObject([{ questionId: 'c-old', kind: 'approve', needs: 'approve' }]);
    expect(await q('c-out')).toMatchObject([{ kind: 'outcome', status: 'pending', listed: true }]);
    // The child's question is the child's run's: the parent keeps a proxy row, never listed, with no answer.
    expect(await q('c-nest')).toMatchObject([{ questionNo: 1, questionId: 'c-nest', kind: 'nested', status: 'pending', listed: false, decision: null }]);
    const cols = rows(path, `SELECT call_id, subject_id, answered_by, answered_as, answer_grants, hex(answer_request_hash) AS rh, answered_at, answer, twin_standing, in_doubt_status, (sem_prior_hash IS NOT NULL) AS sp FROM gnl_questions WHERE run_id = 'r-q' ORDER BY call_id`);
    expect(cols.find((x) => x.call_id === 'c-ask')).toEqual({ call_id: 'c-ask', subject_id: 'alice', answered_by: 'operator:ops', answered_as: 'staff', answer_grants: 'approve', rh: 'ABCD', answered_at: 2_000, answer: '{"actor":"ops-actor"}', twin_standing: null, in_doubt_status: null, sp: 0 });
    expect(cols.find((x) => x.call_id === 'c-conf')).toMatchObject({ twin_standing: 'completed', sp: 1 });
    expect(cols.find((x) => x.call_id === 'c-out')).toMatchObject({ in_doubt_status: 'running' });
    expect(rows(path, `SELECT call_address, denied_by, denied_as, at FROM gnl_call_denials`)).toEqual([{ call_address: 'r-q:tool:c-no', denied_by: 'operator:ops', denied_as: 'staff', at: 3_000 }]);
    expect(detail(report, 'legacy-questions')).toEqual({ questions: 4, answered: 1, denials: 1, nested: ['r-q:tool:c-nest'], droppedApprovals: ['r-q:approval:c-yes'] });
  });

  it('THE REQUEST\'S SPEND: today\'s kept total copied as it is; a request without one summed over its runs; seats 0', async () => {
    const path = await world();
    const report = await upgradeFrom018({ store: sqliteOptions(path) });
    const t = rows(path, `SELECT request_root_id, total_tokens, cost_usd, succeeded_tool_calls, seats, slot_version FROM gnl_request_totals ORDER BY request_root_id`);
    expect(t.find((x) => x.request_root_id === 'r-q')).toEqual({ request_root_id: 'r-q', total_tokens: 77, cost_usd: 250_000_000, succeeded_tool_calls: 3, seats: 0, slot_version: 0 });
    const own = rows(path, `SELECT SUM(total_tokens) AS n FROM gnl_runs WHERE request_root_id = 'r-walk'`)[0]!.n;
    expect(own).toBe(13);
    expect(t.find((x) => x.request_root_id === 'r-walk')).toMatchObject({ total_tokens: 13, seats: 0 });
    // A sub-agent is no request root of its own.
    expect(t.find((x) => x.request_root_id === 'r-walk-c')).toBeUndefined();
    expect(detail(report, 'legacy-request-totals')).toMatchObject({ kept: 1 });
  });

  for (const step of ['legacy-sides', 'legacy-executions', 'legacy-questions', 'legacy-request-totals'] as const) {
    it(`a kill at every statement of ${step} resumes to the same rows`, async () => {
      const TABLES = ['runs', 'tool_calls', 'call_claims', 'semantic_pairs', 'questions', 'call_denials', 'request_totals'];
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
        expect(strip(checksumOf(path, TABLES)), `kill at ${k}`).toEqual(want);
      }
    }, 600_000);
  }
});
