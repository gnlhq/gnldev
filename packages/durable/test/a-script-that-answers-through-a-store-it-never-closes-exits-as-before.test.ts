// AO2 (K-1 round 13): a settler that had to bind the store's liveness itself for its check (AJ1) releases what it bound
// before it returns: a script that answers through a store it never closes exits as it did before this round.
//
// The world (real processes, real Postgres): run A's side-effecting call dies inside its body (claim TTL 2 s, so a
// reader without liveness lists it soon). A script (fixtures/an-answer-script-that-never-closes-its-store.ts) opens a
// PostgresStorage, lists the pending work, answers with one settler — "it did not run", "it ran", or recoverInDoubt —
// and ends WITHOUT closing the store. The test measures the time from the answer to the process's exit.
// "Before": the same script on the round-10 tip (4996b7ef, read only, `impl-018/v7-k1`), where no settler bound
// liveness; the bound is that time + 3 s (the pool's own idle timeout is what ends such a script). Bounded: the script
// is killed at 60 s (counted as never exiting).
// PROPOSED SURFACE: none.
import { describe, it, expect, afterAll } from 'vitest';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { existsSync, readFileSync } from 'node:fs';
import { PG, freshDb, cleanupAll, runProcess, textOf, type Db } from './call-record-truth/harness.js';

afterAll(cleanupAll);
const here = dirname(fileURLToPath(import.meta.url));
const HOLDER = join(here, 'fixtures', 'a-holder-cut-off-from-the-store-worker.ts');
const SCRIPT = join(here, 'fixtures', 'an-answer-script-that-never-closes-its-store.ts');
const BEFORE = join(here, '..', '..', '..', '..', 'v7-k1');
const TSX = join(dirname(createRequire(import.meta.url).resolve('tsx/package.json')), 'dist', 'loader.mjs');
type Op = 'not-done' | 'done' | 'recover';

async function inDoubtCall(db: Db): Promise<void> {
  const result = join(db.dir, 'a.json');
  const a = await runProcess(HOLDER, { db: db.url, runId: 'A', threadId: 'th-ao2', resourceId: 'u-ao2', ref: 'F-9', layer: 'none', decl: 'side', claimTtlMs: 2000, start: true, body: 'crash', result }, result);
  if (a.signal !== 'SIGKILL') throw new Error(`setup: A was meant to die in its body: ${a.stderr.slice(-300)}`);
  await new Promise((r) => setTimeout(r, 3500));
}
/** Runs the script; how long after its answer it took to exit (Infinity when killed at 60 s), and its answer. */
function script(db: Db, op: Op, root?: string): Promise<{ answer?: string; exitAfterMs: number }> {
  const result = join(db.dir, `s-${op}-${root ? 'before' : 'tip'}.json`);
  return new Promise((resolve) => {
    const c = spawn(process.execPath, ['--import', TSX, SCRIPT, JSON.stringify({ db: db.url, runId: 'A', op, result, ...(root ? { root } : {}) })], { stdio: ['ignore', 'ignore', 'pipe'] });
    let killed = false;
    const t = setTimeout(() => { killed = true; c.kill('SIGKILL'); }, 60_000);
    c.on('exit', () => {
      clearTimeout(t);
      const r = existsSync(result) ? JSON.parse(readFileSync(result, 'utf8')) : undefined;
      resolve({ answer: r?.answer, exitAfterMs: killed || !r ? Infinity : Date.now() - r.at });
    });
  });
}

describe.skipIf(!PG)('AO2 · a script that answers through a store it never closes exits as before', () => {
  for (const op of ['not-done', 'done', 'recover'] as const) {
    it(`${op}: the script exits after its answer as on the round-10 tip`, { timeout: 200_000 }, async (ctx) => {
      if (!existsSync(join(BEFORE, 'packages', 'durable', 'src', 'index.ts'))) return ctx.skip();
      const [dbT, dbB] = [freshDb(`ao2-${op}-tip`), freshDb(`ao2-${op}-before`)];
      await Promise.all([inDoubtCall(dbT), inDoubtCall(dbB)]);
      const [tip, before] = await Promise.all([script(dbT, op), script(dbB, op, BEFORE)]);
      console.log(`[t13-ao2] ${op} tip=${textOf(tip)} before(4996b7ef)=${textOf(before)}`);
      // wall-clock bound: setup only: Infinity stands for a script killed at 60 s.
      expect(before.exitAfterMs, `setup: the script exits on the round-10 tip: ${textOf(before)}`).toBeLessThan(60_000);
      expect(tip.answer, 'setup: the answer was taken (the holder is dead)').toBe(op === 'recover' ? 'not-happened' : 'true');
      // wall-clock bound: compared with the older code run beside it on the same machine.
      expect(tip.exitAfterMs, `AO2: the script stayed open after its answer (tip ${tip.exitAfterMs} ms; before ${before.exitAfterMs} ms)`).toBeLessThanOrEqual(before.exitAfterMs + 3000);
    });
  }
});
