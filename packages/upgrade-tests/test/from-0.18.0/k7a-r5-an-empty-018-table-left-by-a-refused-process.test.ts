// A 0.18.0 process that was refused on an upgraded store has, before the refusal, run its own `CREATE TABLE IF NOT EXISTS` list (MongoDB:
// `createCollection`): it leaves the empty table 0.18 has and this version's bundled store does not create, `gnl_cache` (the cache
// package's table is made on use). No row changes (the mixed test shows that). The question here is what THIS version does with that
// empty table afterwards: it must open the store, its dry run must list nothing, and a second upgrade must change nothing. The table is
// made by hand from 0.18's own statement (generate/…: node_modules/@gnldev/durable 0.18.0 `sqlite-storage.js` / `postgres-storage.js` /
// `mysql-storage.js` / `mongo-storage.js`), so this runs on every store the run has.
import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';
import { createRequire as req } from 'node:module';
import { kinds, restore, open, upgrade, closeAll, mysqlConnect, wholeStore, wholeStoreName, type Kind, type Store } from './support-r3.js';

const fromDurable = req(req(import.meta.url).resolve('@gnldev/durable'));

/** 0.18's `gnl_cache`, empty, as 0.18's boot creates it. */
async function leaveEmpty018Cache(s: Store): Promise<void> {
  if (s.kind === 'sqlite') {
    const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
    const db = new DatabaseSync(s.env.URL);
    try { db.exec('CREATE TABLE IF NOT EXISTS gnl_cache (key TEXT PRIMARY KEY, value TEXT NOT NULL, expires_at INTEGER)'); } finally { db.close(); }
  } else if (s.kind === 'pg') {
    const c = new (fromDurable('pg').Client)({ connectionString: s.env.URL }); await c.connect();
    try { await c.query('CREATE TABLE IF NOT EXISTS gnl_cache (key TEXT PRIMARY KEY, value TEXT NOT NULL, expires_at BIGINT)'); } finally { await c.end(); }
  } else if (s.kind === 'mysql') {
    const c = await mysqlConnect(s.env.URL);
    try { await c.query('CREATE TABLE IF NOT EXISTS gnl_cache (`key` VARBINARY(3072) NOT NULL PRIMARY KEY, value LONGBLOB NOT NULL, expires_at BIGINT)'); } finally { await c.end(); }
  } else {
    const c = new (fromDurable('mongodb').MongoClient)(s.env.URL);
    try { await c.db(s.env.DB!).createCollection('gnl_cache').catch((e: any) => { if (e?.code !== 48) throw e; }); } finally { await c.close(); }
  }
}

describe.each(kinds(true))('K-7a R5: the empty gnl_cache a refused 0.18.0 process left does not make this version take the store for a 0.18 store — %s', (kind: Kind) => {
  it('it opens, the dry run lists nothing pending, and a second upgrade changes nothing', async () => {
    const store = await restore(kind, 'r3-world');
    const first = await upgrade(await open(store));
    await closeAll();
    expect(first.steps.filter((x: any) => x.pending && !x.ran).map((x: any) => x.name), 'the upgrade finished').toEqual([]);
    await leaveEmpty018Cache(store);
    const before = await wholeStore(store);
    expect(before, 'the empty table is in the store').toContain(`"${wholeStoreName(kind, 'gnl_cache')}":[]`);

    const s = await open(store);
    const dry = await s.upgrade({ dryRun: true });
    expect(dry.steps.filter((x: any) => x.pending).map((x: any) => x.name), 'the dry run lists nothing to do').toEqual([]);
    const again = await s.upgrade();
    expect(again.steps.filter((x: any) => x.ran).map((x: any) => x.name), 'a second upgrade ran nothing').toEqual([]);
    await closeAll();
    expect(await wholeStore(store), 'a second upgrade changed the store').toBe(before);
  }, 300_000);
});
