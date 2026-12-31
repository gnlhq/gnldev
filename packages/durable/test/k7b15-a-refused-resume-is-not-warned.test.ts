// K-7b round 13, B94 (finding 1 of `k7b-dogrulama-6.md`; B71): on the `critical` profile the "different input" warning is
// given only after the engine ADMITTED the call — after the run lock is taken and every refusal (`RunBusyError`
// included) has been passed. A refused request says nothing and does not use up the per-process warning; the request
// admitted after it (other input) is warned once. Measured on the base (2cf7b992): no warning at all (the base
// never compares a resume), same refusal. EXPECTED RED on the tip 7466225b: the refused request IS warned (and the
// admitted one after it is silent) — the warning is given at the door, before the lock.
import { describe, it, expect, afterEach, beforeEach, afterAll } from 'vitest';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { acquireRunLock } from '../src/index.js';
import { createGnl } from '../src/registry.js';
import { captureWarnings, type Captured } from './k7b2/warnings.js';
import { expectNotFinishedSentence } from './k7b12/sentence.js';
import { askWorkflow, journalStores, settle, slowGate, unique } from './k7b15/rig.js';

const HERE = dirname(fileURLToPath(import.meta.url));
let w: Captured;
const ends: Array<() => unknown> = [];
const dirs: string[] = [];
beforeEach(() => { w = captureWarnings(); });
afterEach(async () => { w.restore(); for (const e of ends.splice(0).reverse()) await e(); });
afterAll(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

describe.each(journalStores(ends))('K-7b B94: a refused request gives no warning, the admitted one after it gives one — %s', (_store, make) => {
  it('the run lock is held (same process): RunBusyError, no warning; after the lock is released the same request is admitted and warned once', async () => {
    const j = await make(); const id = `k7b15-busy-${unique()}`; const seen: unknown[] = [];
    const gnl = createGnl({ journal: j, preset: 'critical', workflows: { wf: askWorkflow(seen) } as never } as never);
    await gnl.runWorkflow('wf', { amount: 5 }, { runId: id } as never);
    const lock = await acquireRunLock(j, id, 'holder', 60_000);
    expect(lock, 'precondition: the lock was taken').not.toBeNull();
    w.clear();
    const refused = await settle(gnl.runWorkflow('wf', { amount: 500 }, { runId: id, resume: { ok: true } } as never));
    expect(refused, 'UNCHANGED (as on the base): the call is refused').toEqual({ status: 'error', error: 'RunBusyError' });
    expect(w.about(id), 'B94: a refused request says nothing').toEqual([]);
    await lock!.release();
    const admitted = await settle(gnl.runWorkflow('wf', { amount: 500 }, { runId: id, resume: { ok: true } } as never));
    expect(admitted.status, 'UNCHANGED: the admitted request resumes with the new input').toBe('completed');
    expect(admitted.output).toEqual({ charged: 500 });
    const said = w.about(id);
    expect(said.length, 'B94: the admitted request after the refused one is warned — exactly once').toBe(1);
    expectNotFinishedSentence(said[0]!, id);
    // once per identity per process: a third request with yet other input adds nothing
    await settle(gnl.runWorkflow('wf', { amount: 700 }, { runId: id, resume: { ok: true } } as never));
    expect(w.about(id).length, 'B2: still one warning for this identity').toBe(1);
  });

  it('two requests on one run: the resume that holds the lock, then a resume with other input refused busy — the refused one is silent, its retry is warned once', async () => {
    const j = await make(); const id = `k7b15-busy2-${unique()}`; const seen: unknown[] = []; const gate = slowGate();
    const gnl = createGnl({ journal: j, preset: 'critical', workflows: { wf: askWorkflow(seen, 0, gate) } as never } as never);
    await gnl.runWorkflow('wf', { amount: 5 }, { runId: id } as never);
    w.clear();
    const pA = settle(gnl.runWorkflow('wf', undefined, { runId: id, resume: { ok: true } } as never));
    // Order, not time: send the second resume only once the first is inside its `slow` step (it holds the lock), and hold the step open until the refusal is back.
    let refused: Awaited<typeof pA>;
    try {
      const first = await Promise.race([gate.started.then(() => 'slow-started' as const), pA.then((r) => ({ settledFirst: r }))]);
      if (first !== 'slow-started') throw new Error(`the first resume settled (${JSON.stringify(first.settledFirst)}) before its slow step started`);
      refused = await settle(gnl.runWorkflow('wf', { amount: 500 }, { runId: id, resume: { ok: true } } as never));
    } finally { gate.release(); }
    const a = await pA;
    expect(a.status, 'UNCHANGED: the first resume completes').toBe('completed');
    expect(refused, 'UNCHANGED (as on the base): refused while the first resume holds the lock').toEqual({ status: 'error', error: 'RunBusyError' });
    expect(w.about(id), 'B94: the refused request gave no warning').toEqual([]);
    const retry = await settle(gnl.runWorkflow('wf', { amount: 500 }, { runId: id, resume: { ok: true } } as never));
    expect(retry.status, 'the retry is admitted').not.toBe('error');
    expect(w.about(id).length, 'B94: the admitted retry is warned once').toBe(1);
  });
});

type ProcOut = { raw: string } & Record<string, any>;
/** `holding` resolves when the process reports it holds the run's lock (a holder only); `done` when it has exited. */
function proc(file: string, mode: 'start' | 'holder' | 'other'): { holding: Promise<void>; done: Promise<ProcOut> } {
  let holdingNow!: () => void;
  const holding = new Promise<void>((r) => { holdingNow = r; });
  const done = new Promise<ProcOut>((resolve, reject) => {
    const c = spawn(process.execPath, ['--import', 'tsx', join(HERE, 'k7b15', 'busy-proc.ts'), file, mode], { env: { ...process.env }, cwd: join(HERE, '..') });
    let out = '';
    const take = (d: unknown) => { out += String(d); if (/^HOLDING$/m.test(out)) holdingNow(); };
    c.stdout.on('data', take); c.stderr.on('data', take);
    c.on('error', reject);
    c.on('exit', () => { const last = out.trim().split('\n').filter((l) => l.startsWith('{')).pop(); resolve({ ...(last ? JSON.parse(last) : {}), raw: out.slice(-400) }); });
  });
  return { holding, done };
}
describe('K-7b B94: two PROCESSES on one SQLite file — the second one is refused busy while the first holds the lock', () => {
  it('the refused request is silent (0 warnings); its retry once the holder is done is admitted and warned once', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'k7b15-busy-')); dirs.push(dir);
    const file = join(dir, 'w.db');
    const start = await proc(file, 'start').done;
    expect(start.first, `precondition: the run is suspended (${start.raw})`).toBe('suspended');
    const holder = proc(file, 'holder');
    // The second process starts only after the first reports it holds the lock (the order is enforced, not slept).
    await Promise.race([holder.holding, holder.done.then((h) => { throw new Error(`the holder ended without holding the lock (${h.raw})`); })]);
    const other = await proc(file, 'other').done;
    const h = await holder.done;
    expect(typeof h.first, `UNCHANGED: the holder completed (${h.raw})`).toBe('object');
    expect(other.first, `UNCHANGED (as on the base): the second process was refused (${other.raw})`).toBe('ERR RunBusyError');
    expect(other.warningsAfterFirst, 'B94: the refused request in the second process gave no warning').toEqual([]);
    expect(typeof other.second, 'the retry was admitted (no error)').toBe('object');
    expect((other.warnings as string[]).length, 'B94: the admitted retry is warned — exactly once in all').toBe(1);
  }, 30_000);
});
