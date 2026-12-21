// K-7b B128.1 (finding 4 of `k7b-dogrulama-13.md`): B127's `undefined` part is withdrawn. `undefined` as an object field's value or
// as an array element is plain — the digest and JSON agree on it (the field is dropped; an array element is written `null`). Only a
// top-level `undefined` (no input at all) stays non-plain. So a run started with `{ a: [1, 2] }` and resumed with other content that
// carries an unset optional field (`{ a: [1, 3], u: undefined }`, `{ a: [1, 3], note: opts.note, retries: opts.retries }`) warns on
// `critical` and `workKey` exactly as `{ a: [1, 3] }` does, and `{ a: [1, 2], u: undefined }` resumed with `{ a: [1, 2] }` (the same
// content) never warns.
// End to end as `k7b22-species-shapes-across-a-sigkill` (and the verifier's `S/e2e/matrix2.sh`): real processes on a SQLite file,
// and on Postgres when GNL_PG_URL is set; process 1 starts (suspends at `ask`), process 2 resumes and is SIGKILLed inside `slow`,
// process 3 resumes again with the same input and completes. Warnings are counted over the two resumes.
// EXPECTED RED on the tip 735ce2cf (measured): the unit cells for a field / array element `undefined` (plain is `false`), and the
// `critical` / `workKey` cells `plain12 -> undef13` and `plain12 -> optFields13` (0 warnings: B108 compares a plain record only with a
// plain resume, so the field silenced the warning) on both stores. Green there (guards): the raw-id door (it compares JSON forms on
// both sides), the controls, the no-warning cells and the top-level `undefined` cell.
import { describe, it, expect, afterAll } from 'vitest';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { argsHash } from '../src/hash.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const dirs: string[] = [];
afterAll(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

const plainOf = (v: unknown): boolean | undefined => { const form: { plain?: boolean } = {}; (argsHash as (v: unknown, f?: object) => string)(v, form); return form.plain; };
const jsonOf = (v: unknown): unknown => JSON.parse(JSON.stringify(v));

describe('K-7b B128.1: undefined inside the input is plain; no input at all is not', () => {
  const PLAIN: Array<[string, () => unknown]> = [
    ['a field holding undefined', () => ({ a: [1, 3], u: undefined })],
    ['unset optional fields passed along', () => { const opts: { note?: string; retries?: number } = {}; return { a: [1, 3], note: opts.note, retries: opts.retries }; }],
    ['the only key holds undefined', () => ({ u: undefined })],
    ['a deep field holding undefined', () => ({ a: { b: { c: undefined, d: 1 } } })],
    ['an array element undefined', () => [1, undefined]],
    ['an array element undefined, nested', () => ({ a: [1, undefined, [undefined]] })],
  ];
  for (const [name, make] of PLAIN) {
    it(`${name}: plain, and its digest is its JSON form's`, () => {
      expect(argsHash(make()), 'UNCHANGED (B113): the digest equals the JSON form\'s, as on the base').toBe(argsHash(jsonOf(make())));
      expect(plainOf(make()), `${name}: plain (B128.1)`).toBe(true);
    });
  }
  it('no input at all (a top-level undefined): not plain', () => {
    expect(plainOf(undefined), 'a top-level undefined stays non-plain (B128.1)').toBe(false);
  });
});

interface Proc { lines: string[]; result?: { res: string }; killed: boolean }
/** Run the k7b22 child; with `killAtHang` it is SIGKILLed (its own pid, nothing else) as soon as it prints HANG. */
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

/** [start input, resume input, warnings over the two resumes] — the same on every door. */
const PAIRS: Array<[string, string, number]> = [
  ['plain12', 'undef13', 1],
  ['plain12', 'optFields13', 1],
  ['undef12', 'plain12', 0],
  ['plain12', 'undef12', 0],
  // controls: other content without and with the field on both sides
  ['plain12', 'plain13', 1],
  ['undef12', 'undef13', 1],
];
const stores: Array<[string, () => string]> = [['sqlite file', () => { const d = mkdtempSync(join(tmpdir(), 'k7b24-e2e-')); dirs.push(d); return `sqlite:${join(d, 'w.db')}`; }]];
if (process.env.GNL_PG_URL) stores.push(['postgres (real)', () => `pg:${process.env.GNL_PG_URL}`]);

describe.each(stores)('K-7b B128.1: an undefined field across a SIGKILL, real processes — %s', (_store, storeOf) => {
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
