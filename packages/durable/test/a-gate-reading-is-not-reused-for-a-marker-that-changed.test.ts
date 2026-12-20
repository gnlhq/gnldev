// AJ4 / N8 (K-1 round 12; verifier finding H5; AG5): the reading a duplicate check made of a marker's call is reused
// only while the marker is the SAME VALUE it was read from. A marker that changed since (another writer completed,
// re-dated or replaced it) is read again through its call's record.
//
// In-process, in-memory store, `rowMarkerAsItsCallSays` (the reader every duplicate check goes through):
//   - the marker is completed and names call R:X, whose record is a stale `running` claim (its body's outcome open);
//   - `seen` holds an earlier reading for the same marker key, made from a DIFFERENT marker value, that said
//     'succeeded'.
// Read fresh, the open record makes the completed marker stand as that call's attempt in flight (standing 'open').
// Reusing the earlier reading, it would speak as a success. Control: with `seen` holding that reading for the SAME
// marker value, the reading is reused (standing 'succeeded') — AG5's saving, unchanged.
// PROPOSED SURFACE: none (rowMarkerAsItsCallSays, the reader over the store's side row, is exported for the reader's own tests).
import { describe, it, expect } from 'vitest';
import { InMemoryStorage } from '../src/index.js';
import { runKeys } from '../src/journal.js';
import type { DupMarker } from '../src/attempt.js';
import { rowMarkerAsItsCallSays } from '../src/side-rows.js';
import { scopeOf } from '../src/store-scope.js';
import { stableStringify } from '../src/hash.js';
import { seedRun, seedRunningCall } from './store-seed.js';

const DUP = 'xthr:T:dup-pay-27670b7fdef9cd2b';
const X = 'call-x.gnl-abc-0-0';

async function read(memoFor: 'other-value' | 'same-value'): Promise<{ standing?: string; inFlight?: boolean }> {
  const j: any = new InMemoryStorage().runs;
  const old = Date.now() - 120_000;
  // The call's record is a stale `running` claim: taken through the store, its renewal long past (a holder that stopped).
  const epoch = await seedRun(j, 'R');
  await seedRunningCall(j, 'R', epoch, X, { toolName: 'pay', claimTtlMs: 3_000, ageMs: 120_000 });
  const s = await scopeOf(j, 'gate-reading');
  const stored: DupMarker = { firstToolCallId: X, firstRunId: 'R', callKey: runKeys.tool('R', X), at: old } as DupMarker;
  const raw = memoFor === 'same-value' ? stableStringify(stored) : stableStringify({ ...stored, at: old - 1 });
  const seen = new Map([[DUP, { raw, reading: { standing: 'succeeded' as const } }]]);
  const side = { kind: 'dup', scopeKind: 'thread', scopeId: 'T', toolName: 'pay' } as never;
  const r = await rowMarkerAsItsCallSays(s, j, DUP, side, stored, seen as any);
  return { standing: r.standing, inFlight: (r.marker as { inFlight?: boolean } | undefined)?.inFlight };
}

describe('AJ4/N8 · a gate\'s reading is not reused for a marker that changed', () => {
  it('the marker changed since the reading: it is read again through its call\'s open record (not a success)', async () => {
    const r = await read('other-value');
    expect(r.standing, `a reading made from another marker value was reused: ${JSON.stringify(r)}`).toBe('open');
    expect(r.inFlight, 'the completed marker stands as its call\'s attempt in flight').toBe(true);
  });
  it('control: the same marker value — the reading is reused (AG5)', async () => {
    const r = await read('same-value');
    expect(r.standing, `AG5: the reading for the same value is reused: ${JSON.stringify(r)}`).toBe('succeeded');
  });
});
