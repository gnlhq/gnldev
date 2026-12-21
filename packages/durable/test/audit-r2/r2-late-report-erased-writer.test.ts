// AUDIT ROUND 2 (red): a late report written for an erased owner was taken back with a delete of the WHOLE late-report
// row, which on a window record (`xthr:`, `xreq:`, `xrun:`) also held the reports of OTHER runs. Erasing one run of a
// thread then deleted another live run's proof that the call's effect happened: the call read 'in-doubt' instead of
// 'happened'. A window's late reports are the store's rows (one per report); erasing a run must leave the others.
import { describe, it, expect } from 'vitest';
import { STORES, unique } from './stores.js';
import { readCallOutcome } from '../../src/call-outcome.js';
import { eraseRunOnStore } from '../../src/store-run-view.js';
import { scopeOf } from '../../src/store-scope.js';
import { seedRun } from '../store-seed.js';
import { ageWindow, wcall, xthr, show, ANN } from '../store/tool-calls/window-fixture.js';

describe.each(STORES)("an erased writer's late report takes back only its own report — %s", (_n, make) => {
  it("run b's late report on a shared thread-window record survives run a's erased write", async () => {
    const journal = (await make()).runs;
    const u = unique();
    const sc = await scopeOf(journal, 'r2-late-report');
    const { store: s, at } = sc;
    const k = xthr(`T${u}`);
    const [a, b, c] = [`a${u}`, `b${u}`, `c${u}`];
    const ea = await seedRun(journal, a); const eb = await seedRun(journal, b); const ec = await seedRun(journal, c);
    const take = async (runId: string, epoch: number, over?: { rev: bigint; attempts: number }) => {
      const out = await s.toolCalls.takeWindow({ ...at, call: wcall(runId, epoch, 'charge-1'), key: k, owner: ANN, holdId: `h-${runId}`, claimTtlMs: 60_000, ...(over ? { over: { ...over, takeover: true } } : {}) } as never);
      if (out.outcome !== 'taken') throw new Error(`the window was not taken: ${show(out)}`);
      return out.stamp;
    };
    const rowNow = async () => (await s.toolCalls.readWindow({ ...at, key: k }))!;
    // Three attempts on one window record: a's, then b's over it, then c's (live now); a and b are lost attempts.
    const sa = await take(a, ea);
    await ageWindow(s, at.orgId, 'charge', 120_000);
    const ja = await rowNow();
    const sb = await take(b, eb, { rev: ja.rev, attempts: ja.attempts });
    await ageWindow(s, at.orgId, 'charge', 120_000);
    const jb = await rowNow();
    await take(c, ec, { rev: jb.rev, attempts: jb.attempts });

    const end = (runId: string, epoch: number, stamp: typeof sa, output: string) =>
      s.toolCalls.endWindow({ ...at, call: wcall(runId, epoch, 'charge-1'), key: k, owner: ANN, stamp, ending: { state: 'succeeded', result: output, argsHash: k.digest } } as never);
    const record = `xthr:${k.scopeId}:args-${k.toolName}-${k.digest}`;
    expect(await end(b, eb, sb, 'charged-by-b'), 'b is a lost attempt: its success is a late report').toMatchObject({ outcome: 'late' });
    expect((await readCallOutcome(journal as any, record)).effect).toEqual({ state: 'happened', output: 'charged-by-b', by: 'late-report' });
    await eraseRunOnStore(journal as any, a); // run a (another run of thread T) is erased; the thread lives on
    const lateA = await end(a, ea, sa, 'charged-by-a');
    expect(lateA, "a's write after its erasure is answered late, kept nowhere").toMatchObject({ outcome: 'late' });
    const after = await readCallOutcome(journal as any, record);
    expect(after.effect, "run b's proof of the effect is gone").toEqual({ state: 'happened', output: 'charged-by-b', by: 'late-report' });
    expect(after.late.map((r) => r.output), "b's report survives and the erased run a's is not kept").toContain('charged-by-b');
    expect(after.late.map((r) => r.output)).not.toContain('charged-by-a');
  });
});
