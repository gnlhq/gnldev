// The storage conformance kit (`@gnldev/durable/testing` storageConformance) on every store this
// repository ships: the run journal's scenarios through `toJournal`, then each port the store offers.
// With GNL_PG_URL also a real Postgres, a fresh schema per opened store, dropped at the end; with
// GNL_MYSQL_URL / GNL_MARIADB_URL a MySQL / MariaDB server, a fresh database per store (real-backends.ts);
// with GNL_MONGO_URL a MongoDB replica set, the same way.
import { describe, it, afterAll } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { InMemoryStorage } from '@gnldev/durable';
import { storageConformance } from '@gnldev/durable/testing';
// Every store from the built package, the module graph the kit (`@gnldev/durable/testing`) runs in: a store is
// known by the store layer of the graph that made it (store/link.ts), so a source-built store handed to the
// built kit has no port there.
import { SqliteStorage } from '@gnldev/durable/sqlite';
import { LibsqlStorage } from '@gnldev/durable/libsql';
import { PostgresStorage } from '@gnldev/durable/postgres';
import { MysqlStorage } from '@gnldev/durable/mysql';
import { MongoStorage } from '@gnldev/durable/mongo';
import { MYSQL_SERVERS, MONGO_URL, freshDatabase, freshMongoDatabase, mysqlStores } from './real-backends.js';

const PG_URL = process.env.GNL_PG_URL;
const ends: Array<() => Promise<void> | void> = [];
afterAll(async () => { for (const e of ends.reverse()) await e(); });

// One process reaches an in-memory store: it has no liveness of its own (the registry binds one in process).
storageConformance('InMemory', () => new InMemoryStorage(), { describe, it, ports: ['work', 'vectors', 'memory', 'upgrade'], timeout: 120_000 });

const sqliteFile = new WeakMap<object, string>();
storageConformance('Sqlite (a file)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gnl-storage-conf-'));
  ends.push(() => rmSync(dir, { recursive: true, force: true }));
  const s = new SqliteStorage(join(dir, 's.db'));
  sqliteFile.set(s, join(dir, 's.db'));
  return s;
}, { describe, it, timeout: 120_000, reopen: (s) => new SqliteStorage(sqliteFile.get(s)!) });

// The same store on the libSQL driver (a local file — the only libSQL database it opens).
const libsqlFile = new WeakMap<object, string>();
storageConformance('libSQL (a file)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gnl-storage-conf-libsql-'));
  ends.push(() => rmSync(dir, { recursive: true, force: true }));
  const s = new LibsqlStorage(join(dir, 's.db'));
  libsqlFile.set(s, join(dir, 's.db'));
  return s;
}, { describe, it, timeout: 120_000, reopen: (s) => new LibsqlStorage(libsqlFile.get(s)!) });

// (No pg-mem cell: pg-mem is refused by name. Its promises are held by the real Postgres cell below, with exact claims, page walks
// and serialised appends, and the kit's own `exactClaim` / `pageWalk` / `serialisesAppends` doubles' flags are not needed.)

if (PG_URL) {
  const admin = new pg.Pool({ connectionString: PG_URL, max: 2 });
  admin.on('error', () => {});
  let n = 0;
  const schemas: string[] = [];
  ends.push(async () => { for (const s of schemas) await admin.query(`DROP SCHEMA IF EXISTS ${s} CASCADE`); await admin.end(); });
  const pgSchema = new WeakMap<object, string>();
  const openIn = (schema: string) => {
    const u = new URL(PG_URL);
    u.searchParams.set('options', `-c search_path=${schema}`);
    const s = new PostgresStorage({ connectionString: u.toString() });
    pgSchema.set(s, schema);
    return s;
  };
  storageConformance('Postgres (real)', async () => {
    const schema = `sc_${process.pid}_${n++}`;
    schemas.push(schema);
    await admin.query(`CREATE SCHEMA ${schema}`);
    return openIn(schema);
  }, { describe, it, timeout: 120_000, reopen: (s) => openIn(pgSchema.get(s)!) });
}

mysqlStores();
const myUrl = new WeakMap<object, string>();
for (const { name, url } of MYSQL_SERVERS) {
  storageConformance(`${name} (real)`, async () => {
    const u = await freshDatabase(url);
    const s = new MysqlStorage({ connectionString: u });
    myUrl.set(s, u);
    return s;
  }, { describe, it, timeout: 120_000, reopen: (s) => new MysqlStorage({ connectionString: myUrl.get(s)! }) });
}

if (MONGO_URL) {
  const moUrl = new WeakMap<object, string>();
  storageConformance('MongoDB (real)', () => {
    const u = freshMongoDatabase();
    const s = new MongoStorage({ connectionString: u });
    moUrl.set(s, u);
    return s;
  }, { describe, it, timeout: 120_000, reopen: (s) => new MongoStorage({ connectionString: moUrl.get(s)! }) });
}
