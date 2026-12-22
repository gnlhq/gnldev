// The REST door's share of F-01: an approved side-effecting call whose server died after the effect is not
// run again by the server that takes over — whether the client sends its approvals again or nobody calls
// at all (the healthy server's own sweep finds the run).
//
// Two real `createRestApi` server processes on one real Postgres database (a database per scenario):
// A answers the approval and dies by SIGKILL inside the tool body, after its effect; B is healthy. The
// effect is an INSERT into a table with no unique constraint. The scenario, the question kinds and the
// PROPOSED SURFACE are described in
// packages/durable/test/an-approved-call-whose-process-died-is-asked-about-not-re-run.test.ts.
//
// Needs the build of @gnldev/durable this package's sources import (`pnpm -r build`): the server process
// runs this package's sources over @gnldev/durable's dist, as every server test here does.
import { describe, it, expect, afterEach } from 'vitest';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { KINDS, expectedEffects, type Kind } from '../../durable/test/outcome-unknown/scenario.js';
import {
  PG_BASE, freshDb, effects, execOf, startServer, postJson, waitTakenOver, expectWaitingOnTheOutcomeQuestion, type Db, type Server,
} from '../../durable/test/outcome-unknown/harness.js';

const NODE = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'outcome-unknown-rest-node.ts');
const dbs: Db[] = [];
const servers: Server[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) { s.kill(); await s.died; }
  dbs.splice(0).forEach((d) => d.drop());
});

/**
 * A starts the run and answers yes to every question through `/resume` until the body runs and A dies in
 * it. Returns the run, the `/resume` body the client holds (the one it would send again), and the call.
 */
async function approveOnAUntilItDies(db: Db, A: Server, kind: Kind) {
  const started = await postJson(A, `/agents/${kind}/run`, { workKey: `ou-rest-${kind}`, resourceId: 'u1', prompt: 'pay order A-1' });
  const runId = started.runId ?? started.body?.runId;
  const first: string | undefined = started.body?.interrupts?.[0]?.toolCallId;
  if (!runId || !first) throw new Error(`setup: the run did not ask before paying: ${started.status} ${JSON.stringify(started.body)} ${A.stderr().slice(-400)}`);
  const approvals: Record<string, boolean> = { [first]: true };
  for (let i = 0; i < 4; i++) {
    const body = { runId, approvals: { ...approvals }, resourceId: 'u1' };
    const r = await postJson(A, `/agents/${kind}/resume`, body);
    const signal = await Promise.race([A.died, new Promise<'alive'>((res) => setTimeout(() => res('alive'), 2000))]);
    if (signal === 'SIGKILL') return { runId, body, callId: Object.keys(approvals).at(-1)! };
    const next: string | undefined = r.body?.interrupts?.find((x: any) => !(x.toolCallId in approvals))?.toolCallId;
    if (!next) throw new Error(`setup: the approval neither ran the body nor asked again: ${r.status} ${JSON.stringify(r.body)} ${A.stderr().slice(-400)}`);
    approvals[next] = true;
  }
  throw new Error('setup: the run kept asking');
}

async function crashedOnA(kind: Kind) {
  const db = freshDb(); dbs.push(db);
  const A = await startServer(NODE, db, { crash: 'after' }); servers.push(A);
  const B = await startServer(NODE, db, { crash: 'none' }); servers.push(B);
  const held = await approveOnAUntilItDies(db, A, kind);
  expect(await effects(db), 'setup: rows in the effects table right after the kill').toBe(expectedEffects(kind));
  // What the dead server left holding the run: a takeover is seen as this record changing hands.
  const dead = await execOf(db, held.runId);
  return { db, A, B, dead, ...held };
}

describe.skipIf(!PG_BASE)('REST: an approved side-effecting call whose server died after its effect is not run again', () => {
  for (const kind of KINDS) {
    it(`REST · ${kind}: the client re-sends its approvals to a healthy server — one effect, and the run waits on an outcome-unknown question gnl pending lists`, { timeout: 120_000 }, async () => {
      const { db, B, dead, runId, body, callId } = await crashedOnA(kind);
      await postJson(B, `/agents/${kind}/resume`, body);
      await waitTakenOver(db, runId, dead, expectedEffects(kind));
      await expectWaitingOnTheOutcomeQuestion(db, runId, callId, expectedEffects(kind));
    });
  }

  it('REST · confirm: nobody calls again — the healthy server\'s own sweep takes the run over and does not run the call again either', { timeout: 120_000 }, async () => {
    const { db, dead, runId, callId } = await crashedOnA('confirm');
    await waitTakenOver(db, runId, dead, 1);
    await expectWaitingOnTheOutcomeQuestion(db, runId, callId, 1);
  });
});
