// The SETTLER process of the "a settler killed mid-write leaves one of two states" scenario: it settles ONE
// call a person (or the tool's recover()) answered "it happened", on a real Postgres database, in a process of
// its own, and SIGKILLs itself (its exact pid) at a chosen point of its journal writes.
//
// Every write it settles with counts one write: the journal's writing methods (put, putIfAbsent, putIfMatch, claim,
// applyBatch, incrBy, delete, deletePrefix) and the store's writing operations (toolCalls.*, steps.*; kind
// `<domain>.<op>`, key `<runId>:<callId>`). `killAt: k` kills the process BEFORE write number k
// (0-based) reaches the store; `killAt: <number of writes>` kills it after the last write, before it returns. A
// run without `killAt` settles normally and reports the writes it made (their kind and key), which is how the
// test learns the settler's write sequence without assuming it.
//
//   argv[2]: JSON { db, runId, how: 'done' | 'recover' | 'notdone', killAt?: number, pause?: boolean, paused?: string, go?: string, result }
//   `notdone` answers "it did not run" (declareInDoubtNotDone). `pause`: after listing the call, the settler writes the file
//   `paused` and waits for the file `go` before its FIRST journal write (a deterministic hold for a race).
import { writeReady } from './write-ready.js';
import { helperPool } from '../../../../test/support/pg-admin.js';
import { armFixtureWatchdog } from './watchdog.js';
import { existsSync, writeFileSync } from 'node:fs';
import { hookCalls, dieNow, type HookedCall } from './hook-writes.js';
import { pendingWork, declareInDoubtDone, declareInDoubtNotDone, recoverInDoubt, livenessFor, storeLiveness } from '../../src/index.js';
import { PostgresStorage } from '../../src/postgres-storage.js';
import { scopeOf } from '../../src/store-scope.js';

armFixtureWatchdog(60_000);

const cfg = JSON.parse(process.argv[2]!) as { db: string; runId: string; how: 'done' | 'recover' | 'notdone'; killAt?: number; pause?: boolean; paused?: string; go?: string; result: string };
const EFFECTS = 'person_answered_effects';

const storage: any = new PostgresStorage({ connectionString: cfg.db });
storage.pool?.on?.('error', () => {});
await storage.init?.();
// As `gnl pending` reads the store: whether a holder is alive is asked of its process.
if (!livenessFor(storage.runs)) await storeLiveness(storage.runs, { own: () => storage.processLiveness?.() });
const raw = storage.runs;

const pending = await pendingWork(raw);
const item = pending.inDoubt.find((c: any) => c.runId === cfg.runId);
if (!item) {
  writeReady(cfg.result, JSON.stringify({ listed: false, inDoubt: pending.inDoubt.map((c: any) => [c.runId, c.toolCallId]) }));
  process.exit(0);
}

// Since S2.2 a call-mode call is settled by the store's typed operations (toolCalls.settleCall, declareNotRun, ...), not
// by journal writes, and a wrapper has no port: the writes are counted IN PLACE through the shared hook
// (hook-writes.ts): the journal's writing methods and every store operation that is not a read, one shared count.
const writes: Array<{ kind: string; key: string }> = [];
let pausing = cfg.pause === true;
const kill = async (): Promise<never> => {
  writeReady(cfg.result, JSON.stringify({ killed: true, killAt: cfg.killAt, writes }));
  return dieNow();
};
await hookCalls(raw, (call, next) => (call.write ? counted(call, next) : next()), { scopeOf });
async function counted(call: HookedCall, next: () => unknown): Promise<unknown> {
  if (pausing) {
    pausing = false;
    writeFileSync(cfg.paused!, 'held');
    while (!existsSync(cfg.go!)) await new Promise((r) => setTimeout(r, 50));
  }
  if (cfg.killAt !== undefined && writes.length === cfg.killAt) await kill();
  const r = await next();
  writes.push({ kind: call.name, key: call.op === 'applyBatch' ? JSON.stringify(call.keys) : call.keys.join(',') });
  return r;
}
const journal = raw;

/** The tool's own word about the world, as `gnl pending` asks it: the effect landed (a row exists) or it did not. */
const pool = helperPool(cfg.db, 2);
const payTool = {
  recover: async () => {
    const n = Number((await pool.query(`SELECT count(*)::int AS n FROM ${EFFECTS}`)).rows[0].n);
    return n > 0 ? { done: true as const, output: { paid: true, recovered: true } } : { done: false as const };
  },
};

const settled = cfg.how === 'recover'
  ? await recoverInDoubt(journal as any, item, payTool)
  : cfg.how === 'notdone'
    ? await declareInDoubtNotDone(journal as any, item, { by: 'operator-notdone' })
    : await declareInDoubtDone(journal as any, item, { by: 'operator' });
if (cfg.killAt !== undefined && cfg.killAt >= writes.length) await kill();
writeReady(cfg.result, JSON.stringify({ listed: true, settled: String(settled), writes }));
await pool.end().catch(() => {});
await storage.close?.().catch(() => {});
process.exit(0);
