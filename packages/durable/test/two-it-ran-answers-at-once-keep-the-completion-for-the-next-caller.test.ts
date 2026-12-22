// K-12 K12-41 Y1 (after k12-dogrulama-8.md Y1): TWO "IT RAN" ANSWERS FOR THE SAME CALL AT ONCE KEEP ITS COMPLETION.
//
// The defect (measured 27/27 by the 8th verifier at db36bb1e, also at 1cf45415). Real processes, same conversation, same
// arguments, the tool declares no `semanticIdentity` (the conversation's duplicate marker is the only witness):
//   1. A dies in its body (SIGKILL): its effect landed, its outcome is open.
//   2. B is asked naming A, approved, takes the marker over (K12-39) and holds in its body BEFORE its effect.
//   3. Two operators (or one request repeated) answer A's outcome question "it ran" at once: D2 reads the side records, D1
//      settles A completely (A's completion recorded beside the live B, K12-40; A's record succeeded), then D2 goes on: its
//      record write loses, and its give-back (`setBackSideRecord` → `takeOffCompletion`) takes off D1's completion — by call
//      id alone. The marker says only "B in flight".
//   4. B dies before its effect (SIGKILL). Variant `dd-notrun`: B is then answered "did not run" (true: no effect landed).
//   5. E (the same arguments) is told only "B … may have run". Approved, E runs over A's completed work; nobody was told the
//      work COMPLETED.
//
// The ruling (K12-41): a give-back takes off only the completion its own writer put (compare-and-set against the exact
// value), never by call id alone. So after 3 the marker keeps A's completion beside B, and E is told A completed.
//
// The race is real, not staged: the settler reads and writes A's call and side rows in ONE locked store operation (B4 S2.2),
// so a test cannot hold an answer between its read and its write. Two `declareInDoubtDone` calls are fired at the same time,
// each from a store handle of its own, and a leg repeats the race `RACES` times (a fresh A each round); every round must leave
// the same facts: one answer wins, the other is told nothing is open, the completion is kept beside B.
//
// Cells, each on SQLite (always), Postgres (GNL_PG_URL), MySQL (GNL_MYSQL_URL) × `suspend` / `suspend`+`confirm` /
// `block`+`confirm`:
//   one        guard: a single "it ran" answer, then B dies; E arrives. Green at db36bb1e.
//   dd         the race above. RED at db36bb1e.
//   dd-notrun  the race, B dies, B answered "did not run". RED at db36bb1e.
// Assertions, every cell: E never runs on its first turn; `block` alone refuses; a question E gets first says the work
// COMPLETED (its words, or its list naming A completed) — never only "B may have run"; E runs only on a question that said
// it completed. Then, the store: after the two answers, the marker still names B in flight with A's completion beside it.
import { readFileSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect, afterAll } from 'vitest';
import { pendingWork, declareInDoubtDone, declareInDoubtNotDone } from '../src/index.js';
import type { Journal } from '../src/journal.js';
import { runProcess } from './outcome-unknown/harness.js';
import { KINDS, skipKind, orderWorld, effectRuns, ranOf, qidOf, reasonOfR, briefR, runOrderCleanups, disposeOrderWorld, openQuestionOf, untilFileO, withOrderStorage, type OWorld, type ListedTwin } from './semantic-in-doubt/order-harness.js';

afterAll(runOrderCleanups, 120_000);
const WORKER = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'k12-success-beside-live-worker.ts');
const T = { timeout: 900_000 };
const THREAD = 'th-k1241';
const RESOURCE = 'u-k1241';
const MAX_APPROVALS = 4;
const RACES = 20;

type Pol = 'suspend-nosem' | 'suspend-nosem+confirm' | 'block+confirm';
const POLICIES: Pol[] = ['suspend-nosem', 'suspend-nosem+confirm', 'block+confirm'];
const CELLS = ['one', 'dd', 'dd-notrun'] as const;
const optsOf = (p: Pol) => ({ threadId: THREAD, resourceId: RESOURCE, channel: 'chat', ref: 'order 42', noIdentity: true, policy: p.startsWith('block') ? 'block' : 'suspend-nosem', confirm: p.endsWith('+confirm') });
const isBlock = (p: Pol) => p.startsWith('block');

let seq = 0;
function wturn(w: OWorld, o: Record<string, unknown>, timeoutMs = 120_000) {
  const result = join(w.dir, `k1241-${seq++}.json`);
  return runProcess(WORKER, { store: w.kind, db: w.db, effects: w.effectsFile, result, ...o }, result, timeoutMs);
}
const count = (w: OWorld, id: string) => effectRuns(w).filter((r) => r === id).length;
const runOfListed = (t: ListedTwin) => t.id.split('/')[0]!;
const show = (l?: ListedTwin[]) => (l ? `[${l.map((t) => `${t.id}:${t.state}`).join(' ')}]` : '(no list)');
const isRefusal = (r: any) => r?.result?.ok === false && /DuplicateSideEffect/.test(`${r.result.name} ${r.result.code} ${r.result.message}`);
const COMPLETED = /completed|already succeeded/i;

const rawMarkers = (w: OWorld): Promise<any[]> => withOrderStorage(w, async (s) => (await import('./store-side-rows.js')).sideRecordsOnStore(s.runs, 'dup', 'thread', THREAD, 'pay'));
const marks = async (w: OWorld) => JSON.stringify((await rawMarkers(w)).map(({ firstRunId, inFlight, released, completedBy }) => ({ firstRunId, inFlight, released, completedBy: completedBy?.runId })));

/** A, approved at every question, dead in its body (its effect landed, its outcome open). */
async function deadA(w: OWorld, p: Pol): Promise<void> {
  const o = optsOf(p);
  let r: any = await wturn(w, { ...o, runId: 'A', body: o.confirm ? 'ok' : 'die-after-effect' });
  for (let i = 0; i < 4 && qidOf(r); i++) r = await wturn(w, { ...o, runId: 'A', body: 'die-after-effect', start: false, approvals: { [qidOf(r)!]: true } });
  expect(r.signal, `setup: A died in its body: ${briefR(r)}`).toBe('SIGKILL');
  expect(count(w, 'A'), 'setup: A\'s effect landed').toBe(1);
}

interface Held { done: Promise<any>; ready: string; release: () => void }
/** B asked naming A, approved, holding in its body BEFORE its effect (it took the marker over, K12-39). */
async function bHoldingBeforeEffect(w: OWorld, p: Pol, trail: string[]): Promise<Held> {
  const r: any = await wturn(w, { ...optsOf(p), runId: 'B', body: 'ok' });
  const stored = await openQuestionOf(w, 'B');
  trail.push(`B asked ${qidOf(r) ?? '-'} list=${show(stored?.list)} "${reasonOfR(r).slice(0, 140)}" ${qidOf(r) ? '' : briefR(r)}`);
  expect(qidOf(r), `setup: B is asked:\n${trail.join('\n')}`).toBeTruthy();
  expect(stored?.list?.map(runOfListed), `setup: B's question lists only A:\n${trail.join('\n')}`).toEqual(['A']);
  const ready = join(w.dir, `B-in-${seq++}`); const go = `${ready}-go`;
  const done = wturn(w, { ...optsOf(p), runId: 'B', body: 'hold-pre', holdReady: ready, holdRelease: go, start: false, approvals: { [qidOf(r)!]: true } }, 300_000);
  const entered = await Promise.race([untilFileO(ready, 60_000).then(() => true), done.then(() => false)]).catch(() => false);
  if (!entered) expect.fail(`setup: B's approval enters its body:\n${trail.join('\n')}\n${briefR(await done)}`);
  const m = await rawMarkers(w);
  trail.push(`B in its body (before its effect); marker=${await marks(w)} effects=${effectRuns(w).join(',')}`);
  expect(m.map((x) => `${x.firstRunId}:${x.inFlight === true}`), `setup: B took the marker over (K12-39):\n${trail.join('\n')}`).toEqual(['B:true']);
  return { done, ready, release: () => writeFileSync(go, 'go') };
}

/** A's in-doubt call as `gnl pending` lists it, and its "it ran" answer through `journal`. */
async function declareA(s: any, journal: Journal, beforeAnswer?: () => void): Promise<boolean> {
  const seen = await pendingWork(s.runs);
  const a = seen.inDoubt.find((c: any) => c.runId === 'A');
  if (!a) return false;
  beforeAnswer?.();
  return declareInDoubtDone(journal, a, { by: 'operator' });
}

/**
 * The race: two "it ran" answers fired at the same time, each from a store handle of its own. The settler's read and write
 * of A's call and side rows are one locked store operation (B4 S2.2), so a test cannot hold one answer between them; the
 * race is run for real instead, `RACES` times a leg (a fresh A each time), and every round must leave the same facts.
 * Returns both answers of this round.
 */
async function twoAnswersAtOnce(w: OWorld, trail: string[]): Promise<{ d1: boolean; d2: boolean }> {
  const [d1, d2] = await Promise.all([
    withOrderStorage(w, async (s) => declareA(s, s.runs as Journal)),
    withOrderStorage(w, async (s) => declareA(s, s.runs as Journal)),
  ]);
  trail.push(`two answers at once: ${d1} / ${d2}; marker=${await marks(w)}`);
  return { d1, d2 };
}

interface ETurn { ran: boolean; refused: boolean; qid?: string; reason: string; list?: ListedTwin[]; approvedOn?: string }
async function eTurns(w: OWorld, p: Pol, trail: string[]): Promise<ETurn[]> {
  const turns: ETurn[] = [];
  let r: any = await wturn(w, { ...optsOf(p), runId: 'E', body: 'ok' });
  let approvedOn: string | undefined;
  for (let i = 0; ; i++) {
    const stored = qidOf(r) ? await openQuestionOf(w, 'E') : undefined;
    const t: ETurn = { ran: ranOf(r) && count(w, 'E') > 0, refused: isRefusal(r), ...(qidOf(r) ? { qid: qidOf(r)! } : {}), reason: reasonOfR(r) || String(r?.result?.message ?? ''), ...(stored?.list ? { list: stored.list } : {}), ...(approvedOn !== undefined ? { approvedOn } : {}) };
    turns.push(t);
    trail.push(`E ${i === 0 ? 'first turn' : `approval ${i}`}: ran=${t.ran} refused=${t.refused} next=${t.qid ?? '-'} list=${show(t.list)} "${t.reason.slice(0, 300)}" ${t.qid || t.ran ? '' : briefR(r)} effects=${effectRuns(w).join(',')}`);
    if (!t.qid || count(w, 'E') > 0 || i >= MAX_APPROVALS) break;
    approvedOn = `${t.reason} ${show(t.list)}`;
    r = await wturn(w, { ...optsOf(p), runId: 'E', body: 'ok', start: false, approvals: { [t.qid]: true } });
  }
  return turns;
}
const saysCompleted = (t: ETurn): boolean => COMPLETED.test(t.reason) || (t.list ?? []).some((x) => runOfListed(x) === 'A' && x.state === 'completed');

for (const kind of KINDS) {
  describe.skipIf(skipKind(kind))(`K12-41 Y1: two "it ran" answers at once keep the completion for the next caller (${kind})`, () => {
    for (const p of POLICIES) {
      for (const cell of CELLS) {
        it(`${cell}, ${p}: B in its body over dead A; ${cell === 'one' ? 'one "it ran" answer' : 'two "it ran" answers race'}; B dies${cell === 'dd-notrun' ? ' and is answered "did not run"' : ''} — E is told A completed`, T, async () => {
          const w = await orderWorld(kind);
          const trail: string[] = [];
          await deadA(w, p);
          const b = await bHoldingBeforeEffect(w, p, trail);
          let bAlive = true;
          try {
            if (cell === 'one') {
              const d = await withOrderStorage(w, async (s) => declareA(s, s.runs as Journal));
              trail.push(`A declared "it ran": ${d}; marker=${await marks(w)}`);
              expect(d, `setup: A declared "it ran":\n${trail.join('\n')}`).toBe(true);
            } else {
              const { d1, d2 } = await twoAnswersAtOnce(w, trail);
              expect([d1, d2].filter((x) => x === true).length, `setup: exactly one of the two answers settles A:\n${trail.join('\n')}`).toBe(1);
              expect([d1, d2].filter((x) => x === false).length, `setup: the other loses (the winner wrote A's record):\n${trail.join('\n')}`).toBe(1);
            }
            const afterAnswers = await rawMarkers(w);
            process.kill(Number(readFileSync(b.ready, 'utf8')), 'SIGKILL'); bAlive = false;
            const rb: any = await b.done;
            trail.push(`B SIGKILLed before its effect (${rb.signal}); marker=${await marks(w)} effects=${effectRuns(w).join(',')}`);
            expect(rb.signal, `setup: B died in its body:\n${trail.join('\n')}`).toBe('SIGKILL');
            expect(count(w, 'B'), `setup: B's effect never landed:\n${trail.join('\n')}`).toBe(0);
            if (cell === 'dd-notrun') {
              const n = await withOrderStorage(w, async (s) => {
                const seen = await pendingWork(s.runs);
                const c = seen.inDoubt.find((x: any) => x.runId === 'B');
                return c ? declareInDoubtNotDone(s.runs, c, { by: 'operator' }) : 'not-listed';
              });
              trail.push(`B answered "did not run": ${n}; marker=${await marks(w)}`);
              expect(n, `setup: B is listed and answered "did not run":\n${trail.join('\n')}`).toBe(true);
            }
            const turns = await eTurns(w, p, trail);
            const log = trail.join('\n');
            console.log(`[${kind}] ${cell} ${p}\n${log}`);
            expect(turns[0]!.ran, `E ran on its first turn, nobody asked:\n${log}`).toBe(false);
            if (turns[0]!.refused) expect(isBlock(p), `only \`block\` refuses here:\n${log}`).toBe(true);
            else {
              expect(turns[0]!.qid, `E is asked (or refused under \`block\`):\n${log}`).toBeTruthy();
              expect(saysCompleted(turns[0]!), `K12-41 Y1: E's question does not say A COMPLETED (only "B may have run") — the losing answer took off the winner's completion:\n${log}`).toBe(true);
            }
            for (const t of turns) if (t.ran) expect(COMPLETED.test(t.approvedOn ?? ''), `K12-41 Y1: E ran on a question that never said the work COMPLETED:\n${log}`).toBe(true);
            expect(count(w, 'E'), `E's effect count:\n${log}`).toBeLessThanOrEqual(1);
            // The store, right after the answers: B still in flight, with A's completion beside it (K12-40), whichever answer won.
            expect(afterAnswers.map((x) => `${x.firstRunId}:${x.inFlight === true}:${x.completedBy?.runId ?? '-'}`), `K12-41 Y1: after the answers the marker keeps A's completion beside B:\n${log}`).toEqual(['B:true:A']);
          } finally { if (bAlive) { b.release(); await b.done; } await disposeOrderWorld(w); }
        });
      }
    }
    it(`race x${RACES}: two "it ran" answers fired at once, each round exactly one wins and the completion stays beside B`, T, async () => {
      for (let round = 0; round < RACES; round++) {
        const w = await orderWorld(kind);
        const trail: string[] = [`round ${round}`];
        await deadA(w, 'suspend-nosem');
        const b = await bHoldingBeforeEffect(w, 'suspend-nosem', trail);
        try {
          const { d1, d2 } = await twoAnswersAtOnce(w, trail);
          const log = trail.join('\n');
          expect([d1, d2].filter(Boolean).length, `K12-41 Y1: exactly one of two simultaneous "it ran" answers settles A:\n${log}`).toBe(1);
          expect((await rawMarkers(w)).map((x) => `${x.firstRunId}:${x.inFlight === true}:${x.completedBy?.runId ?? '-'}`), `K12-41 Y1: the marker keeps A's completion beside B (never freed, never taken off):\n${log}`).toEqual(['B:true:A']);
          expect(count(w, 'A'), `A's effect is counted once:\n${log}`).toBe(1);
          expect(count(w, 'B'), `B's effect never landed:\n${log}`).toBe(0);
        } finally { b.release(); await b.done; await disposeOrderWorld(w); }
      }
    });
  });
}
