// cancel-test-stores.ts for the packages that test against the built @gnldev/durable: in memory, SQLite, and every real
// server configured (GNL_PG_URL, GNL_MYSQL_URL, GNL_MARIADB_URL, GNL_MONGO_URL). Each cell's store is empty when the cell
// gets it and closed when the cell ends (cell-stores.ts).
import { InMemoryStorage, type Storage } from '../dist/index.js';
import { SqliteStorage } from '../dist/sqlite-storage.js';
import { PostgresStorage } from '../dist/postgres-storage.js';
import { MysqlStorage } from '../dist/mysql-storage.js';
import { MongoStorage } from '../dist/mongo-storage.js';
import { openedStore } from '../dist/bundled-store.js';
import { portOfGiven } from '../dist/store/link.js';
import { engineOf } from '../dist/store/port.js';
import { tablesOf } from '../dist/store/scheduler/installed.js';
import { MYSQL_SERVERS, MONGO_URL, freshDatabase, freshMongoDatabase, freshPostgresDatabase } from './real-backends-dist.js';
import { storeRows } from './store-rows-dist.js';
import { cellStores } from './cell-stores.js';
import { clearTables } from './store/clear-tables.js';

const cells = cellStores();
const empty = async (s: Storage): Promise<void> => { const e = engineOf(await openedStore(portOfGiven(s, 'cell-stores').store)); await clearTables(e, await tablesOf(e)); };
type Make = [string, () => Promise<Storage>];

const PG_URL = process.env.GNL_PG_URL;
export const STORES: Make[] = [
  ['in-memory', async () => new InMemoryStorage()],
  ['sqlite', async () => cells.keep(new SqliteStorage(':memory:'))],
  ...(PG_URL ? [['postgres (real)', cells.on({ fresh: () => freshPostgresDatabase(PG_URL), open: (connectionString) => new PostgresStorage({ connectionString }), empty })] as Make] : []),
  ...MYSQL_SERVERS.map(({ name, url }) => [`${name.toLowerCase()} (real)`, cells.on({ fresh: () => freshDatabase(url), open: (connectionString) => new MysqlStorage({ connectionString }), empty })] as Make),
  ...(MONGO_URL ? [['mongodb (real)', cells.on({ fresh: () => freshMongoDatabase(), open: (connectionString) => new MongoStorage({ connectionString }), empty })] as Make] : []),
];

/** Every column of every row but the audit trail's (a door files a line for each request it answers). */
export const everythingButTheAudit = async (storage: Storage): Promise<string[]> => (await storeRows(storage)).filter((l) => !/^[a-z_]*audit[a-z_]*\|/.test(l)).sort();
