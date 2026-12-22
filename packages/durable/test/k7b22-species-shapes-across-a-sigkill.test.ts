// K-7b B120, finding 3 of `k7b-dogrulama-11.md` end to end (modelled on its 36-cell probe, `S/e2e/drive.sh`): real processes on
// real stores — a SQLite file always, Postgres when GNL_PG_URL is set — with a SIGKILL between the start and the resume that
// finishes. Per cell: process 1 starts the run (it suspends at `ask`); process 2 resumes it with input and is SIGKILLed inside
// the `slow` step; process 3 resumes it again with the same input and completes. The species / constructor shapes are compared
// with their JSON twin `{ a: [1, 2] }` (what the store keeps), in both directions: the same content, so NO warning in any process.
// Controls: the twin against itself (none) and against `{ a: [1, 3] }` (one, from process 3: the killed process never got to warn).
// Behaviour is the base's: process 3 completes after running `slow` and `last` (measured on eec73f07 by the verifier, 36/36).
// EXPECTED RED on the tip c29c3f4e (measured): every shape cell on `critical` and `workKey` (one false warning in process 3);
// the raw-id door cells and the controls are green there (guards: the raw door fingerprints the JSON form on both sides).
import { describe, it, expect, afterAll } from 'vitest';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const dirs: string[] = [];
afterAll(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

interface Proc { lines: string[]; result?: { res: string }; killed: boolean }
/** Run the child; with `killAtHang` it is SIGKILLed (its own pid, nothing else) as soon as it prints HANG. */
function proc(env: Record<string, string>, killAtHang = false): Promise<Proc> {
  return new Promise((resolve, reject) => {
    const c = spawn(process.execPath, ['--import', 'tsx', join(HERE, 'k7b22', 'e2e-proc.ts')], { env: { ...process.env, ...env }, cwd: join(HERE, '..') });
    let out = '';
    const timer = setTimeout(() => { c.kill('SIGKILL'); }, 60_000);
    c.stdout.on('data', (d) => { out += String(d); if (killAtHang && /^HANG$/m.test(out)) c.kill('SIGKILL'); });
    c.stderr.on('data', (d) => { out += String(d); });
    c.on('error', reject);
    c.on('exit', (_code, signal) => {
      clearTimeout(timer);
      const lines = out.split('\n').filter(Boolean);
      const r = lines.find((l) => l.startsWith('RESULT '));
      resolve({ lines, result: r ? JSON.parse(r.slice(7)) : undefined, killed: signal === 'SIGKILL' });
    });
  });
}
const warns = (p: Proc) => p.lines.filter((l) => l === 'K7BWARN').length;

const SHAPES = ['speciesObject', 'speciesFilledArray', 'subclassCtorAddsItems', 'plainArrayOwnConstructor'];
const PAIRS: Array<[string, string, number]> = [
  ...SHAPES.flatMap((s): Array<[string, string, number]> => [[s, 'plain12', 0], ['plain12', s, 0]]),
  ['plain12', 'plain12', 0],
  ['plain12', 'plain13', 1],
];
const stores: Array<[string, () => string]> = [['sqlite file', () => { const d = mkdtempSync(join(tmpdir(), 'k7b22-e2e-')); dirs.push(d); return `sqlite:${join(d, 'w.db')}`; }]];
if (process.env.GNL_PG_URL) stores.push(['postgres (real)', () => `pg:${process.env.GNL_PG_URL}`]);

describe.each(stores)('K-7b B120: species / constructor arrays across a SIGKILL, real processes — %s', (_store, storeOf) => {
  describe.concurrent('cells', () => {
    for (const door of ['critical', 'workKey', 'raw'] as const) {
      for (const [k1, k2, want] of PAIRS) {
        it(`${door}: ${k1} -> ${k2}: ${want === 0 ? 'the same content — no warning in any process' : 'other content — one warning'}`, async () => {
          const env = { STORE: storeOf(), DOOR: door, TAG: `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}` };
          const p1 = await proc({ ...env, PHASE: 'start', KIND: k1 });
          expect(p1.result?.res, `start suspends (${p1.lines.join(' | ')})`).toBe('suspended');
          const p2 = await proc({ ...env, PHASE: 'resume', KIND: k2, HANG: 'slow' }, true);
          expect(p2.killed && p2.lines.includes('HANG'), `precondition: the resume is SIGKILLed inside 'slow' (${p2.lines.join(' | ')})`).toBe(true);
          const p3 = await proc({ ...env, PHASE: 'resume', KIND: k2 });
          expect(p3.result?.res, `UNCHANGED (as on the base): the takeover completes (${p3.lines.join(' | ')})`).toBe('completed');
          expect(p3.lines.filter((l) => l.startsWith('STEP ')), 'UNCHANGED: slow and last run after the kill').toEqual(['STEP slow', 'STEP last']);
          expect(warns(p1), 'the start never warns').toBe(0);
          expect(warns(p2) + warns(p3), `${door} ${k1} -> ${k2}: K-7b warnings over the two resumes`).toBe(want);
        }, 120_000);
      }
    }
  });
});
