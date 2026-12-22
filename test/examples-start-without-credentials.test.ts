// Every example under `examples/` that builds a door starts with NO credentials configured — or refuses with the standard
// one-message refusal, without a stack trace (decision K-8, ruling V1).
//
// Each example's entry is run the way its README says (`tsx src/<entry>.ts`), as a real child process, from a throw-away copy of
// the example (its `src/`, `package.json`, `tsconfig.json`, with the installed `node_modules` linked in) so nothing is
// written into the repository. The environment is minimal: no tokens, no API keys, no GNL_*, no ONCALL_*.
//
// "Starts" means: the process exits 0, or is still alive after it printed where it listens (several examples listen on a
// fixed port; a port that is already taken on the machine is reported by the OS only after the door was built, so
// EADDRINUSE counts as having started). A refusal that comes out as one message, with no stack frames, is accepted
// too. A raw stack trace, or any other crash, is not.
//
// `examples/oncall-triage` is the one expected RED today: its Studio mount has no `allowOpenAccess` beside the REST
// mount that has one, so with no `ONCALL_ADMIN` it crashes at start, although its README says that unset means open.
//
// PROPOSED SURFACE: none.
import { describe, it, expect, afterAll } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const tmp = mkdtempSync(join(tmpdir(), 'gnl-k8-examples-'));
const children: ChildProcess[] = [];
let runs = 0;
const stop = (c: ChildProcess) => { try { if (c.pid && c.exitCode === null && c.signalCode === null) process.kill(-c.pid, 'SIGTERM'); } catch { /* gone */ } };
afterAll(() => { for (const c of children) stop(c); rmSync(tmp, { recursive: true, force: true }); });

interface Outcome { kind: 'exited' | 'listening' | 'timeout'; code: number | null; text: string }
function runExample(example: string, entry: string): Promise<Outcome> {
  const src = join(REPO, 'examples', example);
  const dir = join(tmp, `${++runs}-${example}-${entry.replace(/\W+/g, '_')}`);
  cpSync(join(src, 'src'), join(dir, 'src'), { recursive: true });
  for (const f of ['package.json', 'tsconfig.json']) if (existsSync(join(src, f))) cpSync(join(src, f), join(dir, f));
  symlinkSync(join(src, 'node_modules'), join(dir, 'node_modules'), 'dir');
  const env: NodeJS.ProcessEnv = { PATH: `${join(src, 'node_modules', '.bin')}:${join(REPO, 'node_modules', '.bin')}:/usr/bin:/bin:${dirname(process.execPath)}`, HOME: tmp };
  const child = spawn('tsx', [entry], { cwd: dir, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
  children.push(child);
  let text = '';
  child.stdout!.on('data', (c) => { text += c; });
  child.stderr!.on('data', (c) => { text += c; });
  return new Promise((resolveOutcome) => {
    let done = false;
    const finish = (o: Outcome) => { if (done) return; done = true; clearInterval(poll); clearTimeout(limit); stop(child); resolveOutcome(o); };
    child.on('exit', (code) => finish({ kind: 'exited', code, text }));
    // Listening: it said where, and it is still alive a moment later.
    const poll = setInterval(() => {
      if (/https?:\/\/(localhost|127\.0\.0\.1):\d+/.test(text) && child.exitCode === null) {
        setTimeout(() => { if (child.exitCode === null && child.signalCode === null) finish({ kind: 'listening', code: null, text }); }, 1500);
        clearInterval(poll);
      }
    }, 200);
    const limit = setTimeout(() => finish({ kind: 'timeout', code: null, text }), 80_000);
  });
}

const STACK = /\n\s+at .*(:\d+:\d+|\(node:)/;
function started(o: Outcome): string | undefined {
  if (o.kind === 'listening') return undefined;
  if (o.kind === 'timeout') return `neither exited nor said where it listens within 80s:\n${o.text.slice(-600)}`;
  if (o.code === 0) return undefined;
  if (/EADDRINUSE/.test(o.text) && !/OpenAccessNotChosenError|refusing to start/.test(o.text)) return undefined;
  if (/refusing to start/.test(o.text) && !STACK.test(o.text.slice(o.text.indexOf('refusing to start')))) return undefined;
  return `exit ${o.code}:\n${o.text.slice(-900)}`;
}

const EXAMPLES: [string, string][] = [
  ['app', 'src/index.ts'],
  ['oncall-triage', 'src/index.ts'],
  ['react-client', 'src/server.ts'],
  ['mcp-server', 'src/index.ts'],
  ['showcase', 'src/demo.ts'],
  ['showcase', 'src/studio.ts'],
];

describe('examples that build a door start (or refuse with the standard message) with no credentials', () => {
  it.each(EXAMPLES)('examples/%s · tsx %s', async (example, entry) => {
    const problem = started(await runExample(example, entry));
    expect(problem, `examples/${example} (tsx ${entry}) did not start with no credentials configured`).toBeUndefined();
  }, 120_000);

  it('the list covers every example that builds a door (a new one must be added here)', async () => {
    const { readdirSync, readFileSync } = await import('node:fs');
    const door = /createRestApi|createStudioApp|createStudioApi|createChatRoute|createAguiRoute|createA2AServer|createMcpServer|serveMcp/;
    const walk = (d: string): string[] => readdirSync(d, { withFileTypes: true }).flatMap((f) => (f.name === 'node_modules' ? [] : f.isDirectory() ? walk(join(d, f.name)) : [join(d, f.name)]));
    const building = readdirSync(join(REPO, 'examples')).filter((e) => existsSync(join(REPO, 'examples', e, 'src')) && walk(join(REPO, 'examples', e, 'src')).some((f) => /\.tsx?$/.test(f) && door.test(readFileSync(f, 'utf8'))));
    expect(building.sort()).toEqual([...new Set(EXAMPLES.map(([e]) => e))].sort());
  });
});

describe('examples/oncall-triage: its README says unset means open', () => {
  it('starts with no ONCALL_ADMIN and says it is open (no refusal at all)', async () => {
    const o = await runExample('oncall-triage', 'src/index.ts');
    expect(o.text, 'the example refused to start although its README says that with no ONCALL_ADMIN it runs open').not.toMatch(/refusing to start|OpenAccessNotChosenError/);
    expect(started(o)).toBeUndefined();
  }, 120_000);
});
