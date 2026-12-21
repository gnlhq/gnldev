// THE TURN WITHOUT ITS PROVENANCE (step `legacy-runs`; PL135 review finding 7). 0.18 froze a memory run's turn locator
// in `:input.turn` and its provenance in `:memctx`, a second write a crash could miss. On the store `turn` is an
// expression over `run_details.memory_layout` (store/admission/rules.ts `turnOfLayout`), so the upgrade carries such a
// run's `:input.turn` into a `memory_layout` holding the turn alone (and the run's thread), no layout. On every store
// (each test's name carries the engine's; the MongoDB leg runs `-t mongodb`): a 0.18 store written through today's
// storage class of that engine and its journal, upgraded, then read through the runtime's own reads: the run's record
// keeps its turn, its layout reads absent ("no layout", never derived), a run with `:memctx` keeps its own, a turn
// that is not one is listed and not carried, and an organization's run is carried in its scope.
import { describe, expect } from 'vitest';
import { stampFormat } from '../../../src/format.js';
import { legacy018 } from '../../legacy-018.js';
import { openStore, type OpenStoreOptions } from '../../../src/store/open.js';
import { journalBridge, orgView } from '../../../src/store/views.js';
import { upgradeFrom018 } from '../../../src/store/upgrade/upgrade.js';
import { runOwnerOf } from '../../../src/run-identity.js';
import { readRunMemoryLayout } from '../../../src/memory-layout.js';
import { LEGS, legIt, TEST_KEY, type Leg } from '../harness.js';

const detail = (report: Awaited<ReturnType<typeof upgradeFrom018>>, step: string) => report.steps.find((x) => x.step === step)!.detail as Record<string, any>;
type Put = { put(k: string, v: unknown): Promise<void> };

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

const MSGS = [{ role: 'user', content: 'earlier' }, { role: 'assistant', content: 'ok' }, { role: 'user', content: 'now' }];

async function write018(leg: Leg): Promise<OpenStoreOptions> {
  const o = { ...(await leg.fresh()).options, hmacKey: TEST_KEY, warn: () => undefined } as OpenStoreOptions;
  const old = await legacy018();
  const s = await storageOn(old, o);
  try {
    const j = old.toJournal(s.runs) as unknown as Put;
    const acme = old.withOrg(j as never, 'acme') as unknown as Put;
    // Died in 0.18's window: the turn with the input, no `:memctx`.
    await j.put('w-1:input', stampFormat({ messages: MSGS, resourceId: 'ann', threadId: 'tw', turn: { count: 1, token: 'k1' } }));
    // The same, with input-processor rows appended behind the turn.
    await j.put('w-2:input', stampFormat({ messages: [...MSGS, { role: 'system', content: 'be brief' }], resourceId: 'ann', threadId: 'tw', turn: { count: 2, appended: 1, token: 'k2' } }));
    // Both records: the `:memctx` is carried, as before.
    await j.put('w-3:input', stampFormat({ messages: MSGS, resourceId: 'ann', threadId: 'tw', turn: { count: 1, token: 'k3' } }));
    await j.put('w-3:memctx', { v: 1, threadId: 'tw', recalled: [], recentCount: 2, echoTrimmed: 0, incomingCount: 1 });
    // A turn whose numbers are not a turn: listed, not carried.
    await j.put('w-4:input', stampFormat({ messages: MSGS, resourceId: 'ann', threadId: 'tw', turn: { count: 'one' } }));
    // No memory: no turn, nothing carried.
    await j.put('w-5:input', stampFormat({ prompt: 'p', resourceId: 'ann' }));
    // An organization's run in the same window.
    await acme.put('w-6:input', stampFormat({ messages: MSGS, resourceId: 'bo', threadId: 'ta', turn: { count: 1 } }));
  } finally {
    await s.close?.();
  }
  return o;
}

describe('the upgrade from 0.18: a run\'s turn with no :memctx is carried', () => {
  for (const leg of LEGS.filter((l) => !l.memory)) {
    legIt(leg, 'the run keeps its turn count, its layout reads absent, :memctx wins where it exists, a broken turn is listed, per organization', async () => {
      const o = await write018(leg);
      const first = await upgradeFrom018({ store: o });
      const runs = detail(first, 'legacy-runs');
      expect([...runs.turnOnly].sort()).toEqual(['org:acme:w-6', 'w-1', 'w-2']);
      expect(runs.turnUnreadable).toEqual(['w-4']);

      const s = await openStore(o);
      try {
        const root = journalBridge(s) as never;
        const acme = orgView(root, 'acme') as never;
        const turn = async (j: never, id: string) => ((await runOwnerOf(j, id)) as any).record?.turn;
        expect(await turn(root, 'w-1')).toEqual({ count: 1 });
        expect(await turn(root, 'w-2')).toEqual({ count: 2, appended: 1 });
        expect(await turn(root, 'w-3')).toEqual({ count: 1 });
        expect(await turn(root, 'w-4')).toBeUndefined();
        expect(await turn(root, 'w-5')).toBeUndefined();
        expect(await turn(acme, 'w-6')).toEqual({ count: 1 });
        expect(await turn(root, 'w-6')).toBeUndefined();
        // Carried for the turn only: no layout is claimed for it (a reader says so; nothing is derived).
        expect(await readRunMemoryLayout(root, 'w-1')).toEqual({ status: 'absent', reason: 'no-layout' });
        expect(await readRunMemoryLayout(root, 'w-3')).toEqual({ status: 'absent', reason: 'no-layout' });
        expect(await readRunMemoryLayout(root, 'w-5')).toEqual({ status: 'absent', reason: 'no-record' });
        const f = await s.admission.readFrozenRequest({ orgId: '', runId: 'w-1' });
        expect(f?.memoryLayout).toEqual({ v: 1, threadId: 'tw', incomingCount: 1 });
        expect((await s.admission.readFrozenRequest({ orgId: '', runId: 'w-3' }))?.memoryLayout).toMatchObject({ recentCount: 2, incomingCount: 1 });
      } finally {
        await s.close();
      }
    }, false, 180_000);
  }
});
