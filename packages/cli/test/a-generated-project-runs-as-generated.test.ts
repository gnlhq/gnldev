// A project made by `gnl init` works as generated, in every preset and identity (CHANGELOG 0.19, Fixed: "A project
// made by `gnl init` works as generated in every preset and identity (`@gnldev/cli`)": preset critical refused every
// `charge-demo` run; under `subjects: 'end-users'` every job failed and was dead-lettered).
//
// For preset assistant / headless / critical × identity internal / end-users, on SQLite (the generated store): the
// project is scaffolded into a temp dir whose node_modules link this repository's packages, then, in processes of
// their own (tsx, as `pnpm worker` runs them):
//   - a driver that imports the GENERATED gnl.config.ts runs the demo agent `charge-demo` (its mock model calls the
//     side-effecting `chargeOrder`) and the generated workflow `checkout`, and enqueues one `summarize` job;
//   - the GENERATED worker (`src/jobs/index.ts`, unchanged) drains it.
// The workflow and the worker are the files `gnl add workflow` and `gnl add job` write (the built CLI, `pnpm -r build`).
// Green means: the agent run completes with the tool's call succeeded, the workflow completes with its output, the
// job's run completes and the job is not dead-lettered.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import { scaffold } from '../src/scaffold.js';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const TSX = join(REPO, 'node_modules', '.bin', 'tsx');
const CLI = join(REPO, 'packages', 'cli', 'dist', 'cli.js');
const PRESETS = ['assistant', 'headless', 'critical'] as const;
const IDENTITIES = ['internal', 'end-users'] as const;

function findInstalled(name: string): string | undefined {
  const roots = [join(REPO, 'node_modules'), ...readdirSync(join(REPO, 'packages')).map((p) => join(REPO, 'packages', p, 'node_modules'))];
  for (const r of roots) if (existsSync(join(r, name, 'package.json'))) return join(r, name);
  return undefined;
}

let base: string;
beforeAll(() => {
  base = mkdtempSync(join(tmpdir(), 'gnl-generated-runs-'));
  const nm = join(base, 'node_modules');
  mkdirSync(join(nm, '@gnldev'), { recursive: true });
  for (const p of readdirSync(join(REPO, 'packages'))) {
    const pj = join(REPO, 'packages', p, 'package.json');
    if (!existsSync(pj)) continue;
    const name = JSON.parse(readFileSync(pj, 'utf8')).name as string;
    if (name?.startsWith('@gnldev/')) symlinkSync(join(REPO, 'packages', p), join(nm, name), 'dir');
  }
  for (const dep of ['ai', 'zod', 'hono', '@hono/node-server', '@ai-sdk/provider', '@ai-sdk/provider-utils', '@ai-sdk/openai', '@ai-sdk/anthropic', '@ai-sdk/openai-compatible']) {
    const at = findInstalled(dep);
    if (!at) continue;
    mkdirSync(dirname(join(nm, dep)), { recursive: true });
    symlinkSync(at, join(nm, dep), 'dir');
  }
});
afterAll(() => { if (base) rmSync(base, { recursive: true, force: true }); });

// The driver: test code, written next to the generated files; it changes none of them.
const DRIVER = `
import { createGnl, user } from '@gnldev/durable';
import { enqueue } from '@gnldev/queue';
import config from './gnl.config.js';
const gnl = createGnl(config);
const out: Record<string, unknown> = {};
const me = user('me');
try {
  const r = await gnl.run('charge-demo', { workKey: 'order-42', caller: me, prompt: 'charge order 42' } as never) as any;
  const listed = (await config.storage!.runs.listRuns({ limit: 100 } as never)).items.find((x: any) => x.runId === r.runId) as any;
  out.agent = { runId: r.runId, status: listed?.status, text: r.text, interrupts: r.interrupts?.length ?? 0, toolResults: (r.steps ?? []).flatMap((s: any) => s.toolResults ?? []).map((t: any) => t.toolName) };
} catch (e) { out.agent = { error: String((e as Error)?.message ?? e) }; }
try {
  const w = await gnl.runWorkflow('checkout', { orderId: '42' } as never, { workKey: 'order-42-checkout', caller: me } as never) as any;
  const all = (await config.storage!.runs.listRuns({ limit: 100 } as never)).items as any[];
  out.workflow = { output: w.output, runs: all.filter((x) => x.runId !== (out.agent as any)?.runId).map((x) => ({ runId: x.runId, status: x.status })) };
} catch (e) { out.workflow = { error: String((e as Error)?.message ?? e) }; }
const storage = config.storage!;
const jobId = await enqueue(storage.work, 'summarize', { text: 'hello world' }, { id: 'sum-1', caller: me } as never);
out.jobId = jobId;
console.log(JSON.stringify(out));
process.exit(0);
`;
const PROBE = `
import { readRunOutcome } from '@gnldev/durable';
import config from './gnl.config.js';
const runs = await config.storage!.runs.listRuns({ limit: 100 } as never);
const job = runs.items.find((r: any) => /sum-1/.test(r.runId));
const outcome = job ? await readRunOutcome(config.storage!.runs as never, job.runId) : undefined;
console.log(JSON.stringify({ job: job ? { runId: job.runId, status: job.status } : null, outcome }));
process.exit(0);
`;

function tsx(cwd: string, file: string): { code: number | null; out: string; err: string } {
  const r = spawnSync(TSX, [file], { cwd, encoding: 'utf8', timeout: 90_000, env: { ...process.env, NODE_ENV: 'development' } });
  return { code: r.status, out: r.stdout, err: r.stderr };
}
const lastJson = (s: string) => JSON.parse(s.trim().split('\n').filter((l) => l.startsWith('{')).pop() ?? 'null');

describe('a generated project runs its demo agent, its workflow and a job, as generated', () => {
  for (const preset of PRESETS) {
    for (const identity of IDENTITIES) {
      it(`preset ${preset}, identity ${identity}`, async () => {
        const dir = join(base, `${preset}-${identity}`);
        scaffold(dir, { name: 'demo', answers: { preset, identity, store: 'sqlite', serving: 'dev' } as never });
        // The workflow and the job worker are what `gnl add workflow` and `gnl add job` generate (the built CLI).
        for (const feature of ['workflow', 'job']) {
          const a = spawnSync(process.execPath, [CLI, 'add', feature], { cwd: dir, encoding: 'utf8', input: '', timeout: 60_000 });
          expect(a.status, `gnl add ${feature}: ${a.stdout}${a.stderr}`).toBe(0);
        }
        expect(readFileSync(join(dir, 'gnl.config.ts'), 'utf8')).toContain(`preset: '${preset}'`);
        expect(existsSync(join(dir, 'src/jobs/index.ts'))).toBe(true);
        writeFileSync(join(dir, 'zz-drive.ts'), DRIVER);
        writeFileSync(join(dir, 'zz-probe.ts'), PROBE);
        const d = tsx(dir, 'zz-drive.ts');
        const got = lastJson(d.out);
        expect(got, `driver: ${d.err.slice(-2000)}`).not.toBeNull();
        expect(got.agent, JSON.stringify(got.agent)).toMatchObject({ status: 'completed', interrupts: 0 });
        expect(got.agent.toolResults).toContain('chargeOrder');
        expect(got.workflow, JSON.stringify(got.workflow)).toMatchObject({ output: { orderId: '42', reserved: true, charged: 42, ok: true } });
        // The workflow's run (the only other run so far) reads `completed`.
        expect(got.workflow.runs, JSON.stringify(got.workflow.runs)).toHaveLength(1);
        expect(got.workflow.runs[0].status).toBe('completed');

        // The generated worker, unchanged, in a process of its own, drains the job.
        const worker = spawn(TSX, ['src/jobs/index.ts'], { cwd: dir, env: { ...process.env, NODE_ENV: 'development' }, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
        // `tsx` is a launcher: the worker is its child. The worker is the leader of a process group of its own, and the whole group ends below.
        let wErr = '';
        worker.stderr.on('data', (b) => { wErr += String(b); });
        let probe: any;
        try {
          const until = Date.now() + 60_000;
          do {
            await new Promise((r) => setTimeout(r, 500));
            probe = lastJson(tsx(dir, 'zz-probe.ts').out);
          } while (Date.now() < until && !['completed', 'failed', 'canceled'].includes(probe?.job?.status));
        } finally {
          // The whole group (the launcher and the node process it started), also when the wait above or an assertion fails.
          try { process.kill(-worker.pid!, 'SIGKILL'); } catch { worker.kill('SIGKILL'); }
        }
        expect(probe?.job, `worker stderr: ${wErr.slice(-2000)}`).toMatchObject({ status: 'completed' });
        expect(probe.outcome, JSON.stringify(probe.outcome)).toMatchObject({ status: 'completed' });
      }, 240_000);
    }
  }
});
