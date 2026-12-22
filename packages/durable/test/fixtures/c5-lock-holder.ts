// C5 fixture: another PROCESS that takes a run's lock on the bundled store the test opened, prints `ACQUIRED <token>`
// (or `REFUSED`) and then stays alive, holding it, until the test kills it — a holder that crashes leaves its row.
// The store's options come in the environment (C5_STORE, JSON), never on the command line; C5_RUN the run id, C5_TTL
// the lock's life in ms.
import { SqliteStorage } from '../../src/sqlite-storage.js';
import { PostgresStorage } from '../../src/postgres-storage.js';
import { MysqlStorage } from '../../src/mysql-storage.js';
import { MongoStorage } from '../../src/mongo-storage.js';
import { toJournal } from '../../src/storage.js';
import { acquireRunLock } from '../../src/run-lock.js';
import type { Storage } from '../../src/contract/storage.js';
import { armFixtureWatchdog } from './watchdog.js';

armFixtureWatchdog();

const o = JSON.parse(process.env.C5_STORE!) as { kind: string; path?: string; connectionString?: string; database?: string };
let storage: Storage;
switch (o.kind) {
  case 'sqlite': storage = new SqliteStorage(o.path!); break;
  case 'postgres': storage = new PostgresStorage({ connectionString: o.connectionString! }); break;
  case 'mysql':
  case 'mariadb': storage = new MysqlStorage({ connectionString: o.connectionString! }); break;
  default: storage = new MongoStorage({ connectionString: o.connectionString!, ...(o.database ? { database: o.database } : {}) });
}
await storage.init?.();
const lock = await acquireRunLock(toJournal(storage), process.env.C5_RUN!, 'child', Number(process.env.C5_TTL));
process.stdout.write(lock ? `ACQUIRED ${lock.token}\n` : 'REFUSED\n');
setInterval(() => {}, 1 << 30);
