// Captures the journals `a-terminal-run-journals-018.json` holds: what 0.18.0 leaves behind for a run (and for a
// queue job's run) that ended completed, failed or canceled and holds a `failed` side-effecting record. It runs
// against a checkout of main @ 7cfef901 (0.18.0), built (`dist/`), on a Postgres server:
//
//   GNL_PG_URL=postgres://…/postgres node --import <tsx loader> packages/durable/test/fixtures/a-terminal-run-capture-018.ts <main checkout> <out.json>
//
// A state that needs a process death (failed after step 3's model call was recorded) is built by two
// processes: the first is SIGKILLed in step 3's model call, the second continues and 0.18 refuses it.
// Every other state is built in one process. The rows are dumped table by table, exactly as 0.18 wrote them.
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { terminalScenario, PROMPT, MAX_STEPS, type TerminalCfg } from './a-terminal-run-scenario.js';

interface Child { main: string; url: string; kind: 'run' | 'job'; runId: string; cfg: TerminalCfg; after?: 'cancel'; afterThrow?: boolean; maxAttempts?: number; cancelInHandler?: boolean; out: string }

async function child(a: Child): Promise<void> {
  const rq = createRequire(join(a.main, 'packages', 'durable', 'package.json'));
  const imp = (p: string) => import(pathToFileURL(join(a.main, 'packages', p)).href);
  const D = await imp('durable/dist/index.js');
  const { PostgresStorage } = await imp('durable/dist/postgres-storage.js');
  const z = rq('zod').z ?? rq('zod');
  const S = terminalScenario(D, z, a.cfg);
  const storage = new PostgresStorage({ connectionString: a.url });
  storage.pool?.on?.('error', () => {});
  await storage.init?.();
  const journal = storage.runs;
  const info: Record<string, unknown> = {};
  if (a.kind === 'run') {
    try { await D.runDurable({ runId: a.runId, journal, model: S.model, tools: S.tools, prompt: PROMPT, maxSteps: MAX_STEPS }); } catch { /* the run's own failure */ }
    if (a.after === 'cancel') await D.cancelAgentRun(journal, a.runId, { reason: 'captured' });
  } else {
    const Q = await imp('queue/dist/index.js');
    const id = await Q.enqueue(storage.work, 'pay', {});
    const worker = Q.createWorker(storage, {
      pay: async (_p: unknown, ctx: any) => {
        await ctx.run({ model: S.model, tools: S.tools, prompt: PROMPT, maxSteps: MAX_STEPS });
        if (a.cancelInHandler) await D.cancelAgentRun(journal, ctx.runId, { reason: 'captured' });
        if (a.afterThrow) throw new Error('after-run failure');
      },
    }, { maxAttempts: a.maxAttempts ?? 1 });
    await worker.drain();
    info.jobId = id;
  }
  const { writeFileSync: w } = await import('node:fs');
  w(a.out, JSON.stringify(info));
  await storage.close?.();
  process.exit(0);
}

const arg = process.argv[2];
if (arg === '--child') await child(JSON.parse(process.argv[3]!) as Child);
else {
  const [main, outFile] = [process.argv[2]!, process.argv[3]!];
  const base = process.env.GNL_PG_URL!;
  const pgPath = createRequire(join(main, 'packages', 'durable', 'package.json')).resolve('pg');
  const pg: any = createRequire(import.meta.url)(pgPath);
  const admin = async (sql: string) => { const c = new pg.Client({ connectionString: base }); await c.connect(); try { return await c.query(sql); } finally { await c.end(); } };
  const dir = mkdtempSync(join(tmpdir(), 'gnl-capture-018-'));
  const spawnChild = (a: Child) => new Promise<void>((res) => {
    const ch = spawn(process.execPath, [...process.execArgv, process.argv[1]!, '--child', JSON.stringify(a)], { stdio: ['ignore', 'ignore', 'inherit'] });
    setTimeout(() => { try { process.kill(ch.pid!, 'SIGKILL'); } catch { /* gone */ } }, 80_000).unref();
    ch.once('exit', () => res());
  });
  const states: Record<string, { runId: string; jobId?: string; tables: Record<string, unknown[]> }> = {};
  const specs: Array<{ name: string; kind: 'run' | 'job'; cfg: (d: string) => TerminalCfg; twice?: boolean; after?: 'cancel'; afterThrow?: boolean; maxAttempts?: number; cancelInHandler?: boolean }> = [
    { name: 'completed', kind: 'run', cfg: () => ({}) },
    { name: 'failed-consumed', kind: 'run', cfg: (d) => ({ killMarker: join(d, 'killed') }), twice: true },
    { name: 'failed-open', kind: 'run', cfg: () => ({ outageAt2: true }), twice: true },
    { name: 'canceled', kind: 'run', cfg: () => ({ stop: 'suspend' }), after: 'cancel' },
    { name: 'job-completed', kind: 'job', cfg: () => ({}), afterThrow: true, maxAttempts: 1 },
    { name: 'job-failed-consumed', kind: 'job', cfg: () => ({ outageAt3: true }), maxAttempts: 2 },
    { name: 'job-failed-open', kind: 'job', cfg: () => ({ outageAt2: true }), maxAttempts: 2 },
    { name: 'job-canceled', kind: 'job', cfg: () => ({ stop: 'suspend' }), cancelInHandler: true, afterThrow: true, maxAttempts: 1 },
  ];
  try {
    for (const s of specs) {
      const dbName = `t4_capture_${process.pid}_${s.name.replace(/-/g, '_')}`;
      await admin(`CREATE DATABASE ${dbName}`);
      try {
        const u = new URL(base); u.pathname = `/${dbName}`;
        const runId = s.kind === 'run' ? `t4-${s.name}` : 'unused';
        const out = join(dir, `${s.name}.json`);
        const a: Child = { main, url: u.toString(), kind: s.kind, runId, cfg: s.cfg(dir), out, ...(s.after ? { after: s.after } : {}), ...(s.afterThrow ? { afterThrow: true } : {}), ...(s.maxAttempts ? { maxAttempts: s.maxAttempts } : {}), ...(s.cancelInHandler ? { cancelInHandler: true } : {}) };
        await spawnChild(a);
        if (s.twice) await spawnChild(a);
        const info = JSON.parse((await import('node:fs')).readFileSync(out, 'utf8').toString() || '{}');
        const dc = new pg.Client({ connectionString: u.toString() }); await dc.connect();
        const names: string[] = (await dc.query(`SELECT tablename FROM pg_tables WHERE schemaname='public' ORDER BY tablename`)).rows.map((r: any) => r.tablename);
        const tables: Record<string, unknown[]> = {};
        for (const t of names) { const rows = (await dc.query(`SELECT row_to_json(x) AS j FROM ${t} x`)).rows.map((r: any) => r.j); if (rows.length) tables[t] = rows; }
        await dc.end();
        states[s.name] = { runId: s.kind === 'job' ? `job:${info.jobId}` : runId, ...(info.jobId ? { jobId: info.jobId } : {}), tables };
      } finally { await admin(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`).catch(() => {}); }
    }
    writeFileSync(outFile, JSON.stringify({ capturedOn: 'main @ 7cfef901 (0.18.0)', states }, null, 1));
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
