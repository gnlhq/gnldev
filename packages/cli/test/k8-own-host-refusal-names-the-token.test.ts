// The own-host scaffold's refusal tells the person where the token lives (decision K-8, ruling W5).
//
// Started with its own start command and the token removed from `.env`, the project exits non-zero with ONE refusal line.
// That line must name the exit that the scaffold set up — `GNL_ADMIN_TOKEN` in the project's `.env` — as well as the
// opt-in `allowOpenAccess`, so that a person who deployed without the value knows what to set. (The first test file for
// this scaffold, k8-own-host-project-start.test.ts, pins that it starts with the token and exits without a stack trace.)
//
// Real child process, minimal environment, exact process-group kill.
//
// PROPOSED SURFACE: none beyond the decision.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, existsSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { scaffold } from '../src/scaffold.js';
import { DEFAULT_ANSWERS } from '../src/init-answers.js';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
let base: string;
let dir: string;
let token: string;
const children: ChildProcess[] = [];

function findInstalled(name: string): string | undefined {
  const roots = [join(REPO, 'node_modules'), ...readdirSync(join(REPO, 'packages')).map((p) => join(REPO, 'packages', p, 'node_modules'))];
  return roots.map((r) => join(r, name)).find((x) => existsSync(join(x, 'package.json')));
}
const freePort = () => new Promise<number>((res) => { const s = createServer(); s.listen(0, '127.0.0.1', () => { const p = (s.address() as { port: number }).port; s.close(() => res(p)); }); });

/** Minimal environment: nothing exported by the user's shell, only what a process needs to run. */
const cleanEnv = (extra: Record<string, string> = {}): NodeJS.ProcessEnv => ({
  PATH: `${join(REPO, 'node_modules', '.bin')}:${process.env.PATH ?? ''}`,
  HOME: process.env.HOME ?? '/tmp',
  ...extra,
});
const startCommand = (): string => JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).scripts.start as string;

function run(env: NodeJS.ProcessEnv) {
  const child = spawn('sh', ['-c', startCommand()], { cwd: dir, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
  children.push(child);
  let out = ''; let err = '';
  child.stdout!.on('data', (c) => { out += c; });
  child.stderr!.on('data', (c) => { err += c; });
  const exited = new Promise<number | null>((res) => child.on('exit', (code) => res(code)));
  return { child, out: () => out, err: () => err, exited };
}
const stop = (c: ChildProcess) => { try { if (c.pid && c.exitCode === null) process.kill(-c.pid, 'SIGTERM'); } catch { /* already gone */ } };

beforeAll(() => {
  base = mkdtempSync(join(tmpdir(), 'gnl-k8-own-'));
  const nm = join(base, 'node_modules');
  mkdirSync(join(nm, '@gnldev'), { recursive: true });
  for (const p of readdirSync(join(REPO, 'packages'))) {
    const pj = join(REPO, 'packages', p, 'package.json');
    if (!existsSync(pj)) continue;
    const name = JSON.parse(readFileSync(pj, 'utf8')).name as string;
    if (name?.startsWith('@gnldev/')) symlinkSync(join(REPO, 'packages', p), join(nm, name), 'dir');
  }
  for (const dep of ['ai', 'zod', 'hono', '@hono/node-server', '@ai-sdk/provider', '@ai-sdk/openai', '@ai-sdk/anthropic', '@ai-sdk/openai-compatible', 'tsx']) {
    const at = findInstalled(dep);
    if (!at) continue;
    mkdirSync(dirname(join(nm, dep)), { recursive: true });
    symlinkSync(at, join(nm, dep), 'dir');
  }
  dir = join(base, 'own');
  scaffold(dir, { name: 'demo', answers: { ...DEFAULT_ANSWERS, serving: 'own' }, host: 'hono', hostMode: 'own' });
  token = /^GNL_ADMIN_TOKEN=(.+)$/m.exec(readFileSync(join(dir, '.env'), 'utf8'))?.[1]?.trim() ?? '';
}, 120_000);
afterAll(() => { for (const c of children) stop(c); if (base) rmSync(base, { recursive: true, force: true }); });


describe('the own-host project started without its token', () => {
  it('the single-line refusal names GNL_ADMIN_TOKEN, the project .env and allowOpenAccess', async () => {
    const original = readFileSync(join(dir, '.env'), 'utf8');
    writeFileSync(join(dir, '.env'), original.split('\n').filter((l) => !l.startsWith('GNL_ADMIN_TOKEN=')).join('\n'));
    try {
      const p = run(cleanEnv({ PORT: String(await freePort()) }));
      const code = await Promise.race([p.exited, new Promise<'timeout'>((r) => setTimeout(() => r('timeout'), 40_000))]);
      stop(p.child);
      expect(code, `it did not exit (stdout: ${p.out().slice(0, 300)})`).not.toBe('timeout');
      expect(code).not.toBe(0);
      const lines = (p.err() + '\n' + p.out()).split('\n');
      const refusal = lines.find((l) => l.includes('allowOpenAccess'));
      expect(refusal, `no refusal line naming allowOpenAccess:\n${lines.slice(0, 12).join('\n')}`).toBeDefined();
      expect(refusal, 'the refusal line does not name the token variable').toContain('GNL_ADMIN_TOKEN');
      expect(refusal, "the refusal line does not say where the token lives (the project's .env)").toContain('.env');
    } finally { writeFileSync(join(dir, '.env'), original); }
  }, 60_000);
});
