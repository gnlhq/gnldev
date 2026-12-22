// K-12 K12-39 (after k12-dogrulama-6.md Y1): AN APPROVAL THAT STANDS FOR A SEEN TWIN TAKES OVER ITS MARKERS.
//
// The shape (real processes, one per turn; same conversation, B's exact arguments everywhere):
//   1. A's body runs and A dies in it (SIGKILL). The duplicate marker stays with A, in flight.
//   2. B is asked; its question lists A.  3. E (a third identical call) is asked; its question lists A too.
//   4. E is approved. Its claim is lost to A, A is in E's seen list, so the approval stands and E's body runs.
//      Before the ruling the marker stayed with dead A while E ran.
//   5. B is approved. The marker still names A, A is in B's list, so B's approval stood too: B ran beside a LIVE E the person
//      was never shown (measured 5/5 on SQLite, Postgres and MySQL, under `block` with `confirm` as well).
//
// The ruling: an approval that stands down for a SEEN holder takes the marker over from it (compare-and-set from the exact
// marker it read) before its body runs. A later call whose question listed only A then meets THIS call as an unlisted holder:
// it is refused under `block`, asked under `suspend` (K12-36). A failed compare-and-set re-reads and judges the new holder.
//
// The cells (every one under `suspend` without `confirm`, `suspend` with `confirm`, and `block` with `confirm`):
//   (a) E approved and holding in its body, then B approved: B does not run; `block` refuses, `suspend` asks a question that
//       names E. While E holds, the conversation marker names E (inspected in the store); the cross-channel id record, when the
//       call writes one, names E too.
//   (a') guard: E approved and completed, then B approved: B does not run on that approval; it is refused or asked about E.
//   (b) B and E approved AT THE SAME TIME (bodies held): exactly one body enters on that pass; the other is refused (`block`)
//       or asked a question that names the winner (`suspend`). The marker names the winner while it holds. Several rounds.
//
// The direct door (`resumeRun` with the approvals map). SQLite always; Postgres with GNL_PG_URL; MySQL with GNL_MYSQL_URL.
// K12T9_ROUNDS sets the rounds of (b) (default 3).
import { sideRecordsOnStore } from './store-side-rows.js';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it, expect, afterAll } from 'vitest';
import { KINDS, skipKind, orderWorld, oturn, effectRuns, ranOf, qidOf, reasonOfR, briefR, runOrderCleanups, openQuestionOf, dupMarkersOf, untilFileO, withOrderStorage, type OWorld, type ListedTwin } from './semantic-in-doubt/order-harness.js';

afterAll(runOrderCleanups, 120_000);
const T = { timeout: 900_000 };
const THREAD = 'th-k1239';
const RESOURCE = 'u-k1239';
const ROUNDS = Number(process.env.K12T9_ROUNDS ?? 3);
const MAX_APPROVALS = 5;

const count = (w: OWorld, id: string) => effectRuns(w).filter((r) => r === id).length;
const runOfListed = (t: ListedTwin) => t.id.split('/')[0]!;
const show = (l?: ListedTwin[]) => (l ? `[${l.map((t) => `${t.id}:${t.state}`).join(' ')}]` : '(no list)');
const isRefusal = (r: any) => r?.result?.ok === false && /DuplicateSideEffect/.test(`${r.result.name} ${r.result.code} ${r.result.message}`);

type Pol = 'suspend-nosem' | 'suspend-nosem+confirm' | 'block+confirm';
const POLICIES: Pol[] = ['suspend-nosem', 'suspend-nosem+confirm', 'block+confirm'];
const optsOf = (p: Pol) => ({ threadId: THREAD, resourceId: RESOURCE, channel: 'chat', policy: p.startsWith('block') ? 'block' : 'suspend-nosem', confirm: p.endsWith('+confirm') });
const isBlock = (p: Pol) => p.startsWith('block');

/** The cross-channel id records of `pay` for this person, as stored: who is named first, in flight or not. */
async function xidHolders(w: OWorld): Promise<Array<{ holder: string; inFlight: boolean }>> {
  return withOrderStorage(w, async (s) => {
    const out: Array<{ holder: string; inFlight: boolean }> = [];
    // A person's cross-channel id is the store's `xid` side row of the scope ('subject', <person>) (the journal's `xid:res:` keys are gone).
    for (const v of (await sideRecordsOnStore(s.runs, 'xid', 'subject', RESOURCE, 'pay')) as any[]) {
      if (v?.first) out.push({ holder: `${v.first.runId}/${v.first.toolCallId}`, inFlight: v.inFlight === true });
    }
    return out;
  });
}
const markersText = async (w: OWorld) => `dup=${JSON.stringify(await dupMarkersOf(w, THREAD))} xid=${JSON.stringify(await xidHolders(w))}`;

/** A, B's exact arguments, approved at every question and dead in its body (its effect landed, its outcome open). */
async function deadA(w: OWorld, p: Pol): Promise<void> {
  const o = optsOf(p);
  let r: any = await oturn(w, { ...o, runId: 'A', ref: 'order 42', body: o.confirm ? 'ok' : 'die-after-effect' });
  for (let i = 0; i < 4 && qidOf(r); i++) r = await oturn(w, { ...o, runId: 'A', ref: 'order 42', body: 'die-after-effect', start: false, approvals: { [qidOf(r)!]: true } });
  expect(r.signal, `setup: A died in its body: ${briefR(r)}`).toBe('SIGKILL');
  expect(count(w, 'A'), 'setup: A\'s effect landed').toBe(1);
}
/** `runId` asked (its first turn); its question lists A, unfinished, and only A. */
async function askedOverA(w: OWorld, p: Pol, runId: string, trail: string[]): Promise<string> {
  const r: any = await oturn(w, { ...optsOf(p), runId, ref: 'order 42', body: 'ok' });
  const q = qidOf(r);
  const stored = await openQuestionOf(w, runId);
  trail.push(`${runId} asked ${q ?? '-'} list=${show(stored?.list)} "${reasonOfR(r).slice(0, 120)}" ${q ? '' : briefR(r)}`);
  expect(q, `setup: ${runId} is asked:\n${trail.join('\n')}`).toBeTruthy();
  expect(stored?.list?.map(runOfListed), `setup: ${runId}'s question lists only A:\n${trail.join('\n')}`).toEqual(['A']);
  expect(stored?.list?.[0]?.state, `setup: A is listed unfinished:\n${trail.join('\n')}`).toBe('in-flight');
  return q!;
}
/** Approves `runId`'s question with a held body; resolves once it is in its body (or exited without entering it). */
function approveHeld(w: OWorld, p: Pol, runId: string, q: string) {
  const ready = join(w.dir, `${runId}-in-${q.length}-${Date.now()}`); const release = `${ready}-go`;
  const done = oturn(w, { ...optsOf(p), runId, ref: 'order 42', body: 'hold', holdReady: ready, holdRelease: release, start: false, approvals: { [q]: true } }, 300_000);
  const entered = Promise.race([untilFileO(ready, 30_000).then(() => true), done.then(() => false)]).catch(() => false);
  return { done, entered, release: () => writeFileSync(release, 'go') };
}
/** After B's approval met a live E: under `suspend`, the person approves on (E released by then); B runs at most once, never unseen. */
async function approveOn(w: OWorld, p: Pol, r: any, trail: string[], seen: string): Promise<void> {
  let lastList: ListedTwin[] = [];
  for (let i = 0; i < MAX_APPROVALS && qidOf(r); i++) {
    const stored = await openQuestionOf(w, 'B');
    lastList = stored?.list ?? [];
    r = await oturn(w, { ...optsOf(p), runId: 'B', ref: 'order 42', body: 'ok', start: false, approvals: { [qidOf(r)!]: true } });
    trail.push(`approve ${stored?.toolCallId} (list ${show(lastList)}) -> ran=${ranOf(r)} next=${qidOf(r) ?? '-'} refusal=${isRefusal(r)} "${reasonOfR(r).slice(0, 120)}"`);
  }
  expect(count(w, 'B'), `B's effect count:\n${trail.join('\n')}`).toBeLessThanOrEqual(1);
  if (count(w, 'B') === 1) expect(lastList.map(runOfListed), `B ran on a question that does not name ${seen}:\n${trail.join('\n')}`).toContain(seen);
}

for (const kind of KINDS) {
  describe.skipIf(skipKind(kind))(`K12-39: an approval that stands for a seen twin takes over its markers (${kind})`, () => {
    for (const p of POLICIES) {
      it(`K12-39 (a) ${p}: A dead, B and E asked naming only A; E approved and in its body; then B approved — B does not run beside E`, T, async () => {
        const w = await orderWorld(kind);
        const trail: string[] = [];
        await deadA(w, p);
        const qb = await askedOverA(w, p, 'B', trail);
        const qe = await askedOverA(w, p, 'E', trail);
        const e = approveHeld(w, p, 'E', qe);
        try {
          if (!(await e.entered)) expect.fail(`setup: E's approval runs E (A is in E's list):\n${trail.join('\n')}\n${briefR(await e.done)}`);
          const held = await markersText(w);
          trail.push(`E in its body; ${held} effects=${effectRuns(w).join(',')}`);
          // What the store says while E holds; asserted after B's approval, so the behaviour is checked first.
          const dup = await dupMarkersOf(w, THREAD);
          const xidWhileE = await xidHolders(w);

          const r: any = await oturn(w, { ...optsOf(p), runId: 'B', ref: 'order 42', body: 'ok', start: false, approvals: { [qb]: true } });
          const stored = await openQuestionOf(w, 'B');
          trail.push(`approve ${qb} -> ran=${ranOf(r)} next=${qidOf(r) ?? '-'} refusal=${isRefusal(r)} "${reasonOfR(r).slice(0, 160)}" ${ranOf(r) || qidOf(r) ? '' : briefR(r)} effects=${effectRuns(w).join(',')}`);
          if (qidOf(r)) trail.push(`  stored ${stored?.toolCallId} list=${show(stored?.list)}`);
          const log = trail.join('\n');
          expect(count(w, 'B'), `K12-39 Y1: B ran beside a LIVE E the person was never shown:\n${log}`).toBe(0);
          expect(ranOf(r), `B's approval ran B beside a live E:\n${log}`).toBe(false);
          if (isBlock(p)) expect(isRefusal(r), `under \`block\`, B is refused:\n${log}`).toBe(true);
          else {
            expect(qidOf(r), `under \`suspend\`, B is asked again:\n${log}`).toBeTruthy();
            expect(stored?.list?.map(runOfListed), `the new question names E:\n${log}`).toContain('E');
            expect(reasonOfR(r), `the question says E is running right now:\n${log}`).toMatch(/is running right now/i);
          }
          expect(dup.length, `one conversation marker:\n${log}`).toBe(1);
          expect(dup[0]!.holder.split('/')[0], `K12-39: E's approval took the conversation marker over from A:\n${log}`).toBe('E');
          expect(dup[0]!.inFlight, 'the marker E holds is in flight').toBe(true);
          for (const x of xidWhileE) expect(x.holder.split('/')[0], `K12-39: E's approval took the cross-channel id over from A:\n${log}`).toBe('E');
          e.release(); await e.done;
          trail.push(`E released; effects=${effectRuns(w).join(',')}`);
          if (!isBlock(p)) await approveOn(w, p, r, trail, 'E');
          console.log(`[${kind}] (a) ${p}\n${trail.join('\n')}`);
        } finally { e.release(); await e.done; }
      });

      it(`K12-39 (a') guard ${p}: A dead, B and E asked naming only A; E approved and completed; then B approved — B does not run on that approval unseen`, T, async () => {
        const w = await orderWorld(kind);
        const trail: string[] = [];
        await deadA(w, p);
        const qb = await askedOverA(w, p, 'B', trail);
        const qe = await askedOverA(w, p, 'E', trail);
        const e: any = await oturn(w, { ...optsOf(p), runId: 'E', ref: 'order 42', body: 'ok', start: false, approvals: { [qe]: true } });
        trail.push(`E approved -> ran=${ranOf(e)} ${ranOf(e) ? '' : briefR(e)}; ${await markersText(w)}`);
        expect(ranOf(e), `setup: E's approval runs E:\n${trail.join('\n')}`).toBe(true);
        const r: any = await oturn(w, { ...optsOf(p), runId: 'B', ref: 'order 42', body: 'ok', start: false, approvals: { [qb]: true } });
        const stored = await openQuestionOf(w, 'B');
        trail.push(`approve ${qb} -> ran=${ranOf(r)} next=${qidOf(r) ?? '-'} refusal=${isRefusal(r)} "${reasonOfR(r).slice(0, 160)}" list=${show(stored?.list)}`);
        const log = trail.join('\n');
        console.log(`[${kind}] (a') ${p}\n${log}`);
        expect(count(w, 'B'), `B ran over a completed E the person was never shown:\n${log}`).toBe(0);
        if (isBlock(p) && isRefusal(r)) return;
        expect(qidOf(r), `B is asked again:\n${log}`).toBeTruthy();
        expect(stored?.list?.find((t) => runOfListed(t) === 'E')?.state, `the new question names E as completed:\n${log}`).toBe('completed');
        expect(reasonOfR(r), `the question says the work completed:\n${log}`).toMatch(/completed/i);
        await approveOn(w, p, r, trail, 'E');
      });
    }

    for (const p of POLICIES) {
      it(`K12-39 (b) ${p}: A dead, B and E asked naming only A, both approved at the same time — exactly one body runs; ${ROUNDS} rounds`, T, async () => {
        const rows: string[] = [];
        for (let round = 0; round < ROUNDS; round++) {
          const w = await orderWorld(kind);
          const trail: string[] = [`round ${round}`];
          await deadA(w, p);
          const qb = await askedOverA(w, p, 'B', trail);
          const qe = await askedOverA(w, p, 'E', trail);
          const b = approveHeld(w, p, 'B', qb);
          const e = approveHeld(w, p, 'E', qe);
          try {
            const [inB, inE] = await Promise.all([b.entered, e.entered]);
            const winner = inB && !inE ? 'B' : inE && !inB ? 'E' : undefined;
            const loser = winner === 'B' ? 'E' : 'B';
            trail.push(`B in body=${inB} E in body=${inE}; ${await markersText(w)} effects=${effectRuns(w).join(',')}`);
            expect(inB && inE, `K12-39 Y1: B and E both in their bodies at once (each person was shown only A):\n${trail.join('\n')}`).toBe(false);
            expect(winner, `one of the two approvals runs:\n${trail.join('\n')}`).toBeDefined();
            const dup = await dupMarkersOf(w, THREAD);
            expect(dup.map((m) => m.holder.split('/')[0]), `K12-39: the winner's approval took the conversation marker over:\n${trail.join('\n')}`).toEqual([winner]);
            for (const x of await xidHolders(w)) expect(x.holder.split('/')[0], `K12-39: the winner holds the cross-channel id:\n${trail.join('\n')}`).toBe(winner);
            const lr: any = await (winner === 'B' ? e : b).done;
            const stored = await openQuestionOf(w, loser);
            trail.push(`${loser} -> ran=${ranOf(lr)} next=${qidOf(lr) ?? '-'} refusal=${isRefusal(lr)} "${reasonOfR(lr).slice(0, 140)}" list=${show(stored?.list)}`);
            expect(count(w, loser), `the loser's body did not run:\n${trail.join('\n')}`).toBe(0);
            if (isBlock(p)) expect(isRefusal(lr), `under \`block\`, the loser is refused:\n${trail.join('\n')}`).toBe(true);
            else {
              expect(qidOf(lr), `under \`suspend\`, the loser is asked:\n${trail.join('\n')}`).toBeTruthy();
              expect(stored?.list?.map(runOfListed), `the loser's question names the winner:\n${trail.join('\n')}`).toContain(winner);
            }
          } finally {
            b.release(); e.release();
            const [rb, re] = await Promise.all([b.done, e.done]);
            trail.push(`released: B ran=${ranOf(rb)} E ran=${ranOf(re)} effects=${effectRuns(w).join(',')}`);
            rows.push(trail.join('\n  '));
          }
        }
        console.log(`[${kind}] (b) ${p}\n${rows.join('\n')}`);
      });
    }
  });
}
