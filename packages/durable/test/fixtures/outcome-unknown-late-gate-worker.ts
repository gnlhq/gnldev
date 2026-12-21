// One turn of a "late gate" scenario (ruling R1) in its own OS process: a side-effecting `pay` whose call
// carries a dead attempt meets a question that was NOT there when the attempt started — the run became
// tainted, a guard now asks, the tool now asks for confirmation, or a repeat of the same work now stands
// on the thread. The effect is an INSERT into a table with no unique constraint, tagged with the run.
//
//   argv[2]: JSON {
//     db, result, runId, threadId?,
//     gate: 'taint' | 'guard' | 'confirm' | 'duplicate',
//     gateActive: boolean,            // whether the gate exists in this process (it arrives after the crash)
//     recover: 'none' | 'throw' | 'bad',
//     crash: 'after' | 'none',        // SIGKILL of this process's own pid right after the effect
//     approvals?: Record<string, boolean>,
//   }
import { writeReady } from './write-ready.js';
import { armFixtureWatchdog } from './watchdog.js';
import { helperPool } from '../../../../test/support/pg-admin.js';
import { runDurable, gnlTool, markRunTainted } from '../../src/index.js';
import { PostgresStorage } from '../../src/postgres-storage.js';
import { z } from 'zod';

armFixtureWatchdog(60_000);

/** Kept in step with the test's own constant. */
const LATE_GATE_EFFECTS = 'outcome_unknown_late_gate_effects';
const cfg = JSON.parse(process.argv[2]!) as {
  db: string; result: string; runId: string; threadId?: string;
  gate: 'taint' | 'guard' | 'confirm' | 'duplicate'; gateActive: boolean;
  recover: 'none' | 'throw' | 'bad'; crash: 'after' | 'none'; approvals?: Record<string, boolean>;
};
const pool = helperPool(cfg.db, 2);
await pool.query(`CREATE TABLE IF NOT EXISTS ${LATE_GATE_EFFECTS} (id bigserial PRIMARY KEY, run text NOT NULL, pid int NOT NULL)`);
const storage: any = new PostgresStorage({ connectionString: cfg.db });
storage.pool?.on?.('error', () => {});
await storage.init?.();

// The run became tainted after the crash: untrusted content reached it through another call (a processor,
// a thread's taint) — `markRunTainted` is the public way that happens.
if (cfg.gate === 'taint' && cfg.gateActive) await markRunTainted(storage.runs, cfg.runId, { toolCallId: 'late-fetch', toolName: 'fetchPage', source: 'tool' });

const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 1, text: 1, reasoning: undefined } };
const model: any = {
  specificationVersion: 'v3', provider: 'scripted', modelId: 'late-gate', supportedUrls: {},
  doGenerate: async ({ prompt }: any) => ((prompt ?? []).filter((m: any) => m.role === 'tool').length === 0
    ? { content: [{ type: 'tool-call', toolCallId: 'call-pay', toolName: 'pay', input: JSON.stringify({ order: 'A-1' }) }], finishReason: { unified: 'tool-calls', raw: 'tool-calls' }, usage, warnings: [] }
    : { content: [{ type: 'text', text: 'paid' }], finishReason: { unified: 'stop', raw: 'stop' }, usage, warnings: [] }),
};
// A recover() that cannot answer: the provider is unreachable (throws), or it answers in a shape gnl cannot read.
const recover = cfg.recover === 'throw' ? { recover: async () => { throw new Error('provider unreachable'); } }
  : cfg.recover === 'bad' ? { recover: async () => ({ ok: true }) as any } : {};
const pay = gnlTool({
  description: 'Charges an order.', inputSchema: z.object({ order: z.string() }),
  execute: async () => {
    await pool.query(`INSERT INTO ${LATE_GATE_EFFECTS} (run, pid) VALUES ($1, $2)`, [cfg.runId, process.pid]);
    if (cfg.crash === 'after') { process.kill(process.pid, 'SIGKILL'); await new Promise(() => {}); }
    return { paid: true };
  },
} as any, { sideEffect: true, ...recover, ...(cfg.gate === 'confirm' && cfg.gateActive ? { confirm: true } : {}) } as any);
const guard = cfg.gate === 'guard' && cfg.gateActive
  ? async ({ toolName }: { toolName: string }) => (toolName === 'pay' ? { action: 'require-approval' as const, reason: 'payments need a person since today' } : { action: 'allow' as const })
  : undefined;
// The repeat question is the thread's: another run of the same conversation paid the same order.
const limits = cfg.gate === 'duplicate' ? { sideEffectDuplicates: { action: 'suspend', scope: 'thread' } } : undefined;

let out: Record<string, unknown>;
try {
  const r: any = await runDurable({
    runId: cfg.runId, journal: storage.runs, model, tools: { pay }, prompt: 'pay order A-1',
    ...(cfg.threadId ? { threadId: cfg.threadId } : {}), ...(guard ? { guard } : {}), ...(limits ? { limits } : {}),
    ...(cfg.approvals ? { approvals: cfg.approvals } : {}),
  } as any);
  out = { ok: true, text: r?.text, interrupts: (r?.interrupts ?? []).map((i: any) => ({ toolCallId: i.toolCallId, needs: i.needs, reason: String(i.reason ?? '').slice(0, 300) })) };
} catch (e: any) {
  out = { ok: false, name: e?.name, code: e?.code, message: String(e?.message ?? e).slice(0, 400) };
}
writeReady(cfg.result, JSON.stringify(out));
await storage.close?.().catch(() => {});
await pool.end().catch(() => {});
process.exit(0);
