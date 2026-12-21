// K-7b across real processes (a restart): each step below is its own Node process on a real file / database.
//
// ASSERTED (holds whatever "once per identity" turns out to mean):
//   - a process that did not start the run, meeting a different input for it, returns the recorded answer and
//     gives ONE explanatory warning (the fingerprint is the store's, not a process's memory);
//   - the same input in a fresh process: no warning.
// B2 (decided): once per identity per process, held in memory, nothing persisted — so a third process, after the
// second one warned, warns once more.
//
// Sqlite always (a file under a temp dir of this test); Postgres when GNL_PG_URL is set (a database of its own).
import { describe, it, expect, afterAll } from 'vitest';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { expectExplanatoryWarning } from './k7b/warnings.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const PROC = join(HERE, 'k7b', 'restart-proc.ts');
const PG_URL = process.env.GNL_PG_URL;
const ends: Array<() => Promise<unknown> | unknown> = [];
afterAll(async () => { for (const e of ends.splice(0).reverse()) await e(); });

type Out = { text?: string; modelCalls?: number; warnings: string[]; warned?: string[]; error?: string; message?: string };
function proc(env: Record<string, string>): Promise<Out> {
  return new Promise((resolve, reject) => {
    const c = spawn(process.execPath, ['--import', 'tsx', PROC], { env: { ...process.env, ...env }, cwd: join(HERE, '..') });
    let out = ''; let err = '';
    c.stdout.on('data', (d) => { out += String(d); });
    c.stderr.on('data', (d) => { err += String(d); });
    c.on('error', reject);
    c.on('exit', (code) => {
      const last = out.trim().split('\n').filter((l) => l.startsWith('{')).pop();
      if (code !== 0 || !last) return reject(new Error(`child exited ${code}: ${err.slice(-800)} ${out.slice(-400)}`));
      resolve(JSON.parse(last) as Out);
    });
  });
}

const STORES: Array<[string, () => Promise<{ STORE: string; URL: string }>]> = [
  ['sqlite (file)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'k7b-restart-'));
    ends.push(() => rmSync(dir, { recursive: true, force: true }));
    return { STORE: 'sqlite', URL: join(dir, 'runs.db') };
  }],
];
if (PG_URL) {
  STORES.push(['postgres (real)', async () => {
    const pg = createRequire(import.meta.url)('pg');
    const name = `k7b_r_${process.pid}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    const admin = new pg.Client({ connectionString: PG_URL });
    await admin.connect();
    await admin.query(`CREATE DATABASE ${name}`);
    ends.push(async () => { await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`); await admin.end(); });
    const u = new URL(PG_URL); u.pathname = `/${name}`;
    return { STORE: 'postgres', URL: u.toString() };
  }]);
}

const A = 'K7B-RESTART-PROMPT-A-7781'; const B = 'K7B-RESTART-PROMPT-B-7781';

describe.each(STORES)('K-7b across a restart — %s', (_name, make) => {
  it('a fresh process meeting a different input for a run another process made: the recorded answer and ONE warning; the same input: none', async () => {
    const where = await make();
    const id = `k7b-restart-${Date.now().toString(36)}`;
    const p1 = await proc({ ...where, RUN_ID: id, PROMPT: A });
    expect(p1.text, JSON.stringify(p1)).toBe('CHILD-ANSWER#1');
    const same = await proc({ ...where, RUN_ID: id, PROMPT: A });
    expect(same.text).toBe('CHILD-ANSWER#1');
    expect(same.modelCalls).toBe(0);
    expect(same.warnings, 'the same input in a fresh process is not a mismatch').toEqual([]);
    const p2 = await proc({ ...where, RUN_ID: id, PROMPT: B });
    expect(p2.text, 'UNCHANGED DEFAULT: the recorded answer, in a process that never ran it').toBe('CHILD-ANSWER#1');
    expect(p2.modelCalls).toBe(0);
    expect(p2.warnings.length, `the mismatch was not warned about in a fresh process (${JSON.stringify(p2)})`).toBe(1);
    expectExplanatoryWarning(p2.warnings[0]!, id, [A, B], p2.warned);
  }, 120_000);

  it('B2 (once per identity per process, nothing persisted): a third process meeting the same mismatch warns once more', async () => {
    const where = await make();
    const id = `k7b-restart-once-${Date.now().toString(36)}`;
    await proc({ ...where, RUN_ID: id, PROMPT: A });
    const p2 = await proc({ ...where, RUN_ID: id, PROMPT: B });
    expect(p2.warnings.length).toBe(1);
    const p3 = await proc({ ...where, RUN_ID: id, PROMPT: B });
    expect(p3.text).toBe('CHILD-ANSWER#1');
    expect(p3.warnings.length, 'B2: the memory of "already warned" is the process\'s; a new process warns once more').toBe(1);
    expect(p3.warned?.length, 'B1: given with console.warn').toBe(1);
  }, 120_000);
});
