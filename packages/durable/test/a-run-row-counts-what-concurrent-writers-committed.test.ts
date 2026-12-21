// A run's row (`runs.suspended_count`, its status, its call counter) is a function of the run's call rows as committed —
// whoever wrote them, in whatever order their transactions interleave.
//
// The promise (release audit d-status, F2): a write that moves one call of a run into or out of `suspended` used to
// recount the run from the run's OTHER records read without a lock, then overwrite the count with what it read. A record
// of the same run written by another transaction in between was lost from the count, or counted twice (measured on a real
// Postgres: 25 of 200 rounds drifted, e.g. `suspended_count = 1` with 2 suspended records). A count of 0 next to a
// suspended record hides the approval from the approvals list and lets retention sweep the run; a count of 1 with none is
// a phantom approval.
//
// Today every write that moves a call into `suspended` (`askPerson`) or out of it (`endCall`, a resume's `takeClaim`)
// moves the run's count by its own one step, under the run's row lock (`sql.ts` `leaveSuspendedIn`, `askPerson`). This file
// holds that on the store's own operations, on every store the harness runs:
//   1. two calls of one run suspended at once, one of them held before its COMMIT-side statement (the stepper, at EVERY
//      statement of the shorter path): both counted; then the held-claim call's body ends and leaves `suspended`: one left;
//   2. many rounds of a call entering `suspended`, a call leaving it and a third call asked, all at once, from two handles of
//      one database where the leg has one (a file or a server): the run's row equals the call rows after every round, and
//      the call counter equals the call rows.
// (The old third scenario — deleting single records of a live run while others are written — went with the key-value
// journal's `deletePrefix`: CHANGELOG "A developer's own key-value calls on a store are removed (K33)". The store deletes
// a call row only with its run; its counter promise is asserted in scenario 2.)
import { expect } from 'vitest';
import type { Store } from '../src/store/port.js';
import type { AskInput, CallFacts, Holder } from '../src/store/tool-calls/types.js';
import { withFreshStore } from './store/harness.js';
import { openRecorded } from './store/recorder.js';
import { stepAt } from './store/stepper.js';
import { admitRun, claimed, eachLeg, facts, rowOf } from './store/tool-calls/fixture.js';

const O = 'org-a';
const sentinel = (c: CallFacts, kind: string) => ({ __gnl_suspend: { toolCallId: c.toolCallId, toolName: c.toolName, args: { amount: 5 }, reason: 'Charge the card?', kind, needs: 'approve' } });
const ask = (runId: string, epoch: number, c: CallFacts, extra: Partial<AskInput> = {}): AskInput => ({
  orgId: O, runId, attemptEpoch: epoch, call: c, pass: 'before-claim', kind: 'approve', needs: 'approve', questionId: `q-${c.toolCallId}-${Math.random()}`,
  prompt: { title: 'Charge the card?' }, sentinel: sentinel(c, extra.kind ?? 'approve'), denialReason: 'Approval denied.', ...extra,
});
/** The call that is running its body asks the time-limit question: it is `suspended`, its claim kept. */
const suspendRunning = (s: Store, runId: string, epoch: number, c: CallFacts, h: Holder) => s.toolCalls.askPerson(ask(runId, epoch, c, { pass: 'time-limit', holder: h, kind: 'outcome' }));

/** What the run's row says next to what its call rows say. */
async function counted(s: Store, runId: string) {
  const row = (await rowOf(s, 'runs', { org_id: O, run_id: runId }, { suspended_count: 'int', status: 'text', tool_calls: 'int' }))!;
  const rows = await s.toolCalls.listRunCalls({ orgId: O, runId });
  return { row: { suspended: Number(row.suspended_count), status: row.status as string, calls: Number(row.tool_calls) }, rows: { suspended: rows.filter((r) => r.state === 'suspended').length, calls: rows.length } };
}
const agrees = (c: Awaited<ReturnType<typeof counted>>) => c.row.suspended === c.rows.suspended && c.row.calls === c.rows.calls && (c.rows.suspended > 0 ? c.row.status === 'suspended' : c.row.status !== 'suspended');

eachLeg('a run row counts what concurrent writers committed', (leg, it) => {
  it('a call suspended next to an uncommitted suspension of another call of the run, stepped at every statement: both counted, and the body\'s end leaves one', async () => {
    const r = await openRecorded(await leg.fresh());
    const s = r.store;
    // The shorter path's statements, counted on a scratch run first.
    const e0 = await admitRun(s, O, 'scratch');
    const m = r.mark();
    await s.toolCalls.askPerson(ask('scratch', e0, facts('scratch', 'q')));
    const N = r.since('toolCalls.askPerson', m).length;
    expect(N).toBeGreaterThanOrEqual(3);
    for (let n = 1; n <= N; n++) {
      const runId = `st-${n}`;
      const e = await admitRun(s, O, runId);
      const p = facts(runId, 'p');
      const q = facts(runId, 'q');
      const hp = await claimed(s, O, runId, e, p);
      const out = await stepAt(r, 'toolCalls.askPerson', n, () => s.toolCalls.askPerson(ask(runId, e, q)), () => suspendRunning(s, runId, e, p, hp));
      expect(out.reachedHold, `n=${n}: the held ask reached its statement`).toBe(true);
      const vals = [out.first, out.second].map((o) => { if (o.status === 'rejected') throw o.reason; return o.value.outcome; });
      expect(vals, `n=${n}`).toEqual(['asked', 'asked']);
      const c = await counted(s, runId);
      expect(c, `n=${n}`).toEqual({ row: { suspended: 2, status: 'suspended', calls: 2 }, rows: { suspended: 2, calls: 2 } });
      // The body of p ends: it leaves `suspended`; q's question stands.
      expect((await s.toolCalls.endCall({ orgId: O, runId, holder: hp, ending: { state: 'succeeded', result: { ok: 1 } } })).outcome, `n=${n}`).toBe('written');
      expect(await counted(s, runId), `n=${n}`).toEqual({ row: { suspended: 1, status: 'suspended', calls: 2 }, rows: { suspended: 1, calls: 2 } });
    }
    await s.close();
  }, 300_000);

  const ROUNDS = leg.name === 'sqlite-memory' || leg.name === 'sqlite-file' ? 100 : 200;
  it(`${ROUNDS} rounds of a call entering \`suspended\`, another leaving it and a third asked, at once — the row equals the call rows after every round`, async () => {
    const t = await leg.fresh();
    const s1 = await t.open();
    // A second handle on the same database where there is one (a file, a server): the writers of a run are other processes.
    const s2 = leg.memory ? s1 : await t.open();
    try {
      const runId = 'r';
      const e = await admitRun(s1, O, runId);
      const drifted: string[] = [];
      let last: string | undefined;
      for (let round = 0; round < ROUNDS; round++) {
        // Before the round: P is a call running its body (odd rounds) or already suspended on the time-limit question (even rounds).
        const p = facts(runId, `p${round}`);
        const hp = await claimed(s1, O, runId, e, p);
        if (round % 2 === 0) expect((await suspendRunning(s1, runId, e, p, hp)).outcome).toBe('asked');
        const w = round % 4 < 2 || last === undefined ? facts(runId, `w${round}`) : facts(runId, last);
        const q = facts(runId, `q${round}`);
        const out = await Promise.all([
          round % 2 === 0
            ? s1.toolCalls.endCall({ orgId: O, runId, holder: hp, ending: { state: 'succeeded', result: { round } } }).then((x) => x.outcome)
            : suspendRunning(s1, runId, e, p, hp).then((x) => x.outcome),
          s2.toolCalls.askPerson(ask(runId, e, q)).then((x) => x.outcome),
          s2.toolCalls.askPerson(ask(runId, e, w)).then((x) => x.outcome),
        ]);
        expect(out, `round ${round}`).toEqual([round % 2 === 0 ? 'written' : 'asked', 'asked', 'asked']);
        if (round % 4 < 2) last = w.toolCallId;
        const c = await counted(s1, runId);
        if (!agrees(c)) drifted.push(`round ${round}: ${JSON.stringify(c)}`);
      }
      expect(drifted).toEqual([]);
      // Rows existed: the run really holds suspended calls, so agreement is not two zeros.
      expect((await counted(s1, runId)).rows.suspended).toBeGreaterThan(ROUNDS / 2);
    } finally {
      if (s2 !== s1) await s2.close();
      await s1.close();
    }
  }, 600_000);
});
