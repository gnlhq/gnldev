// A batch item's run record (CHANGELOG 0.19, Fixed: "A run that never started says so, and takes its job's ending"):
// "A batch item's run is admitted when the item starts and ends with the item: an item done, replayed, skipped or
// denied reads `completed`, a failed one `failed` with its error text (a later run of the batch that succeeds reads
// `completed`), one canceled while it runs `canceled` [...] A batch run refused on another caller's item ends no
// record." An item waiting for its turn reads `pending`, never `completed`.
// In memory, SQLite, and every real server configured (GNL_PG_URL, GNL_MYSQL_URL, GNL_MARIADB_URL, GNL_MONGO_URL).
import { describe, it, expect, afterAll } from 'vitest';
import { InMemoryStorage, type Storage } from '../src/index.js';
import { SqliteStorage } from '../src/sqlite-storage.js';
import { PostgresStorage } from '../src/postgres-storage.js';
import { createBatch } from '../src/batch.js';
import { user } from '../src/run-identity.js';
import { scopeOf } from '../src/store-scope.js';
import { engineOf } from '../src/store/port.js';
import { cancelAgentRun } from '../src/cancel.js';
import { RunOwnerMismatchError } from '../src/errors.js';
import { mysqlStores, mongoStores, freshPostgresDatabase } from './real-backends.js';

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

type Exec = (item: { ref: string }) => Promise<unknown>;
const batchOf = (storage: Storage, who: string, execute: Exec) => createBatch(storage.runs, {
  tool: { description: 'pay', sideEffect: true, recover: async () => ({ done: false as const }), execute } as never,
  toolName: 'pay', itemKey: (i: { ref: string }) => i.ref, caller: user(who), onDuplicate: 'skip',
} as never);
const ok: Exec = async () => ({ paid: true });

/** The item's run record as the store holds it (status, outcome, the error text, admitted or not). */
async function record(storage: Storage, runId: string): Promise<{ status: string; outcome: string | null; error: string | null; admitted: boolean } | undefined> {
  const s = await scopeOf(storage.runs, 'batch-item-record');
  const e = engineOf(s.store) as any;
  let r: any;
  if (e.family === 'sql') {
    const d = e.dialect;
    r = (await e.query(`SELECT status, outcome, outcome_error, admitted_at FROM ${d.table('runs')} WHERE run_id = $1`, [runId])).rows[0];
  } else {
    r = await e.coll('runs').findOne({ run_id: runId });
  }
  if (!r) return undefined;
  let err: unknown = r.outcome_error ?? null;
  if (err !== null && typeof err !== 'object') err = JSON.parse(Buffer.isBuffer(err) ? err.toString('utf8') : String(err));
  const text = err === null ? null : JSON.stringify(err);
  // Text columns are VARBINARY on the MySQL family: a raw row returns them as Buffer.
  const outcome = r.outcome === null || r.outcome === undefined ? null : Buffer.isBuffer(r.outcome) ? r.outcome.toString('utf8') : String(r.outcome);
  return { status: String(r.status), outcome, error: text, admitted: r.admitted_at !== null && r.admitted_at !== undefined };
}

describe.each(STORES)('a batch item\'s run record — %s', (_name, make) => {
  const list = [{ ref: 'F-1' }, { ref: 'F-2' }];

  // (An item's record is opened when the item is born, right before it starts; the window between its birth and its
  // admission, where it reads `pending`, is the store's: test/store/queue/a-never-started-record-takes-its-jobs-ending.)
  it('an item done reads `completed`, admitted; a replay reads `completed` again', async () => {
    const storage = await make();
    const a = batchOf(storage, 'alice', ok);
    await a.run('A', list, { planToken: (await a.preflight('A', list)).token });
    for (const id of ['batch:A:F-1', 'batch:A:F-2']) expect(await record(storage, id), id).toMatchObject({ status: 'completed', admitted: true });
    // A replay of the same batch reads `completed` again.
    await a.run('A', list, { planToken: (await a.preflight('A', list)).token });
    for (const id of ['batch:A:F-1', 'batch:A:F-2']) expect(await record(storage, id), id).toMatchObject({ status: 'completed' });
  });

  it('an item that fails reads `failed` with its error; a later run of the batch that succeeds reads `completed`', async () => {
    const storage = await make();
    let failing = true;
    const a = batchOf(storage, 'alice', async (i) => { if (failing && i.ref === 'F-1') throw new Error('card declined'); return { paid: true }; });
    const token = (await a.preflight('C', list)).token;
    await a.run('C', list, { planToken: token });
    const f = (await record(storage, 'batch:C:F-1'))!;
    expect(f).toMatchObject({ status: 'failed', outcome: 'failed', admitted: true });
    expect(f.error).toContain('card declined');
    expect(await record(storage, 'batch:C:F-2')).toMatchObject({ status: 'completed' });
    failing = false;
    await a.run('C', list, { planToken: token });
    expect(await record(storage, 'batch:C:F-1')).toMatchObject({ status: 'completed', outcome: 'completed' });
  });

  it('an item canceled while it runs reads `canceled`; the other item is unaffected', async () => {
    const storage = await make();
    const a = batchOf(storage, 'alice', async (i) => {
      if (i.ref === 'F-2') await cancelAgentRun(storage.runs, 'batch:D:F-2', { reason: 'stop' });
      return { paid: true };
    });
    await a.run('D', list, { planToken: (await a.preflight('D', list)).token });
    expect(await record(storage, 'batch:D:F-2')).toMatchObject({ status: 'canceled', outcome: 'canceled' });
    expect(await record(storage, 'batch:D:F-1')).toMatchObject({ status: 'completed' });
  });

  it('a batch run refused on another caller\'s item changes no record (alice\'s batch, bob\'s run)', async () => {
    const storage = await make();
    let bobRan = 0;
    const b = batchOf(storage, 'bob', async () => { bobRan++; return { paid: true }; });
    // Alice's first item failed: a record bob's run could wrongly finish or overwrite.
    let failing = true;
    const a2 = batchOf(storage, 'alice', async (i) => { if (failing && i.ref === 'F-1') throw new Error('declined'); return { paid: true }; });
    await a2.run('B', list, { planToken: (await a2.preflight('B', list)).token });
    failing = false;
    const before = await Promise.all(list.map((i) => record(storage, `batch:B:${i.ref}`)));
    expect(before[0]).toMatchObject({ status: 'failed' });
    expect(before[1]).toMatchObject({ status: 'completed' });
    const err = await b.preflight('B', list).then((p) => b.run('B', list, { planToken: p.token })).then(() => undefined, (e: unknown) => e);
    expect(err).toBeInstanceOf(RunOwnerMismatchError);
    expect(bobRan).toBe(0);
    expect(await Promise.all(list.map((i) => record(storage, `batch:B:${i.ref}`)))).toEqual(before);
  });
});
