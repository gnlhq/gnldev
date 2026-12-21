// AI5 / M6 (K-1 round 11; AG5): the reading a duplicate check made of a marker's call (`SideReadings`, reused so a
// duplicate that meets an in-flight record does not read the same record twice) is NEVER used for the claimer's OWN
// record: the claim itself just changed that record, so it is read again at the claim.
//
// In-process, in-memory store, at the claim (`claimDupMarker`, the engine's claim of the duplicate marker):
//   - the marker is COMPLETED and names the claiming call itself (run R, call X — AC1's "own index entry": a writer
//     killed after the side records and before the record);
//   - the claimer's own record is its claim now, `running` and live;
//   - the gate's earlier reading, handed in as `seen` for that very marker value, said 'unknown' (what it read before
//     the claim: no record of this work under the key).
// Read fresh, the own record is live → the completed marker is the call's own entry → the claim takes it (won). Reusing
// the gate's reading, the completed marker would speak for itself and the call would be refused as its own duplicate.
// Control: the same marker naming ANOTHER run's call (R2, its claim live too), the same handed-in reading: the claim is
// not won (another call's entry is never the claimer's own; whichever reading decides, it is not takeable).
// PROPOSED SURFACE: none (claimDupMarker is exported for the identity-rule tests).
import { describe, it, expect } from 'vitest';
import { InMemoryStorage } from '../src/index.js';
import { claimDupIn, type DupCell, type DupMarker } from '../src/attempt.js';
import { rowMarkerAsItsCallSays, type DupSide } from '../src/side-rows.js';
import { scopeOf } from '../src/store-scope.js';
import { stableStringify } from '../src/hash.js';
import { seedRun, seedRunningCall } from './store-seed.js';

const DUP = 'xthr:T:dup-pay-27670b7fdef9cd2b';
const SIDE: DupSide = { kind: 'dup', scopeKind: 'thread', scopeId: 'T', toolName: 'pay', digest: '27670b7fdef9cd2b' };

/**
 * The claim over a marker value held in a cell of its own (the arbitration is what is under test, not the side row's
 * write), with the marker read through its call's record exactly as the store's cell reads it (`rowMarkerAsItsCallSays`
 * over the store the two calls' claims are written to).
 */
async function world(markerRun: string): Promise<{ won: boolean; after: unknown }> {
  const j: any = new InMemoryStorage().runs;
  const s = await scopeOf(j, 'world');
  const now = Date.now();
  const X = 'call-x.gnl-abc-0-0';
  // The claimer's own record: its claim, live.
  await seedRun(j, 'R');
  await seedRunningCall(j, 'R', 1, X, { toolName: 'pay' });
  if (markerRun !== 'R') { await seedRun(j, markerRun); await seedRunningCall(j, markerRun, 1, X, { toolName: 'pay' }); }
  let held: DupMarker | undefined = { firstToolCallId: X, firstRunId: markerRun, callKey: `${markerRun}:tool:${X}`, at: now - 1000 } as DupMarker;
  const cell: DupCell = {
    get: async () => held,
    insert: async (next) => { if (held) return false; held = next; return true; },
    replace: async (from, next) => { if (stableStringify(held) !== stableStringify(from)) return false; held = next; return true; },
    asItsCallSays: (raw, seen) => rowMarkerAsItsCallSays(s, j, DUP, SIDE, raw, seen),
  };
  const seen = new Map([[DUP, { raw: stableStringify(held), reading: { standing: 'unknown' as const } }]]);
  const next = { firstToolCallId: X, firstRunId: 'R', at: now, inFlight: true, ttlMs: 30_000 } as DupMarker & { firstRunId: string };
  const got = await claimDupIn(cell, j, next, 30_000, undefined, undefined, seen as any);
  return { won: got.won, after: held };
}

describe('AI5/M6 · the claimer\'s own record is read fresh at its claim, not through the gate\'s reading', () => {
  it('a completed marker naming the claiming call itself: the own record (its live claim) is read again, and the claim takes its own entry', async () => {
    const w = await world('R');
    expect(w.won, `the gate's stale reading ('unknown') was used for the claimer's own record: the call was refused as its own duplicate. Marker after: ${JSON.stringify(w.after)}`).toBe(true);
  });
  it('control: a completed marker naming another run\'s call with the same id is not taken', async () => {
    const w = await world('R2');
    expect(w.won, `another run's call is never the claimer's own entry. Marker after: ${JSON.stringify(w.after)}`).toBe(false);
  });
});
