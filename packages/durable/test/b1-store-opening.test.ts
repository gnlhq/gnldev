// B1: THE BUNDLED STORES OPEN THE NEW STORE LAYER (plan B1 DONE; 2.3a THE PORT BESIDE THE CLASS, THE STRUCTURAL
// LINK, THE RESOLVER, THE HANDLES). Direct tests of what B1 moves, on every store: the SQLite and in-memory legs
// always; Postgres, MySQL, MariaDB and MongoDB when GNL_PG_URL, GNL_MYSQL_URL, GNL_MARIADB_URL, GNL_MONGO_URL name a
// server (skipped visibly otherwise, as test/store does).
import { afterEach, describe, expect, it } from 'vitest';
import { LEGS, legIt, type Leg, type LegName } from './store/harness.js';
import { InMemoryJournal } from '../src/journal.js';
import { InMemoryStorage } from '../src/in-memory-storage.js';
import { SqliteStorage } from '../src/sqlite-storage.js';
import { PostgresStorage } from '../src/postgres-storage.js';
import { MysqlStorage } from '../src/mysql-storage.js';
import { MongoStorage } from '../src/mongo-storage.js';
import { toJournal } from '../src/storage.js';
import { withOrgStorage } from '../src/org-storage.js';
import type { Storage } from '../src/contract/storage.js';
import { portOfGiven, STORE_LINK } from '../src/store/link.js';
import { StoreKeyTooShortError, StorePortMissingError } from '../src/store/errors.js';
import { describeRestriction } from '../src/store/restriction.js';
import { engineOf, type Engine } from '../src/store/port.js';
import { openPostgres } from '../src/store/sql-dialect/postgres.js';
import { openMysql } from '../src/store/sql-dialect/mysql.js';
import { openMongo } from '../src/store/mongo-engine.js';
import { openSqlite } from '../src/store/sql-dialect/sqlite.js';
import type { OpenStoreOptions } from '../src/store/open.js';
import { existsSync } from 'node:fs';
import { bundledLinkOf, isStoreOpened, openedStore, postgresTarget, sqliteFileOf, StoreUpgradeRequiredError } from '../src/bundled-store.js';
import { seedRun } from './store-seed.js';
import { runOwnerOf } from '../src/run-identity.js';
import { wrap } from './naive-stores.js';

const BUNDLED_CAPABILITIES = { runs: 'full', memory: 'full', vectors: 'scan', work: 'full', cache: 'ttl' };
const HANDLES = ['runs', 'work', 'memory', 'cache', 'meta', 'vectors'] as const;

const toClose: Storage[] = [];
afterEach(async () => {
  for (const s of toClose.splice(0)) await s.close?.().catch(() => undefined);
});

/** The options of the fresh database each bundled store was made over. */
const optionsOf = new WeakMap<Storage, OpenStoreOptions>();

/** A bundled store class over a fresh database of the leg. */
async function bundled(leg: Leg): Promise<Storage> {
  const t = await leg.fresh();
  const o = t.options;
  let s: Storage;
  switch (o.kind) {
    case 'sqlite': s = new SqliteStorage(o.path); break;
    case 'postgres': s = new PostgresStorage({ connectionString: o.connectionString }); break;
    case 'mysql':
    case 'mariadb': s = new MysqlStorage({ connectionString: o.connectionString }); break;
    case 'mongodb': s = new MongoStorage({ connectionString: o.connectionString, ...(o.database ? { database: o.database } : {}) }); break;
  }
  optionsOf.set(s, o);
  toClose.push(s);
  return s;
}

const SERVER: readonly LegName[] = ['postgres', 'mysql', 'mariadb', 'mongodb'];

describe('B1: each bundled store opens the new store layer and carries its port under THE STRUCTURAL LINK', () => {
  for (const leg of LEGS) {
    legIt(leg, 'opens in the CONFIGURED database (no side database); its port is found through the link; none of 0.18\'s tables are made', async () => {
      const s = await bundled(leg);
      await s.init!();
      const port = portOfGiven(s, 'test');
      expect(describeRestriction(port.restriction)).toBe('the raw store');
      const store = await openedStore(port.store);
      await store.ping();
      const o = optionsOf.get(s)!;
      if (SERVER.includes(leg.name)) {
        expect(bundledLinkOf(s)!.server).toBe(true);
        expect(isStoreOpened(port.store)).toBe(true);
        expect(store.kind).toBe(leg.name);
        // The store's tables are in the configured database itself, and none of 0.18's.
        const e = engineOf(store);
        expect(await tableExists(e, 'gnl_store_facts')).toBe(true);
        expect(await tableExists(e, 'gnl_run_journal')).toBe(false);
        const main = await rawEngine(o);
        try {
          expect(await tableExists(main, 'gnl_store_facts'), 'a second connection to the configured database sees the store').toBe(true);
          expect(await tableExists(main, 'gnl_run_journal')).toBe(false);
        } finally { await main.close(); }
      } else {
        expect(bundledLinkOf(s)!.server).toBe(false);
        expect(store.kind).toBe('sqlite');
        if (o.kind === 'sqlite' && o.path !== ':memory:') {
          // A file: the store is in that file; no side file is made beside it.
          expect(sqliteFileOf(o.path)).toBe(o.path);
          expect(existsSync(`${o.path}.gnl-store`)).toBe(false);
          expect(await tableExists(engineOf(store), 'gnl_store_facts')).toBe(true);
          const main = await openSqlite({ path: o.path });
          try {
            expect(await tableExists(main, 'gnl_store_facts'), 'the configured file holds the store').toBe(true);
            expect(await tableExists(main, 'gnl_run_journal')).toBe(false);
          } finally { await main.close(); }
        }
      }
    });

    legIt(leg, 'every handle, toJournal and an organization view resolve to the store\'s port (THE HANDLES)', async () => {
      const s = await bundled(leg);
      const port = portOfGiven(s, 'test');
      for (const h of HANDLES) {
        const handle = (s as unknown as Record<string, unknown>)[h];
        if (handle === undefined) continue;
        expect(portOfGiven(handle, h)).toBe(port);
      }
      expect(portOfGiven(toJournal(s), 'toJournal(s)')).toBe(port);
      expect(portOfGiven(toJournal(s.runs), 'toJournal(s.runs)')).toBe(port);
      const org = withOrgStorage(s, 'acme');
      const orgPort = portOfGiven(org, 'withOrgStorage');
      expect(orgPort.store).toBe(port.store);
      expect(describeRestriction(orgPort.restriction)).toBe("organization 'acme'");
      for (const h of HANDLES) {
        const handle = (org as unknown as Record<string, unknown>)[h];
        if (handle === undefined) continue;
        expect(portOfGiven(handle, `org.${h}`)).toBe(orgPort);
      }
      expect(portOfGiven(toJournal(org), 'toJournal(org)')).toBe(orgPort);
      // `processLiveness` stays the store's own through the organization view.
      expect(await org.processLiveness!()).toBe(await s.processLiveness!());
    });

    legIt(leg, 'THE WRAPPERS OF PL76a over a store or a handle are refused with the one named error (THE RESOLVER)', async () => {
      const s = await bundled(leg);
      for (const given of [s, s.runs, s.work!]) {
        const wrappers: unknown[] = [
          new Proxy(given, { get: (t, p, r) => Reflect.get(t, p, r) }),
          new Proxy(given, { get: (t, p) => Reflect.get(t, p, t) }),
          { ...given },
          Object.create(given),
        ];
        for (const w of wrappers) expect(() => portOfGiven(w, 'test')).toThrow(StorePortMissingError);
      }
      expect(() => portOfGiven(wrap(() => ({})), 'test')).toThrow(StorePortMissingError);
      expect(() => portOfGiven({ get: async () => undefined, put: async () => {} }, 'test')).toThrow(StorePortMissingError);
      // The link is not enumerable: a spread copy never carries it.
      expect(Object.getOwnPropertySymbols({ ...s })).not.toContain(STORE_LINK);
    });

    legIt(leg, "Storage's own members: name, capabilities, close() ends the port's store", async () => {
      const s = await bundled(leg);
      expect(s.name).toBe({ 'sqlite-memory': 'sqlite', 'sqlite-file': 'sqlite', postgres: 'postgres', mysql: 'mysql', mariadb: 'mysql', mongodb: 'mongo' }[leg.name]);
      expect(s.capabilities).toEqual(BUNDLED_CAPABILITIES);
      await s.init!();
      const port = portOfGiven(s, 'test');
      await openedStore(port.store);
      await s.close!();
      toClose.splice(toClose.indexOf(s), 1);
      await expect(port.store.ping()).rejects.toThrow();
    });

    legIt(leg, 'a configured key shorter than 32 bytes refuses the boot (A4)', async () => {
      const s = await bundled(leg);
      const was = process.env.GNL_HMAC_KEY;
      process.env.GNL_HMAC_KEY = 'too-short';
      try {
        await expect(s.init!()).rejects.toThrow(StoreKeyTooShortError);
      } finally {
        if (was === undefined) delete process.env.GNL_HMAC_KEY; else process.env.GNL_HMAC_KEY = was;
      }
    });

    if (SERVER.includes(leg.name)) {
      legIt(leg, "a configured database that holds 0.18's tables is refused at the boot with StoreUpgradeRequiredError, and nothing is created there", async () => {
        const t = await leg.fresh();
        const e = await rawEngine(t.options);
        try {
          if (e.family === 'sql') await e.query(`CREATE TABLE gnl_runs (run_id VARCHAR(191) PRIMARY KEY, status VARCHAR(32))`);
          else await e.db.createCollection('gnl_runs');
        } finally { await e.close(); }
        const s = await (async () => {
          const o = t.options;
          if (o.kind === 'postgres') return new PostgresStorage({ connectionString: o.connectionString });
          if (o.kind === 'mongodb') return new MongoStorage({ connectionString: o.connectionString, ...(o.database ? { database: o.database } : {}) });
          return new MysqlStorage({ connectionString: (o as { connectionString: string }).connectionString });
        })();
        toClose.push(s);
        const err = await s.init!().then(() => undefined, (x: unknown) => x);
        expect(err).toBeInstanceOf(StoreUpgradeRequiredError);
        expect((err as Error).message).toContain('gnl upgrade');
        expect((err as StoreUpgradeRequiredError).tables).toEqual(['gnl_runs']);
        const after = await rawEngine(t.options);
        try {
          expect(await tableExists(after, 'gnl_runs'), '0.18\'s table is still there').toBe(true);
          expect(await tableExists(after, 'gnl_store_facts'), 'the refusal comes before any table is made').toBe(false);
        } finally { await after.close(); }
      });

      legIt(leg, "a database this version made is reopened by a new class over it, not refused", async () => {
        const first = await bundled(leg);
        await first.init!();
        const o = optionsOf.get(first)!;
        await first.close!();
        toClose.splice(toClose.indexOf(first), 1);
        const again = o.kind === 'postgres' ? new PostgresStorage({ connectionString: o.connectionString })
          : o.kind === 'mongodb' ? new MongoStorage({ connectionString: o.connectionString, ...(o.database ? { database: o.database } : {}) })
          : new MysqlStorage({ connectionString: (o as { connectionString: string }).connectionString });
        toClose.push(again);
        await expect(again.init!()).resolves.toBeUndefined();
      });

      legIt(leg, 'compact({ full }) covers the tables of the new schema and refuses an unknown option as today', async () => {
        const s = await bundled(leg);
        await s.init!();
        // MongoDB never had `compact` (the method is optional on the contract): it stays absent, as today.
        if (leg.name === 'mongodb') { expect(s.compact).toBeUndefined(); return; }
        await expect(s.compact!({ full: true })).resolves.toEqual({ reclaimedBytes: -1 });
        await expect(s.compact!({ fulll: true } as never)).rejects.toThrow();
      });
    }
  }
});

describe('B1: the in-memory classes', () => {
  it('InMemoryJournal carries the in-memory port and the store behind it takes a run', async () => {
    const j = new InMemoryJournal();
    const port = portOfGiven(j, 'test');
    expect((await runOwnerOf(j, 'k')).state).toBe('missing');
    await seedRun(j, 'k');
    expect((await runOwnerOf(j, 'k')).state).toBe('owned');
    // The port's store opens on first use (an in-memory store held for the journal).
    const store = await openedStore(port.store);
    await store.ping();
    expect(store.kind).toBe('sqlite');
    await store.close();
  });

  it('InMemoryStorage, its handles and its journal resolve to one port', () => {
    const s = new InMemoryStorage();
    const port = portOfGiven(s, 'test');
    for (const h of HANDLES) expect(portOfGiven((s as unknown as Record<string, unknown>)[h], h)).toBe(port);
    expect(portOfGiven(toJournal(s.runs), 'toJournal(s.runs)')).toBe(port);
    expect(portOfGiven(withOrgStorage(s, 'acme').memory, 'org.memory').store).toBe(port.store);
    expect(s.capabilities).toEqual({ runs: 'full', memory: 'full', vectors: 'full', work: 'full', cache: 'full' });
  });

  it('a subclass of a store class resolves to its store\'s port (PL82h)', () => {
    class Mine extends SqliteStorage {}
    const s = new Mine(':memory:');
    toClose.push(s);
    expect(portOfGiven(s, 'test')).toBe(bundledLinkOf(s)!.port);
  });

  it('a Postgres pool with no `connect` is refused at construction, naming both ways to say where to connect', () => {
    const query = async () => ({ rows: [] });
    expect(() => new PostgresStorage({ pool: { query } as never })).toThrow(/connection string nor a usable pool/);
  });

  legIt(LEGS.find((l) => l.name === 'postgres')!, 'a Postgres pool that does not say where it connects carries the store ON that pool', async () => {
    const pg = await import('pg');
    const o = (await LEGS.find((l) => l.name === 'postgres')!.fresh()).options as { connectionString: string };
    const u = new URL(o.connectionString);
    const was = { h: process.env.PGHOST, p: process.env.PGPORT, u: process.env.PGUSER, w: process.env.PGPASSWORD, d: process.env.PGDATABASE };
    Object.assign(process.env, { PGHOST: u.hostname, PGPORT: u.port || '5432', PGUSER: decodeURIComponent(u.username), PGPASSWORD: decodeURIComponent(u.password), PGDATABASE: u.pathname.slice(1) });
    const pool = new pg.default.Pool();
    try {
      const s = new PostgresStorage({ pool: pool as never });
      toClose.push(s);
      expect(bundledLinkOf(s)!.server, 'the store is on the pool, never in this process\'s memory').toBe(true);
      expect(portOfGiven(s.runs, 'runs')).toBe(portOfGiven(s, 'store'));
    } finally {
      for (const [k, v] of [['PGHOST', was.h], ['PGPORT', was.p], ['PGUSER', was.u], ['PGPASSWORD', was.w], ['PGDATABASE', was.d]] as const) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    }
  });
});

describe('B1b: the store is in the configured database of each engine', () => {
  it('names the SQLite file the store lives in, and none for an in-memory or remote one; the Postgres target keeps its search_path', () => {
    expect(postgresTarget(undefined, { options: { host: 'h', database: 'app', options: '-c search_path=tenant_b' } })).toBe('postgres://h/app?options=-c%20search_path%3Dtenant_b');
    expect(sqliteFileOf(':memory:')).toBeUndefined();
    expect(sqliteFileOf('')).toBeUndefined();
    expect(sqliteFileOf('libsql://db.example.io')).toBeUndefined();
    expect(sqliteFileOf('file::memory:')).toBeUndefined();
    expect(sqliteFileOf('/data/app.db')).toBe('/data/app.db');
    expect(sqliteFileOf('file:/data/app.db?mode=rwc')).toBe('/data/app.db');
  });

  it('SqliteStorage(":memory:") carries a separate in-memory store whose ping needs no open', async () => {
    const s = new SqliteStorage(':memory:');
    toClose.push(s);
    await portOfGiven(s, 'test').store.ping();
    expect(isStoreOpened(portOfGiven(s, 'test').store)).toBe(false);
  });
});

function rawEngine(o: { kind: string; connectionString?: string; database?: string }): Promise<Engine> {
  if (o.kind === 'postgres') return openPostgres({ connectionString: o.connectionString!, poolSize: 1 });
  if (o.kind === 'mongodb') return openMongo({ connectionString: o.connectionString!, database: o.database });
  return openMysql({ connectionString: o.connectionString!, poolSize: 1 });
}

async function tableExists(e: Engine, name: string): Promise<boolean> {
  if (e.family === 'mongo') return (await e.db.listCollections({ name }).toArray()).length > 0;
  if (e.dialect.name === 'sqlite') return (await e.query(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = $1`, [name])).rows.length > 0;
  const schema = e.dialect.name === 'postgres' ? 'current_schema()' : 'DATABASE()';
  return (await e.query(`SELECT table_name FROM information_schema.tables WHERE table_schema = ${schema} AND table_name = $1`, [name])).rows.length > 0;
}
