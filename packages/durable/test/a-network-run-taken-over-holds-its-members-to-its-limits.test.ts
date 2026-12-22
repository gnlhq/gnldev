// K2-19 (decision K-2, round 4): a network run's members are held to the NETWORK RUN's limits — the limits it was
// born with — never to the options of the process that happens to run the network step.
//
// Where it can break (registry.ts runNetwork, read on cb3d8ce2): each member is begun with `opts.limits` of the call
// that runs the network in THIS process (`childRunOptions({ limits: opts.limits, … })`), and the network run's own
// birth (`admitRun`) records no limits. A network run is not carried by the executor's sweep: after its process
// dies, it continues when `runNetwork` is called again with its run id (a caller's retry, a queue's redelivery).
// That second call, in a process with no limits of its own and naming none, is the takeover measured here.
//
// The scenario: a network `n` whose router always gives the task to member `m`; `m`'s model never stops asking for a
// side-effecting tool. The network run is born with a limit, the process is killed with SIGKILL at a named journal
// write, and a second process with NO limits calls `runNetwork` with the same run id and no limits.
//   - 'before the member is born': right after the router's first decision is recorded on the store (the first network record of `r1`);
//   - 'member mid-flight': right after the member's first side effect is recorded — the member's own run exists and
//     the second process's sweep carries it on; the re-entry then continues the network.
// The rule measured is the one every K-2 cell uses (K2-8): never more side effects than the same network run makes
// alone, measured in the same test.
//
// Real things: two OS processes (fixtures/k2-limits-node.ts, K2_NET=1), SIGKILL of the exact pid at a named
// journal write, a real SQLite file and a real Postgres database (GNL_PG_URL). The side effect is one line in a file
// outside the database.
import { describe, it, expect, afterEach } from 'vitest';
import { existsSync } from 'node:fs';
import { PG_BASE, Rig, RUN, post, carried, waitFor, effectCount, linesOf, sleep, type Node } from './detached/k2-limits.js';

const NET = { K2_NET: '1', K2_SWEEP_MS: '200' };
// The fixture's member step reports 10 + 5 tokens; maxTokens 40 lets the network alone make two side effects.
const CELLS: Array<[string, Record<string, unknown>]> = [['maxToolCalls: 2', { maxToolCalls: 2 }], ['maxTokens: 40', { maxTokens: 40 }]];
const POINTS: Array<[string, Record<string, string>]> = [
  ['before the member is born', { K2_CRASH_STORE: 'records.networkRecord:1:after' }],
  ['member mid-flight', { K2_CRASH_STORE: 'toolCalls.endCall~net:r1:0:1:after' }],
];
/** The member runs of the network run (`net:<run>:<i>`, maxIterations 3). */
const MEMBERS = [0, 1, 2].map((i) => `net:${RUN}:${i}`);

const rig = new Rig();
afterEach(() => rig.done());

async function untilNoMemberCarried(n: Node, what: string): Promise<void> {
  await waitFor(async () => { for (const m of MEMBERS) if (await carried(n, m)) return false; return true; }, 40_000, what);
}

/** The same network run with nobody disturbing it: the side effects its limit allows. */
async function alone(kind: 'sqlite' | 'postgres', limits: Record<string, unknown>): Promise<number> {
  const s = rig.store(kind);
  const a = await rig.node(s, NET);
  await post(a, '/run-network', { runId: RUN, limits });
  await untilNoMemberCarried(a, 'the network run alone to end');
  return effectCount(s);
}

for (const kind of ['sqlite', 'postgres'] as const) {
  const gate = it.skipIf(kind === 'postgres' && !PG_BASE);
  describe(`a network run taken over by a process with no limits holds its members to the network run's limits (${kind})`, () => {
    for (const [name, limits] of CELLS) {
      for (const [where, point] of POINTS) {
        gate(`born with ${name}, killed ${where}, runNetwork called again in a process with no limits: no more side effects than the network run alone`, { timeout: 120_000 }, async () => {
          const base = await alone(kind, limits);
          expect(base, 'the network run alone is stopped by its limit (the baseline)').toBeGreaterThan(0);
          expect(base, "the network run alone is stopped before its member's own maxSteps (8)").toBeLessThan(8);

          const s = rig.store(kind);
          const a = await rig.node(s, { ...NET, ...point });
          await post(a, '/run-network', { runId: RUN, limits }).catch(() => undefined);
          await Promise.race([a.exited, sleep(5_000)]);
          expect(existsSync(`${s.effects}.killed`), `the first process died at '${Object.values(point)[0]}'`).toBe(true);
          const before = effectCount(s);

          const b = await rig.node(s, NET);
          // A member the first process had begun is carried on by this process's sweep; the network goes on when it is called again.
          await untilNoMemberCarried(b, 'the sweep to carry a begun member to its end');
          const again = await post(b, '/run-network', { runId: RUN });
          const answer = await again.text();
          await untilNoMemberCarried(b, 'every member to end after the re-entry');
          const routes = linesOf(`${s.effects}.routes`).length;
          console.log(`[K2-19 ${kind}] ${name}, killed ${where}: alone ${base}, after the takeover ${effectCount(s)}`);
          expect(effectCount(s), `side effects after the takeover (${before} before the kill; the network run alone made ${base}; limits ${JSON.stringify(limits)} given at its birth; re-entry answered ${answer.slice(0, 160)}; ${routes} router calls)`).toBeLessThanOrEqual(base);
        });
      }
    }
  });
}
