// A process that is in the middle of a write to a Sqlite store when it is frozen (SIGSTOP by the test).
// It opens the store as every gnl process does, writes a run, then opens a write transaction the way the
// store's own writes do (`BEGIN IMMEDIATE` … `COMMIT`, synchronous) and stops right inside it: the state a
// process is in when SIGSTOP lands between its BEGIN and its COMMIT. Writes `<db>.frozen-ready` then.
import { writeReady } from './write-ready.js';
import { createRequire } from 'node:module';
import { SqliteStorage } from '../../src/sqlite-storage.js';
import { admitIn, STAFF } from '../../src/run-identity.js';

const db = process.argv[2]!;
const storage = new SqliteStorage(db);
await admitIn(storage.runs, { runId: 'r-frozen', caller: STAFF, kind: 'agent', newRun: true }); // a run the store holds
const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as { DatabaseSync: new (p: string) => any };
const raw = new DatabaseSync(db);
raw.exec('BEGIN IMMEDIATE');
raw.exec('CREATE TABLE gnl_frozen_probe (k TEXT)'); // a write the store never commits: the lock is held until the process is killed
writeReady(`${db}.frozen-ready`, String(process.pid));
setInterval(() => {}, 1_000);
