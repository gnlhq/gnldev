// The Studio API's share of F-01: an approved side-effecting call whose Studio process died after the
// effect is not run again by the Studio process that takes over when the operator sends the same
// approvals again (`POST /api/agents/:name/run` with `approvals`, the playground's approve).
//
// Two real Studio server processes (`createStudioApp` + `createStudioRunner` over `createGnl`, the
// `gnl dev` wiring) on one real Postgres database (a database per scenario): A answers the approval and
// dies by SIGKILL inside the tool body, after its effect; B is healthy. The effect is an INSERT into a
// table with no unique constraint. The scenario, the question kinds and the PROPOSED SURFACE are described
// in packages/durable/test/an-approved-call-whose-process-died-is-asked-about-not-re-run.test.ts.
//
// Needs the build of @gnldev/durable this package's sources import (`pnpm -r build`).
import { describe, it, expect, afterEach } from 'vitest';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { KINDS, expectedEffects, type Kind } from '../../durable/test/outcome-unknown/scenario.js';
import {
  PG_BASE, freshDb, effects, execOf, startServer, postJson, waitTakenOver, expectWaitingOnTheOutcomeQuestion, type Db, type Server,
} from '../../durable/test/outcome-unknown/harness.js';

const NODE = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'outcome-unknown-studio-node.ts');
const dbs: Db[] = [];
const servers: Server[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) { s.kill(); await s.died; }
  dbs.splice(0).forEach((d) => d.drop());
});

describe.skipIf(!PG_BASE)('Studio: an approved side-effecting call whose process died after its effect is not run again', () => {
  for (const kind of KINDS) {
    it(`Studio · ${kind}: the operator re-sends the approvals to a healthy Studio — one effect, and the run waits on an outcome-unknown question gnl pending lists`, { timeout: 120_000 }, async () => {
      const db = freshDb(); dbs.push(db);
      const A = await startServer(NODE, db, { crash: 'after' }); servers.push(A);
      const B = await startServer(NODE, db, { crash: 'none' }); servers.push(B);
      const runId = `ou-studio-${kind}`;
      const path = `/api/agents/${kind}/run`;
      const started = await postJson(A, path, { runId, prompt: 'pay order A-1' });
      const first: string | undefined = started.body?.interrupts?.[0]?.toolCallId;
      if (!first) throw new Error(`setup: the run did not ask before paying: ${started.status} ${JSON.stringify(started.body)} ${A.stderr().slice(-400)}`);
      const approvals: Record<string, boolean> = { [first]: true };
      let died = false;
      for (let i = 0; i < 4 && !died; i++) {
        const r = await postJson(A, path, { runId, prompt: 'pay order A-1', approvals: { ...approvals } });
        died = (await Promise.race([A.died, new Promise<'alive'>((res) => setTimeout(() => res('alive'), 2000))])) === 'SIGKILL';
        if (died) break;
        const next: string | undefined = r.body?.interrupts?.find((x: any) => !(x.toolCallId in approvals))?.toolCallId;
        if (!next) throw new Error(`setup: the approval neither ran the body nor asked again: ${r.status} ${JSON.stringify(r.body)} ${A.stderr().slice(-400)}`);
        approvals[next] = true;
      }
      expect(died, 'setup: A is SIGKILLed inside the body').toBe(true);
      expect(await effects(db), 'setup: rows in the effects table right after the kill').toBe(expectedEffects(kind));
      const dead = await execOf(db, runId);

      await postJson(B, path, { runId, prompt: 'pay order A-1', approvals });
      await waitTakenOver(db, runId, dead, expectedEffects(kind));
      await expectWaitingOnTheOutcomeQuestion(db, runId, Object.keys(approvals).at(-1)!, expectedEffects(kind));
    });
  }
});
