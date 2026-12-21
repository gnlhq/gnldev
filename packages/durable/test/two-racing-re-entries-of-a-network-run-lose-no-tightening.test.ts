// K2-24 (decision K-2, round 5): the network tightening write retries its compare-and-set (re-read, re-tighten,
// write) until it succeeds or the record is already at least as tight. Two processes that call `runNetwork` again on
// the same network run at the same time, each with a tighter limit, must BOTH be recorded: the record ends at the
// tighter of the two. 0 lost tightenings.
//
// Measured on f982209e (k2-dogrulama-2.md O1): one `putIfMatch`, no retry — on SQLite 2 of 6 rounds left the record
// at `{ maxToolCalls: 3 }` although a request had asked for 1.
//
// Each round: process A begins the network run with `{ maxToolCalls: 6 }` and is killed with SIGKILL (exact pid)
// right after the router's first decision is frozen; processes B (`maxToolCalls: 1`) and C (`maxToolCalls: 3`)
// call `runNetwork` again at the same moment; when no member is carried any more the record is read.
// GNL_K2_RACE_ROUNDS sets the rounds per store (default 10). Real OS processes, a SQLite file and Postgres.
import { describe, it, expect, afterEach } from 'vitest';
import { existsSync } from 'node:fs';
import { PG_BASE, Rig, RUN, post, carried, waitFor, sleep, getJson, type Node } from './detached/k2-limits.js';

const ROUNDS = Number(process.env.GNL_K2_RACE_ROUNDS ?? 10);
const NET = { K2_NET: '1', K2_SWEEP_MS: '200' };
const MEMBERS = [0, 1, 2].map((i) => `net:${RUN}:${i}`);
const idle = async (n: Node) => { for (const m of MEMBERS) if (await carried(n, m)) return false; return true; };

const rig = new Rig();
afterEach(() => rig.done());

for (const kind of ['sqlite', 'postgres'] as const) {
  const gate = it.skipIf(kind === 'postgres' && !PG_BASE);
  describe(`two racing re-entries of a network run lose no tightening (${kind})`, () => {
    gate(`${ROUNDS} rounds: born { maxToolCalls: 6 }, B asks 1 and C asks 3 at the same time → the record says 1 every round`, { timeout: 60_000 + ROUNDS * 60_000 }, async () => {
      const rounds: string[] = [];
      let lost = 0;
      for (let t = 0; t < ROUNDS; t++) {
        const s = rig.store(kind);
        const a = await rig.node(s, { ...NET, K2_CRASH_STORE: 'records.networkRecord:1:after' });
        await post(a, '/run-network', { runId: RUN, limits: { maxToolCalls: 6 } }).catch(() => undefined);
        await Promise.race([a.exited, sleep(5_000)]);
        expect(existsSync(`${s.effects}.killed`), `round ${t}: the first process died after the router's first decision`).toBe(true);
        const [b, c] = await Promise.all([rig.node(s, NET), rig.node(s, NET)]);
        await Promise.all([
          post(b, '/run-network', { runId: RUN, limits: { maxToolCalls: 1 } }).then((r) => r.text()),
          post(c, '/run-network', { runId: RUN, limits: { maxToolCalls: 3 } }).then((r) => r.text()),
        ]);
        await waitFor(async () => (await idle(b)) && (await idle(c)), 40_000, `round ${t}: the members to end`);
        const rec = await getJson(b, `/input-record?runId=${RUN}`);
        const recorded = rec?.limits?.maxToolCalls;
        if (recorded !== 1) lost++;
        rounds.push(`round ${t}: record ${JSON.stringify(rec?.limits)}`);
        await rig.done();
      }
      console.log(`[K2-24 ${kind}] ${ROUNDS} rounds, ${lost} lost:\n${rounds.join('\n')}`);
      expect(lost, `rounds whose record did not end at the tighter request (1):\n${rounds.join('\n')}`).toBe(0);
    });
  });
}
