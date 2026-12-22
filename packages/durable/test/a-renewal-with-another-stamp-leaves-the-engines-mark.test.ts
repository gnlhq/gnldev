// AI5 / M2 (K-1 round 11; AG1): the holder's renewal removes the engine's "concluded dead" mark only over ITS OWN
// stamp. A renewal from an attempt whose stamp is no longer the record's — another attempt's claim stands there, and
// that claim carries the mark — does not remove the mark and does not write over the other claim: the old attempt is
// lost, as before.
//
// The world (real processes, real Postgres, no process liveness): P1 runs A; the body of `pay` runs 24 s; claim TTL 3 s.
// As the body starts P1 is cut off from its journal, so its claim is not renewed. While it is cut off the test writes the
// call's record by hand (a built state, ruling Z2):
//   foreign  ANOTHER attempt's claim (a later `startedAt`, attempts + 1, its own hold) with the engine's mark — what a
//            takeover of the stale claim that the engine then concluded dead leaves;
//   own      P1's OWN stamp, unchanged, with only the engine's mark added (AC7's mark over P1's claim) — the control.
// Then P1 reaches the store again and renews (about once a second). Read 3 s later:
//   foreign: the mark and the other claim are still there (P1 lost; its warning says the claim is not its own);
//   own:     the mark is gone and the claim is P1's (AG1: the renewal over its own claim lands).
// P1 is then SIGKILLed (its `dieFile`) — the rest of its body is not needed. PROPOSED SURFACE: none.
import { describe, it, expect, afterAll } from 'vitest';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeFileSync, rmSync, existsSync, readFileSync } from 'node:fs';
import { PG, freshDb, cleanupAll, runProcess, withStorage, textOf, pool, type Db, type Exit, untilFileOrExit } from './call-record-truth/harness.js';
import { scopeOf } from '../src/store-scope.js';
import { mintCallId } from '../src/call-identity.js';
import type { CallRow } from '../src/store/tool-calls/types.js';

afterAll(cleanupAll);
const here = dirname(fileURLToPath(import.meta.url));
const WORKER = join(here, 'fixtures', 'a-holder-cut-off-from-the-store-worker.ts');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const TTL = 3000, BODY = 24000;
type Case = 'foreign' | 'own';

let n = 0;
function proc(db: Db, o: Record<string, unknown>): Promise<Exit> {
  const result = join(db.dir, `p-${n++}.json`);
  return runProcess(WORKER, { db: db.url, threadId: 'th-t11', resourceId: 'u-t11', ref: 'F-9', layer: 'none', decl: 'side', ...o, result }, result, 80_000);
}

/** A's call row as the store holds it. */
// The store keeps the call under the id the engine minted for the provider's `call-A` (step 0, first call), not the raw one.
const rowOf = (db: Db): Promise<CallRow | undefined> => withStorage(db, async (st) => {
  const s = await scopeOf(st.runs, 'a-renewal');
  return s.store.toolCalls.readCallOf({ ...s.at, runId: 'A', toolCallId: mintCallId('call-A', 'A', 0, 0) } as never);
});

interface Seen { setup: string[]; written?: CallRow; after?: CallRow; warns: string }
async function world(c: Case): Promise<Seen> {
  const db = freshDb(`t11-renew-${c}`);
  const setup: string[] = [];
  const partition = join(db.dir, 'partition'), started = join(db.dir, 'started'), die = join(db.dir, 'die'), events = join(db.dir, 'events');
  const p1 = proc(db, { runId: 'A', claimTtlMs: TTL, start: true, body: 'ok', bodyMs: BODY, partition, started, dieFile: die, noLiveness: true, events, tag: 'P1' });
  // Wait for the body to start, however long the process takes to come up under load (bounded by its own watchdog).
  await untilFileOrExit(started, p1);
  if (!existsSync(started)) setup.push('P1 never started its body');
  writeFileSync(partition, 'x');
  await sleep(1500);
  const found = await rowOf(db);
  if (found?.state !== 'running') setup.push(`A's call row is not P1's running claim: ${textOf(found)}`);
  const out: Seen = { setup, warns: '' };
  if (found) {
    await withStorage(db, async (st) => {
      const sc = await scopeOf(st.runs, 'a-renewal');
      const calls = sc.store.toolCalls;
      let seen = { claimEpoch: found.claimEpoch, holdId: found.holdId!, renewedAt: found.renewedAt };
      if (c === 'foreign') {
        const epoch = await calls.readRunEpoch({ ...sc.at, runId: 'A' } as never);
        const taken = await calls.takeClaim({
          ...sc.at, runId: 'A', attemptEpoch: epoch!, claimTtlMs: TTL, holdId: 'another-attempt',
          call: { callId: found.callId, toolCallId: found.toolCallId, toolName: found.toolName, callAddress: `A:tool:${found.toolCallId}`, argsHash: found.argsHash ?? '0000000000000001', sideEffect: found.sideEffect, requestRootId: found.requestRootId, subjectId: 'u-t11' },
          over: { state: found.state, claimEpoch: found.claimEpoch },
        } as never);
        if (taken.outcome !== 'taken') setup.push(`the takeover was not taken: ${textOf(taken)}`);
        else seen = { claimEpoch: taken.holder.claimEpoch, holdId: 'another-attempt', renewedAt: (await calls.readCall({ ...sc.at, callId: found.callId } as never))!.renewedAt };
      }
      const marked = await calls.concludeDead({ ...sc.at, callId: found.callId, seen } as never);
      if (marked !== 'marked') setup.push(`the engine's mark was not written: ${marked}`);
    });
    out.written = await rowOf(db);
  }
  rmSync(partition, { force: true });
  await sleep(3000);
  out.after = await rowOf(db);
  writeFileSync(die, 'x');
  await p1;
  out.warns = existsSync(events) ? readFileSync(events, 'utf8').split('\n').filter((l) => / WARN /.test(l) && !/threadId/.test(l)).join('\n') : '';
  return out;
}

describe.skipIf(!PG)('AI5/M2 · a renewal with another stamp leaves the engine\'s mark', () => {
  const seen = new Map<Case, Seen>();
  it('setup: the foreign-stamp world and the own-stamp control', { timeout: 200_000 }, async () => {
    const cs: Case[] = ['foreign', 'own'];
    const res = await pool(cs, 2, world);
    cs.forEach((c, i) => seen.set(c, res[i]!));
    for (const [c, s] of seen) console.log(`[t11-renew] ${c} setup=${textOf(s.setup)} after=${textOf({ claimEpoch: s.after?.claimEpoch, attempt: s.after?.attempt, hold: s.after?.holdId, concludedDead: s.after?.concludedDead })} written=${textOf({ claimEpoch: s.written?.claimEpoch, hold: s.written?.holdId })}\n  ${s.warns.slice(-400)}`);
  });
  it('foreign: another attempt\'s marked claim stands; the old holder\'s renewal neither removes the mark nor writes over it', () => {
    const s = seen.get('foreign')!;
    expect(s.setup, 'setup').toEqual([]);
    expect(s.written?.concludedDead, 'the mark was written over the other attempt\'s claim').toBe(true);
    expect(s.after?.concludedDead, `M2: a renewal with a different stamp removed the engine's mark: ${textOf(s.after)}`).toBe(true);
    expect({ claimEpoch: s.after?.claimEpoch, hold: s.after?.holdId }, 'the other attempt\'s claim still stands').toEqual({ claimEpoch: s.written?.claimEpoch, hold: 'another-attempt' });
  });
  it('control (own stamp + mark): the holder\'s renewal lands and removes the mark (AG1)', () => {
    const s = seen.get('own')!;
    expect(s.setup, 'setup').toEqual([]);
    expect(s.written?.concludedDead, 'the mark was written over P1\'s claim').toBe(true);
    expect(s.after?.concludedDead, `AG1: the renewal over its own claim removes the mark: ${textOf(s.after)}`).toBe(false);
    expect(s.after?.holdId, 'the claim is P1\'s').toBe(s.written?.holdId);
  });
});
