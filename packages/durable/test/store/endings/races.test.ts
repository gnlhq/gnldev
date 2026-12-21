// Plan A5b's races on every store, by THE INTERLEAVING STEPPER at every statement of the first path (plan §2.8
// "Races"): two endings of two runs of one agent on two days (the shared counter rows, no deadlock, every count once);
// an ending against a completion of the same run (one count, in the column of the outcome that stands); a notice's
// delivery against the maintenance pass (exactly one of the two holds the ending); two write-aheads on one thread
// (P4: distinct numbers, none skipped). SQLite has one writer: its interleaving is its own serialization.
import { expect } from 'vitest';
import type { Store } from '../../../src/store/port.js';
import { openRecorded, type RecordedStore } from '../recorder.js';
import { stepAt } from '../stepper.js';
import { admitOnThread, answerRecord, eachLeg, moveCountedDay, noColumnBelowZero, rowOf, setExec, spend, stats, storeDay } from './fixture.js';

const MEM = { packages: ['memory'] } as const;
const settled = <T>(o: PromiseSettledResult<T>): T => { if (o.status === 'rejected') throw o.reason; return o.value; };

async function statementsOf(r: RecordedStore, op: string, call: () => Promise<unknown>): Promise<number> {
  const m = r.mark();
  await call();
  return r.since(op, m).length;
}
const step = async (s: Store, o: string, run: string, epoch: number, n: number) => {
  await s.steps.claimModelStep({ orgId: o, runId: run, step: n, attemptEpoch: epoch, holdId: `h${n}${epoch}` });
  await s.steps.answerModelStep({ orgId: o, runId: run, step: n, holdId: `h${n}${epoch}`, attemptEpoch: epoch, claimNo: 1, record: answerRecord('a'), spend: spend(1) });
};

eachLeg('endings: races', (leg, it) => {
  it('two endings of two runs of one agent on two days, stepped at every statement of the first: no deadlock, each run counted once on its day', async () => {
    const r = await openRecorded(await leg.fresh(), MEM);
    const s = r.store;
    const prepare = async (o: string) => {
      const a = await admitOnThread(s, o, 'a', 'th-a');
      await s.steps.failRun({ orgId: o, runId: 'a', attemptEpoch: a, error: { error: 'x' } });
      await moveCountedDay(s, o, 'a', '2026-01-01');
      const ra = ((await s.steps.resumeFailedRun({ orgId: o, runId: 'a' })) as { attemptEpoch: number }).attemptEpoch;
      await step(s, o, 'a', ra, 0);
      const b = await admitOnThread(s, o, 'b', 'th-b');
      await step(s, o, 'b', b, 0);
      return { ra, b };
    };
    const s0 = await prepare('scratch');
    const N = await statementsOf(r, 'endings.completeRun', () => s.endings.completeRun({ orgId: 'scratch', runId: 'a', attemptEpoch: s0.ra }));
    const day = await storeDay(s);
    for (let n = 1; n <= N; n++) {
      const o = `o-${n}`;
      const p = await prepare(o);
      const out = await stepAt(r, 'endings.completeRun', n, () => s.endings.completeRun({ orgId: o, runId: 'a', attemptEpoch: p.ra }), () => s.endings.completeRun({ orgId: o, runId: 'b', attemptEpoch: p.b }));
      expect(settled(out.first), `n=${n}`).toMatchObject({ outcome: 'completed' });
      expect(settled(out.second), `n=${n}`).toMatchObject({ outcome: 'completed' });
      const st = await stats(s, o);
      expect(st['|'], `n=${n}`).toMatchObject({ runs: 2, completed: 2, failed: 0, totalTokens: 4 });
      expect(st['|2026-01-01']).toMatchObject({ runs: 1, completed: 1, failed: 0 });
      expect(st[`|${day}`]).toMatchObject({ runs: 1, completed: 1, totalTokens: 4 });
      expect(st[`helper|${day}`]).toMatchObject({ runs: 1, completed: 1 });
      expect(await s.metrics.readOrgUsage({ orgId: o })).toMatchObject({ runs: 2, totalTokens: 4 });
      expect(await noColumnBelowZero(s, o)).toBe(true);
    }
    await s.close();
  }, 600_000);

  it('a fail against a completion of the same run, stepped at every statement of the completion: one run counted, in the column of the outcome that stands', async () => {
    const r = await openRecorded(await leg.fresh(), MEM);
    const s = r.store;
    const prepare = async (o: string) => { const e = await admitOnThread(s, o, 'r', 'th'); await step(s, o, 'r', e, 0); return e; };
    const e0 = await prepare('scratch');
    const N = await statementsOf(r, 'endings.completeRun', () => s.endings.completeRun({ orgId: 'scratch', runId: 'r', attemptEpoch: e0 }));
    for (let n = 1; n <= N; n++) {
      const o = `o-${n}`;
      const e = await prepare(o);
      const out = await stepAt(r, 'endings.completeRun', n, () => s.endings.completeRun({ orgId: o, runId: 'r', attemptEpoch: e }), () => s.steps.failRun({ orgId: o, runId: 'r', attemptEpoch: e, error: { error: 'x' } }));
      settled(out.first); settled(out.second);
      const run = (await rowOf(s, 'runs', { org_id: o, run_id: 'r' }, { outcome: 'text', counted_outcome: 'text' }))!;
      expect(run.counted_outcome, `n=${n}`).toBe(run.outcome);
      const all = (await stats(s, o))['|']!;
      expect(all.runs, `n=${n}`).toBe(1);
      expect(all.completed + all.failed).toBe(1);
      expect(run.outcome === 'completed' ? all.completed : all.failed).toBe(1);
      expect(all.totalTokens).toBe(2);
      expect(await s.metrics.readOrgUsage({ orgId: o })).toMatchObject({ runs: 1, totalTokens: 2 });
    }
    await s.close();
  }, 600_000);

  it('the holder\'s delivery against the maintenance pass\'s takeover, stepped at every statement of the delivery: exactly one holds the ending', async () => {
    const r = await openRecorded(await leg.fresh(), MEM);
    const s = r.store;
    const prepare = async (o: string) => {
      const e = await admitOnThread(s, o, 'r', 'th');
      await setExec(s, o, 'r', { status: 'running', processId: 'p1', holdId: 'x1' });
      await s.endings.completeRun({ orgId: o, runId: 'r', attemptEpoch: e });
      return e;
    };
    await prepare('scratch');
    const N = await statementsOf(r, 'endings.finishEnding', () => s.endings.finishEnding({ orgId: 'scratch', runId: 'r', holdId: 'x1', delivered: true }));
    for (let n = 1; n <= N; n++) {
      const o = `o-${n}`;
      const e = await prepare(o);
      const out = await stepAt(r, 'endings.finishEnding', n, () => s.endings.finishEnding({ orgId: o, runId: 'r', holdId: 'x1', delivered: true }),
        () => s.endings.takeOverEnding({ orgId: o, runId: 'r', seenEpoch: e, from: { deadProcessId: 'p1' }, holder: { processId: 'p2', holdId: 'y' } }));
      const a = settled(out.first);
      const b = settled(out.second);
      const c = (await s.endings.readCompletion({ orgId: o, runId: 'r' }))!;
      if (a === 'cleared') {
        expect(b.outcome, `n=${n}`).not.toBe('taken');
        expect(c.execStatus).toBeNull();
      } else {
        expect(b.outcome, `n=${n}`).toBe('taken');
        expect(c).toMatchObject({ execStatus: 'ending', holderHoldId: 'y' });
      }
    }
    await s.close();
  }, 600_000);

  it('two write-aheads on one thread, stepped at every statement of the first: distinct numbers, none skipped', async () => {
    const r = await openRecorded(await leg.fresh(), MEM);
    const s = r.store;
    const wa = (o: string, run: string, e: number) => s.messages.writeAhead({ orgId: o, runId: run, attemptEpoch: e, threadId: 'th', user: { batchKey: `u:${run}`, messages: [{ role: 'user', content: run }, { role: 'user', content: run }] } });
    const e0 = await admitOnThread(s, 'scratch', 'a', 'th');
    const N = await statementsOf(r, 'messages.writeAhead', () => wa('scratch', 'a', e0));
    for (let n = 1; n <= N; n++) {
      const o = `o-${n}`;
      const a = await admitOnThread(s, o, 'a', 'th');
      const b = await admitOnThread(s, o, 'b', 'th');
      const out = await stepAt(r, 'messages.writeAhead', n, () => wa(o, 'a', a), () => wa(o, 'b', b));
      settled(out.first); settled(out.second);
      const m = await s.messages.readMessages({ orgId: o, threadId: 'th' });
      expect(m.map((x) => x.seq), `n=${n}`).toEqual([1, 2, 3, 4]);
      expect(new Set(m.slice(0, 2).map((x) => x.runId)).size).toBe(1);
      expect(await rowOf(s, 'threads', { org_id: o, thread_id: 'th' }, { next_seq: 'int' })).toEqual({ next_seq: 5 });
    }
    await s.close();
  }, 600_000);
});
