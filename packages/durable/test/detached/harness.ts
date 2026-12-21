// Spawns detached-node.ts app processes and talks to them over HTTP. Real OS processes: SIGSTOP,
// SIGCONT, SIGKILL and SIGTERM are the kernel's, not simulated.
import { spawn, execFileSync, type ChildProcess } from 'node:child_process';
import { mkdtempSync, existsSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { spawnFixtureEnv } from '../fixtures/watchdog.js';
import { createDatabaseSync, dropDatabaseSync } from '../../../../test/support/pg-admin.js';

const here = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const tsxBin = join(dirname(require.resolve('tsx/package.json')), 'dist/cli.mjs');
const script = join(here, '..', 'fixtures', 'detached-node.ts');
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export const PG_BASE = process.env.GNL_PG_URL;

export type StoreKind = 'sqlite' | 'postgres' | 'mysql' | 'mongo' | 'libsql';
export interface Store { kind: StoreKind; where: string; dir: string; effects: string; drop(): void }

let dbSeq = 0;
export function newStore(kind: StoreKind, dbPrefix = 'm3cdetached'): Store {
  const dir = mkdtempSync(join(tmpdir(), 'gnl-detached-'));
  const effects = join(dir, 'effects.log');
  if (kind === 'sqlite' || kind === 'libsql') return { kind, where: join(dir, 'runs.db'), dir, effects, drop() {} };
  if (kind === 'mysql' || kind === 'mongo') {
    const name = `${dbPrefix}_${process.pid}_${Date.now().toString(36)}_${dbSeq++}`;
    const url = new URL(kind === 'mysql' ? process.env.GNL_MYSQL_URL! : process.env.GNL_MONGO_URL!);
    url.pathname = `/${name}`;
    if (kind === 'mysql') {
      const admin = new URL(url); admin.pathname = '/';
      execFileSync(process.execPath, ['-e', "const m=require(process.argv[1]);m.createConnection(process.argv[2]).then(c=>c.query('CREATE DATABASE '+process.argv[3]).then(()=>c.end()),e=>{console.error(e.message);process.exit(1)})", createRequire(join(here, '..', '..', 'package.json')).resolve('mysql2/promise'), admin.toString(), name], { stdio: 'pipe' });
    }
    return { kind, where: url.toString(), dir, effects, drop() {} };
  }
  const name = `${dbPrefix}_${process.pid}_${Date.now().toString(36)}_${dbSeq++}`;
  const where = createDatabaseSync(name);
  return { kind, where, dir, effects, drop() { dropDatabaseSync(name); } };
}

export interface Node { child: ChildProcess; port: number; pid: number; kill(sig: NodeJS.Signals): void; exited: Promise<number | null>; stderr: () => string; url(p: string): string }

let nodeSeq = 0;
export async function startNode(store: Store, envExtra: Record<string, string> = {}, fixture = script): Promise<Node> {
  const ready = join(store.dir, `ready-${nodeSeq++}`);
  const child = spawn(process.execPath, [tsxBin, fixture, store.kind, store.where, ready, store.effects], {
    stdio: ['ignore', 'ignore', 'pipe'], env: { ...spawnFixtureEnv(), ...envExtra },
  });
  let err = '';
  child.stderr!.on('data', (d) => { err += String(d); });
  const exited = new Promise<number | null>((r) => child.once('exit', (code) => r(code)));
  // The node opens its store (schema made or checked) before it says ready: on a loaded server that is more than a few
  // seconds, so the wait is long; a node that exited fails at once, and its exit and stderr are in the message.
  const began = Date.now();
  for (let i = 0; i < 1200 && !existsSync(ready) && child.exitCode === null && child.signalCode === null; i++) await sleep(50);
  if (!existsSync(ready)) {
    try { child.kill('SIGKILL'); } catch { /* gone */ }
    throw new Error(`node did not start (${child.exitCode === null && child.signalCode === null ? 'no ready after' : `exited ${child.exitCode ?? child.signalCode} after`} ${Date.now() - began} ms): ${err.slice(-800)}`);
  }
  // The app process itself — tsx runs it as a CHILD of the spawned wrapper, so signals go to this pid.
  const [port, pid] = readFileSync(ready, 'utf8').split(' ').map(Number) as [number, number];
  const kill = (sig: NodeJS.Signals) => { try { process.kill(pid, sig); } catch { /* gone */ } };
  return { child, port, pid, kill, exited, stderr: () => err, url: (p) => `http://127.0.0.1:${port}${p}` };
}

export async function post(node: Node, path: string, body: unknown): Promise<Response> {
  return fetch(node.url(path), { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } });
}

/** Reads an NDJSON event stream; `stopWhen` may end it early (the client leaves). */
export async function readEvents(res: Response, stopWhen?: (ev: any, all: any[]) => boolean): Promise<any[]> {
  const out: any[] = [];
  const reader = res.body!.getReader();
  const dec = new TextDecoder();
  let buf = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i: number;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1);
      if (!line) continue;
      const ev = JSON.parse(line);
      out.push(ev);
      if (stopWhen?.(ev, out)) { await reader.cancel(); return out; }
    }
  }
  return out;
}

export function effectCount(store: Store): number {
  return existsSync(store.effects) ? readFileSync(store.effects, 'utf8').split('\n').filter(Boolean).length : 0;
}
export function linesOf(path: string): string[] {
  return existsSync(path) ? readFileSync(path, 'utf8').split('\n').filter(Boolean) : [];
}
export async function waitFor(cond: () => boolean | Promise<boolean>, ms: number, what: string): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await cond()) return; await sleep(25); }
  throw new Error(`timed out waiting for ${what}`);
}
export async function stopNode(n: Node): Promise<void> {
  if (n.child.exitCode === null && n.child.signalCode === null) { n.kill('SIGCONT'); n.kill('SIGKILL'); n.child.kill('SIGKILL'); }
  await n.exited;
}
