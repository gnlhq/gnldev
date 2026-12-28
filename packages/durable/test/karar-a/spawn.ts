// The test side of a cross-process scenario: start the child, wait for its READY line, kill it (SIGKILL) or let it end.
import { spawn, type ChildProcess } from 'node:child_process';
import { appendFileSync, readFileSync, existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Io } from './flows.js';

const HERE = fileURLToPath(new URL('.', import.meta.url));

/** A folder of the test's own with a store file and an effects ledger. */
export function place(): { file: string; ledger: string; io: Io; count: (k: string) => number } {
  const dir = mkdtempSync(join(tmpdir(), 'karar-a-'));
  const ledger = join(dir, 'ledger');
  const count = (k: string) => (existsSync(ledger) ? readFileSync(ledger, 'utf8').split('\n').filter((l) => l === k).length : 0);
  return { file: join(dir, 'store.db'), ledger, count, io: { note: (k) => appendFileSync(ledger, `${k}\n`), count, hang: async () => undefined } };
}

export interface Child { ready: Promise<string>; ended: Promise<string>; kill(): Promise<void>; proc: ChildProcess }

/** One call in another process. `ready` resolves with the child's READY word; `ended` with its END word (or `died`). */
export function child(p: { file: string; ledger: string }, scenario: string, runId: string): Child {
  const proc = spawn(process.execPath, ['--import', 'tsx', join(HERE, 'child.ts')], {
    env: { ...process.env, FILE: p.file, LEDGER: p.ledger, RUN_ID: runId, SCENARIO: scenario },
    cwd: join(HERE, '..', '..'), stdio: ['ignore', 'pipe', 'pipe'],
  });
  let ready!: (w: string) => void; let ended!: (w: string) => void;
  const r = new Promise<string>((res) => { ready = res; });
  const e = new Promise<string>((res) => { ended = res; });
  let buf = ''; let err = '';
  proc.stdout!.on('data', (d) => {
    buf += String(d);
    for (const line of buf.split('\n')) {
      if (line.startsWith('READY ')) ready(line.slice(6));
      if (line.startsWith('END ')) ended(line.slice(4));
    }
  });
  proc.stderr!.on('data', (d) => { err += String(d); });
  proc.on('exit', () => { ready(`died ${err.slice(0, 200)}`); ended('died'); });
  return {
    proc, ready: r, ended: e,
    kill: async () => { const done = new Promise<void>((res) => proc.once('exit', () => res())); proc.kill('SIGKILL'); await done; },
  };
}
