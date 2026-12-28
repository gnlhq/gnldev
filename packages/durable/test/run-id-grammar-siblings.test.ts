// Siblings of R2-1 (root 1: the run-id grammar). R2-1 was one family — `<id>:ev-delivered` — whose prefix
// reached a neighbour run. These are the run-keyed families OUTSIDE `<id>:` and the listings INSIDE it
// that had the same open boundary: each one a run `x` reaching a run whose id extends `x`.
import { describe, it, expect } from 'vitest';
import { purgeRun, readIdemLedger, recordIdemConflict } from '../src/index.js';
import { hasRunningClaim } from '../src/model.js';
import { STORES, unique } from './audit-r2/stores.js';
import { user } from '../src/run-identity.js';
import { seedModelStep, seedRun, seedRunningCall, readStepRecord } from './store-seed.js';
import { requestWindow, seedSucceededWindow, windowOnStore } from './store-window-rows.js';

describe.each(STORES)('a run reaches only its own run-keyed families — %s', (_n, make) => {
  it("purging x leaves the request window of a run named 'x:args-…'", async () => {
    const s = await make(); const j = s.runs as any; const x = `x${unique()}`; const n = `${x}:args-z`;
    await seedRun(j, x, { caller: user('alice') });
    await seedSucceededWindow(j, requestWindow(x, 'pay', 'a1a1a1a1a1a1a1a1'), 'alice', { runId: x });
    await seedRun(j, n, { caller: user('mallory') });
    await seedSucceededWindow(j, requestWindow(n, 'pay', 'b2b2b2b2b2b2b2b2'), 'mallory', { runId: n });
    expect((await windowOnStore(j, requestWindow(x, 'pay', 'a1a1a1a1a1a1a1a1')))?.result).toBe('alice'); // the window is there before the purge
    await purgeRun(j, x, undefined, { allowUnfinished: true });
    expect({
      own: (await windowOnStore(j, requestWindow(x, 'pay', 'a1a1a1a1a1a1a1a1')))?.result,
      neighbour: (await windowOnStore(j, requestWindow(n, 'pay', 'b2b2b2b2b2b2b2b2')))?.result,
    }).toEqual({ own: undefined, neighbour: 'mallory' });
  });

  it("purging x leaves the network sub-runs of a run named 'x:5'", async () => {
    const s = await make(); const j = s.runs as any; const x = `x${unique()}`; const n = `${x}:5`;
    // Each run and its network sub-run are on the store (a sub-run names its parent run).
    await seedModelStep(j, x, { content: [] }, { caller: user('alice'), end: 'open' });
    await seedModelStep(j, `net:${x}:0`, { content: [] }, { caller: user('alice'), parentRunId: x, mint: true });
    await seedModelStep(j, n, { content: [] }, { caller: user('mallory'), end: 'open' });
    await seedModelStep(j, `net:${n}:0`, { content: [] }, { caller: user('mallory'), parentRunId: n, mint: true });
    await purgeRun(j, x, undefined, { allowUnfinished: true });
    expect({
      ownChild: (await j.readRun(`net:${x}:0`)).length > 0,
      neighbourChild: (await j.readRun(`net:${n}:0`)).length > 0,
      neighbourChildStep: await readStepRecord(j, `net:${n}:0`),
    }).toEqual({ ownChild: false, neighbourChild: true, neighbourChildStep: { content: [] } });
  });

  it("x is not in flight because a run named 'x:y' has a running call", async () => {
    const s = await make(); const j = s.runs as any; const x = `x${unique()}`;
    await seedRun(j, x, { caller: user('alice') });
    // The neighbour's call is running on the store (its claim taken, never ended); x has no claim of its own.
    await seedRunningCall(j, `${x}:y`, await seedRun(j, `${x}:y`, { caller: user('mallory') }), 'c1');
    expect({ x: await hasRunningClaim(j, x), neighbour: await hasRunningClaim(j, `${x}:y`) }).toEqual({ x: false, neighbour: true });
  });

  it("x's idempotency ledger lists x's conflicts, not those of a run named 'x:y'", async () => {
    const s = await make(); const j = s.runs as any; const x = `x${unique()}`;
    await recordIdemConflict(j, { runId: x, kind: 'busy' } as any, 'require');
    await recordIdemConflict(j, { runId: `${x}:y`, kind: 'busy' } as any, 'require');
    expect((await readIdemLedger(j, { runId: x })).map((r) => r.runId)).toEqual([x]);
  });
});
