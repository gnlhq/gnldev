// The operator of the H1 mixed-version matrix (K-1, AL3), on the @gnldev/durable source of the checkout `root`: opens
// the store as `gnl pending` does (its own process liveness bound), lists the pending work and — for `op: 'not-done'` —
// answers the run's call "it did not run" (declareInDoubtNotDone; on a version without that answer — 0.18 — it reports
// 'unavailable'). `killBeforeAnswer`: SIGKILL (exact pid) right before the answer's first write reaches the store.
//
//   argv[2]: JSON { root?, db, runId, op: 'look' | 'not-done', killBeforeAnswer?, result }
//   result:  { listed: number, record?: {status, concludedDead, declaredNotDone}, answer?: string }
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { writeReady } from './write-ready.js';
import { hookCalls, dieNow } from './hook-writes.js';
import { armFixtureWatchdog } from './watchdog.js';

armFixtureWatchdog(60_000);
const cfg = JSON.parse(process.argv[2]!) as { root?: string; db: string; runId: string; op: 'look' | 'not-done'; killBeforeAnswer?: boolean; result: string };
const here = dirname(fileURLToPath(import.meta.url));
const root = cfg.root ?? join(here, '..', '..', '..', '..');
const src = (p: string) => import(pathToFileURL(join(root, 'packages', 'durable', 'src', p)).href);
const D: any = await src('index.ts');
const { PostgresStorage } = await src('postgres-storage.ts');

const storage: any = new PostgresStorage({ connectionString: cfg.db });
storage.pool?.on?.('error', () => {});
await storage.init?.();
if (D.livenessFor && D.storeLiveness && !D.livenessFor(storage.runs)) await D.storeLiveness(storage.runs, { own: () => storage.processLiveness?.() });
const out: Record<string, unknown> = {};
try {
  const pw = await D.pendingWork(storage.runs);
  const item = pw.inDoubt.find((c: any) => c.runId === cfg.runId);
  out.listed = pw.inDoubt.filter((c: any) => c.runId === cfg.runId).length;
  const r = item?.record ?? (await storage.runs.get((await storage.runs.listKeys(`${cfg.runId}:tool:`))[0] ?? ''));
  out.record = r ? { status: r.status, concludedDead: r.concludedDead !== undefined, declaredNotDone: r.declaredNotDone !== undefined } : undefined;
  if (cfg.op === 'not-done') {
    if (!item) out.answer = 'not listed';
    else if (typeof D.declareInDoubtNotDone !== 'function') out.answer = 'unavailable';
    else {
      // `killBeforeAnswer`: the answer's first write kills this process (the shared in-place hook, hook-writes.ts: a Proxy
      // has no store port) — a journal write on a 0.18 checkout, the store's toolCalls.declareNotRun here.
      if (cfg.killBeforeAnswer) {
        let storeScope: ((g: unknown, w: string) => Promise<{ store: unknown }>) | undefined;
        try { storeScope = (await src('store-scope.ts')).scopeOf; } catch { /* a checkout with no store layer (0.18): the journal only */ }
        await hookCalls(storage.runs, (call, next) => (call.write && call.op !== 'incrBy' && call.op !== 'deletePrefix' && call.op !== 'beginRun' ? dieNow() : next()), storeScope ? { scopeOf: storeScope } : {});
      }
      const journal = storage.runs;
      out.answer = String(await D.declareInDoubtNotDone(journal, item, { by: 'operator-h1' }));
    }
  }
} catch (e: any) { out.error = String(e?.message ?? e).slice(0, 300); }
writeReady(cfg.result, JSON.stringify(out));
await storage.close?.().catch(() => {});
process.exit(0);
