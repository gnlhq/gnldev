// A workflow run waiting at a point (a resume, a time, an event) reads `suspended` in the run listing and the counts,
// and stops reading so in the transaction that leaves the wait: resumed it reads `completed`; canceled, its time
// come, or erased while waiting, the `suspended` count goes back to 0 and never below (db16/b18 43fb42ce: "a workflow's
// suspension is counted in suspended_count while its wait is waiting, added and taken off in the transactions that
// write and leave the wait"). In memory, SQLite, and every real server configured.
import { describe, it, expect, afterAll } from 'vitest';
import { workflow, step, sleep, waitForResume, cancelWorkflowRun, getWorkflowRunStatus } from '../src/index.js';
import { InMemoryStorage, eraseSubject, type Storage } from '../../durable/src/index.js';
import { SqliteStorage } from '../../durable/src/sqlite-storage.js';
import { PostgresStorage } from '../../durable/src/postgres-storage.js';
import { toJournal } from '../../durable/src/storage.js';
import { mysqlStores, mongoStores, freshPostgresDatabase } from '../../durable/test/real-backends.js';

const ends: Array<() => Promise<unknown>> = [];
afterAll(async () => { for (const e of ends.reverse()) await e(); });

const STORES: Array<[string, () => Promise<Storage>]> = [
  ['in-memory', async () => new InMemoryStorage()],
  ['sqlite', async () => new SqliteStorage(':memory:')],
];
const PG_URL = process.env.GNL_PG_URL;
if (PG_URL) {
  STORES.push(['postgres (real)', async () => {
    const s = new PostgresStorage({ connectionString: await freshPostgresDatabase(PG_URL) });
    ends.push(() => s.close());
    return s;
  }]);
}
for (const [name, make] of [...mysqlStores(' (real)'), ...mongoStores(' (real)')]) STORES.push([name.toLowerCase(), async () => { const s = await make(); ends.push(() => s.close()); return s; }]);

type Counts = Record<string, number>;
async function counts(storage: Storage): Promise<Counts> {
  const c = (await (storage.runs as unknown as { countRunsByStatus(): Promise<Counts> }).countRunsByStatus()) as Counts;
  for (const [k, n] of Object.entries(c)) expect(n, `count of ${k}`).toBeGreaterThanOrEqual(0);
  return Object.fromEntries(Object.entries(c).filter(([, n]) => n !== 0));
}
async function listed(storage: Storage, runId: string): Promise<string | undefined> {
  const p = await storage.runs.listRuns({ limit: 50 } as never);
  return p.items.find((r) => r.runId === runId)?.status;
}

describe.each(STORES)('a waiting workflow run reads suspended — %s', (_name, make) => {
  const ann = (runId: string, journal: object) => ({ runId, journal, identity: { kind: 'user' as const, id: 'ann', runId } });

  it('running → waiting reads `suspended`; resumed it reads `completed`', async () => {
    const storage = await make();
    const journal = toJournal(storage.runs as never);
    let during: string | undefined;
    const wf = workflow<string>()
      .then(step('prepare', async (s: string) => { during = await listed(storage, 'w1'); return s; }))
      .then(waitForResume<{ ok: boolean }>('approval'));
    expect(await wf.runResumable('x', ann('w1', journal))).toMatchObject({ status: 'suspended', waitId: 'approval' });
    expect(during).toBe('running');
    expect(await listed(storage, 'w1')).toBe('suspended');
    expect(await counts(storage)).toEqual({ suspended: 1 });
    expect(await getWorkflowRunStatus(journal as never, 'w1')).toMatchObject({ status: 'suspended' });
    expect(await wf.runResumable('x', ann('w1', journal), { resume: { approval: { ok: true } } })).toEqual({ status: 'completed', output: { ok: true } });
    expect(await listed(storage, 'w1')).toBe('completed');
    expect(await counts(storage)).toEqual({ completed: 1 });
  });

  it('two waits in a row count one suspension at a time', async () => {
    const storage = await make();
    const journal = toJournal(storage.runs as never);
    const wf = workflow<string>().then(waitForResume('a')).then(waitForResume('b'));
    await wf.runResumable('x', ann('w2', journal));
    expect(await counts(storage)).toEqual({ suspended: 1 });
    expect(await wf.runResumable('x', ann('w2', journal), { resume: { a: 1 } })).toMatchObject({ status: 'suspended', waitId: 'b' });
    expect(await listed(storage, 'w2')).toBe('suspended');
    expect(await counts(storage)).toEqual({ suspended: 1 });
    await wf.runResumable('x', ann('w2', journal), { resume: { b: 2 } });
    expect(await counts(storage)).toEqual({ completed: 1 });
  });

  it('canceled while waiting: `canceled`, the suspended count back to 0; a second cancel moves no count', async () => {
    const storage = await make();
    const journal = toJournal(storage.runs as never);
    const wf = workflow<string>().then(waitForResume('approval'));
    await wf.runResumable('x', ann('w3', journal));
    expect(await counts(storage)).toEqual({ suspended: 1 });
    expect(await cancelWorkflowRun(journal as never, 'w3', { reason: 'stop' })).toBe(true);
    expect(await listed(storage, 'w3')).toBe('canceled');
    expect(await counts(storage)).toEqual({ canceled: 1 });
    await cancelWorkflowRun(journal as never, 'w3', { reason: 'again' });
    expect(await counts(storage)).toEqual({ canceled: 1 });
    // Resuming a canceled run does not take the count below 0 either.
    expect((await wf.runResumable('x', ann('w3', journal), { resume: { approval: 1 } })).status).toBe('canceled');
    expect(await counts(storage)).toEqual({ canceled: 1 });
  });

  it('a time wait whose time has come: the run goes on past it and the suspended count is back to 0', async () => {
    const storage = await make();
    const journal = toJournal(storage.runs as never);
    // Open the store (a fresh server store creates its tables on first use) before taking `at`, so the wait is not
    // already due when the run first reaches it.
    expect(await counts(storage)).toEqual({});
    const at = Date.now() + 300;
    const wf = workflow<string>().then(sleep('nap', at)).then(step('after', async () => 'done'));
    expect(await wf.runResumable('x', ann('w4', journal))).toMatchObject({ status: 'suspended', waitId: 'nap' });
    expect(await counts(storage)).toEqual({ suspended: 1 });
    await new Promise((r) => setTimeout(r, Math.max(0, at - Date.now()) + 20));
    expect(await wf.runResumable('x', ann('w4', journal))).toEqual({ status: 'completed', output: 'done' });
    expect(await counts(storage)).toEqual({ completed: 1 });
  });

  it('erased while waiting: the run is gone and no count is left, none negative', async () => {
    const storage = await make();
    const journal = toJournal(storage.runs as never);
    const wf = workflow<string>().then(waitForResume('approval'));
    await wf.runResumable('x', ann('w5', journal));
    expect(await listed(storage, 'w5')).toBe('suspended');
    expect(await counts(storage)).toEqual({ suspended: 1 });
    await eraseSubject(storage, 'ann');
    expect(await listed(storage, 'w5')).toBeUndefined();
    expect(await counts(storage)).toEqual({});
  });
});
