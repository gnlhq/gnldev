// AG3 (K-1 round 10; verifier finding G2): a side record speaks through a call record only if that record is THE SAME
// WORK — same tool and same arguments digest as the side record's own. A record under the same key for other work (a
// run id used again after its records were swept) is treated as ABSENT: the side record speaks as it would with no
// record (the round-6 behaviour, which main shares).
//
// The reuse world (real Postgres, real processes): run A asks `pay(F-9)` in conversation th-t10; its process dies
// BEFORE the effect (F-9 never happened): the conversation marker and the cross-channel id stay in flight, naming A and
// its call. An operator cancels A; retention sweeps it only when told (`keepSuspended: false`: a run whose effect is in doubt is never deleted unasked). A new run under the SAME id A asks `pay(F-10)`:
// the scripted provider gives the same call id, so the engine mints the same toolCallId — the record under A's call key
// is now F-10's success. Then C (another run, same conversation) asks `pay(F-9)`.
//   - C is met exactly as in the control where A's record is simply absent (the same world without the reuse): it is
//     never told "already completed", and under `skip` its work is not skipped as done (measured on ef51eb10 by the
//     verifier: "already completed" / skipped, though F-9 never ran).
// The positive sibling (same work under the same key still speaks): the same world, but the reused A asks `pay(F-9)`
// again and succeeds — then the marker is set back to its in-flight form over that success (what 0.18's torn state
// left, AC2(c)). C, asking F-9, is met as after a normal success ("already succeeded"), and its body does not run.
// Actions: suspend, skip. Claim TTL 2 s so the stale marker is judged stale without waiting 30 s.
// PROPOSED SURFACE: none. The marker of the sibling is set by hand (stated above: a reachable shape, AC2(c)).
import { describe, it, expect, afterAll } from 'vitest';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PG, freshDb, cleanupAll, runProcess, withStorage, sql, sideRecords, formOf, textOf, pool, normalise, SAYS_COMPLETED, type Db } from './call-record-truth/harness.js';
import { scopeOf } from '../src/store-scope.js';
import { engineOf } from '../src/store/port.js';
import type { SqlEngine } from '../src/store/sql-dialect/dialect.js';
import { ageSideRows } from './store-side-rows.js';
import { cancelAgentRun, sweepRuns } from '../src/index.js';

afterAll(cleanupAll);
const here = dirname(fileURLToPath(import.meta.url));
const WORKER = join(here, 'fixtures', 'a-holder-cut-off-from-the-store-worker.ts');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const TTL = 2000;
type Action = 'suspend' | 'skip';
type Case = 'reused-other-work' | 'absent-control' | 'reused-same-work' | 'success-control';

let n = 0;
const proc = (db: Db, o: Record<string, unknown>) => {
  const result = join(db.dir, `p-${n++}.json`);
  return runProcess(WORKER, { db: db.url, threadId: 'th-t10', resourceId: 'u-t10', layer: 'thread', decl: 'side', claimTtlMs: TTL, ...o, result }, result, 80_000);
};
const effectRefs = async (db: Db): Promise<string[]> => (await sql(db, 'SELECT ref FROM k1_t10_effects ORDER BY id').catch(() => [])).map((r: any) => r.ref);

interface Seen { setup: string[]; c: any; refsBeforeC: string[]; refsAfterC: string[]; sides: string }
async function world(action: Action, c: Case): Promise<Seen> {
  const db = freshDb(`t10-reuse-${action}-${c}`);
  const setup: string[] = [];
  if (c === 'success-control') {
    const a = await proc(db, { runId: 'run-a', ref: 'F-9', action, start: true, body: 'ok' });
    if (!a.result?.ok) setup.push(`A: ${textOf(a.result)}`);
  } else {
    const a = await proc(db, { runId: 'run-a', ref: 'F-9', action, start: true, body: 'crash-before' });
    if (a.signal !== 'SIGKILL') setup.push('A did not die before its effect');
    await withStorage(db, async (st) => { await cancelAgentRun(st.runs as any, 'run-a', { reason: 'operator' }); });
    await sleep(TTL + 1500);
    // A run whose effect's fate is unknown is kept by retention unless `keepSuspended: false` says it may go (a canceled one included).
    // Retention, not `purgeRun`: a purge leaves an `erased` tombstone and its id is never born again; a sweep leaves a `swept` one.
    const swept: any = await withStorage(db, async (st) => sweepRuns(st.runs as any, { olderThanMs: 0, keepSuspended: false, now: Date.now() + 1000 } as any));
    if (!(swept?.purged ?? []).includes('run-a')) setup.push(`retention did not sweep A: ${textOf(swept)}`);
    if (c !== 'absent-control') {
      const ref = c === 'reused-same-work' ? 'F-9' : 'F-10';
      // S0 ruling (K-7a): a swept id is re-born only by a deliberate re-run.
      const a2 = await proc(db, { runId: 'run-a', ref, action, start: true, body: 'ok', tombstonePolicy: 'ignore' });
      if (!a2.result?.ok || (await effectRefs(db)).join() !== ref) setup.push(`the reused A did not do ${ref}: ${textOf(a2.result)}`);
    }
    if (c === 'reused-same-work') {
      // The marker back to its in-flight form over that success (the shape 0.18's torn state leaves, AC2(c)).
      // Built on the store's side row (a hand-made state, stated above: the store itself writes a success and its side rows in one call).
      await withStorage(db, async (st) => {
        const sc = await scopeOf(st.runs, 't');
        const e = engineOf(sc.store) as SqlEngine;
        const d = e.dialect;
        const n = (await e.query(`UPDATE ${d.table('call_claims')} SET state = 'in_flight', holder_hold_id = NULL, claim_ttl_ms = $1, settled_at = NULL WHERE org_id = $2 AND kind = 'dup' AND state = 'succeeded'`, [TTL, sc.at.orgId ?? ''])).rowCount ?? 0;
        if (n === 0) setup.push('no completed duplicate marker to put back in flight');
        await ageSideRows(st.runs, { kinds: ['dup'] }, 10 * TTL);
      });
    }
  }
  const sides = (await sideRecords(db)).map((x) => `${x.key.replace(/[0-9a-f]{16}/, 'H')}=${formOf(x.value) === 'released' ? 'REL' : formOf(x.value) === 'in-flight' ? 'INFLIGHT' : 'DONE'}`).join(' ');
  const refsBeforeC = await effectRefs(db);
  const cr = await proc(db, { runId: 'run-c', ref: 'F-9', action, start: true, body: 'ok' });
  return { setup, c: normalise(cr.result ? (({ ops: _o, blocked: _b, ...rest }) => rest)(cr.result) : { noResult: cr.stderr.slice(-300) }, ['run-a', 'run-c']), refsBeforeC, refsAfterC: await effectRefs(db), sides };
}

describe.skipIf(!PG)('AG3 · a run id used again does not lend its success to other work', () => {
  for (const action of ['suspend', 'skip'] as const) {
    describe(`action '${action}'`, () => {
      const seen = new Map<Case, Seen>();
      it('setup: the reuse worlds and their controls', { timeout: 300_000 }, async () => {
        const cases: Case[] = ['reused-other-work', 'absent-control', 'reused-same-work', 'success-control'];
        const res = await pool(cases, 2, (c) => world(action, c));
        cases.forEach((c, i) => seen.set(c, res[i]!));
        for (const [c, s] of seen) console.log(`[t10-reuse] ${action}/${c} setup=${textOf(s.setup)} sides=${s.sides} refs ${textOf(s.refsBeforeC)}->${textOf(s.refsAfterC)}\n  C=${String(textOf(s.c)).slice(0, 360)}`);
      });
      it('the reused id did other work (F-10): C asking F-9 is never told "already completed" and is met as with no record', () => {
        const w = seen.get('reused-other-work')!; const ctl = seen.get('absent-control')!;
        expect(w.setup, 'setup').toEqual([]);
        expect(ctl.setup, 'control setup').toEqual([]);
        expect(textOf(w.c), `AG3: F-9 never ran, yet C was told it completed (another work's success under the same key): ${textOf(w.c)}`).not.toMatch(SAYS_COMPLETED);
        expect(w.refsAfterC.filter((r) => r === 'F-9').length, 'C\'s effect count for F-9 as in the control').toBe(ctl.refsAfterC.filter((r) => r === 'F-9').length);
        expect(w.c, `AG3: met as with no record.\n  control (A's record absent): ${textOf(ctl.c)}\n  got:                         ${textOf(w.c)}`).toEqual(ctl.c);
      });
      it('positive sibling: the reused id did the same work (F-9): its success still speaks, C is met as after a normal success', () => {
        const w = seen.get('reused-same-work')!; const ctl = seen.get('success-control')!;
        expect(w.setup, 'setup').toEqual([]);
        expect(ctl.setup, 'control setup').toEqual([]);
        expect(w.refsAfterC, `C's body did not run over F-9's success: ${textOf(w.c)}`).toEqual(w.refsBeforeC);
        expect(textOf(w.c), `the same work's success speaks (marker in flight over it): ${textOf(w.c)}`).toMatch(SAYS_COMPLETED);
        expect(w.c, `met as after a normal success.\n  control: ${textOf(ctl.c)}\n  got:     ${textOf(w.c)}`).toEqual(ctl.c);
      });
    });
  }
});
