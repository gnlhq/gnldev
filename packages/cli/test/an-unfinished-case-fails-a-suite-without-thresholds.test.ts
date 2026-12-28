// A suite without `thresholds` still fails when a case did not finish; `gnl eval` exits non-zero and
// names the case. A suite whose cases all finished still passes without thresholds.
import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as Evals from '@gnldev/evals';
import { evalCore } from '../src/commands/eval.js';

const FIX = join(__dirname, 'fixtures', 'evals-no-thresholds');
const CLI = join(__dirname, '..', 'dist', 'cli.js');

describe('evalCore, a suite without thresholds', () => {
  it('fails when every case threw, naming each case and its error', async () => {
    const { outcomes, pass } = await evalCore({ files: [join(FIX, 'errored', 'boom.eval.ts')], evals: Evals, invocation: 't' });
    expect(pass).toBe(false);
    expect(outcomes[0]!.thresholds).toBeUndefined();
    expect(outcomes[0]!.failures).toEqual([
      { scorer: '*', rule: 'case-error', caseId: 'c1', reason: 'model unreachable' },
      { scorer: '*', rule: 'case-error', caseId: 'c2', reason: 'model unreachable' },
    ]);
  });

  it('passes when every case finished, even with a score of 0', async () => {
    const { outcomes, pass } = await evalCore({ files: [join(FIX, 'finished', 'fine.eval.ts')], evals: Evals, invocation: 't' });
    expect(pass).toBe(true);
    expect(outcomes[0]!.failures).toEqual([]);
    expect(outcomes[0]!.result!.aggregate).toEqual({ contains: 0 });
  });
});

describe('gnl eval, the built CLI, a suite without thresholds', () => {
  const run = (dirName: string) => {
    const dir = mkdtempSync(join(tmpdir(), 'eval-nothr-'));
    try {
      const out = execFileSync('node', [CLI, 'eval', join(FIX, dirName), '--journal', join(dir, 'evals.db')], { cwd: join(__dirname, '..'), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 60_000 });
      return { code: 0, out };
    } catch (e: any) {
      return { code: e.status ?? 1, out: String(e.stdout ?? '') + String(e.stderr ?? '') };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  it('exits 1 when cases threw, and names the case', () => {
    const r = run('errored');
    expect(r.code, r.out).toBe(1);
    expect(r.out).toMatch(/c1/);
    expect(r.out).toMatch(/model unreachable/);
  });

  it('exits 0 when every case finished', () => {
    const r = run('finished');
    expect(r.code, r.out).toBe(0);
  });
});
