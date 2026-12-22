// THE UPGRADE OF A RUN'S MARKS (I:9, I:10, I:35, in the step `legacy-runs`). On every store (each test's name carries
// the engine's, the MongoDB leg runs `-t mongodb`): a 0.18 store written through the published 0.18 storage class of that engine
// and its journal, in the forms 0.18 wrote the keys (`<runId>:proc:__gnl_taint`, `__gnl_taint_direct`, the loop fields
// of `<runId>:proc:__gnl_limits_state`, `<runId>:incident:<call>:<source>:<action>`; the root's runs and an
// organization's under `withOrg`), upgraded, then read through the RUNTIME's own path: an upgraded tainted run stays
// tainted, its loop chain is the row the tool gate reads (reflected at 2: the next identical repeat is blocked), its
// incidents read as before. Values the store
// cannot hold are listed and not carried; a second upgrade run writes nothing.
import { describe, expect } from 'vitest';
import { stampFormat } from '../../../src/format.js';
import { legacy018 } from '../../legacy-018.js';
import { openStore, type OpenStoreOptions } from '../../../src/store/open.js';
import { journalBridge, orgView } from '../../../src/store/views.js';
import { upgradeFrom018 } from '../../../src/store/upgrade/upgrade.js';
import { argsHash } from '../../../src/hash.js';
import { readDirectRunTaint, readRunTaint } from '../../../src/taint.js';
import { readIncidents } from '../../../src/incidents.js';
import { LEGS, legIt, TEST_KEY, type Leg } from '../harness.js';

const detail = (report: Awaited<ReturnType<typeof upgradeFrom018>>, step: string) => report.steps.find((x) => x.step === step)!.detail as Record<string, any>;

type Put = { put(k: string, v: unknown): Promise<void> };
const H = argsHash({ q: 'same' });
const AT = 1_700_000_000_000;

/** The PUBLISHED 0.18 storage class of the engine over the database `o` names (opened); today's classes make only the new store. */
async function storageOn(old: Awaited<ReturnType<typeof legacy018>>, o: OpenStoreOptions): Promise<any> {
  let s: any;
  switch (o.kind) {
    case 'sqlite': s = new old.SqliteStorage(o.path); break;
    case 'postgres': s = new ((await old.load('durable', 'postgres-storage.js')).PostgresStorage)({ connectionString: o.connectionString }); break;
    case 'mysql':
    case 'mariadb': s = new ((await old.load('durable', 'mysql-storage.js')).MysqlStorage)({ connectionString: o.connectionString }); break;
    case 'mongodb': s = new ((await old.load('durable', 'mongo-storage.js')).MongoStorage)({ connectionString: o.connectionString, ...(o.database ? { database: o.database } : {}) }); break;
  }
  await s.init?.();
  return s;
}

async function write018(leg: Leg): Promise<OpenStoreOptions> {
  const o = { ...(await leg.fresh()).options, hmacKey: TEST_KEY, warn: () => undefined } as OpenStoreOptions;
  const old = await legacy018();
  const s = await storageOn(old, o);
  try {
    const j = old.toJournal(s.runs) as unknown as Put;
    const acme = old.withOrg(j as never, 'acme') as unknown as Put;
    // A tainted run in progress, its loop chain reflected at 2 repeats, two incidents.
    await j.put('t-1:input', stampFormat({ prompt: 'p' }));
    await j.put('t-1:proc:__gnl_taint', { at: AT, toolCallId: 'c1', toolName: 'fetch', source: 'tool', reason: 'untrusted page' });
    await j.put('t-1:proc:__gnl_taint_direct', { at: AT, toolCallId: 'c1', toolName: 'fetch', source: 'tool' });
    await j.put('t-1:proc:__gnl_limits_state', { lastToolName: 'search', lastArgsHash: H, consecutiveRepeats: 2, reflected: true, subRunIds: ['c1', 'c2'] });
    await j.put('t-1:incident:c2:loop-detection:reflect', { v: { at: 5, source: 'loop-detection', action: 'reflect', toolName: 'search', toolCallId: 'c2', message: 'nudge' } });
    await j.put('t-1:incident:c1:taint-guard:warn', { v: { at: 3, source: 'taint-guard', action: 'warn', toolName: 'send', toolCallId: 'c1', message: 'warned' } });
    // An organization's tainted run (inherited, no direct slot).
    await acme.put('t-a:input', stampFormat({ prompt: 'p' }));
    await acme.put('t-a:proc:__gnl_taint', { at: AT, toolCallId: 'k1', toolName: 'scrape', source: 'inherited', reason: 'from a thread' });
    // Values the store cannot hold: a source outside the three, a digest that is not one.
    await j.put('t-bad:input', stampFormat({ prompt: 'p' }));
    await j.put('t-bad:proc:__gnl_taint', { at: AT, toolCallId: 'c', toolName: 'x', source: 'weird' });
    await j.put('t-bad:proc:__gnl_limits_state', { lastToolName: 's', lastArgsHash: 'not-a-digest', consecutiveRepeats: 1, subRunIds: [] });
    // A clean run.
    await j.put('t-none:input', stampFormat({ prompt: 'p' }));
  } finally {
    await s.close?.();
  }
  return o;
}


describe('the upgrade from 0.18: a run\'s taint, loop chain and incidents are carried', () => {
  for (const leg of LEGS.filter((l) => !l.memory)) {
    legIt(leg, 'an upgraded tainted run stays tainted, its loop chain is as 0.18 left it, its incidents read oldest first; per organization; unreadable listed; a second run is a no-op', async () => {
      const o = await write018(leg);
      const first = await upgradeFrom018({ store: o });
      const runs = detail(first, 'legacy-runs');
      expect(runs.marksUnreadable).toEqual(['t-bad']);
      expect(runs.deferred.incident ?? 0).toBe(0);
      expect(runs.deferred.proc ?? 0).toBe(0);
      const second = await upgradeFrom018({ store: o });
      expect(second.steps.find((x) => x.step === 'legacy-runs')!.state).toBe('done');

      const s = await openStore(o);
      try {
        const root = journalBridge(s);
        const acme = orgView(root, 'acme');
        expect(await readRunTaint(root as never, 't-1')).toEqual({ at: AT, toolCallId: 'c1', toolName: 'fetch', source: 'tool', reason: 'untrusted page' });
        expect(await readDirectRunTaint(root as never, 't-1')).toEqual({ at: AT, toolCallId: 'c1', toolName: 'fetch', source: 'tool' });
        expect(await readRunTaint(acme as never, 't-a')).toMatchObject({ toolCallId: 'k1', source: 'inherited', reason: 'from a thread' });
        expect(await readDirectRunTaint(acme as never, 't-a')).toBeUndefined();
        expect(await readRunTaint(root as never, 't-a')).toBeUndefined();
        expect(await readRunTaint(root as never, 't-none')).toBeUndefined();
        expect(await readRunTaint(root as never, 't-bad')).toBeUndefined();
        // The chain as 0.18 left it: reflected at 2 → the identical repeat is the hard block; another call passes.
        expect(await s.toolCalls.readLoopChain({ orgId: '', runId: 't-1' })).toEqual({ lastTool: 'search', lastArgsHash: H, repeats: 2, reflected: true });
        expect(await s.toolCalls.readLoopChain({ orgId: '', runId: 't-bad' })).toEqual({ lastTool: null, lastArgsHash: null, repeats: 0, reflected: false });
        // The tool gate reads exactly this chain (`readLoopChain`; the gate over it: b4s1-taint-loop-incident-are-the-stores),
        // so the identical repeat after the carried nudge is the hard block, as in 0.18.
        expect((await readIncidents(root as never, 't-1')).map((i) => [i.toolCallId, i.source, i.action, i.message])).toEqual([
          ['c1', 'taint-guard', 'warn', 'warned'], ['c2', 'loop-detection', 'reflect', 'nudge'],
        ]);
        expect(await readIncidents(root as never, 't-none')).toEqual([]);
      } finally {
        await s.close();
      }
    }, false, 180_000);
  }
});
