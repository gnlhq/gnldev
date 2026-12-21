// openStore (A1): it opens a store of each kind and closes it; ping answers one cheap read and fails once the
// store is closed; it refuses a MySQL older than 8.0.16 or a MariaDB older than 10.6 (a stubbed version read)
// and a MongoDB that is not a replica set (a stubbed `hello`), before anything is written; MySQL/MariaDB
// sessions run READ COMMITTED with the FOUND_ROWS flag; SQLite transactions are BEGIN IMMEDIATE.
import { describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import { LEGS, legIt, inTx } from './harness.js';
import { checkMysqlServer, checkBinlog, MYSQL_CONNECTION } from '../../src/store/sql-dialect/mysql.js';
import { refuseMongoTopology } from '../../src/store/mongo-engine.js';
import { checkSqliteVersion } from '../../src/store/sql-dialect/sqlite.js';
import { engineOf } from '../../src/store/port.js';
import { StoreServerError } from '../../src/store/errors.js';
import { openStore } from '../../src/store/open.js';
import { firstWinsInsert } from '../../src/store/sql-helpers.js';
import type { SqlEngine } from '../../src/store/sql-dialect/dialect.js';
import { STORE_NOW } from '../../src/store/time.js';

describe('the server checks, as functions', () => {
  it('MySQL 8.0.16 and later, MariaDB 10.6 and later are served; older ones are refused', () => {
    for (const v of ['8.0.16', '8.0.40-0ubuntu0.22.04.1', '8.4.3', '9.1.0', '8.0.16-commercial']) expect(checkMysqlServer(v), v).toBe('mysql');
    for (const v of ['10.6.0-MariaDB', '11.4.2-MariaDB-ubu2404', '5.5.5-10.6.12-MariaDB-log']) expect(checkMysqlServer(v), v).toBe('mariadb');
    for (const v of ['8.0.15', '8.0.4-rc', '5.7.44-log', '5.5.5-10.5.23-MariaDB', '10.4.32-MariaDB', 'not a version']) expect(() => checkMysqlServer(v), v).toThrow(StoreServerError);
  });
  it('statement-based binary logging is refused (READ COMMITTED would refuse every write); ROW, MIXED or no log are served', () => {
    expect(() => checkBinlog(1, 'STATEMENT')).toThrow(/binlog_format/);
    for (const [b, f] of [[1, 'ROW'], [1, 'MIXED'], [0, 'STATEMENT'], ['1', 'row']] as const) expect(() => checkBinlog(b, f)).not.toThrow();
  });
  it('a MongoDB standalone and a sharded router are refused; a replica set member is served', () => {
    expect(() => refuseMongoTopology({ isWritablePrimary: true })).toThrow(/standalone.*replica set/);
    expect(() => refuseMongoTopology({ msg: 'isdbgrid' })).toThrow(/sharded/);
    expect(() => refuseMongoTopology({ setName: 'rs0', isWritablePrimary: true })).not.toThrow();
  });
  it('SQLite 3.37 and later (STRICT tables)', () => {
    expect(() => checkSqliteVersion('3.36.0')).toThrow(StoreServerError);
    expect(() => checkSqliteVersion('3.37.0')).not.toThrow();
    expect(() => checkSqliteVersion('3.53.4')).not.toThrow();
  });
  it('the MySQL/MariaDB connection keeps the FOUND_ROWS flag, so a first-wins insert is taken lock-first there', () => {
    expect(MYSQL_CONNECTION.flags).toContain('FOUND_ROWS');
  });
});

for (const leg of LEGS) {
  describe(`openStore on ${leg.name}`, () => {
    legIt(leg, 'opens, pings, closes; a closed store\'s ping fails', async () => {
      const t = await leg.fresh();
      const s = await t.open();
      expect(s.kind).toBe(leg.name.startsWith('sqlite') ? 'sqlite' : leg.name);
      await expect(s.ping()).resolves.toBeUndefined();
      await s.close();
      await expect(s.ping()).rejects.toThrow();
      await s.close(); // a second close is a no-op
    });

    legIt(leg, 'a refused server version leaves nothing written', async () => {
      const t = await leg.fresh();
      await expect(t.open({ seams: { serverVersion: async () => (leg.name === 'mariadb' ? '10.5.23-MariaDB' : '8.0.15') } })).rejects.toThrow(/8\.0\.16|10\.6/);
      // The refused open created no table.
      const mysql = createRequire(import.meta.url)('mysql2/promise');
      const c = await mysql.createConnection((t.options as { connectionString: string }).connectionString);
      try {
        const [rows] = await c.query('SELECT COUNT(*) AS n FROM information_schema.tables WHERE table_schema = DATABASE()');
        expect(Number(rows[0].n)).toBe(0);
      } finally { await c.end(); }
    }, leg.name === 'mysql' || leg.name === 'mariadb' ? false : 'the version floor is a MySQL/MariaDB check');

    legIt(leg, 'a stubbed standalone MongoDB is refused before anything is written', async () => {
      const t = await leg.fresh();
      await expect(t.open({ seams: { hello: async () => ({ isWritablePrimary: true }) } })).rejects.toThrow(/standalone/);
      const { MongoClient } = createRequire(import.meta.url)('mongodb');
      const c = new MongoClient((t.options as { connectionString: string }).connectionString);
      try { expect(await c.db().listCollections().toArray()).toEqual([]); } finally { await c.close(); }
    }, leg.name === 'mongodb' ? false : 'the replica-set check is a MongoDB check');

    legIt(leg, 'every session of the store runs READ COMMITTED, in UTC', async () => {
      const s = await (await leg.fresh()).open();
      const e = engineOf(s) as SqlEngine;
      const r = await e.transaction((tx) => tx.query('SELECT @@transaction_isolation AS iso, @@session.time_zone AS tz'));
      const d = e.dialect;
      expect(d.readText(r.rows[0]!.iso)).toBe('READ-COMMITTED');
      expect(d.readText(r.rows[0]!.tz)).toBe('+00:00');
      await s.close();
    }, leg.name === 'mysql' || leg.name === 'mariadb' ? false : 'a MySQL/MariaDB session setting');

    legIt(leg, 'THE FIRST-WINS FLAG: under FOUND_ROWS an upsert reports an existing row as 1, and the lock-first insert tells "inserted" from "existed"', async () => {
      const s = await (await leg.fresh()).open();
      const e = engineOf(s) as SqlEngine;
      const t = e.dialect.table('store_facts');
      await e.query(`INSERT INTO ${t} (fact_key, \`value\`, updated_at) VALUES ('ff', 'a', UTC_TIMESTAMP(6))`);
      const upsert = await e.query(`INSERT INTO ${t} (fact_key, \`value\`, updated_at) VALUES ('ff', 'b', UTC_TIMESTAMP(6)) ON DUPLICATE KEY UPDATE fact_key = fact_key`);
      expect(upsert.rowCount).toBe(1); // a found row counts as 1: the row count cannot tell
      const ins = (k: string) => e.transaction((tx) => firstWinsInsert(tx, { table: 'store_facts', key: { fact_key: k }, values: { value: 'x', value_number: null, updated_at: STORE_NOW } }));
      expect(await ins('ff-new')).toBe('inserted');
      expect(await ins('ff-new')).toBe('existed');
      expect(await ins('ff')).toBe('existed');
      await s.close();
    }, leg.name === 'mysql' || leg.name === 'mariadb' ? false : 'a MySQL/MariaDB connection flag');

    legIt(leg, 'a transaction is BEGIN IMMEDIATE: the file\'s write lock is held from its start, before any write', async () => {
      const t = await leg.fresh();
      const s = await t.open();
      const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite');
      const other = new DatabaseSync((t.options as { path: string }).path);
      other.exec('PRAGMA busy_timeout = 0');
      try {
        await inTx(s, async (io) => {
          await io.readFactValue('schema_version'); // a read only: a deferred BEGIN would hold no write lock yet
          expect(() => other.exec('BEGIN IMMEDIATE')).toThrow(/locked|busy/i);
        });
        other.exec('BEGIN IMMEDIATE'); // free again after the commit
        other.exec('ROLLBACK');
      } finally { other.close(); await s.close(); }
    }, leg.name === 'sqlite-file' ? false : 'a second connection needs the file');

    it.skipIf(!process.env.GNL_MONGO_STANDALONE_URL || leg.name !== 'mongodb')(`${leg.name}: a real standalone MongoDB is refused${process.env.GNL_MONGO_STANDALONE_URL ? '' : ' [skipped: GNL_MONGO_STANDALONE_URL is not set]'}`, async () => {
      const u = new URL(process.env.GNL_MONGO_STANDALONE_URL!);
      u.pathname = '/gnl_store_standalone';
      await expect(openStore({ kind: 'mongodb', connectionString: u.toString(), hmacKey: 'k'.repeat(32) })).rejects.toThrow(/standalone/);
    });
  });
}
