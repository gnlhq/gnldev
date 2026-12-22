// Ruling R12 at the REST door: a side-effecting tool that lands its effect and then THROWS (nobody dies) is
// not run again by the server — whether the client sends its approvals again to the same server, to
// another one, or nobody calls at all (the healthy server's own sweep finds the run). The run waits on the
// outcome question, and `pendingWork(journal).inDoubt` (what `gnl pending` reads) lists the call.
//
// Two real `createRestApi` server processes on one real Postgres database (a database per scenario). The
// scenario, the kinds and the PROPOSED SURFACE are described in
// packages/durable/test/a-side-effecting-tool-that-throws-is-asked-about-not-retried.test.ts. Cells:
//   - per kind (none, confirm, approve, guard): A runs the call (and answers its questions through
//     `/resume`) until the body threw; the client then sends its approvals again to A and to B, twice each;
//   - takeover: A threw and is then killed (exact pid) after the throw was journaled; B's own sweep takes
//     the run over, nobody calls — and does not run the call again;
//   - the person's answers read from `pendingWork` ("it ran": 1 row, the run completes; "it did not run":
//     one more execution), the continuation sent to B.
//
// Needs the build of @gnldev/durable this package's sources import (`pnpm -r build`).
import { describe, it, expect, afterEach } from 'vitest';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { THROW_KINDS, type ThrowKind } from '../../durable/test/fixtures/outcome-unknown-throw-scenario.js';
import { PG_BASE, freshDb, effects, observe, sleep, answer, payInDoubt, expectParkedOnTheOutcomeQuestion, type Db } from '../../durable/test/fixtures/outcome-unknown-throw-harness.js';
import { startServer, postJson, execOf, waitTakenOver, type Server } from '../../durable/test/outcome-unknown/harness.js';

const NODE = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'outcome-unknown-throw-rest-node.ts');
const dbs: Db[] = [];
const servers: Server[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) { s.kill(); await s.died; }
  dbs.splice(0).forEach((d) => d.drop());
});
const T = { timeout: 180_000 };

/** Starts the run on `A` and answers yes to every question through `/resume` until the body has run (and thrown). */
async function throwOnA(db: Db, A: Server, kind: ThrowKind) {
  const started = await postJson(A, `/agents/${kind}/run`, { workKey: `ou-throw-rest-${kind}`, resourceId: 'u1', prompt: 'pay order A-1' });
  const runId = started.runId ?? started.body?.runId;
  if (!runId) throw new Error(`setup: no run id: ${started.status} ${JSON.stringify(started.body)} ${A.stderr().slice(-400)}`);
  const approvals: Record<string, boolean> = {};
  let last = started;
  for (let i = 0; i < 5 && (await effects(db)) === 0; i++) {
    const next: string | undefined = last.body?.interrupts?.find((x: any) => !(x.toolCallId in approvals))?.toolCallId;
    if (!next) throw new Error(`setup: the run neither ran the body nor asked: ${last.status} ${JSON.stringify(last.body)} ${A.stderr().slice(-400)}`);
    approvals[next] = true;
    last = await postJson(A, `/agents/${kind}/resume`, { runId, approvals: { ...approvals }, resourceId: 'u1' });
  }
  expect(await effects(db), 'setup: the body ran and landed its effect').toBe(1);
  return { runId, approvals };
}
const resend = (S: Server, kind: ThrowKind, runId: string, approvals: Record<string, boolean>) =>
  postJson(S, `/agents/${kind}/resume`, { runId, approvals: { ...approvals }, resourceId: 'u1' });

describe.skipIf(!PG_BASE)('REST: a side-effecting tool that lands its effect and then throws is not run again', () => {
  for (const kind of THROW_KINDS) {
    it(`REST · ${kind}: the client sends its approvals again, to A and to B — one effect, the run waits on the outcome question gnl pending lists`, T, async () => {
      const db = freshDb(); dbs.push(db);
      const A = await startServer(NODE, db, {}); servers.push(A);
      const B = await startServer(NODE, db, {}); servers.push(B);
      const { runId, approvals } = await throwOnA(db, A, kind);
      for (const S of [A, B, A, B]) await resend(S, kind, runId, approvals);
      await sleep(2500); // two sweeps of the healthy server: whatever they do to the run has been done
      await expectParkedOnTheOutcomeQuestion(db, runId, 1);
    });
  }

  for (const kind of ['none', 'confirm'] as ThrowKind[]) {
    it(`REST · ${kind}: A threw and was killed after the throw was journaled — B's own sweep takes the run over and does not run the call again`, T, async () => {
      const db = freshDb(); dbs.push(db);
      const A = await startServer(NODE, db, {}); servers.push(A);
      const { runId } = await throwOnA(db, A, kind);
      const dead = await execOf(db, runId);
      A.kill(); await A.died;
      const B = await startServer(NODE, db, {}); servers.push(B);
      await waitTakenOver(db, runId, dead, 1, 8000);
      await sleep(2500);
      await expectParkedOnTheOutcomeQuestion(db, runId, 1);
    });
  }

  for (const how of ['ran', 'did-not-run'] as const) {
    it(`REST · confirm: the person answers "${how === 'ran' ? 'it ran' : 'it did not run'}" from pendingWork; the client's next /resume to B ${how === 'ran' ? 'continues without executing the tool again' : 'executes it exactly once more'}`, T, async () => {
      const db = freshDb(); dbs.push(db);
      const A = await startServer(NODE, db, {}); servers.push(A);
      const B = await startServer(NODE, db, {}); servers.push(B);
      const { runId, approvals } = await throwOnA(db, A, 'confirm');
      await expectParkedOnTheOutcomeQuestion(db, runId, 1);
      expect(await answer(db, runId, how), 'the answer must be recorded').toBe(true);
      await resend(B, 'confirm', runId, approvals);
      await resend(B, 'confirm', runId, approvals);
      await sleep(2500);
      expect(await effects(db), how === 'ran' ? 'after "it ran" the tool is not executed again' : 'after "it did not run" the tool runs exactly once more').toBe(how === 'ran' ? 1 : 2);
      const seen = await observe(db, runId);
      expect(seen.status).toBe('completed');
      expect(payInDoubt(seen, runId)).toBeUndefined();
    });
  }
});
