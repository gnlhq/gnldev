// The system domain's races (plan A10 DONE), each stepped at EVERY statement of the first call with THE INTERLEAVING
// STEPPER (`test/store/stepper.ts`): the first call is held before statement n and the second runs inside the window.
//   - two freezes of one run write ONE `lessons` value and both callers read it; one `suggstats` add per chosen lesson;
//   - two pins of one tool with different hashes: one pin, the other sees the winner's hash (first seen wins);
//   - the memo raced by two callers: one claim, so one model call;
//   - two decisions of one suggestion converge on one verdict and one lesson;
//   - N concurrent adds of a developer's counter lose none (4.1 item 25).
import { expect } from 'vitest';
import { stepAt } from '../stepper.js';
import { admitRun, eachLeg, fullHash, openSystem, rawRows, type SystemStore } from './fixture.js';
import type { FrozenLessons, MemoClaim, PinOutcome } from '../../../src/store/system/types.js';

async function statementsOf(r: SystemStore, op: string, call: () => Promise<unknown>): Promise<number> {
  const m = r.mark();
  await call();
  return r.since(op, m).length;
}
const value = <T>(s: PromiseSettledResult<T>): T => { if (s.status === 'rejected') throw s.reason; return s.value; };
/** A text column of a raw row as text (MySQL/MariaDB keep text in VARBINARY, read raw as a Buffer). */
const text = (v: unknown): string | null => (v === null || v === undefined ? null : Buffer.isBuffer(v) ? v.toString('utf8') : String(v));

eachLeg('system races', (leg, it) => {
  it('two freezes of one run at once write one lessons value, both callers read it, and only the winner counts', async () => {
    const r = await openSystem(await leg.fresh());
    const block = (tag: string): FrozenLessons => ({ ids: [`lesson:org:${tag}`, 'lesson:res:ann:s1'], text: `block ${tag}` });
    const N = await statementsOf(r, 'system.freezeLessons', () => r.sys.freezeLessons({ orgId: 'scratch', runId: 'run', subjectId: 'ann', choose: async () => block('x') }));
    expect(N).toBeGreaterThanOrEqual(3);
    for (let n = 1; n <= N; n++) {
      const org = `o${n}`;
      const out = await stepAt(r, 'system.freezeLessons', n,
        () => r.sys.freezeLessons({ orgId: org, runId: 'run', subjectId: 'ann', choose: async () => block('a') }),
        () => r.sys.freezeLessons({ orgId: org, runId: 'run', subjectId: 'ann', choose: async () => block('b') }));
      const a = value(out.first), b = value(out.second);
      expect(a, `stepped at ${n}`).toEqual(b);
      const winner = a.text === 'block a' ? 'a' : 'b';
      // One add per chosen lesson, by the winner only; the person's lesson labelled with the person.
      const rows = await rawRows(r.store, 'counters', { org_id: org });
      expect(rows.map((x) => String(x.counter_key)).sort(), `stepped at ${n}`).toEqual(['lesson:org:' + winner, 'lesson:res:ann:s1'].sort());
      for (const x of rows) expect(Number(x.value)).toBe(1);
      expect(text(rows.find((x) => String(x.counter_key) === 'lesson:res:ann:s1')!.subject_id)).toBe('ann');
      expect(text(rows.find((x) => String(x.counter_key).startsWith('lesson:org:'))!.subject_id)).toBeNull();
    }
    await r.store.close();
  }, 120_000);

  it('two pins of one tool with different descriptions: the first seen wins, the other is told the winner\'s hash', async () => {
    const r = await openSystem(await leg.fresh());
    const N = await statementsOf(r, 'system.pinTool', () => r.sys.pinTool({ orgId: 'scratch', server: 's', tool: 't', descriptionHash: fullHash(1) }));
    for (let n = 1; n <= N; n++) {
      const org = `o${n}`;
      const out = await stepAt(r, 'system.pinTool', n,
        () => r.sys.pinTool({ orgId: org, server: 's', tool: 't', descriptionHash: fullHash(1) }),
        () => r.sys.pinTool({ orgId: org, server: 's', tool: 't', descriptionHash: fullHash(2) }));
      const both: PinOutcome[] = [value(out.first), value(out.second)];
      expect(both.filter((x) => x.outcome === 'pinned'), `stepped at ${n}`).toHaveLength(1);
      const loser = both.find((x) => x.outcome !== 'pinned')!;
      const winnerHash = both[0]!.outcome === 'pinned' ? fullHash(1) : fullHash(2);
      expect(loser).toEqual({ outcome: 'changed', pinned: winnerHash.slice(0, 16) });
      expect(await rawRows(r.store, 'mcp_pins', { org_id: org })).toHaveLength(1);
    }
    await r.store.close();
  }, 120_000);

  it('the memo raced by two callers: one claims it (one model call), the other reads the claim', async () => {
    const r = await openSystem(await leg.fresh());
    await admitRun(r.store, 'scratch', 'run');
    const N = await statementsOf(r, 'system.claimMemo', () => r.sys.claimMemo({ orgId: 'scratch', runId: 'run' }));
    for (let n = 1; n <= N; n++) {
      const org = `o${n}`;
      await admitRun(r.store, org, 'run');
      const out = await stepAt(r, 'system.claimMemo', n, () => r.sys.claimMemo({ orgId: org, runId: 'run' }), () => r.sys.claimMemo({ orgId: org, runId: 'run' }));
      const both: MemoClaim[] = [value(out.first), value(out.second)];
      expect(both.filter((x) => x.outcome === 'claimed'), `stepped at ${n}`).toHaveLength(1);
      expect(both.find((x) => x.outcome !== 'claimed')).toEqual({ outcome: 'memo', memo: { state: 'pending' } });
    }
    await r.store.close();
  }, 120_000);

  it('two decisions of one suggestion converge on one verdict, and at most one lesson is born', async () => {
    const r = await openSystem(await leg.fresh());
    const seed = (org: string) => r.sys.addSuggestion({ orgId: org, suggId: 's1', scope: 'personal', ownerSubjectId: 'ann', rule: 'r', mechanism: 'm', evidence: { runId: 'run', subjectId: 'ann' } });
    await seed('scratch');
    const N = await statementsOf(r, 'system.decideSuggestion', () => r.sys.decideSuggestion({ orgId: 'scratch', suggId: 's1', approve: true, by: 'pat' }));
    for (let n = 1; n <= N; n++) {
      const org = `o${n}`;
      await seed(org);
      const out = await stepAt(r, 'system.decideSuggestion', n,
        () => r.sys.decideSuggestion({ orgId: org, suggId: 's1', approve: true, by: 'pat' }),
        () => r.sys.decideSuggestion({ orgId: org, suggId: 's1', approve: false, by: 'kim' }));
      const a = value(out.first), b = value(out.second);
      expect(a.status, `stepped at ${n}`).toBe(b.status);
      expect([a.alreadyDecided, b.alreadyDecided].sort()).toEqual([false, true]);
      const lessons = await r.sys.lessons({ orgId: org, subjectId: 'ann' });
      expect(lessons.map((l) => l.key)).toEqual(a.status === 'approved' ? ['lesson:res:ann:s1'] : []);
    }
    await r.store.close();
  }, 120_000);

  it('N concurrent adds of a developer\'s counter, each naming the same several fields, lose none', async () => {
    const r = await openSystem(await leg.fresh());
    const N = 16;
    const outs = await Promise.all(Array.from({ length: N }, () => r.sys.incrBy({ key: 'k', fields: { a: 1, b: 0.5, c: -2 } })));
    expect(outs.map((o) => o.a).sort((x, y) => x - y)).toEqual(Array.from({ length: N }, (_, i) => i + 1));
    expect(await r.sys.getCounters({ key: 'k' })).toEqual({ a: N, b: N * 0.5, c: -2 * N });
    await r.store.close();
  }, 120_000);
});
