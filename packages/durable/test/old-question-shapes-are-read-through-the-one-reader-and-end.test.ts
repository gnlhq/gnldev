// K-12 K12-38, guard for the refactor to one constructor and one reader: QUESTIONS WRITTEN BY OLDER BUILDS ARE STILL READ, AND
// THEIR CHAINS END. The reader (`seenTwinsOf`) handles the old shapes; this pins what an approval of each does.
//
// The question is written by the engine, then rewritten in the store to an old shape:
//   0.18          no twin fields at all (`twin`, `twinCall`, `twinCalls` removed) — a duplicate question from before K12-37,
//                 or a confirm question from 0.18. Accepted (K12-35 D1, K12-37): asked once more, in the safe direction.
//   pre-K12-34    one `twin` + one `twinCall` (no per-twin state), no `twinCalls` — read as a list of one (K12-34).
// Cells (real processes, the default `suspend` policy; A runs B's exact arguments):
//   0.18 duplicate, A dead        approval → at most one more question (new identity), then B runs once.
//   0.18 duplicate, A alive       the approval never runs B beside the live A; once A completes, B runs once, on a question that
//                                 said A completed (A7).
//   0.18 confirm, A dead          approval → at most one more question, then B runs once.
//   pre-K12-34 confirm, A dead    A unchanged and listed (a list of one): the approval stands — B runs once, no re-ask.
//   pre-K12-34 confirm, A alive   approval while A runs → asked again "running right now"; A completes → B runs once, told it
//                                 completed. (A worsening of the listed twin, read from the old fields.)
// Every re-ask has a new identity; every chain ends within MAX_APPROVALS. Without the semantic layer and with it (the duplicate
// cells). SQLite always; Postgres with GNL_PG_URL; MySQL with GNL_MYSQL_URL. The in-process pre-K12-34 cells under confirm and
// the semantic question: an-old-question-with-one-twin-is-read-as-a-list-of-one.test.ts.
import { describe, it, expect, afterAll } from 'vitest';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { scopeOf } from '../src/store-scope.js';
import { engineOf } from '../src/store/port.js';
import type { SqlEngine } from '../src/store/sql-dialect/dialect.js';
import { payloadOf, payloadText } from '../src/store/values.js';
import { KINDS, skipKind, orderWorld, oturn, effectRuns, ranOf, qidOf, reasonOfR, briefR, untilFileO, runOrderCleanups, withOrderStorage, type OWorld } from './semantic-in-doubt/order-harness.js';

afterAll(runOrderCleanups, 120_000);
const T = { timeout: 600_000 };
const MAX_APPROVALS = 5;
const RUNNING_NOW = /is running right now/i;
const COMPLETED = /ALREADY COMPLETED|already succeeded|already completed/i;
const count = (w: OWorld, id: string) => effectRuns(w).filter((r) => r === id).length;

type Shape = '0.18' | 'pre-K12-34';
/**
 * Rewrites run `runId`'s open question to an old shape; returns the stored question as it now is (for the log).
 * A question's sentinel is the suspended call row's `result` today; it is rewritten through the store's engine (SQL stores: every kind here).
 */
async function toOldShape(w: OWorld, runId: string, shape: Shape): Promise<string> {
  return withOrderStorage(w, async (s) => {
    const out: string[] = [];
    const sc = await scopeOf(s.runs, 'to-old-shape');
    const e = engineOf(sc.store) as SqlEngine;
    if (e.family !== 'sql') throw new Error('this test rewrites the stored question: SQL stores only');
    const d = e.dialect;
    const org = sc.at.orgId ?? '';
    for (const r of (await e.query(`SELECT call_id, ${d.jsonRead('result')} FROM ${d.table('tool_calls')} WHERE org_id = $1 AND run_id = $2 AND state = 'suspended'`, [org, runId])).rows) {
      const sentinel: any = payloadOf(d.readText(r.result));
      const sus = sentinel?.__gnl_suspend;
      if (!sus) continue;
      if (shape === '0.18') { delete sus.twin; delete sus.twinCall; delete sus.twinCalls; }
      else {
        const named = sus.twinCall ?? sus.twinCalls?.[sus.twinCalls.length - 1];
        expect(named, `setup: the question named a twin to rewrite: ${JSON.stringify(sus)}`).toBeTruthy();
        const { state, ...old } = named;
        sus.twin = sus.twin ?? state;
        sus.twinCall = old; delete sus.twinCall.state;
        delete sus.twinCalls;
      }
      await e.query(`UPDATE ${d.table('tool_calls')} SET result = $1 WHERE org_id = $2 AND call_id = $3`, [payloadText(sentinel), org, r.call_id]);
      out.push(`${sus.toolCallId} kind=${sus.kind} twin=${sus.twin ?? '-'} twinCall=${sus.twinCall ? JSON.stringify(sus.twinCall) : '-'} twinCalls=${sus.twinCalls ? 'present' : '-'}`);
    }
    return out.join(' | ');
  });
}

for (const kind of KINDS) {
  describe.skipIf(skipKind(kind))(`K12-38 guard: old question shapes are read and their chains end (${kind})`, () => {
    const cells: Array<{ shape: Shape; asker: 'duplicate' | 'confirm'; a: 'dead' | 'alive'; policy: 'suspend-nosem' | 'suspend' }> = [
      { shape: '0.18', asker: 'duplicate', a: 'dead', policy: 'suspend-nosem' },
      { shape: '0.18', asker: 'duplicate', a: 'dead', policy: 'suspend' },
      { shape: '0.18', asker: 'duplicate', a: 'alive', policy: 'suspend-nosem' },
      { shape: '0.18', asker: 'duplicate', a: 'alive', policy: 'suspend' },
      { shape: '0.18', asker: 'confirm', a: 'dead', policy: 'suspend-nosem' },
      { shape: 'pre-K12-34', asker: 'confirm', a: 'dead', policy: 'suspend-nosem' },
      { shape: 'pre-K12-34', asker: 'confirm', a: 'alive', policy: 'suspend-nosem' },
    ];
    for (const c of cells) {
      it(`${c.shape} ${c.asker} question, A ${c.a} (${c.policy}): read, and the chain ends with B run once`, T, async () => {
        const w = await orderWorld(kind);
        const P = { threadId: 'th-k1238o', resourceId: 'u-k1238o', channel: 'chat', ...(c.policy === 'suspend' ? {} : { policy: c.policy }), ...(c.asker === 'confirm' ? { confirm: true } : {}) };
        const trail: string[] = [];
        let completeA: (() => Promise<void>) | undefined;
        if (c.a === 'dead') {
          let ra: any = await oturn(w, { ...P, runId: 'A', ref: 'order 42', body: 'die-after-effect' });
          for (let i = 0; i < 3 && qidOf(ra); i++) ra = await oturn(w, { ...P, runId: 'A', ref: 'order 42', body: 'die-after-effect', start: false, approvals: { [qidOf(ra)!]: true } });
          expect(ra.signal, `setup: A died in its body: ${briefR(ra)}`).toBe('SIGKILL');
        } else {
          const ready = join(w.dir, 'A-in'); const go = join(w.dir, 'A-go');
          const hold = { body: 'hold', holdReady: ready, holdRelease: go };
          let p: Promise<any>;
          if (c.asker === 'confirm') {
            const ra: any = await oturn(w, { ...P, runId: 'A', ref: 'order 42', body: 'ok' });
            expect(qidOf(ra), `setup: A (confirm) is asked: ${briefR(ra)}`).toBeTruthy();
            p = oturn(w, { ...P, runId: 'A', ref: 'order 42', ...hold, start: false, approvals: { [qidOf(ra)!]: true } }, 300_000);
          } else p = oturn(w, { ...P, runId: 'A', ref: 'order 42', ...hold }, 300_000);
          await untilFileO(ready);
          completeA = async () => { writeFileSync(go, 'go'); const r: any = await p; expect(ranOf(r), `setup: A completed: ${briefR(r)}`).toBe(true); trail.push(`A completed effects=${effectRuns(w).join(',')}`); };
        }
        const B = { ...P, runId: 'B', ref: 'order 42', body: 'ok' };
        const b1: any = await oturn(w, B);
        expect(qidOf(b1), `setup: B is asked: ${briefR(b1)}`).toBeTruthy();
        trail.push(`b1 ${qidOf(b1)} "${reasonOfR(b1).slice(0, 120)}"`);
        const rewritten = await toOldShape(w, 'B', c.shape);
        expect(rewritten, 'setup: B\'s open question was rewritten to the old shape').not.toBe('');
        trail.push(`rewritten to ${c.shape}: ${rewritten}`);

        let r: any = b1; let reasks = 0; let ranOn: string | undefined; let bBesideA = 0;
        const ids = new Set<string>([qidOf(b1)!]);
        for (let i = 0; i < MAX_APPROVALS && qidOf(r) && !ranOf(r); i++) {
          const asked = { q: qidOf(r)!, reason: reasonOfR(r) };
          r = await oturn(w, { ...B, start: false, approvals: { [asked.q]: true } });
          trail.push(`approve ${asked.q} -> ran=${ranOf(r)} next=${qidOf(r) ?? '-'} "${reasonOfR(r).slice(0, 120)}" effects=${effectRuns(w).join(',')}${ranOf(r) || qidOf(r) ? '' : ` ${briefR(r)}`}`);
          if (ranOf(r)) ranOn = asked.reason;
          else {
            expect(qidOf(r), `an approval neither ran B nor asked again:\n${trail.join('\n')}`).toBeTruthy();
            expect(ids.has(qidOf(r)!), `K12-2: a re-ask has a new identity:\n${trail.join('\n')}`).toBe(false);
            ids.add(qidOf(r)!); reasks++;
          }
          if (completeA && i === 0) {
            bBesideA = count(w, 'B');
            if (c.shape === 'pre-K12-34') expect(reasonOfR(r), `K12-10: the old question's listed twin is alive: asked again "running right now":\n${trail.join('\n')}`).toMatch(RUNNING_NOW);
            await completeA(); completeA = undefined;
          }
        }
        console.log(`[K12-38 old shapes ${kind}] ${c.shape} ${c.asker} A ${c.a} ${c.policy}: reasks=${reasks}\n${trail.join('\n')}`);
        expect(bBesideA, `B ran beside the live A on the approval of an old-shaped question:\n${trail.join('\n')}`).toBe(0);
        expect(ranOf(r), `the chain ended with B run (within ${MAX_APPROVALS} approvals):\n${trail.join('\n')}`).toBe(true);
        expect(count(w, 'B'), `B ran once:\n${trail.join('\n')}`).toBe(1);
        if (c.a === 'alive') expect(String(ranOn ?? ''), `A7: the question whose approval ran B said A completed:\n${trail.join('\n')}`).toMatch(COMPLETED);
        else if (c.shape === 'pre-K12-34') expect(reasks, `K12-34: the listed twin unchanged — no re-ask:\n${trail.join('\n')}`).toBe(0);
        else expect(reasks, `K12-37/D1: an old question is asked at most once more:\n${trail.join('\n')}`).toBeLessThanOrEqual(1);
      });
    }
  });
}
