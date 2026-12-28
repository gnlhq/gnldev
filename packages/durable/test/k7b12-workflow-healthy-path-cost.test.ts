// K-7b ruling B75: no CPU and no store work on the healthy path — a fresh `foreach` over 3000 items costs what it costs
// on the base. Counted (Journal calls, in-memory) and timed (min of 15 fresh starts per run). The verifier measured
// +35% on the tip 90e34d6a (per-step AsyncLocalStorage bookkeeping, `k7b-dogrulama-4.md` finding 5).
// TIME IS ASSERTED ONLY WHEN THE FILE RUNS ALONE (`K7B12_TIMING=1 npx vitest run <this file>`): inside the parallel full
// K-7b run even the calibrated ratio moved from 2.6 to 5.4 (the engine's allocation-heavy work slows far more under contention
// than a pure loop), MEASURED `.impl/t-k7b12-run-2.log`. The store-call count is asserted on every run.
// Time is compared as a RATIO to a fixed pure-CPU calibration measured in the same process just before (min of 9 each), so
// machine load scales both (a parallel full-suite run measured 88 ms absolute where a quiet run measured 40). Bound,
// chosen from the base's measured variance (`.impl/t-k7b12-cpu2-base-*.log` in impl-018/t-k7b): the tip's ratio may not
// exceed the base's largest ratio plus one spread between the base's runs (minimum +0.1).
import { describe, it, expect } from 'vitest';
import { workflow } from '@gnldev/workflow';
import { InMemoryStorage, toJournal } from '../src/index.js';
import { createGnl } from '../src/registry.js';
import { countJournal } from './k7b2/cost.js';

const N = 3000;
// MEASURED on the base (load ~2–3): min-of-9 27.8 / 29.8 / 28.8 ms; 3015 reads / 3004 writes every run. Tip 90e34d6a:
// 39.8 / 40.8 / 40.7 ms, the same calls (`.impl/t-k7b12-cpu-tip-1..3.log`).
// MEASURED, base and tip interleaved, 5 rounds each, file run alone, min of 15 (load ~4–5, `.impl/t-k7b12-cpu3-interleaved.log`):
// base ratio 3.086 / 3.177 / 2.747 / 3.016 / 2.693; tip 90e34d6a 3.964 / 3.939 / 4.060 / 3.797 / 3.919. Store calls 3015 / 3004 on
// both. Bound = the base's highest ratio + one base spread (3.177 + 0.484 = 3.661): every base round is under it, every tip
// round over it. The margin is small (tip's lowest 3.797); question 35.
// STORE CALLS, PL135 (review finding 5): counted as Journal calls + the store's statements (k7b2/cost.ts countJournal,
// test/store-statements.ts; the store's BEGIN/COMMIT folded into writes), since a run's admission and details moved onto the
// store. The base's 3015 / 3004 were Journal calls only (no store existed), not this unit, so the base is MEASURED on HEAD
// e52991c1 (+ the PL135 working-tree edits), 2026-12-04, three runs identical: reads 3017 = Journal 3010 + store 7; writes
// 3010 = Journal 3003 + store 5 + 2 (BEGIN/COMMIT). The store's part is the run start's admission only (the same 7/5/2 as a
// fresh one-step workflow in k7b-run-start-cost.test.ts); it does not grow with the 3000 items.
// RESTATED IN STORE UNITS (db16/b18): each item is its own store step: 2 reads and 2 writes + BEGIN/COMMIT, plus the fixed start and
// end. MEASURED on this branch: reads 6022 = 3000 x 2 + 22; writes 12025 = 3000 x (2 + 2) + 25. The Journal carries none of it.
// WRITES 12027 (+2) SINCE 98abc295, the registry door records its workflow run `running` at the entry (it no longer passes
// `writesOutcome: false`). MEASURED (bySql, the old door reproduced by handing the store's admission `writesOutcome: false`,
// N = 1, 5 and 50 items): reads unchanged; the run's INSERT is the same statement with `outcome = 'running'`; the two new
// writes are two upserts of the organization's run counter (`INSERT INTO gnl_org_run_counts … ON CONFLICT … DO UPDATE`):
// the ending moves the run's count from `running` to `completed` (-1 running, +1 completed). Before, the NULL outcome
// already derived `completed` at the birth, so the ending moved nothing. +2 PER RUN, the same at 1, 5, 50 and 3000 items:
// not per item.
// READS 6021 (-1), WRITES 12024 (-3) SINCE 385db3d3: the run's status and its ending are one write, so a run that completes
// has one transaction fewer (its BEGIN/COMMIT, the write of the status and the read before it). Once a run, not per item.
const BASE = { ratio: [3.086, 3.177, 2.747, 3.016, 2.693], calls: { reads: 6021, writes: 12024 } };

describe('K-7b B75: the healthy workflow path costs what the base costs', () => {
  it(`a fresh foreach over ${N} items: the same store calls as the base, and time within the base's measured variance`, async () => {
    const items = Array.from({ length: N }, (_, i) => i);
    const wf = workflow<any>().foreach((i: any) => i.items, async (x: number) => x + 1, 'each');
    const times: number[] = []; let calls = { reads: 0, writes: 0 }; let parts: unknown;
    for (let k = 0; k < 15; k++) {
      const { journal, count } = await countJournal(toJournal(new InMemoryStorage().runs));
      const gnl = createGnl({ journal, workflows: { wf } as never });
      const t = performance.now();
      await gnl.runWorkflow('wf', { items }, { runId: `k7b12-cpu-${k}` } as never);
      times.push(performance.now() - t);
      calls = { reads: count.reads, writes: count.writes };
      parts = { journal: { ...count.journal }, store: { reads: count.store!.reads, writes: count.store!.writes, tx: count.store!.tx } };
    }
    const minMs = Math.min(...times);
    const cal: number[] = [];
    for (let k = 0; k < 15; k++) { const t = performance.now(); let x = 0; for (let i = 0; i < 3_000_000; i++) x = (x + i * 7) % 1_000_003; if (x < 0) throw new Error('never'); cal.push(performance.now() - t); }
    const ratio = minMs / Math.min(...cal);
    process.stdout.write(`K7B12-CPU ${JSON.stringify({ minMs: Math.round(minMs * 10) / 10, calMs: Math.round(Math.min(...cal) * 10) / 10, ratio: Math.round(ratio * 1000) / 1000, calls, parts })}\n`);
    expect(calls, 'B75: no store work added on the healthy path').toEqual(BASE.calls);
    if (process.env.K7B12_TIMING !== '1') return; // time only when run alone (see the header)
    const hi = Math.max(...BASE.ratio); const lo = Math.min(...BASE.ratio);
    const bound = hi + Math.max(0.1, hi - lo);
    expect(ratio, `B75: no CPU added on the healthy path (base ratio ${lo}–${hi}; bound ${bound.toFixed(3)})`).toBeLessThanOrEqual(bound);
  }, 120_000);
});
