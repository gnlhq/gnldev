// Child process for B5-S2 cell 8: ONE process holds a unit of work (a run's step in hand) on a shared store and
// stays in it until killed. Another process's pending listing must show it.
//
//   argv: <sqlite|postgres|mysql|mariadb|mongodb> <db path or connection string> <readyFile> <unit name>
import { armFixtureWatchdog } from './watchdog.js';
import { writeReady } from './write-ready.js';
import pg from 'pg';
import { SqliteStorage } from '../../src/sqlite-storage.js';
import { PostgresStorage } from '../../src/postgres-storage.js';
import { MysqlStorage } from '../../src/mysql-storage.js';
import { MongoStorage } from '../../src/mongo-storage.js';
import { holdWhile, storeLiveness } from '../../src/process-liveness.js';

armFixtureWatchdog(60_000);
setInterval(() => {}, 1_000);
const [kind, where, ready, name] = process.argv.slice(2) as [string, string, string, string];
const storage: any = kind === 'sqlite' ? new SqliteStorage(where)
  : kind === 'postgres' ? new PostgresStorage({ pool: new pg.Pool({ connectionString: where, max: 4 }) as never })
  : kind === 'mongodb' ? new MongoStorage({ connectionString: where })
  : new MysqlStorage({ connectionString: where });
await storage.init?.();
const journal = storage.runs;
await storeLiveness(journal, { own: () => storage.processLiveness?.() });
await holdWhile(async () => { writeReady(ready, 'held'); await new Promise(() => {}); }, { journal, name, what: 'the run is executing' } as any);
