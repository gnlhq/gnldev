// One process of "a question in flight while the same process writes a claim" (K-1 round AR, AR8; V4/V13 of the eighth
// verification). Real Postgres. Two modes (`argv[2]`: JSON { mode, root?, db, bodyMs?, claimTtlMs?, item?, t0?, result }):
//
//   x  The ANSWERING process. A fresh store (nothing bound). It starts the outcome question — `declareInDoubtNotDone(item)`,
//      the settler that binds the store's process liveness for its check and gives back what it bound when it ends (AO2) —
//      and, the moment the question has bound the store's liveness (still in flight: the reconnect grace is being waited
//      out), makes a DIRECT call of a side-effecting tool `pay` on the SAME store (`durableTool`, as a host's own loop or a
//      workflow step does; not `runDurable`, whose first hold in a process first reclaims dead holders' shadows — several
//      seconds — and so writes its claim only after such a question is over): the body waits `bodyMs`, then inserts its
//      effect row. The claim therefore names the liveness session the question bound. It records, in `result`:
//      when the question bound the store / ended, when B's claim appeared, when B's body started, whether the store's
//      liveness is still bound after the question, and whether its session still answers (`confirm`).
//   y  A SECOND process (liveness on) that makes the same call (same run, same call id) while X is alive: with X's session
//      open it must be refused (X's claim names a live process); a body run beside X's is a second effect.
//
// The effects table is `ar8_effects` (no unique constraint: a second effect is a second row).
import { writeFileSync, renameSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { z } from 'zod';
import { armFixtureWatchdog } from './watchdog.js';
import { helperPool } from '../../../../test/support/pg-admin.js';
import { createMockModel, countToolResults, toolCallResult, finalTextResult } from '../mock.js';

armFixtureWatchdog(120_000);
const cfg = JSON.parse(process.argv[2]!) as { mode: 'x' | 'y'; root?: string; db: string; bodyMs?: number; claimTtlMs?: number; item?: any; t0?: number; result: string };
const here = dirname(fileURLToPath(import.meta.url));
const root = cfg.root ?? join(here, '..', '..', '..', '..');
const src = (p: string) => import(pathToFileURL(join(root, 'packages', 'durable', 'src', p)).href);
const D: any = await src('index.ts');
const { PostgresStorage } = await src('postgres-storage.ts');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const t0 = cfg.t0 ?? Date.now();
const at = () => Date.now() - t0;

const pool = helperPool(cfg.db, 2);
await pool.query('CREATE TABLE IF NOT EXISTS ar8_effects (id bigserial PRIMARY KEY, pid int NOT NULL)');
const storage: any = new PostgresStorage({ connectionString: cfg.db });
storage.pool?.on?.('error', () => {});
const out: any = { mode: cfg.mode, pid: process.pid };
const finish = async (): Promise<never> => {
  writeFileSync(`${cfg.result}.p`, JSON.stringify(out)); renameSync(`${cfg.result}.p`, cfg.result);
  await storage.close?.().catch(() => {}); await pool.end().catch(() => {});
  process.exit(0);
};

const { durableTool } = await src('durable-tool.ts');
const pay = D.gnlTool({
  description: 'Charges an order.', inputSchema: z.object({ ref: z.string(), amount: z.number() }),
  execute: async () => {
    out.bodyStartMs = at();
    await sleep(cfg.bodyMs ?? 25_000);
    await pool.query('INSERT INTO ar8_effects (pid) VALUES ($1)', [process.pid]);
    return { paid: true };
  },
} as any, { sideEffect: true, claimTtlMs: cfg.claimTtlMs ?? 2000 } as any);
/** The direct call: run B's call `call-B`, through the store's journal (a claim naming this process's liveness). */
const callB = () => Promise.resolve()
  .then(() => durableTool(pay, { journal: storage.runs, runId: 'B' } as any, 'pay').execute!({ ref: 'F-9', amount: 50 }, { toolCallId: 'call-B' } as any))
  .then((r: any) => { out.run = `returned ${JSON.stringify(r)}`; }, (e: any) => { out.run = `threw ${e?.name}`; });

if (cfg.mode === 'y') {
  await callB();
  await finish();
}

// ---- mode x ----
out.boundAtStart = !!D.livenessFor(storage.runs);
const question = D.declareInDoubtNotDone(storage.runs, cfg.item, { by: 'ar8' }).then((r: unknown) => { out.answer = String(r); out.answerEndMs = at(); }, (e: any) => { out.answer = `threw ${e?.name}`; out.answerEndMs = at(); });
const { scopeOf } = await src('store-scope.ts');
const claimSeen = (async () => { // B's claim: its call row appears in the store (`tool_calls`, read as the engine reads it)
  const sc = await scopeOf(storage.runs, 'a-question-in-flight-beside-a-claim');
  for (let i = 0; i < 4000 && out.claimSeenMs === undefined; i++) {
    const r = await sc.store.toolCalls.listRunCalls({ ...sc.at, runId: 'B' } as never).catch(() => undefined);
    if (r?.length) out.claimSeenMs = at();
    await sleep(15);
  }
})();
for (let i = 0; i < 4000 && !D.livenessFor(storage.runs) && out.answerEndMs === undefined; i++) await sleep(3);
out.questionBoundAtMs = D.livenessFor(storage.runs) ? at() : undefined;
const run = callB();
await question;
out.claimBeforeAnswerEnd = out.claimSeenMs !== undefined && out.claimSeenMs < out.answerEndMs;
out.bodyBeforeAnswerEnd = out.bodyStartMs !== undefined && out.bodyStartMs < out.answerEndMs;
const l = D.livenessFor(storage.runs);
out.boundAfterAnswer = !!l;
out.sessionAnswers = l ? await l.confirm(0).catch(() => false) : false;
await writeProgress();
await run; await claimSeen.catch(() => {});
out.boundAtEnd = !!D.livenessFor(storage.runs);
await finish();

/** A first copy of the result while B's body is still running: the test reads the state at the question's end. */
async function writeProgress(): Promise<void> {
  writeFileSync(`${cfg.result}.mid`, JSON.stringify(out));
}
