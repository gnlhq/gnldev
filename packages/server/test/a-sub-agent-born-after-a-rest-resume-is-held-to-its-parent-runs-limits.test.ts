// K2-20 (b) (decision K-2, round 4; the K2-11 rule on another path): a sub-agent born after a REST resume is held to
// its parent RUN's record — the limits the parent was born with — never to the limits the resume route hands the
// engine (the server's own bound, or nothing).
//
// The scenario: the agent's first call (`gate`) waits for a person; only its NEXT step delegates to the sub-agent,
// whose model never stops asking for a side-effecting tool. A REST server process begins the run through
// /agents/a/run with a request limit; the run parks on the question; that process is killed with SIGKILL (exact
// pid). A second REST server process receives /agents/a/resume with the approval and NO limits in the body, and the
// sub-agent is born there. Two second processes: one with no server bound at all, one whose bound is far looser
// than the run's recorded limit (the resume route passes that bound to the engine as the call's limits).
//
// The rule measured is the one every K-2 cell uses (K2-8): never more side effects than the same run makes alone,
// measured in the same test — the same run resumed in the process that began it, the request limit named again.
//
// Real things: OS processes (fixtures/k2-rest-sub-node.ts on the real `createRestApi`), SIGKILL of the exact pid, a
// real SQLite file and a real Postgres database (GNL_PG_URL). The side effect is one line in a file outside the
// database; the gate writes none.
import { describe, it, expect, afterEach } from 'vitest';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { newStore, startNode, stopNode, post, effectCount, linesOf, waitFor, sleep, PG_BASE, type Node, type Store } from '../../durable/test/detached/harness.js';

const fixture = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'k2-rest-sub-node.ts');
const RUN = 'r1';
// 10 + 5 tokens a step: the parent's two steps take 30, so 60 leaves the sub-agent two.
const CELLS: Array<[string, Record<string, unknown>, Record<string, unknown>]> = [
  ['maxToolCalls: 3', { maxToolCalls: 3 }, { maxToolCalls: 50 }],
  ['maxTokens: 60', { maxTokens: 60 }, { maxTokens: 5000 }],
];

const live: Node[] = []; const stores: Store[] = [];
afterEach(async () => { await Promise.all(live.splice(0).map(stopNode)); stores.splice(0).forEach((s) => s.drop()); });
const store = (kind: 'sqlite' | 'postgres') => { const s = newStore(kind, 'k2rsub'); stores.push(s); return s; };
const node = async (s: Store, env: Record<string, string> = {}) => { const n = await startNode(s, { K2_SWEEP_MS: '200', ...env }, fixture); live.push(n); return n; };
const json = async (r: Response) => { const t = await r.text(); try { return JSON.parse(t); } catch { return { raw: t.slice(0, 200) }; } };

/** Begins the run on /run with the request limit; it parks on the gate. Returns the approval body. */
async function born(n: Node, limits: Record<string, unknown>): Promise<Record<string, boolean>> {
  const res = await post(n, '/agents/a/run', { runId: RUN, prompt: 'go', limits });
  const body: any = await json(res);
  expect(body.interrupts?.length, `the run waits for its gate to be approved (${res.status} ${JSON.stringify(body).slice(0, 200)})`).toBe(1);
  return { [body.interrupts[0].toolCallId]: true };
}
/** Side effects stop growing (the resume answered and nothing is carried on in the background). */
async function settled(s: Store): Promise<number> {
  let last = -1;
  await waitFor(async () => { const n = effectCount(s); const same = n === last; last = n; if (!same) await sleep(600); return same; }, 30_000, 'side effects to settle');
  return effectCount(s);
}

for (const kind of ['sqlite', 'postgres'] as const) {
  const gate = it.skipIf(kind === 'postgres' && !PG_BASE);
  describe(`a sub-agent born after a REST resume is held to its parent run's limits (${kind})`, () => {
    for (const [name, limits, looseBound] of CELLS) {
      for (const [bName, bound] of [['no server bound', undefined], [`a looser server bound ${JSON.stringify(looseBound)}`, looseBound]] as const) {
        gate(`parent born on /run with ${name}, parked, its process SIGKILLed; /resume with no limits on a server with ${bName}: no more side effects than the run alone`, { timeout: 120_000 }, async () => {
          // The run alone: begun and resumed by the same server, the request limit named again on /resume.
          const s0 = store(kind);
          const a0 = await node(s0);
          const approvals0 = await born(a0, limits);
          await post(a0, '/agents/a/resume', { runId: RUN, approvals: approvals0, limits });
          const alone = await settled(s0);
          expect(alone, 'the run alone is stopped by its limit (the baseline)').toBeGreaterThan(0);
          expect(alone, "the run alone is stopped before the sub-agent's own maxSteps (8)").toBeLessThan(8);

          const s = store(kind);
          const a = await node(s);
          const approvals = await born(a, limits);
          expect(effectCount(s), 'nothing ran before the approval').toBe(0);
          a.kill('SIGKILL');
          await a.exited;
          const b = await node(s, bound ? { K2_SERVER_LIMITS: JSON.stringify(bound) } : {});
          const res = await post(b, '/agents/a/resume', { runId: RUN, approvals });
          const body: any = await json(res);
          const after = await settled(s);
          console.log(`[K2-20b ${kind}] ${name}, ${bName}: alone ${alone}, after the REST resume ${after}`);
          expect(after, `side effects after the REST resume in another process (the run alone made ${alone}; ${JSON.stringify(limits)} recorded at birth; resume answered ${res.status} ${JSON.stringify(body).slice(0, 160)}; ${linesOf(`${s.effects}.modelcalls`).length} model steps)`).toBeLessThanOrEqual(alone);
          expect(after, `the sub-agent was born and ran after the resume (resume answered ${res.status} ${JSON.stringify(body).slice(0, 300)}; ${linesOf(`${s.effects}.modelcalls`).length} model steps; bound ${JSON.stringify(bound ?? null)})`).toBeGreaterThan(0);
        });
      }
    }
  });
}
