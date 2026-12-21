// THE WINDOW'S ROW's races under THE INTERLEAVING STEPPER (plan A4 THE WINDOW'S ROW; §2.8 "Races"), and its lock
// order from the lock record (§8.1 THE LOCK ORDER): two calls of two runs in one window; a takeover while a person
// answers; a success while another call appends to the lists; two appends at once. SQLite has one writer: its
// interleaving is its own serialization.
import { expect } from 'vitest';
import { observeLocks, type Store } from '../../../src/store/port.js';
import type { LockEntry } from '../../../src/store/lock-record.js';
import type { WindowKey, WindowRow } from '../../../src/store/tool-calls/window-types.js';
import { withFreshStore } from '../harness.js';
import { openRecorded, type RecordedStore } from '../recorder.js';
import { stepAt } from '../stepper.js';
import { ANN, O, admitRun, ageWindow, eachLeg, hash, show, took, wcall, xreq, xrun } from './window-fixture.js';

const row = async (s: Store, k: WindowKey): Promise<WindowRow> => (await s.toolCalls.readWindow({ orgId: O, key: k }))!;
const triple = (r: WindowRow) => ({ state: r.state, renewedAt: r.renewedAt, attempts: r.attempts });
const value = <T>(o: PromiseSettledResult<T>): T => { if (o.status === 'rejected') throw o.reason; return o.value; };

async function statementsOf(r: RecordedStore, op: string, call: () => Promise<unknown>): Promise<number> {
  const m = r.mark();
  await call();
  return r.since(op, m).length;
}

eachLeg('the window\'s row: races', (leg, it) => {
  it('two calls of two runs take one cross-run window, stepped at every statement of the first: one taken, the other lost; one ROW', async () => {
    const r = await openRecorded(await leg.fresh());
    const s = r.store;
    const eA = await admitRun(s, O, 'ra');
    const eB = await admitRun(s, O, 'rb');
    const N = await statementsOf(r, 'toolCalls.takeWindow', () => took(s, wcall('ra', eA, 'scratch'), xrun(hash(0xfff))));
    expect(N).toBeGreaterThanOrEqual(4);
    for (let n = 1; n <= N; n++) {
      const k = xrun(hash(n));
      const out = await stepAt(r, 'toolCalls.takeWindow', n,
        () => s.toolCalls.takeWindow({ orgId: O, call: wcall('ra', eA, `a${n}`), key: k, owner: ANN, holdId: `ha${n}`, claimTtlMs: 60_000 }),
        () => s.toolCalls.takeWindow({ orgId: O, call: wcall('rb', eB, `b${n}`), key: k, owner: ANN, holdId: `hb${n}`, claimTtlMs: 60_000 }));
      expect(out.reachedHold).toBe(true);
      const outs = [value(out.first).outcome, value(out.second).outcome].sort();
      expect(outs, `n=${n}`).toEqual(['lost', 'taken']);
      const winner = value(out.first).outcome === 'taken' ? `c-ra-a${n}` : `c-rb-b${n}`;
      expect((await row(s, k)).holderCallId).toBe(winner);
    }
    await s.close();
  }, 300_000);

  it('a takeover while a person answers "it did not run", stepped at every statement of the takeover: exactly one of the two lands', async () => {
    const r = await openRecorded(await leg.fresh());
    const s = r.store;
    const e = await admitRun(s, O, 'r1');
    const prepare = async (k: WindowKey) => { await took(s, wcall('r1', e, `h-${k.digest}`), k); await ageWindow(s, O, 'charge', 120_000); return row(s, k); };
    const sk = xrun(hash(0xfff));
    const j0 = await prepare(sk);
    const N = await statementsOf(r, 'toolCalls.takeWindow', () => s.toolCalls.takeWindow({ orgId: O, call: wcall('r1', e, 'scratch'), key: sk, owner: ANN, holdId: 'x', claimTtlMs: 60_000, over: { rev: j0.rev, takeover: true, attempts: 1 } }));
    for (let n = 1; n <= N; n++) {
      const k = xrun(hash(n));
      const j = await prepare(k);
      const out = await stepAt(r, 'toolCalls.takeWindow', n,
        () => s.toolCalls.takeWindow({ orgId: O, call: wcall('r1', e, `t${n}`), key: k, owner: ANN, holdId: `hb${n}`, claimTtlMs: 60_000, over: { rev: j.rev, takeover: true, attempts: 1 } }),
        () => s.toolCalls.answerWindowPending({ orgId: O, key: k, runId: 'r1', listed: triple(j), reread: j.rev, answer: { kind: 'not-run', listedRow: j, declared: { by: 'pat' } } }));
      expect(out.reachedHold).toBe(true);
      const took1 = value(out.first).outcome === 'taken';
      const answered = value(out.second).outcome === 'written';
      expect(took1 !== answered, `n=${n}: ${show([value(out.first), value(out.second)])}`).toBe(true);
      const after = await row(s, k);
      if (took1) expect(after).toMatchObject({ holderCallId: `c-r1-t${n}`, declaredNotDone: null });
      else expect(after.declaredNotDone).toEqual({ by: 'pat' });
    }
    await s.close();
  }, 300_000);

  it('a success settling its side-records-due flag while another call appends to the lists, stepped at every statement of the append: both land, nothing lost', async () => {
    const r = await openRecorded(await leg.fresh());
    const s = r.store;
    const e = await admitRun(s, O, 'r1');
    const prepare = async (k: WindowKey) => {
      const a = await took(s, wcall('r1', e, `c1-${k.digest}`), k);
      await ageWindow(s, O, 'charge', 120_000);
      const j = await row(s, k);
      await s.toolCalls.settleWindowWith({ orgId: O, call: wcall('r1', e, `c1-${k.digest}`), key: k, owner: ANN, judged: { ...triple(j), rev: j.rev }, record: { state: 'succeeded', result: 1, argsHash: k.digest, resolvedCallIds: ['c1'], resolvedBy: [{ runId: 'r1', toolCallId: 'c1' }], sideRecordsDue: true } });
      void a;
    };
    const sk = xreq('r1', hash(0xfff));
    await prepare(sk);
    const N = await statementsOf(r, 'toolCalls.consumeWindow', () => s.toolCalls.consumeWindow({ orgId: O, call: wcall('r1', e, 'scratch'), key: sk }));
    for (let n = 1; n <= N; n++) {
      const k = xreq('r1', hash(n));
      await prepare(k);
      const out = await stepAt(r, 'toolCalls.consumeWindow', n,
        () => s.toolCalls.consumeWindow({ orgId: O, call: wcall('r1', e, `c2-${n}`), key: k }),
        () => s.toolCalls.settleWindowDue({ orgId: O, runId: 'r1', key: k, settler: 'c1' }));
      expect(out.reachedHold).toBe(true);
      expect(value(out.first)).toMatchObject({ outcome: 'consumed', appended: true });
      expect(value(out.second)).toEqual({ outcome: 'written' });
      const after = await row(s, k);
      expect(after.resolvedCallIds, `n=${n}`).toEqual(['c1', `c2-${n}`]);
      expect(after.sideRecordsDue).toBeNull();
    }
    await s.close();
  }, 300_000);

  it('8 calls of 4 runs consume one answer at once: every one appended once, the lists hold all of them', () => withFreshStore(leg, async (s) => {
    const runs = ['r0', 'r1', 'r2', 'r3'];
    const ep: Record<string, number> = {};
    for (const id of runs) ep[id] = await admitRun(s, O, id);
    const k = xrun();
    const a = await took(s, wcall('r0', ep.r0!, 'first'), k);
    await s.toolCalls.endWindow({ orgId: O, call: wcall('r0', ep.r0!, 'first'), key: k, owner: ANN, stamp: a, ending: { state: 'succeeded', result: 1, argsHash: k.digest } });
    const outs = await Promise.all(Array.from({ length: 8 }, (_, n) => s.toolCalls.consumeWindow({ orgId: O, call: wcall(runs[n % 4]!, ep[runs[n % 4]!]!, `c${n}`), key: k })));
    expect(outs.every((o) => o.outcome === 'consumed' && o.appended)).toBe(true);
    const r = await row(s, k);
    expect([...r.resolvedCallIds!].sort()).toEqual(['first', ...Array.from({ length: 8 }, (_, n) => `c${n}`)].sort());
    expect(r.resolvedBy).toHaveLength(9);
  }), 120_000);
});

// THE LOCK ORDER (§8.1): every path takes a prefix-ordered subset of the full order; a table's first lock is never
// taken after a table later in the order. The feed and counts tables (`org_run_counts`, `run_changes`) are R13's last.
const ORDER: Record<string, number> = { runs: 0, tool_calls: 1, questions: 2, question_twins: 2, call_denials: 2, call_claims: 3, tool_call_late_reports: 5, request_totals: 6, request_slots: 7 };

async function locksOf(s: Store, label: string, fn: () => Promise<unknown>): Promise<string[]> {
  const obs = observeLocks(s);
  try { await fn(); } finally { obs.stop(); }
  const t = obs.transactions.filter((x) => x.label === label && x.outcome === 'committed');
  expect(t.length, `${label} committed`).toBeGreaterThanOrEqual(1);
  return t[t.length - 1]!.locks.map((l: LockEntry) => l.table);
}
function inOrder(tables: string[]): boolean {
  const first = [...new Set(tables)].filter((x) => x in ORDER).map((x) => ORDER[x]!);
  return first.every((v, i) => i === 0 || v >= first[i - 1]!);
}

eachLeg('the window\'s row: the lock order', (leg, it) => {
  it('every path of §8.1 built here takes its locks in the full order; T-PER touches one `runs` row; T-PEND takes no `runs` row', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    const k = xreq('r1');
    const seen: Record<string, string[]> = {};
    const rec = async (label: string, fn: () => Promise<unknown>) => { seen[label] = await locksOf(s, label, fn); };
    await rec('toolCalls.pointWindow', () => s.toolCalls.pointWindow({ orgId: O, call: wcall('r1', e, 't1'), key: k }));
    await rec('toolCalls.decideWindow', () => s.toolCalls.decideWindow({ orgId: O, call: wcall('r1', e, 't0'), key: xreq('r1', hash(2)), owner: ANN, seen: null, record: { state: 'suspended', result: {} }, question: { kind: 'approve', needs: 'approve', questionId: 'q', prompt: {} } }));
    let st!: Awaited<ReturnType<typeof took>>;
    await rec('toolCalls.takeWindow', async () => { st = await took(s, wcall('r1', e, 't1'), k); });
    await rec('toolCalls.renewWindow', () => s.toolCalls.renewWindow({ orgId: O, runId: 'r1', key: k, stamp: st, slotRequestRootId: 'r1' }).then((n) => { if (n.outcome === 'renewed') st = n.stamp; }));
    await rec('toolCalls.endWindow', () => s.toolCalls.endWindow({ orgId: O, call: wcall('r1', e, 't1'), key: k, owner: ANN, stamp: st, ending: { state: 'succeeded', result: 1, argsHash: k.digest } }));
    await rec('toolCalls.consumeWindow', () => s.toolCalls.consumeWindow({ orgId: O, call: wcall('r1', e, 't2'), key: k }));
    await rec('toolCalls.parkOnWindow', () => s.toolCalls.parkOnWindow({ orgId: O, runId: 'r1', toolCallId: 't3', callId: 'c-r1-t3', key: k }));
    const r = await row(s, k);
    await rec('toolCalls.answerWindowPending', () => s.toolCalls.answerWindowPending({ orgId: O, key: k, runId: 'r1', listed: triple(r), reread: r.rev, answer: { kind: 'happened', record: { state: 'succeeded', result: 2 }, settler: 't1' } }));
    await rec('toolCalls.releaseFailedWindow', () => s.toolCalls.releaseFailedWindow({ orgId: O, scopeKind: 'org', scopeId: '', toolName: 'charge', digest: hash(1), releasedAt: 1 }));
    await s.owners.writeTombstone({ orgId: O, runId: 'r1', kind: 'erased' });
    await rec('toolCalls.endWindowPass', () => s.toolCalls.endWindowPass({ orgId: O, ended: [{ key: k, runId: 'r1' }] }));
    for (const [label, tables] of Object.entries(seen)) expect(inOrder(tables), `${label}: ${tables.join(' → ')}`).toBe(true);
    if (process.env.GNL_SHOW_LOCKS) console.log(JSON.stringify(seen, null, 1));
    expect(seen['toolCalls.answerWindowPending']!.filter((x) => x === 'runs')).toHaveLength(1);
    expect(seen['toolCalls.endWindowPass']).not.toContain('runs');
    expect(seen['toolCalls.endWindowPass']).not.toContain('tool_calls');
  }));
});
