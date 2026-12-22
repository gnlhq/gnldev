// K-7b rulings B63/B75 (replaces k7b11-workflow-killed-mid-step-says-what-happened): a workflow step is SIGKILLed in the
// middle of its body, then a fresh process calls the same run id with NEW input. The run had not finished, so the warning
// is the one B75 sentence — and it never says which steps ran. Real processes on a real SQLite file (child:
// test/k7b11/wf-kill-proc.ts), doors `gnl.runWorkflow` and `wf.runResumable`; plain steps (killed in the first / second),
// side-effect steps (killed in the first: the retry is blocked), an `asStep` first step (killed in its second inner step).
// Behaviour unchanged: each retry ends as on the base (MEASURED on 2cf7b992 and the tips, `.impl/t-k7b11-kill-*.log`).
import { describe, it, expect, afterAll } from 'vitest';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expectNotFinishedSentence } from './k7b12/sentence.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const dirs: string[] = [];
afterAll(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
function proc(env: Record<string, string>): Promise<{ result?: any; warnings?: string[]; killed: boolean; raw: string }> {
  return new Promise((resolve, reject) => {
    const c = spawn(process.execPath, ['--import', 'tsx', join(HERE, 'k7b11', 'wf-kill-proc.ts')], { env: { ...process.env, ...env }, cwd: join(HERE, '..') });
    let out = ''; c.stdout.on('data', (d) => { out += String(d); }); c.stderr.on('data', (d) => { out += String(d); });
    c.on('error', reject);
    c.on('exit', (_code, signal) => { const last = out.trim().split('\n').filter((l) => l.startsWith('{')).pop(); resolve({ ...(last ? JSON.parse(last) : {}), killed: signal === 'SIGKILL', raw: out.slice(-400) }); });
  });
}
const statusOf = (r: any) => (typeof r === 'string' && r.startsWith('ERR') ? 'error' : r?.status ?? (r?.suspended ? 'suspended' : r?.canceled ? 'canceled' : r?.paused ? 'paused' : 'completed'));
const BASE_STATUS: Record<string, string> = { 'plain/first': 'completed', 'plain/second': 'completed', 'sideEffect/first': 'error', 'sub/inner2': 'completed' };
const CASES: Array<[kind: string, where: string]> = [['plain', 'first'], ['plain', 'second'], ['sideEffect', 'first'], ['sub', 'inner2']];

describe('K-7b B63/B75: a step killed mid-body, then the same run id with new input (real processes)', () => {
  for (const [kind, where] of CASES) for (const door of ['registry', 'standalone'] as const) {
    it(`${kind}, killed in ${where}, door ${door}: the run had not finished — the B75 sentence`, async () => {
      const dir = mkdtempSync(join(tmpdir(), 'k7b12-kill-')); dirs.push(dir);
      const id = `k7b12-kill-${kind}-${where}-${door}`;
      const env = { FILE: join(dir, 'w.db'), SEEN: join(dir, 'seen.jsonl'), RUN_ID: id, WHERE: where, DOOR: door, KIND: kind };
      const crash = await proc({ ...env, PHASE: 'crash', AMOUNT: '1' });
      expect(crash.killed, `precondition: died by SIGKILL (${crash.raw})`).toBe(true);
      const retry = await proc({ ...env, PHASE: 'retry', AMOUNT: '999' });
      expect(statusOf(retry.result), 'UNCHANGED behaviour (measured on base and tip)').toBe(BASE_STATUS[`${kind}/${where}`]);
      expect(retry.warnings?.length, 'warned once').toBe(1);
      expectNotFinishedSentence(retry.warnings![0]!, id);
    }, 120_000);
  }
});
