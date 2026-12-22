// A MySQL store's first append to a thread is serialized with every later one — and with another process's.
//
// 0.18 named a GET_LOCK from the database the boot reads (`SELECT DATABASE()`); built before the boot finished, the first append of a
// fresh process locked `db = ''`, every other append the real name — two locks for one thread, so that append and another process's were
// not serialized. The store has no named thread lock any more (the thread's row is locked inside the append's transaction, and only the
// process lock is a GET_LOCK), so that bug cannot exist in its old form; the promise it protected stays: appends to one thread from two
// stores that have just started (nothing booted yet), all at once, are all written, each at its own position.
import { describe, it, expect, afterAll } from 'vitest';
import { MysqlStorage } from '../src/mysql-storage.js';
import { MYSQL_SERVERS, freshDatabase } from './real-backends.js';

const msg = (threadId: string, text: string) => ({ threadId, role: 'user' as const, text, ts: 1, message: { role: 'user', content: text } });

describe.each(MYSQL_SERVERS.length ? MYSQL_SERVERS : [{ name: 'none', url: '' }])('$name: the thread lock before the boot', ({ url }) => {
  const opened: MysqlStorage[] = [];
  afterAll(async () => { for (const s of opened) await s.close().catch(() => {}); });

  it.skipIf(!url)('the first appends of two fresh stores (nothing booted yet) and the next ones are all written, each at its own position', async () => {
    const db = await freshDatabase(url);
    const a = new MysqlStorage({ connectionString: db });
    const b = new MysqlStorage({ connectionString: db });
    opened.push(a, b);
    await a.init?.();
    await a.memory.upsertThread({ id: 'T1', resourceId: 'u', createdAt: 1, updatedAt: 1 });
    // Both stores append at once from their first call, then again.
    const writes = [a, b].flatMap((s, i) => [0, 1, 2, 3].map((n) => s.memory.appendMessages('T1', [msg('T1', `${i}-${n}`)])));
    await Promise.all(writes);
    const items = (await a.memory.getMessages('T1', { limit: 100 })).items;
    expect(items.map((m) => m.text).sort()).toEqual(['0-0', '0-1', '0-2', '0-3', '1-0', '1-1', '1-2', '1-3']);
  });
});
