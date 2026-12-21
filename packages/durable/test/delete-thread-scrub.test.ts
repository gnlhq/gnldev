// A deleted thread keeps no one's words. `deleteThread` is a soft delete of the thread record (its
// messages go), and the record kept its `title` — `AgentMemory` titles an implicit thread with the
// person's first message — and `metadata`. Measured on the 0.9.0 memory fixture: after both erasures of
// u1, `gnl_threads[org:acme:t-run].title` still held u1's first message.
import { describe, it, expect } from 'vitest';
import { InMemoryStorage, type Storage } from '../src/index.js';
import { SqliteStorage } from '../src/sqlite-storage.js';
import { PostgresStorage } from '../src/postgres-storage.js';
import { scopeOf } from '../src/store-scope.js';
import { engineOf } from '../src/store/port.js';
import { freshPostgresDatabase } from './real-backends.js';

// The thread's row as the store holds it (`gnl_threads`), whatever the engine: the facts a soft delete leaves.
type Raw = (id: string) => Promise<Record<string, unknown> | undefined>;
const rawOf = (s: Storage): Raw => async (id) => {
  const sc = await scopeOf(s, 'test');
  const e = engineOf(sc.store);
  if (e.family !== 'sql') throw new Error('a SQL engine is expected here');
  const r = await e.query(`SELECT * FROM ${e.dialect.table('threads')} WHERE org_id = $1 AND thread_id = $2`, [sc.at.orgId ?? '', id]);
  return r.rows[0] as Record<string, unknown> | undefined;
};
const show = (v: unknown) => JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? x.toString() : x));
const PG_URL = process.env.GNL_PG_URL;
const engines: Array<[string, () => Promise<{ s: Storage; raw: Raw }>]> = [
  ['InMemoryStorage', async () => { const s = new InMemoryStorage(); return { s, raw: rawOf(s) }; }],
  ['SqliteStorage', async () => { const s = new SqliteStorage(':memory:') as unknown as Storage; return { s, raw: rawOf(s) }; }],
  ...(PG_URL ? [['PostgresStorage (real)', async () => { const s = new PostgresStorage({ connectionString: await freshPostgresDatabase(PG_URL) }) as unknown as Storage; return { s, raw: rawOf(s) }; }] as [string, () => Promise<{ s: Storage; raw: Raw }>]] : []),
];

describe.each(engines)('deleteThread leaves no title or metadata behind (%s)', (_n, make) => {
  it('the record a soft delete keeps names nothing the person wrote', async () => {
    const { s, raw } = await make();
    await s.memory!.upsertThread({ id: 't1', resourceId: 'u1', title: 'SECRET first message', metadata: { note: 'SECRET' }, createdAt: 1, updatedAt: 1 });
    expect(show(await raw('t1') ?? {}), 'the thread row existed and held the person\'s words before the delete').toContain('SECRET');
    await s.memory!.deleteThread('t1');
    expect(await s.memory!.getThread('t1')).toBeUndefined();
    expect(show(await raw('t1') ?? {})).not.toContain('SECRET');
  });
});
