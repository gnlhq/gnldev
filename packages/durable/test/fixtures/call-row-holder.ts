// Child process for b4s2a-call-row-exactly-once.test.ts: one pass of a call-mode call through `durableTool` on a shared
// store (SQLite file, Postgres, MySQL, MariaDB or MongoDB), held where the test needs it:
//   - `hang-body`: a side-effect tool; the body writes one line to the effects file and never ends (the test SIGKILLs us);
//   - `hang-lookup`: a side-effect tool whose `lookup` (after the claim, before the body) waits until SIGUSR2, which
//     also begins this process's drain, so the pass ends before its body with RunDrainedError and gives its claim back.
// The pass's outcome (or error name) is written as JSON to the out file.
//
//   argv: <store options JSON> <runId> <toolCallId> <effectsFile> <claimTtlMs> <hang-body|hang-lookup> <outFile> [maxToolCalls]
import { appendFileSync, writeFileSync } from 'node:fs';
import { armFixtureWatchdog } from './watchdog.js';
import { durableTool } from '../../src/durable-tool.js';
import { SqliteStorage } from '../../src/sqlite-storage.js';
import { PostgresStorage } from '../../src/postgres-storage.js';
import { MysqlStorage } from '../../src/mysql-storage.js';
import { MongoStorage } from '../../src/mongo-storage.js';
import { toJournal } from '../../src/storage.js';
import { beginDrain } from '../../src/process-liveness.js';
import { user } from '../../src/contract/identity.js';
import type { Storage } from '../../src/contract/storage.js';
import type { DurableCtx } from '../../src/journal.js';

armFixtureWatchdog(120_000);
setInterval(() => {}, 1_000);
const [optsJson, runId, toolCallId, effects, ttl, mode, out, maxToolCalls] = process.argv.slice(2) as [string, string, string, string, string, string, string, string | undefined];
const o = JSON.parse(optsJson) as { kind: string; path?: string; connectionString?: string };
const storage: Storage = o.kind === 'sqlite' ? new SqliteStorage(o.path!)
  : o.kind === 'postgres' ? new PostgresStorage({ connectionString: o.connectionString! })
  : o.kind === 'mongodb' ? new MongoStorage({ connectionString: o.connectionString! })
  : new MysqlStorage({ connectionString: o.connectionString! });
await storage.init?.();
let open: () => void = () => {};
const gate = new Promise<void>((r) => { open = r; });
process.on('SIGUSR2', () => { beginDrain(); open(); });
const tool = mode === 'hang-lookup'
  ? {
    sideEffect: true, claimTtlMs: Number(ttl),
    lookup: async () => { appendFileSync(`${effects}.claimed`, `${process.pid}\n`); await gate; return { exists: false as const }; },
    execute: async () => { appendFileSync(effects, `${process.pid}\n`); return 'child'; },
  }
  : {
    sideEffect: true, claimTtlMs: Number(ttl),
    execute: async () => { appendFileSync(effects, `${process.pid}\n`); await new Promise(() => {}); },
  };
try {
  const r = await durableTool(tool as any, { journal: toJournal(storage), runId, caller: user('ann'), ...(maxToolCalls ? { limits: { maxToolCalls: Number(maxToolCalls) } } : {}) } as unknown as DurableCtx, 'charge').execute!({ amount: 1 }, { toolCallId } as any);
  writeFileSync(out, JSON.stringify({ ok: r }));
} catch (e) {
  writeFileSync(out, JSON.stringify({ error: (e as Error).name, message: (e as Error).message }));
}
await storage.close?.().catch(() => undefined);
process.exit(0);
