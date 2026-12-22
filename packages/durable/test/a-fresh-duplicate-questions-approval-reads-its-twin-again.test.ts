// K-12 K12-38 (Y1 of the fifth verification): THE APPROVAL OF A FRESH DUPLICATE QUESTION READS ITS TWIN AGAIN.
//
// The default policy (`sideEffectDuplicates: { action: 'suspend' }`), a side-effecting tool WITHOUT `confirm`. A runs B's exact
// arguments and is in its body. B is asked "has not finished — it may have run": the duplicate question the claim writes for a
// call outside any re-ask chain (K12-37: it lists the twin it names; it has no `twin` field). When the approval arrives, the
// engine reads that twin again, as for every other question (K12-15: "confirm, the semantic gate's own question, a duplicate
// question; every door"):
//   alive      A is still in its body (its holder known alive: the store's process liveness) → B does not run beside A; it is
//              asked again, "is running right now", under a new identity (K12-10, K12-13). Once A completes, the person is told
//              so before B runs (A7): the question whose approval runs B says the work completed. B runs exactly once.
//   complete   A completed before the approval → B does not run on that approval; it is asked again with the completed warning
//              (A7, K12-1), new identity; that approval runs B once.
//   xid-alive / xid-complete   the same with a cross-channel identity twin: X ('ORDER 42', B's declared business identity) in
//              another channel and conversation, alive or completed.
//   dead       control: A SIGKILLed in its body (holder dead, A unchanged since the question) → the approval stands (K12-16):
//              B runs once, no re-ask.
//
// Before the fix (0b727505), `twinVerdict` opens with `if (sus.twin === undefined && sus.kind !== 'semantic') return undefined`:
// the fresh duplicate question has no `twin`, so neither re-read runs and B runs on the first approval (alive: beside A;
// complete: without the warning).
//
// Real processes (fixtures/k12-order-worker.ts), one per turn; A held in its body in its own process. Without the semantic layer
// and with it. SQLite always; Postgres with GNL_PG_URL; MySQL with GNL_MYSQL_URL. The four doors: packages/server/test/
// a-fresh-duplicate-questions-approval-reads-its-twin-again-at-every-door.test.ts.
import { describe, it, expect, afterAll } from 'vitest';
import { writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { KINDS, skipKind, orderWorld, oturn, effectRuns, ranOf, qidOf, reasonOfR, briefR, untilFileO, runOrderCleanups, openQuestionOf, type OWorld, type ListedTwin } from './semantic-in-doubt/order-harness.js';

afterAll(runOrderCleanups, 120_000);
const T = { timeout: 600_000 };
const MAX_APPROVALS = 5;
const UNFINISHED = /not (yet )?finished/i;
const RUNNING_NOW = /is running right now/i;
const COMPLETED = /ALREADY COMPLETED|already succeeded|already completed/i;
const count = (w: OWorld, id: string) => effectRuns(w).filter((r) => r === id).length;
const show = (l?: ListedTwin[]) => (l ? `[${l.map((t) => `${t.id}:${t.state}`).join(' ')}]` : '(no list)');

type Policy = 'suspend-nosem' | 'suspend';
const POLICIES: Policy[] = ['suspend-nosem', 'suspend'];

for (const kind of KINDS) for (const policy of POLICIES) {
  describe.skipIf(skipKind(kind))(`K12-38 Y1: a fresh duplicate question's approval reads its twin again (${kind}, ${policy})`, () => {
    const P = policy === 'suspend' ? {} : { policy };
    const base = { threadId: 'th-k1238', resourceId: 'u-k1238', ...P };
    const other = { threadId: 'th-k1238-other', channel: 'batch' };
    const B = { ...base, channel: 'chat', runId: 'B', ref: 'order 42', body: 'ok' };

    /** A twin held in its body in a process of its own (its holder alive); `complete()` lets it finish and waits for it. */
    async function heldTwin(w: OWorld, runId: string, ref: string, extra: Record<string, unknown>) {
      const ready = join(w.dir, `${runId}-in`); const go = join(w.dir, `${runId}-go`);
      const p = oturn(w, { ...base, ...extra, runId, ref, body: 'hold', holdReady: ready, holdRelease: go }, 300_000);
      let early: any;
      await Promise.race([untilFileO(ready), p.then((r) => { early = r; throw new Error(`setup: ${runId} never held: ${briefR(early)}`); })]);
      expect(Number(readFileSync(ready, 'utf8')), `setup: ${runId}'s holder pid`).toBeGreaterThan(0);
      return { complete: async () => { writeFileSync(go, 'go'); const r: any = await p; expect(ranOf(r), `setup: ${runId} completed: ${briefR(r)}`).toBe(true); } };
    }

    interface Turn { r: any; q?: string; reason: string }
    async function askB(w: OWorld, trail: string[]): Promise<Turn> {
      const r: any = await oturn(w, B);
      const q = qidOf(r);
      const stored = await openQuestionOf(w, 'B');
      trail.push(`b1 ${q ?? '-'} kind=${stored?.kind ?? '-'} twin=${stored?.twin ?? '-'} list=${show(stored?.list)} "${reasonOfR(r).slice(0, 140)}" effects=${effectRuns(w).join(',')}`);
      expect(q, `setup: B is asked: ${briefR(r)}\n${trail.join('\n')}`).toBeTruthy();
      expect(reasonOfR(r), `setup: B's question says the earlier call has not finished\n${trail.join('\n')}`).toMatch(new RegExp(`${UNFINISHED.source}|${RUNNING_NOW.source}`, 'i'));
      expect(stored?.kind, `setup: B's question is the fresh duplicate question (no confirm on the tool)\n${trail.join('\n')}`).toBe('duplicate');
      return { r, q, reason: reasonOfR(r) };
    }
    async function approve(w: OWorld, t: Turn, trail: string[]): Promise<Turn> {
      const r: any = await oturn(w, { ...B, start: false, approvals: { [t.q!]: true } });
      const stored = await openQuestionOf(w, 'B');
      trail.push(`approve ${t.q} -> ran=${ranOf(r)} next=${qidOf(r) ?? '-'} "${reasonOfR(r).slice(0, 140)}" effects=${effectRuns(w).join(',')}${qidOf(r) ? ` stored list=${show(stored?.list)}` : ''}${ranOf(r) || qidOf(r) ? '' : ` ${briefR(r)}`}`);
      return { r, q: qidOf(r), reason: reasonOfR(r) };
    }
    /** Approve every question B is shown until B runs; returns the question whose approval ran B. */
    async function approveUntilRun(w: OWorld, t: Turn, trail: string[]): Promise<{ ranOn?: Turn; asked: number }> {
      let cur = t; let asked = 0;
      for (let i = 0; i < MAX_APPROVALS && cur.q; i++) {
        const next = await approve(w, cur, trail);
        if (ranOf(next.r)) return { ranOn: cur, asked };
        expect(next.q, `an approval neither ran B nor asked again:\n${trail.join('\n')}`).toBeTruthy();
        expect(next.q, `a re-ask has a new identity (K12-2):\n${trail.join('\n')}`).not.toBe(cur.q);
        asked++; cur = next;
      }
      return { asked };
    }

    for (const twin of ['A', 'X'] as const) {
      const cellOf = (end: string) => (twin === 'A' ? end : `xid-${end}`);
      const twinOpts = twin === 'A' ? { channel: 'chat' } : other;
      const twinRef = twin === 'A' ? 'order 42' : 'ORDER 42';
      const what = twin === 'A' ? "A (B's exact arguments)" : "X (B's business identity, another channel)";

      it(`${cellOf('alive')}: ${what} alive in its body; B's approval arrives while it runs — B does not run beside it, asked again "running right now"; told it completed before B runs once`, T, async () => {
        const w = await orderWorld(kind);
        const trail: string[] = [];
        const a = await heldTwin(w, twin, twinRef, twinOpts);
        const b1 = await askB(w, trail);
        const r2 = await approve(w, b1, trail);
        const bBeside = count(w, 'B');
        await a.complete();
        trail.push(`${twin} completed effects=${effectRuns(w).join(',')}`);
        expect(bBeside, `K12-10/K12-13: B ran on an approval while ${twin}'s holder was alive in its body (effects ${effectRuns(w).join(',')}):\n${trail.join('\n')}`).toBe(0);
        expect(r2.q, `K12-10: B is asked again while ${twin} runs:\n${trail.join('\n')}`).toBeTruthy();
        expect(r2.q, `K12-2: under a new identity:\n${trail.join('\n')}`).not.toBe(b1.q);
        expect(r2.reason, `K12-14: the re-ask says the call "is running right now":\n${trail.join('\n')}`).toMatch(RUNNING_NOW);
        const end = await approveUntilRun(w, r2, trail);
        console.log(`[K12-38 Y1 ${kind} ${policy} ${cellOf('alive')}]\n${trail.join('\n')}`);
        expect(count(w, 'B'), `B runs exactly once in the end:\n${trail.join('\n')}`).toBe(1);
        expect(end.ranOn?.reason, `A7: the question whose approval ran B told the person ${twin} completed:\n${trail.join('\n')}`).toMatch(COMPLETED);
      });

      it(`${cellOf('complete')}: ${what} completes after B was asked "has not finished"; the approval does not run B — asked again with the completed warning, then B runs once`, T, async () => {
        const w = await orderWorld(kind);
        const trail: string[] = [];
        const a = await heldTwin(w, twin, twinRef, twinOpts);
        const b1 = await askB(w, trail);
        await a.complete();
        trail.push(`${twin} completed effects=${effectRuns(w).join(',')}`);
        const r2 = await approve(w, b1, trail);
        expect(count(w, 'B'), `A7/K12-1: ${twin} completed since the question; B ran on that approval without being told (effects ${effectRuns(w).join(',')}):\n${trail.join('\n')}`).toBe(0);
        expect(r2.q, `A7: B is asked again:\n${trail.join('\n')}`).toBeTruthy();
        expect(r2.q, `K12-2: under a new identity:\n${trail.join('\n')}`).not.toBe(b1.q);
        expect(r2.reason, `A7: the new question carries the completed warning:\n${trail.join('\n')}`).toMatch(COMPLETED);
        const end = await approveUntilRun(w, r2, trail);
        console.log(`[K12-38 Y1 ${kind} ${policy} ${cellOf('complete')}]\n${trail.join('\n')}`);
        expect(count(w, 'B'), `B runs exactly once in the end:\n${trail.join('\n')}`).toBe(1);
        expect(end.asked, `no further re-ask after the completed warning:\n${trail.join('\n')}`).toBe(0);
      });
    }

    it(`dead (control): A (B's exact arguments) SIGKILLed in its body; B asked; the approval stands — B runs once, no re-ask`, T, async () => {
      const w = await orderWorld(kind);
      const trail: string[] = [];
      const ra: any = await oturn(w, { ...base, channel: 'chat', runId: 'A', ref: 'order 42', body: 'die-after-effect' });
      expect(ra.signal, `setup: A died in its body: ${briefR(ra)}`).toBe('SIGKILL');
      const b1 = await askB(w, trail);
      const end = await approveUntilRun(w, b1, trail);
      console.log(`[K12-38 Y1 ${kind} ${policy} dead]\n${trail.join('\n')}`);
      expect(count(w, 'B'), `K12-16: B runs once:\n${trail.join('\n')}`).toBe(1);
      expect(end.asked, `K12-16: A unchanged, holder dead — no re-ask:\n${trail.join('\n')}`).toBe(0);
    });
  });
}
