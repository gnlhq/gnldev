// THE UPGRADE OF A RUN'S MODEL CHOICE (I:23, in the step `legacy-runs`). On every store (each test's name carries the
// engine's, the MongoDB leg runs `-t mongodb`): a 0.18 store written through today's storage class of that engine and
// its journal, in the form 0.18 wrote the key (`withModelFallback`'s claim of `{ spec }` under `<runId>:cfg:model`; the
// root's runs and an organization's under `withOrg`), upgraded, then read through the RUNTIME's own path: a new
// `withModelFallback` wrapper of the upgraded run tries only the carried candidate, never the first one again. A second
// upgrade run writes nothing; a value the runtime could not read, and a choice of a run with no `:input` record, are
// listed and not carried; the carried choice is first wins against a later record.
import { describe, expect } from 'vitest';
import { stampFormat } from '../../../src/format.js';
import { withModelFallback } from '../../../src/model-router.js';
import { legacy018 } from '../../legacy-018.js';
import { openStore, type OpenStoreOptions } from '../../../src/store/open.js';
import { journalBridge, orgView } from '../../../src/store/views.js';
import { upgradeFrom018 } from '../../../src/store/upgrade/upgrade.js';
import { createMockModel, finalTextResult } from '../../mock.js';
import { LEGS, legIt, TEST_KEY, type Leg } from '../harness.js';

const detail = (report: Awaited<ReturnType<typeof upgradeFrom018>>, step: string) => report.steps.find((x) => x.step === step)!.detail as Record<string, any>;

type Put = { put(k: string, v: unknown): Promise<void> };

/** The 0.18 world: runs with a recorded choice (root and acme), one without, unreadable ones, one with no `:input`. */
async function write018(leg: Leg): Promise<OpenStoreOptions> {
  const o = { ...(await leg.fresh()).options, hmacKey: TEST_KEY, warn: () => undefined } as OpenStoreOptions;
  // Written by the PUBLISHED 0.18 storage class of the engine (today's classes make only the new store).
  const old = await legacy018();
  let s: any;
  switch (o.kind) {
    case 'sqlite': s = new old.SqliteStorage(o.path); break;
    case 'postgres': s = new ((await old.load('durable', 'postgres-storage.js')).PostgresStorage)({ connectionString: o.connectionString }); break;
    case 'mysql':
    case 'mariadb': s = new ((await old.load('durable', 'mysql-storage.js')).MysqlStorage)({ connectionString: o.connectionString }); break;
    case 'mongodb': s = new ((await old.load('durable', 'mongo-storage.js')).MongoStorage)({ connectionString: o.connectionString, ...(o.database ? { database: o.database } : {}) }); break;
  }
  try {
    await s.init?.();
    const j = old.toJournal(s.runs) as unknown as Put;
    const acme = old.withOrg(j as never, 'acme') as unknown as Put;
    // A run in progress whose primary failed and whose backup answered: 0.18 claimed the backup.
    await j.put('m-1:input', stampFormat({ prompt: 'p' }));
    await j.put('m-1:cfg:model', { spec: '#1' });
    await acme.put('m-a:input', stampFormat({ prompt: 'p' }));
    await acme.put('m-a:cfg:model', { spec: '#2' });
    // No choice recorded: the run tries its candidates in order.
    await j.put('m-none:input', stampFormat({ prompt: 'p' }));
    // Values the runtime could not read: no record, no `spec` text.
    await j.put('m-bad:input', stampFormat({ prompt: 'p' }));
    await j.put('m-bad:cfg:model', 'garbage');
    await acme.put('m-num:input', stampFormat({ prompt: 'p' }));
    await acme.put('m-num:cfg:model', { spec: 5 });
    // A choice of a run with no `:input` record: no `run_details` row to hold it.
    await j.put('m-bare:model:0', { content: [{ type: 'text', text: 'x' }] });
    await j.put('m-bare:cfg:model', { spec: '#1' });
  } finally {
    await s.close?.();
  }
  return o;
}

const CALL = { prompt: [{ role: 'user', content: [{ type: 'text', text: 'x' }] }] };

/** A new wrapper of `runId` over three answering candidates: which of them were asked, and what came back. */
async function wrap(journal: object, runId: string): Promise<{ asked: string[]; text: string }> {
  const asked: string[] = [];
  const m = (spec: string) => createMockModel(async () => { asked.push(spec); return finalTextResult(`from ${spec}`); });
  const model = withModelFallback(['#0', '#1', '#2'].map((spec) => ({ spec, model: m(spec) })), journal as never, runId);
  const out = await model.doGenerate(CALL);
  const text = (out.content as Array<{ type: string; text?: string }>).find((c) => c.type === 'text')?.text ?? '';
  return { asked, text };
}

describe('the upgrade from 0.18: a run\'s model choice is carried, and the upgraded run keeps its model', () => {
  for (const leg of LEGS.filter((l) => !l.memory)) {
    legIt(leg, 'the upgraded run\'s withModelFallback tries only the carried candidate; per organization; unreadable values listed; a second run is a no-op; first wins', async () => {
      const o = await write018(leg);
      const first = await upgradeFrom018({ store: o });
      const runs = detail(first, 'legacy-runs');
      expect(runs.modelChoiceUnreadable).toEqual(['m-bad', 'm-bare', 'org:acme:m-num']);
      expect(runs.deferred.cfg ?? 0).toBe(0);

      const second = await upgradeFrom018({ store: o });
      expect(second.steps.find((x) => x.step === 'legacy-runs')!.state).toBe('done');

      const s = await openStore(o);
      try {
        const root = journalBridge(s);
        const acme = orgView(root, 'acme');
        // The runtime's path: a new wrapper (a resume after the upgrade) asks only the candidate 0.18 recorded.
        expect(await wrap(root, 'm-1')).toEqual({ asked: ['#1'], text: 'from #1' });
        expect(await wrap(acme, 'm-a')).toEqual({ asked: ['#2'], text: 'from #2' });
        // The choice is the organization's own: the root has no run m-a.
        expect(await wrap(root, 'm-a')).toEqual({ asked: ['#0'], text: 'from #0' });
        // No choice, or one not carried: the candidates in order (the first answers).
        expect(await wrap(root, 'm-none')).toEqual({ asked: ['#0'], text: 'from #0' });
        expect(await wrap(root, 'm-bad')).toEqual({ asked: ['#0'], text: 'from #0' });
        // Stored as `recordModelChoice` stores it: the store's read answers it, and a later record keeps it (first wins).
        const at = { orgId: '' };
        expect(await s.admission.readModelChoice({ ...at, runId: 'm-1', candidates: ['#0', '#1'] })).toBe('#1');
        expect(await s.admission.recordModelChoice({ ...at, runId: 'm-1', spec: '#0', candidates: ['#0', '#1'] })).toBe('kept');
        expect(await s.admission.readModelChoice({ ...at, runId: 'm-1', candidates: ['#0', '#1'] })).toBe('#1');
        // A run carried with no choice recorded the one its wrapper made above.
        expect(await s.admission.readModelChoice({ ...at, runId: 'm-none', candidates: ['#0', '#1'] })).toBe('#0');
      } finally {
        await s.close();
      }
    }, false, 180_000);
  }
});
