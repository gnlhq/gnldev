// The stores a cancel test runs on: in memory, SQLite, and every real server configured (GNL_PG_URL, GNL_MYSQL_URL,
// GNL_MARIADB_URL, GNL_MONGO_URL). Each cell's store is empty when the cell gets it and closed when the cell ends (cell-stores.ts).
import { InMemoryStorage, type Storage } from '../src/index.js';
import { SqliteStorage } from '../src/sqlite-storage.js';
import { PostgresStorage } from '../src/postgres-storage.js';
import { MysqlStorage } from '../src/mysql-storage.js';
import { MongoStorage } from '../src/mongo-storage.js';
import { scopeOf } from '../src/store-scope.js';
import { engineOf } from '../src/store/port.js';
import { tablesOf } from '../src/store/scheduler/installed.js';
import { MYSQL_SERVERS, MONGO_URL, freshDatabase, freshMongoDatabase, freshPostgresDatabase } from './real-backends.js';
import { cellStores } from './cell-stores.js';
import { clearTables } from './store/clear-tables.js';

const cells = cellStores();
const empty = async (s: Storage): Promise<void> => { const e = engineOf((await scopeOf(s.runs, 'cell-stores')).store); await clearTables(e, await tablesOf(e)); };
type Make = [string, () => Promise<Storage>];

/** For a test whose code under test opens and closes a store of its own: a new store (not held, the caller closes it) on the database the latest store of that name was made on. Only the server stores have one. */
export const REOPEN: Record<string, () => Storage> = {};
const recording = <S extends Storage>(name: string, open: (url: string) => S): ((url: string) => S) => (url) => {
  REOPEN[name] = () => open(url);
  return open(url);
};

const PG_URL = process.env.GNL_PG_URL;
export const STORES: Make[] = [
  ['in-memory', async () => new InMemoryStorage()],
  ['sqlite', async () => cells.keep(new SqliteStorage(':memory:'))],
  ...(PG_URL ? [['postgres (real)', cells.on<PostgresStorage>({ fresh: () => freshPostgresDatabase(PG_URL), open: recording('postgres (real)', (connectionString) => new PostgresStorage({ connectionString })), empty })] as Make] : []),
  ...MYSQL_SERVERS.map(({ name, url }) => [`${name.toLowerCase()} (real)`, cells.on<MysqlStorage>({ fresh: () => freshDatabase(url), open: recording(`${name.toLowerCase()} (real)`, (connectionString) => new MysqlStorage({ connectionString })), empty })] as Make),
  ...(MONGO_URL ? [['mongodb (real)', cells.on<MongoStorage>({ fresh: () => freshMongoDatabase(), open: recording('mongodb (real)', (connectionString) => new MongoStorage({ connectionString })), empty })] as Make] : []),
];
