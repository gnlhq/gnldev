// K-12 round 4 (K12-28, K12-15): ALL TWINS, NOT THE FIRST. A question that named twin A does not hide twin C that appeared since.
//
// A `confirm` tool, the semantic layer on, the caller's identity set.
//   1. A ('Order 0042') is approved and dies in its body (SIGKILL): its effect landed, its outcome is open.
//   2. B ('order 42', the same order in other words) is asked; the question names A: started, has not finished, may have run.
//   3. C ('order 0042': A's business identity, other words than B) is asked, approved over the dead A, and runs: it is in its body
//      in another process (alive) or it has completed.
//   4. B's approval arrives. It answered a question about A, not about C. B must NOT run; it is asked again, naming C — "is
//      running right now" while C is alive, the duplicate warning once C completed.
//
// The direct door (`resumeRun` with the approvals map), one process per turn. SQLite always; Postgres with GNL_PG_URL; MySQL with
// GNL_MYSQL_URL. The client, REST and `gnl resume` doors: packages/server/test/a-twin-that-appeared-since-is-not-hidden-at-every-door.test.ts.
import { describe, it, expect, afterAll } from 'vitest';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { KINDS, skipKind, orderWorld, oturn, effectRuns, ranOf, qidOf, reasonOfR, briefR, untilFileO, runOrderCleanups } from './semantic-in-doubt/order-harness.js';

afterAll(runOrderCleanups, 120_000);
const T = { timeout: 300_000 };
const UNFINISHED = /not (yet )?finished/i;
const RUNNING_NOW = /is running right now/i;
const COMPLETED = /ALREADY COMPLETED|already succeeded/i;

for (const kind of KINDS) {
  describe.skipIf(skipKind(kind))(`a twin that appeared since is not hidden by the twin the question named (${kind})`, () => {
    for (const cEnd of ['alive', 'completed'] as const) {
      it(`K12-28: B's question named A (dead, unfinished); C (A's identity) approved since and ${cEnd}; B's approval does not run B — B is asked again, naming C`, T, async () => {
        const w = await orderWorld(kind);
        const base = { threadId: 'th-y1', resourceId: 'u-y1', confirm: true };
        const a1 = await oturn(w, { ...base, runId: 'A', ref: 'Order 0042', body: 'ok' });
        expect(qidOf(a1), `setup: A's own confirm question: ${briefR(a1)}`).toBeTruthy();
        const a2 = await oturn(w, { ...base, runId: 'A', ref: 'Order 0042', body: 'die-after-effect', start: false, approvals: { [qidOf(a1)!]: true } });
        expect(a2.signal, `setup: A died in its body: ${briefR(a2)}`).toBe('SIGKILL');
        const b1 = await oturn(w, { ...base, runId: 'B', ref: 'order 42', body: 'ok' });
        expect(reasonOfR(b1), `setup: B's question names A, unfinished: ${briefR(b1)}`).toMatch(UNFINISHED);
        const c1 = await oturn(w, { ...base, runId: 'C', ref: 'order 0042', body: 'ok' });
        expect(qidOf(c1), `setup: C is asked: ${briefR(c1)}`).toBeTruthy();
        const hold = { holdReady: join(w.dir, 'c-in-body'), holdRelease: join(w.dir, 'c-release') };
        const c2 = oturn(w, { ...base, runId: 'C', ref: 'order 0042', body: 'hold', ...hold, start: false, approvals: { [qidOf(c1)!]: true } });
        await Promise.race([untilFileO(hold.holdReady), c2.then((r) => { throw new Error(`setup: C's approval did not run C: ${briefR(r)}`); })]);
        if (cEnd === 'completed') { writeFileSync(hold.holdRelease, 'go'); const r = await c2; expect(ranOf(r), `setup: C completed: ${briefR(r)}`).toBe(true); }
        const b2 = await oturn(w, { ...base, runId: 'B', ref: 'order 42', body: 'ok', start: false, approvals: { [qidOf(b1)!]: true } });
        const during = effectRuns(w);
        if (cEnd === 'alive') { writeFileSync(hold.holdRelease, 'go'); await c2; }
        expect(during, `B ran on an approval of a question about A, though C appeared since and is ${cEnd}: ${briefR(b2)}`).toEqual(['A', 'C']);
        expect(qidOf(b2), `B is asked again: ${briefR(b2)}`).toBeTruthy();
        expect(qidOf(b2), 'the new question has a new identity').not.toBe(qidOf(b1));
        expect(reasonOfR(b2), `the new question names C (${cEnd}): ${briefR(b2)}`).toMatch(cEnd === 'alive' ? RUNNING_NOW : COMPLETED);
      });
    }
  });
}
