// K-12 K12-42 (the K12-41 implementer's finding 1): TWO "IT RAN" ANSWERS AT ONCE NEVER FREE THE MARKER OF A CALL THAT SUCCEEDED.
//
// Two operators (or one request repeated) answer the same open call A "it ran" at once. The answer that writes the duplicate
// marker FIRST (D2) loses A's record to the other (D1), which found D2's marker already standing for A, wrote nothing of its
// own (first success wins) and won the record. D2's give-back (durable-tool `settleWithSideRecords` → `setBackMarker`) then
// sets back the exact value it wrote — the only witness of the success D1 recorded:
//   nomark-dd   A was killed after its record's 'running' stamp and BEFORE its marker claim: NO marker stood. D2's give-back
//               leaves a RELEASED slot. A's record says `succeeded`; the next identical call E takes the free slot and runs
//               without a question (a silent re-run of completed work). RED at f30cccd3.
//   beside-dd   B, approved over the dead A, holds the marker in its body (K12-39); D2 records A's completion beside the live
//               B (K12-40), D1 adopts it, D2's give-back takes it off. B then dies before its effect: E is told only "B may
//               have run", never that A completed. RED at f30cccd3.
//   nomark-one  guard: no marker, ONE "it ran" answer. Green at f30cccd3.
//   own-dd      guard: A died in its body, its own in-flight claim stood; the race: D2 sets A's claim back, and the
//               reading of a claim over a succeeded record says "completed". Green at f30cccd3.
//
// The ruling (K12-42): a give-back never releases, and never removes, a marker when the call record now says that same call
// SUCCEEDED; the marker stays as the success.
//
// The race is real, not staged: the settler's read and write are ONE locked store operation (B4 S2.2), so a test cannot hold
// an answer between them. Two `declareInDoubtDone` calls are fired at the same time from two store handles, and each `dd` cell
// also runs `RACES` rounds (a fresh A each); every round leaves the same facts: one answer wins, the other loses, the marker is
// never a released slot, A's record says succeeded.
//
// Each cell on SQLite (always), Postgres (GNL_PG_URL), MySQL (GNL_MYSQL_URL) × `suspend` / `suspend`+`confirm` /
// `block`+`confirm`. Assertions, every cell: E never runs on its first turn; `block` alone refuses; a question E gets first
// says the work COMPLETED; E runs only on a question that said it completed. The store, right after the answers: A's record
// succeeded, and the marker is not a released slot (beside-dd: B in flight with A's completion beside it).
import { readFileSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect, afterAll } from 'vitest';
import { pendingWork, declareInDoubtDone } from '../src/index.js';
import type { Journal } from '../src/journal.js';
import { runProcess } from './outcome-unknown/harness.js';
import { KINDS, skipKind, orderWorld, effectRuns, ranOf, qidOf, reasonOfR, briefR, runOrderCleanups, disposeOrderWorld, openQuestionOf, untilFileO, withOrderStorage, type OWorld, type ListedTwin } from './semantic-in-doubt/order-harness.js';

afterAll(runOrderCleanups, 120_000);
const WORKER = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'k12-success-beside-live-worker.ts');
const T = { timeout: 900_000 };
const THREAD = 'th-k1242';
const RESOURCE = 'u-k1242';
const RACES = 20;
const MAX_APPROVALS = 4;

type Pol = 'suspend-nosem' | 'suspend-nosem+confirm' | 'block+confirm';
const POLICIES: Pol[] = ['suspend-nosem', 'suspend-nosem+confirm', 'block+confirm'];
const CELLS = ['nomark-one', 'nomark-dd', 'own-dd', 'beside-dd'] as const;
type Cell = typeof CELLS[number];
const optsOf = (p: Pol) => ({ threadId: THREAD, resourceId: RESOURCE, channel: 'chat', ref: 'order 42', noIdentity: true, policy: p.startsWith('block') ? 'block' : 'suspend-nosem', confirm: p.endsWith('+confirm') });
const isBlock = (p: Pol) => p.startsWith('block');

let seq = 0;
function wturn(w: OWorld, o: Record<string, unknown>, timeoutMs = 120_000) {
  const result = join(w.dir, `k1242-${seq++}.json`);
  return runProcess(WORKER, { store: w.kind, db: w.db, effects: w.effectsFile, result, ...o }, result, timeoutMs);
}
const count = (w: OWorld, id: string) => effectRuns(w).filter((r) => r === id).length;
const runOfListed = (t: ListedTwin) => t.id.split('/')[0]!;
const show = (l?: ListedTwin[]) => (l ? `[${l.map((t) => `${t.id}:${t.state}`).join(' ')}]` : '(no list)');
const isRefusal = (r: any) => r?.result?.ok === false && /DuplicateSideEffect/.test(`${r.result.name} ${r.result.code} ${r.result.message}`);
const COMPLETED = /completed|already succeeded/i;

const rawMarkers = (w: OWorld): Promise<any[]> => withOrderStorage(w, async (s) => (await import('./store-side-rows.js')).sideRecordsOnStore(s.runs, 'dup', 'thread', THREAD, 'pay'));
const marks = async (w: OWorld) => JSON.stringify((await rawMarkers(w)).map(({ firstRunId, inFlight, released, completedBy }) => ({ firstRunId, inFlight, released, completedBy: completedBy?.runId })));
async function recordOfA(w: OWorld): Promise<any> {
  return withOrderStorage(w, async (s) => (await (await import('./store-side-rows.js')).callRecordsOnStore(s.runs, 'A')).find((r: any) => r && typeof r === 'object' && 'status' in r));
}

/** A, approved at every question, dead: in its body after its effect (`body`), or before its marker claim (`claim`). */
async function deadA(w: OWorld, p: Pol, where: 'body' | 'claim', trail: string[]): Promise<void> {
  const o = optsOf(p);
  const die = where === 'body' ? { body: 'die-after-effect' } : { body: 'ok', killBeforeDupClaim: true };
  let r: any = await wturn(w, { ...o, runId: 'A', ...(o.confirm ? { body: 'ok' } : die) });
  for (let i = 0; i < 4 && qidOf(r); i++) r = await wturn(w, { ...o, runId: 'A', ...die, start: false, approvals: { [qidOf(r)!]: true } });
  trail.push(`A died (${where}): ${r.signal}; marker=${await marks(w)} effects=${effectRuns(w).join(',')} record=${JSON.stringify(await recordOfA(w))?.slice(0, 200)}`);
  expect(r.signal, `setup: A died:\n${trail.join('\n')}`).toBe('SIGKILL');
  expect(count(w, 'A'), `setup: A's effect ${where === 'body' ? 'landed' : 'never ran'}:\n${trail.join('\n')}`).toBe(where === 'body' ? 1 : 0);
  if (where === 'claim') expect(await rawMarkers(w), `setup: NO marker stands for A:\n${trail.join('\n')}`).toEqual([]);
  else expect((await rawMarkers(w)).map((x) => `${x.firstRunId}:${x.inFlight === true}`), `setup: A's own in-flight claim stands:\n${trail.join('\n')}`).toEqual(['A:true']);
}

interface Held { done: Promise<any>; ready: string; release: () => void }
/** B asked naming A, approved, holding in its body BEFORE its effect (it took the marker over, K12-39). */
async function bHoldingBeforeEffect(w: OWorld, p: Pol, trail: string[]): Promise<Held> {
  const r: any = await wturn(w, { ...optsOf(p), runId: 'B', body: 'ok' });
  const stored = await openQuestionOf(w, 'B');
  trail.push(`B asked ${qidOf(r) ?? '-'} list=${show(stored?.list)} "${reasonOfR(r).slice(0, 140)}" ${qidOf(r) ? '' : briefR(r)}`);
  expect(qidOf(r), `setup: B is asked:\n${trail.join('\n')}`).toBeTruthy();
  const ready = join(w.dir, `B-in-${seq++}`); const go = `${ready}-go`;
  const done = wturn(w, { ...optsOf(p), runId: 'B', body: 'hold-pre', holdReady: ready, holdRelease: go, start: false, approvals: { [qidOf(r)!]: true } }, 300_000);
  const entered = await Promise.race([untilFileO(ready, 60_000).then(() => true), done.then(() => false)]).catch(() => false);
  if (!entered) expect.fail(`setup: B's approval enters its body:\n${trail.join('\n')}\n${briefR(await done)}`);
  trail.push(`B in its body (before its effect); marker=${await marks(w)} effects=${effectRuns(w).join(',')}`);
  expect((await rawMarkers(w)).map((x) => `${x.firstRunId}:${x.inFlight === true}`), `setup: B took the marker over (K12-39):\n${trail.join('\n')}`).toEqual(['B:true']);
  return { done, ready, release: () => writeFileSync(go, 'go') };
}

/** A's in-doubt call as `gnl pending` lists it, and its "it ran" answer through `journal`. */
async function declareA(s: any, journal: Journal, beforeAnswer?: () => Promise<void>): Promise<boolean | 'not-listed'> {
  const seen = await pendingWork(s.runs);
  const a = seen.inDoubt.find((c: any) => c.runId === 'A');
  if (!a) { await beforeAnswer?.(); return 'not-listed'; }
  await beforeAnswer?.();
  return declareInDoubtDone(journal, a, { by: 'operator' });
}

/**
 * The race: two "it ran" answers fired at the same time, each from a store handle of its own. The settler's read and write
 * are one locked store operation (B4 S2.2), so a test cannot hold D2 between writing the marker and D1's settle; the race is
 * run for real instead. `wroteBySettle` is the marker after both answers: the single settle that won wrote it.
 */
async function twoAnswersAtOnce(w: OWorld, trail: string[]): Promise<{ d1: boolean | string; d2: boolean | string; wroteByD2: any }> {
  // Both handles list A BEFORE either answers (a barrier), so on a slow-to-open backend the second answer cannot find A already
  // settled and be "not listed": both really race the settle.
  let listed = 0; let open!: () => void;
  const both = new Promise<void>((r) => { open = r; });
  const barrier = () => { if (++listed === 2) open(); return both; };
  const [d1, d2] = await Promise.all([
    withOrderStorage(w, async (s) => declareA(s, s.runs as Journal, barrier)),
    withOrderStorage(w, async (s) => declareA(s, s.runs as Journal, barrier)),
  ]);
  const wroteByD2 = (await rawMarkers(w))[0];
  trail.push(`two answers at once: ${d1} / ${d2}; marker=${await marks(w)}`);
  return { d1, d2, wroteByD2 };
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

const titleOf = (c: Cell): string => ({
  'nomark-one': 'A killed before its marker claim; one "it ran" answer (guard)',
  'nomark-dd': 'A killed before its marker claim; two "it ran" answers race, the first marker writer loses the record',
  'own-dd': 'A dead in its body (its own claim stands); two "it ran" answers race (guard)',
  'beside-dd': 'B in its body over dead A; two "it ran" answers race, the first completion writer loses the record; B dies',
})[c];

for (const kind of KINDS) {
  describe.skipIf(skipKind(kind))(`K12-42: two "it ran" answers at once never free the marker of a call that succeeded (${kind})`, () => {
    for (const p of POLICIES) {
      for (const cell of CELLS) {
        it(`${cell}, ${p}: ${titleOf(cell)} — E is told A completed`, T, async () => {
          const w = await orderWorld(kind);
          const trail: string[] = [];
          await deadA(w, p, cell.startsWith('nomark') ? 'claim' : 'body', trail);
          const b = cell === 'beside-dd' ? await bHoldingBeforeEffect(w, p, trail) : undefined;
          let bAlive = b !== undefined;
          try {
            if (cell === 'nomark-one') {
              const d = await withOrderStorage(w, async (s) => declareA(s, s.runs as Journal));
              trail.push(`A declared "it ran": ${d}; marker=${await marks(w)}`);
              expect(d, `setup: A is listed and declared "it ran":\n${trail.join('\n')}`).toBe(true);
            } else {
              const { d1, d2, wroteByD2 } = await twoAnswersAtOnce(w, trail);
              expect([d1, d2].filter((x) => x === true).length, `setup: exactly one of the two answers settles A:\n${trail.join('\n')}`).toBe(1);
              expect([d1, d2].filter((x) => x === false).length, `setup: the other loses (the winner wrote A's record):\n${trail.join('\n')}`).toBe(1);
              if (cell === 'beside-dd') expect(`${wroteByD2?.firstRunId}:${wroteByD2?.inFlight === true}:${wroteByD2?.completedBy?.runId}`, `setup: the settle recorded A's completion beside the live B (K12-40):\n${trail.join('\n')}`).toBe('B:true:A');
              else expect(`${wroteByD2?.firstRunId}:${wroteByD2?.inFlight === true}:${wroteByD2?.released === true}`, `setup: the settle wrote A's whole success:\n${trail.join('\n')}`).toBe('A:false:false');
            }
            const afterAnswers = await rawMarkers(w);
            const recA = await recordOfA(w);
            trail.push(`after the answers: A's record status=${recA?.status}; marker=${await marks(w)}`);
            expect(recA?.status, `setup: A's record says succeeded:\n${trail.join('\n')}`).toBe('succeeded');
            if (b) {
              process.kill(Number(readFileSync(b.ready, 'utf8')), 'SIGKILL'); bAlive = false;
              const rb: any = await b.done;
              trail.push(`B SIGKILLed before its effect (${rb.signal}); marker=${await marks(w)} effects=${effectRuns(w).join(',')}`);
              expect(rb.signal, `setup: B died in its body:\n${trail.join('\n')}`).toBe('SIGKILL');
              expect(count(w, 'B'), `setup: B's effect never landed:\n${trail.join('\n')}`).toBe(0);
            }
            const turns = await eTurns(w, p, trail);
            const log = trail.join('\n');
            console.log(`[${kind}] ${cell} ${p}\n${log}`);
            expect(turns[0]!.ran, `K12-42: E ran on its first turn over A's completed work, nobody asked:\n${log}`).toBe(false);
            if (turns[0]!.refused) expect(isBlock(p), `only \`block\` refuses here:\n${log}`).toBe(true);
            else {
              expect(turns[0]!.qid, `E is asked (or refused under \`block\`):\n${log}`).toBeTruthy();
              expect(saysCompleted(turns[0]!), `K12-42: E's first question does not say A COMPLETED:\n${log}`).toBe(true);
            }
            for (const t of turns) if (t.ran) expect(COMPLETED.test(t.approvedOn ?? ''), `K12-42: E ran on a question that never said the work COMPLETED:\n${log}`).toBe(true);
            expect(count(w, 'E'), `E's effect count:\n${log}`).toBeLessThanOrEqual(1);
            // The store, right after the answers: the success stands in the marker.
            if (cell === 'beside-dd') {
              expect(afterAnswers.map((x) => `${x.firstRunId}:${x.inFlight === true}:${x.completedBy?.runId ?? '-'}`), `K12-42: after the answers the marker keeps A's completion beside B:\n${log}`).toEqual(['B:true:A']);
            } else {
              expect(afterAnswers.map((x) => `${x.firstRunId}:${x.released === true}`), `K12-42: after the answers the marker names A and is not a released slot:\n${log}`).toEqual(['A:false']);
            }
          } finally { if (b && bAlive) { b.release(); await b.done; } await disposeOrderWorld(w); }
        });
      }
    }
    for (const cell of ['nomark-dd', 'own-dd', 'beside-dd'] as const) {
      it(`race x${RACES}, ${cell}: two "it ran" answers fired at once never free or take off the marker`, T, async () => {
        for (let round = 0; round < RACES; round++) {
          const w = await orderWorld(kind);
          const trail: string[] = [`round ${round}`];
          await deadA(w, 'suspend-nosem', cell.startsWith('nomark') ? 'claim' : 'body', trail);
          const b = cell === 'beside-dd' ? await bHoldingBeforeEffect(w, 'suspend-nosem', trail) : undefined;
          try {
            const { d1, d2 } = await twoAnswersAtOnce(w, trail);
            const log = trail.join('\n');
            expect([d1, d2].filter((x) => x === true).length, `K12-42: exactly one of two simultaneous "it ran" answers settles A:\n${log}`).toBe(1);
            const after = (await rawMarkers(w)).map((x) => (cell === 'beside-dd' ? `${x.firstRunId}:${x.inFlight === true}:${x.completedBy?.runId ?? '-'}` : `${x.firstRunId}:${x.released === true}`));
            expect(after, `K12-42: the marker is never freed or taken off:\n${log}`).toEqual(cell === 'beside-dd' ? ['B:true:A'] : ['A:false']);
            expect((await recordOfA(w))?.status, `A's record says succeeded:\n${log}`).toBe('succeeded');
            expect(count(w, 'A'), `A's effect is counted once:\n${log}`).toBe(cell === 'nomark-dd' ? 0 : 1);
          } finally { if (b) { b.release(); await b.done; } await disposeOrderWorld(w); }
        }
      });
    }
  });
}
