// Ruling Y8(a) (K-1 round 6; found by X7) at the MCP server door: R20's invariant — WHENEVER the outcome-unknown
// error is returned for a call, `pendingWork().inDoubt` names that call, so a person can answer it.
//
// Scenario: a side-effecting tool served over `createMcpServer` with a journal; its body throws after it started.
// The door answers with the tool error `[outcome_unknown]` (this is pinned in an-outcome-question-is-not-an-approval-mcp.test.ts)
// and tells the client to retry with the same idempotencyKey. The call's record lives under `<idempotencyKey>:tool:mcp`.
// Today `pendingWork` lists nothing for it (MEASURED, `.impl/t6-y8ab-measure.log`): nobody can answer, and the retry is
// refused for ever.
//
// Pinned: (1) the error and the listing go together; (2) "it ran" (`declareInDoubtDone`) -> the same call is answered
// from the record, the body does not run again; (3) "it did not run" (`declareInDoubtNotDone`) -> the same call runs
// the body as a new attempt; (4) CONTROL (green): an ordinary success is never listed.
//
// In-process (real createMcpServer over InMemoryJournal, no transport): the claim is about the listing and the answer
// path, not about a process boundary.
//
// PROPOSED SURFACE: none — `pendingWork`, `declareInDoubtDone`, `declareInDoubtNotDone` exist.
import { describe, it, expect, vi, beforeAll } from 'vitest';
import { InMemoryJournal, pendingWork, declareInDoubtDone, declareInDoubtNotDone } from '@gnldev/durable';
import { createMcpServer } from '../src/server.js';
import { byToken, subject } from './principals.js';

beforeAll(() => { vi.spyOn(console, 'warn').mockImplementation(() => {}); });

type Mode = 'plain' | 'identified' | 'identified in an organization';
const setup = (failures: number, mode: Mode = 'plain') => {
  const effects = { n: 0 };
  const journal = new InMemoryJournal();
  const srv: any = createMcpServer({
    journal,
    ...(mode === 'plain' ? {} : { identify: byToken({ tok: subject('mehmet', mode === 'identified' ? undefined : 'acme') }) }),
    tools: {
      pay: {
        description: 'pay', sideEffect: true, inputSchema: { type: 'object' },
        execute: async () => { effects.n++; if (effects.n <= failures) throw new Error('gateway 502 after charge'); return { paid: true }; },
      },
    },
  } as any);
  const call = (key: string) => srv.callTool({ name: 'pay', arguments: { p: 1 }, idempotencyKey: key, ...(mode === 'plain' ? {} : { caller: { authInfo: { token: 'tok' } } }) });
  return { effects, journal, call };
};
const text = (r: any): string => r?.content?.[0]?.text ?? '';

for (const mode of ['plain', 'identified', 'identified in an organization'] as const) {
  describe(`MCP server (${mode}): an outcome-unknown call is listed in pendingWork (R20)`, () => {
    it('the call refused with `[outcome_unknown]` is named by pendingWork().inDoubt, once', async () => {
      const { effects, journal, call } = setup(99, mode);
      const r = await call('k1');
      expect(r.isError).toBe(true);
      expect(text(r)).toMatch(/^\[outcome_unknown\]/);
      expect(effects.n, 'setup: the body ran once and threw').toBe(1);
      const p = await pendingWork(journal);
      expect(
        p.inDoubt.map((c) => c.key),
        `the engine refused with outcome-unknown, so pendingWork must list the call; inDoubt=${JSON.stringify(p.inDoubt.map((c) => [c.runId, c.key]))} running=${p.running.length} awaitingApproval=${p.awaitingApproval.length}`,
      ).toHaveLength(1);
      // The call is matched by what the test can know (AA5): its tool, its run, and that it is the one listed call. The
      // record key is `<run>:tool:mcp`; the run is the client's idempotencyKey only without `identify` — with it, the run
      // id is derived from the subject and the work, and the client's key does not appear in it.
      const listed = p.inDoubt[0]!;
      expect(listed.toolName).toBe('pay');
      expect(listed.key, `the listed call belongs to its run '${listed.runId}'`).toBe(`${listed.runId}:tool:mcp`);
      if (mode === 'plain') expect(listed.runId, 'without identify, the run is the client\'s key').toBe('k1');
      else expect(listed.runId, 'with identify, the run id is derived, not the client\'s key').not.toMatch(/(^|:)k1$/);
      expect(p.blocking, 'an unanswered call blocks a shutdown').toBe(true);
    });

    it('every repeat that is refused with `[outcome_unknown]` still has the call listed (the listing does not depend on the first call)', async () => {
      const { journal, call } = setup(99, mode);
      for (let i = 0; i < 3; i++) {
        const r = await call('k2');
        expect(text(r)).toMatch(/^\[outcome_unknown\]/);
        const p = await pendingWork(journal);
        expect(p.inDoubt, `after refusal ${i + 1} the call is listed`).toHaveLength(1);
      }
    });

    it('"it ran" (declareInDoubtDone): the same call is then answered from the record and the body does not run again', async () => {
      const { effects, journal, call } = setup(99, mode);
      await call('k3');
      const p = await pendingWork(journal);
      expect(p.inDoubt, 'setup: listed (R20)').toHaveLength(1);
      expect(await declareInDoubtDone(journal, p.inDoubt[0]!, { by: 'op' })).toBe(true);
      const r = await call('k3');
      expect(r.isError, `answered from the record, not refused: ${text(r)}`).toBeUndefined();
      expect(effects.n, 'no second body').toBe(1);
      expect((await pendingWork(journal)).inDoubt).toEqual([]);
      const r2 = await call('k3');
      expect(r2).toEqual(r);
      expect(effects.n).toBe(1);
    });

    it('"it did not run" (declareInDoubtNotDone): the same call runs the body as a new attempt and succeeds', async () => {
      const { effects, journal, call } = setup(1, mode);
      await call('k4');
      const p = await pendingWork(journal);
      expect(p.inDoubt, 'setup: listed (R20)').toHaveLength(1);
      expect(await declareInDoubtNotDone(journal, p.inDoubt[0]!, { by: 'op' })).toBe(true);
      const r = await call('k4');
      expect(r.isError, `the call runs again: ${text(r)}`).toBeUndefined();
      expect(effects.n, 'the body ran a second time').toBe(2);
      expect((await pendingWork(journal)).inDoubt).toEqual([]);
    });

    it('CONTROL (green): an ordinary success is never listed', async () => {
      const { effects, journal, call } = setup(0, mode);
      const a = await call('k5');
      expect(a.isError).toBeUndefined();
      const p = await pendingWork(journal);
      expect(p.inDoubt).toEqual([]);
      expect(effects.n).toBe(1);
    });
  });
}
