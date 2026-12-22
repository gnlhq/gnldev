// K-12 K12-39 (after k12-dogrulama-6.md, the xid first-owner case — no longer deferred to S10): A TWIN APPROVED IN ANOTHER
// CHANNEL TAKES OVER THE CROSS-CHANNEL ID, SO THE NEXT APPROVAL SEES IT.
//
// The shape (real processes, one per turn):
//   1. A (`order 42`, conversation th-k1239x, channel chat) dies in its body (SIGKILL). The cross-channel id record names A,
//      in flight.
//   2. B (A's exact arguments, A's conversation) is asked; its question lists A.
//   3. X (`ORDER 42`: the same work identity, another conversation and channel) is asked about A and approved. Its xid claim
//      is lost to A, A is in X's list, so the approval stands and X's body runs. Before the ruling the record kept its first
//      owner A, so X was invisible to every later reader.
//   4. B is approved. Before the ruling: B ran beside a LIVE X (30/30), or over a COMPLETED X without naming it (30/30).
//
// The ruling (one rule for both markers): X's approval takes the id over from A (compare-and-set) before X's body runs. B's
// approval then meets X as an unlisted holder: refused under `block`, asked under `suspend` with X named; over a completed X,
// B is asked again with the completed warning before it runs.
//
// Cells: X live in its body / X completed; under `suspend` without the semantic layer (no confirm), `suspend` with the
// semantic layer and `confirm`, and `block` with `confirm` (without `confirm`, `block` never asks B, so there is no approval).
// The direct door. SQLite always; Postgres with GNL_PG_URL; MySQL with GNL_MYSQL_URL.
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it, expect, afterAll } from 'vitest';
import { xidOnStore } from './store-side-rows.js';
import { KINDS, skipKind, orderWorld, oturn, effectRuns, ranOf, qidOf, reasonOfR, briefR, runOrderCleanups, openQuestionOf, untilFileO, withOrderStorage, type OWorld, type ListedTwin } from './semantic-in-doubt/order-harness.js';

afterAll(runOrderCleanups, 120_000);
const T = { timeout: 900_000 };
const RESOURCE = 'u-k1239x';
const MAX_APPROVALS = 5;

const count = (w: OWorld, id: string) => effectRuns(w).filter((r) => r === id).length;
const runOfListed = (t: ListedTwin) => t.id.split('/')[0]!;
const show = (l?: ListedTwin[]) => (l ? `[${l.map((t) => `${t.id}:${t.state}`).join(' ')}]` : '(no list)');
const isRefusal = (r: any) => r?.result?.ok === false && /DuplicateSideEffect/.test(`${r.result.name} ${r.result.code} ${r.result.message}`);

type Pol = 'suspend-nosem' | 'suspend+confirm' | 'block+confirm';
const POLICIES: Pol[] = ['suspend-nosem', 'suspend+confirm', 'block+confirm'];
const polOf = (p: Pol) => ({ ...(p === 'suspend-nosem' ? { policy: 'suspend-nosem' } : p === 'block+confirm' ? { policy: 'block' } : {}), confirm: p.endsWith('+confirm') });
const here = (p: Pol) => ({ ...polOf(p), threadId: 'th-k1239x', resourceId: RESOURCE, channel: 'chat', ref: 'order 42' });
const there = (p: Pol) => ({ ...polOf(p), threadId: 'th-k1239x-other', resourceId: RESOURCE, channel: 'batch', ref: 'ORDER 42' });

async function xidHolders(w: OWorld): Promise<Array<{ holder: string; inFlight: boolean }>> {
  return withOrderStorage(w, async (s) => {
    const out: Array<{ holder: string; inFlight: boolean }> = [];
    const v: any = await xidOnStore(s.runs, { resourceId: RESOURCE, toolName: 'pay', identity: { ref: 'order 42' } });
    if (v?.first) out.push({ holder: `${v.first.runId}/${v.first.toolCallId}`, inFlight: v.inFlight === true });
    return out;
  });
}

for (const kind of KINDS) {
  describe.skipIf(skipKind(kind))(`K12-39: a twin approved in another channel is seen by the next approval (${kind})`, () => {
    for (const state of ['live', 'completed'] as const) for (const p of POLICIES) {
      it(`K12-39 xid ${state}, ${p}: A dead, B asked naming A; X (same work, other channel) approved against A and ${state === 'live' ? 'in its body' : 'completed'}; B approved`, T, async () => {
        const w = await orderWorld(kind);
        const trail: string[] = [];
        // A dead in its body.
        let ra: any = await oturn(w, { ...here(p), runId: 'A', body: polOf(p).confirm ? 'ok' : 'die-after-effect' });
        for (let i = 0; i < 4 && qidOf(ra); i++) ra = await oturn(w, { ...here(p), runId: 'A', body: 'die-after-effect', start: false, approvals: { [qidOf(ra)!]: true } });
        expect(ra.signal, `setup: A died in its body: ${briefR(ra)}`).toBe('SIGKILL');
        trail.push(`A dead; xid=${JSON.stringify(await xidHolders(w))}`);
        // B asked, naming A.
        const b1: any = await oturn(w, { ...here(p), runId: 'B', body: 'ok' });
        const qb = qidOf(b1);
        const sb = await openQuestionOf(w, 'B');
        trail.push(`B asked ${qb ?? '-'} list=${show(sb?.list)} "${reasonOfR(b1).slice(0, 120)}" ${qb ? '' : briefR(b1)}`);
        expect(qb, `setup: B is asked:\n${trail.join('\n')}`).toBeTruthy();
        expect(sb?.list?.map(runOfListed), `setup: B's question lists only A:\n${trail.join('\n')}`).toEqual(['A']);
        // X asked about A in the other channel, then approved.
        const x1: any = await oturn(w, { ...there(p), runId: 'X', body: 'ok' });
        const sx = await openQuestionOf(w, 'X');
        trail.push(`X asked ${qidOf(x1) ?? '-'} list=${show(sx?.list)} "${reasonOfR(x1).slice(0, 120)}" ${qidOf(x1) ? '' : briefR(x1)}`);
        expect(qidOf(x1), `setup: X is asked (A is the same work, unfinished):\n${trail.join('\n')}`).toBeTruthy();
        expect(sx?.list?.map(runOfListed), `setup: X's question names A:\n${trail.join('\n')}`).toContain('A');
        let release: (() => void) | undefined; let xDone: Promise<any> | undefined;
        if (state === 'live') {
          const ready = join(w.dir, 'X-in'); const go = join(w.dir, 'X-go');
          xDone = oturn(w, { ...there(p), runId: 'X', body: 'hold', holdReady: ready, holdRelease: go, start: false, approvals: { [qidOf(x1)!]: true } }, 300_000);
          release = () => writeFileSync(go, 'go');
          const entered = await Promise.race([untilFileO(ready, 30_000).then(() => true), xDone.then(() => false)]).catch(() => false);
          if (!entered) expect.fail(`setup: X's approval runs X:\n${trail.join('\n')}\n${briefR(await xDone)}`);
        } else {
          const x: any = await oturn(w, { ...there(p), runId: 'X', body: 'ok', start: false, approvals: { [qidOf(x1)!]: true } });
          expect(ranOf(x), `setup: X's approval runs X: ${briefR(x)}`).toBe(true);
        }
        try {
          const xid = await xidHolders(w);
          trail.push(`X ${state}; xid=${JSON.stringify(xid)} effects=${effectRuns(w).join(',')}`);

          // B approved on the question that names only A.
          let r: any = await oturn(w, { ...here(p), runId: 'B', body: 'ok', start: false, approvals: { [qb!]: true } });
          let stored = await openQuestionOf(w, 'B');
          trail.push(`approve ${qb} -> ran=${ranOf(r)} next=${qidOf(r) ?? '-'} refusal=${isRefusal(r)} "${reasonOfR(r).slice(0, 180)}" list=${show(stored?.list)} ${ranOf(r) || qidOf(r) ? '' : briefR(r)} effects=${effectRuns(w).join(',')}`);
          const log = () => trail.join('\n');
          if (state === 'live') {
            expect(count(w, 'B'), `K12-39: B ran beside a LIVE X the person was never shown:\n${log()}`).toBe(0);
            if (p === 'block+confirm') expect(isRefusal(r), `under \`block\`, B is refused:\n${log()}`).toBe(true);
            else {
              expect(qidOf(r), `under \`suspend\`, B is asked again:\n${log()}`).toBeTruthy();
              expect(stored?.list?.map(runOfListed), `the new question names X:\n${log()}`).toContain('X');
              expect(stored?.list?.find((t) => runOfListed(t) === 'X')?.state, `X is named unfinished:\n${log()}`).toBe('in-flight');
            }
            release!(); await xDone; release = undefined;
            trail.push(`X released; effects=${effectRuns(w).join(',')}`);
          } else {
            expect(count(w, 'B'), `K12-39: B ran over a COMPLETED X without naming it:\n${log()}`).toBe(0);
            if (p === 'block+confirm' && isRefusal(r)) {
              console.log(`[${kind}] xid ${state} ${p}\n${log()}`);
              expect(xid.map((x) => x.holder.split('/')[0]), `K12-39: X's approval took the cross-channel id over from A:\n${log()}`).toEqual(['X']);
              return;
            }
            expect(qidOf(r), `B is asked again about X:\n${log()}`).toBeTruthy();
            expect(stored?.list?.find((t) => runOfListed(t) === 'X')?.state, `the new question names X as completed:\n${log()}`).toBe('completed');
            expect(reasonOfR(r), `the question carries the completed warning:\n${log()}`).toMatch(/completed/i);
          }
          // What the store said once X was approved (read before B's approval; asserted after the behaviour).
          expect(xid.map((x) => x.holder.split('/')[0]), `K12-39: X's approval took the cross-channel id over from A:\n${log()}`).toEqual(['X']);
          if (state === 'live') expect(xid[0]!.inFlight, 'the id X holds is in flight').toBe(true);
          // The person approves on: B runs at most once, and only on a question that names X.
          let lastList: ListedTwin[] = [];
          for (let i = 0; i < MAX_APPROVALS && qidOf(r); i++) {
            lastList = stored?.list ?? [];
            const reason = reasonOfR(r);
            r = await oturn(w, { ...here(p), runId: 'B', body: 'ok', start: false, approvals: { [qidOf(r)!]: true } });
            stored = await openQuestionOf(w, 'B');
            trail.push(`approve -> ran=${ranOf(r)} next=${qidOf(r) ?? '-'} refusal=${isRefusal(r)} (approved on "${reason.slice(0, 120)}" list=${show(lastList)})`);
            if (ranOf(r)) expect(reason, `B ran on a question without the completed warning:\n${log()}`).toMatch(/completed/i);
          }
          console.log(`[${kind}] xid ${state} ${p}\n${log()}`);
          expect(count(w, 'B'), `B's effect count:\n${log()}`).toBeLessThanOrEqual(1);
          if (count(w, 'B') === 1) expect(lastList.map(runOfListed), `B ran on a question that does not name X:\n${log()}`).toContain('X');
        } finally { if (release) { release(); await xDone; } }
      });
    }
  });
}
