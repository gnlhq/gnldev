// K2-15 (decision K-2, round 3; mutations M5 and M12 of k2-dogrulama-1.md), with real processes and SIGKILL:
//
// M5 — limits are part of the run's BIRTH WRITE itself (answer 5: atomic with the owner record), not added by a later
//   write. The process dies right after the birth write and before anything else (no frozen-limits copy yet, no
//   input, nothing in flight). The same run id then arrives at another process with NO limits (a client sends it
//   again). The run exists: its record must already say what it was born with, and the call that carries nothing
//   changes nothing — no more side effects than the run alone. If the birth write lacked the limits, nothing would
//   be left to say them.
//
// M12 — a process's own defaults (`createGnl({ limits })`) apply only to the runs it BEGINS (decision C / answer 2:
//   the recorded values win, in every direction). The run is born with `maxToolCalls: 3` in a process without
//   defaults, the process dies between two steps, and a process whose default is `maxToolCalls: 1` takes it over:
//   the run makes the same side effects it makes alone, and its record still says 3. If that process's default were
//   laid into the call's own part, the takeover would rewrite the run's limit.
//
// On e174197b these are green: they pin the birth write and the takeover's share. They exist because nothing failed
// when either was broken (M5, M12 — "caught: no", two runs each).
// Real things: OS processes (fixtures/k2-limits-node.ts), SIGKILL of the exact pid at a named journal write, a real
// SQLite file and a real Postgres database (GNL_PG_URL).
import { describe, it, expect, afterEach } from 'vitest';
import { existsSync } from 'node:fs';
import { PG_BASE, RUN, Rig, post, untilEnded, effectCount, sleep, undisturbed, type Store } from './detached/k2-limits.js';
import { SqliteStorage } from '../src/sqlite-storage.js';
import { PostgresStorage } from '../src/postgres-storage.js';
import { scopeOf } from '../src/store-scope.js';
import { protectionsRecordOf } from '../src/store/admission/rules.js';

/**
 * PL135: the run's limits are the `run_details` limit columns now (no `<runId>:input` record to read over the fixture's
 * door). Read from the store itself, in this process, as the owner record's `limits` field rebuilt from them.
 */
async function recordedLimits(s: Store): Promise<unknown> {
  const st: any = s.kind === 'sqlite' ? new SqliteStorage(s.where) : new PostgresStorage({ connectionString: s.where });
  try {
    const sc = await scopeOf(st.runs, 'k2-15');
    const cols = await sc.store.admission.readRunLimits({ ...sc.at, runId: RUN });
    return cols === undefined ? null : (protectionsRecordOf(cols) as { limits?: unknown }).limits ?? null;
  } finally { await st.close?.(); }
}

const rig = new Rig();
afterEach(() => rig.done());

for (const kind of ['sqlite', 'postgres'] as const) {
  const gate = it.skipIf(kind === 'postgres' && !PG_BASE);

  describe(`a run's limits are in its birth write (${kind})`, () => {
    gate('killed right after the birth write, the same run id sent again to a process with no limits: no more side effects than the run alone, and the record says the birth limits', { timeout: 120_000 }, async () => {
      const LIMITS = { maxToolCalls: 2 };
      const alone = await undisturbed({ perCall: { limits: LIMITS }, kind });
      const s = rig.store(kind);
      // The first write that names the run is its birth (the store's admission); the process dies right after it.
      const a = await rig.node(s, { K2_CRASH_STORE: 'admission.admit:1:after', K2_SWEEP_MS: '200' });
      await post(a, '/run', { runId: RUN, limits: LIMITS }).catch(() => undefined);
      await Promise.race([a.exited, sleep(3_000)]);
      expect(existsSync(`${s.effects}.killed`), 'the first process died right after the birth write').toBe(true);
      const b = await rig.node(s, { K2_SWEEP_MS: '200' });
      // What the birth write left, read before anything else touches the run.
      const bornWith = await recordedLimits(s);
      await post(b, '/run', { runId: RUN }).catch(() => undefined);
      await untilEnded(b, 'the run to end in the second process');
      // One assertion, so a red run shows both: the record the birth left, and what the run then did.
      expect({ bornWith, sideEffects: effectCount(s) }, `the run alone made ${alone.effects} side effects`)
        .toEqual({ bornWith: LIMITS, sideEffects: alone.effects });
    });
  });

  describe(`a process's own default limits do not touch a run it did not begin (${kind})`, () => {
    gate('born with maxToolCalls: 3, taken over between two steps by a process whose createGnl default is maxToolCalls: 1: the side effects of the run alone, and the record still says 3', { timeout: 120_000 }, async () => {
      const LIMITS = { maxToolCalls: 3 };
      const alone = await undisturbed({ perCall: { limits: LIMITS }, kind });
      expect(alone.effects, 'the run alone stops at its limit').toBe(3);
      // After the first call is recorded: nothing is in flight, the second process meets a run between two steps.
      const s = rig.store(kind);
      const a = await rig.node(s, { K2_CRASH_STORE: 'toolCalls.endCall:1:after', K2_SWEEP_MS: '200' });
      await post(a, '/run', { runId: RUN, limits: LIMITS }).catch(() => undefined);
      await Promise.race([a.exited, sleep(3_000)]);
      expect(existsSync(`${s.effects}.killed`), 'the first process died between two steps').toBe(true);
      const b = await rig.node(s, { K2_SWEEP_MS: '200', K2_CONFIG_LIMITS: JSON.stringify({ maxToolCalls: 1 }) });
      await sleep(500);
      await untilEnded(b, 'the second process to carry the run to its end');
      expect(effectCount(s), `side effects (the run alone made ${alone.effects}; the taking-over process's default is maxToolCalls: 1)`).toBe(alone.effects);
      expect(await recordedLimits(s), 'the run\'s recorded limits after the takeover').toEqual(LIMITS);
    });

    gate('control: the same process default DOES hold a run that process begins itself', { timeout: 60_000 }, async () => {
      const o = await undisturbed({ perCall: {}, envA: { K2_CONFIG_LIMITS: JSON.stringify({ maxToolCalls: 1 }) }, kind });
      expect(o.effects, 'side effects of a run begun under the default maxToolCalls: 1').toBe(1);
    });
  });
}
