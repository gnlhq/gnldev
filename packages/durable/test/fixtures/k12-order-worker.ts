// K-12 round 4 (K12-28): one process of the "a twin that appeared since" scenario. Runs ONE run with a side-effecting tool `pay`
// declared for the semantic duplicate layer, on a SQLite file, a Postgres database or a MySQL database, writes what the run
// answered to `result` and exits. The tool's effect is a line appended to a file (synchronous: it is on disk before any SIGKILL
// that follows it). The older K-12 worker (semantic-in-doubt-worker.ts) opens SQLite and Postgres only.
//
//   argv[2]: JSON {
//     store: 'sqlite' | 'pg' | 'mysql'; db: file path or connection URL; effects; result
//     runId, threadId, resourceId, ref    the run and the call it makes (`pay({ ref, amount: 50 })`)
//     confirm?       the tool asks its requester to confirm before it runs; the run's caller is its user
//     start?: false  continue the run (`resumeRun`) instead of starting it; approvals?: the approvals map
//     body:          ok | hold | die-after-effect
//     channel?       the run's channel (the cross-channel identity layer: another channel's twin is named as such)
//     policy?        'block' | 'suspend-nosem': the duplicate policy without the semantic layer (K12-35); default: `suspend` with it
//     dupTtlMs?      the duplicate policy's `ttlMs` (K12-36: a stale marker older than it is takeable by another call)
//     holdReady/holdRelease   ('hold') write `holdReady` (this pid) once the effect landed, then wait for the file `holdRelease`
//   }
import { appendFileSync, existsSync } from 'node:fs';
import { z } from 'zod';
import { armFixtureWatchdog } from './watchdog.js';
import { writeReady } from './write-ready.js';
import { runDurable, resumeRun, user, gnlTool } from '../../src/index.js';
import { SqliteStorage } from '../../src/sqlite-storage.js';
import { PostgresStorage } from '../../src/postgres-storage.js';
import { MysqlStorage } from '../../src/mysql-storage.js';
import { createMockModel, countToolResults, toolCallResult, finalTextResult } from '../mock.js';

armFixtureWatchdog(90_000);
const cfg = JSON.parse(process.argv[2]!) as {
  store: 'sqlite' | 'pg' | 'mysql'; db: string; effects: string; result: string; runId: string; threadId: string; resourceId: string; ref: string;
  channel?: string; policy?: 'block' | 'suspend-nosem'; dupTtlMs?: number; confirm?: boolean; start?: boolean; approvals?: Record<string, boolean>; body: 'ok' | 'hold' | 'die-after-effect'; holdReady?: string; holdRelease?: string;
};
const waitForFile = async (p: string): Promise<void> => { while (!existsSync(p)) await new Promise((r) => setTimeout(r, 3)); };
// Every text is "the same" to this embedder: only the deterministic rules and the declared identity decide.
const embed = async (texts: string[]): Promise<number[][]> => texts.map(() => new Array(32).fill(0).map((_, i) => (i === 0 ? 1 : 0)));

const pay = gnlTool({
  description: 'Charges an order.', inputSchema: z.object({ ref: z.string(), amount: z.number() }),
  execute: async () => {
    appendFileSync(cfg.effects, `${cfg.runId} ${process.pid} ${Date.now()}\n`);
    if (cfg.body === 'die-after-effect') { process.kill(process.pid, 'SIGKILL'); await new Promise(() => {}); }
    if (cfg.body === 'hold') { writeReady(cfg.holdReady!, String(process.pid)); await waitForFile(cfg.holdRelease!); }
    return { paid: true };
  },
} as any, { sideEffect: true, semanticIdentity: { keys: ['ref'], amountFields: ['amount'] }, ...(cfg.confirm ? { confirm: true } : {}) } as any);
const ttl = cfg.dupTtlMs !== undefined ? { ttlMs: cfg.dupTtlMs } : {};
const limits = cfg.policy === 'block' ? { sideEffectDuplicates: { action: 'block', scope: 'thread', ...ttl } }
  : cfg.policy === 'suspend-nosem' ? { sideEffectDuplicates: { action: 'suspend', scope: 'thread', ...ttl } }
  : { sideEffectDuplicates: { action: 'suspend', scope: 'thread', ...ttl, semantic: { embed, embedModelId: 'fake-embed', rules: true } } };
const model = createMockModel(async ({ prompt }: any) =>
  countToolResults(prompt) === 0 ? toolCallResult('pay', `call-${cfg.runId}`, { ref: cfg.ref, amount: 50 }) : finalTextResult('paid'));

const storage: any = cfg.store === 'sqlite' ? new SqliteStorage(cfg.db) : cfg.store === 'pg' ? new PostgresStorage({ connectionString: cfg.db }) : new MysqlStorage({ connectionString: cfg.db });
storage.pool?.on?.('error', () => {});
let out: Record<string, unknown>;
try {
  const common = { journal: storage.runs, model, tools: { pay }, limits, ...(cfg.channel ? { channel: cfg.channel } : {}), ...(cfg.approvals ? { approvals: cfg.approvals } : {}) };
  const r: any = cfg.start === false
    ? await resumeRun(cfg.runId, { ...common, caller: user(cfg.resourceId) } as any)
    : await runDurable({ ...common, runId: cfg.runId, prompt: 'pay', threadId: cfg.threadId, resourceId: cfg.resourceId, ...(cfg.confirm ? { caller: user(cfg.resourceId) } : {}) } as any);
  out = { ok: true, text: r?.text, interrupts: (r?.interrupts ?? []).map((i: any) => ({ toolName: i.toolName, toolCallId: i.toolCallId, needs: i.needs, reason: i.reason })) };
} catch (e: any) {
  out = { ok: false, name: e?.name, code: e?.code, message: String(e?.message ?? e).slice(0, 600) };
}
writeReady(cfg.result, JSON.stringify(out));
try { await storage.close?.(); } catch { /* best effort */ }
process.exit(0);
