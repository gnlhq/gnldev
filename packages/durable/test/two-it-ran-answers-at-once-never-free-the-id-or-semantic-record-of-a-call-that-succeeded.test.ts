// K-12 K12-43 (the K12-42 implementer's finding): TWO "IT RAN" ANSWERS AT ONCE NEVER FREE THE CROSS-CHANNEL ID, OR REMOVE THE
// SEMANTIC RECORD, OF A CALL THAT SUCCEEDED.
//
// The K12-42 shape (two-it-ran-answers-at-once-never-free-the-marker-of-a-call-that-succeeded.test.ts), now with a tool that
// declares its business identity (`semanticIdentity: { keys: ['ref'], amountFields: ['amount'] }`). Two operators answer the
// same open call A "it ran" at once. The answer that writes A's side record FIRST (D2) loses A's record to the other (D1),
// which found that record standing for A and wrote nothing of its own over it. D2's give-back (`settleWithSideRecords` →
// `setBackSideRecord`) matches by call id alone and does not read A's record again, so:
//   - the cross-channel id becomes a RELEASED slot while A's record says `succeeded`;
//   - the semantic record is REMOVED.
// The duplicate marker is not the witness here: the NEXT call E has the same business identity (ref) and ANOTHER amount, so its
// arguments' marker is another key. Only the id (or, with no user, the semantic record) can stop it.
//
// Cells:
//   nomark-one      guard: A killed after its 'running' stamp, before its marker claim (no marker, no id stand); ONE answer.
//   nomark-dd       the same death; two answers race, D2 writes the id first and loses the record. RED at 735853ae
//                   (expected): the id is released, and E runs with no question that says the work completed.
//   own-dd          guard: A dead in its body (its own in-flight marker and id stand); two answers race on the id.
//   beside-dd       B, approved over dead A, holds marker and id in its body; two answers race on the marker (D2 records A's
//                   completion beside B, K12-40); B dies before its effect; E (another amount) comes. BEYOND K12-43 — RED at
//                   735853ae for another cause: D2 never writes the id (B holds it), so no give-back is involved; A's completion
//                   is recorded beside B on the marker only (K12-40 `completedBy`), never on the id. E's arguments read another
//                   marker, the id says only "B may have run", and E, approved on that, runs over A's completed work. Its
//                   assertions are tagged "BEYOND K12-43" and need a ruling of their own.
//   sem-nomark-one  guard: no user (`anonymous`: no id at all), the semantic layer on; A killed before its marker claim; ONE
//                   answer. E (another amount) is met by A's semantic record.
//   sem-nomark-dd   the same, two answers race on the semantic record. RED at 735853ae (expected): the record is removed and E
//                   runs on its first turn.
// The identity cells run under `suspend` / `suspend`+`confirm` / `block`+`confirm` (no semantic layer), the semantic cells under
// `suspend` with the semantic layer (no confirm: an anonymous run has no caller to confirm). SQLite always, Postgres
// (GNL_PG_URL), MySQL (GNL_MYSQL_URL).
//
// Assertions, every cell: E never runs on its first turn; `block` alone refuses; a question E gets first says the work
// COMPLETED; E runs only on a question that said it completed; E runs at most once. The store, right after the answers:
// A's record succeeded; the id (identity cells except beside-dd) names A and is not a released slot; the semantic record
// (semantic cells) names A.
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
const THREAD = 'th-k1243';
const RESOURCE = 'u-k1243';
const MAX_APPROVALS = 4;
const RACES = 20;
const E_AMOUNT = 70; // A's is 50: the same business identity, other arguments

type Pol = 'suspend-nosem' | 'suspend-nosem+confirm' | 'block+confirm' | 'suspend-sem';
const ID_POLICIES: Pol[] = ['suspend-nosem', 'suspend-nosem+confirm', 'block+confirm'];
const ID_CELLS = ['nomark-one', 'nomark-dd', 'own-dd', 'beside-dd'] as const;
const SEM_CELLS = ['sem-nomark-one', 'sem-nomark-dd'] as const;
type Cell = typeof ID_CELLS[number] | typeof SEM_CELLS[number];
const optsOf = (p: Pol) => p === 'suspend-sem'
  ? { threadId: THREAD, resourceId: RESOURCE, channel: 'chat', ref: 'order 42', anonymous: true, confirm: false }
  : { threadId: THREAD, resourceId: RESOURCE, channel: 'chat', ref: 'order 42', policy: p.startsWith('block') ? 'block' : 'suspend-nosem', confirm: p.endsWith('+confirm') };
const isBlock = (p: Pol) => p.startsWith('block');

let seq = 0;
function wturn(w: OWorld, o: Record<string, unknown>, timeoutMs = 120_000) {
  const result = join(w.dir, `k1243-${seq++}.json`);
  return runProcess(WORKER, { store: w.kind, db: w.db, effects: w.effectsFile, result, ...o }, result, timeoutMs);
}
const count = (w: OWorld, id: string) => effectRuns(w).filter((r) => r === id).length;
const runOfListed = (t: ListedTwin) => t.id.split('/')[0]!;
const show = (l?: ListedTwin[]) => (l ? `[${l.map((t) => `${t.id}:${t.state}`).join(' ')}]` : '(no list)');
const isRefusal = (r: any) => r?.result?.ok === false && /DuplicateSideEffect/.test(`${r.result.name} ${r.result.code} ${r.result.message}`);
const COMPLETED = /completed|already succeeded/i;

const sideRecords = (w: OWorld, kind: 'dup' | 'xid' | 'sem', scopeKind: string, scopeId: string) =>
  withOrderStorage(w, async (s) => (await import('./store-side-rows.js')).sideRecordsOnStore(s.runs, kind, scopeKind, scopeId, 'pay'));
const rawMarkers = (w: OWorld) => sideRecords(w, 'dup', 'thread', THREAD);
const rawXids = (w: OWorld) => sideRecords(w, 'xid', 'subject', RESOURCE);
const rawSems = (w: OWorld) => sideRecords(w, 'sem', 'thread', THREAD);
async function side(w: OWorld): Promise<string> {
  const m = (await rawMarkers(w)).map(({ firstRunId, inFlight, released, completedBy }) => ({ firstRunId, inFlight, released, completedBy: completedBy?.runId }));
  const x = (await rawXids(w)).map((r) => ({ runId: r.first?.runId, inFlight: r.inFlight, released: r.released }));
  const s = (await rawSems(w)).map((r) => ({ firstRunId: r.firstRunId, provisional: r.provisional }));
  return `marker=${JSON.stringify(m)} xid=${JSON.stringify(x)} sem=${JSON.stringify(s)}`;
}
async function recordOfA(w: OWorld): Promise<any> {
  return withOrderStorage(w, async (s) => (await (await import('./store-side-rows.js')).callRecordsOnStore(s.runs, 'A')).find((r: any) => r && typeof r === 'object' && 'status' in r));
}

/** A, approved at every question, dead: in its body after its effect (`body`), or before its marker claim (`claim`). */
async function deadA(w: OWorld, p: Pol, where: 'body' | 'claim', trail: string[]): Promise<void> {
  const o = optsOf(p);
  const die = where === 'body' ? { body: 'die-after-effect' } : { body: 'ok', killBeforeDupClaim: true };
  let r: any = await wturn(w, { ...o, runId: 'A', ...(o.confirm ? { body: 'ok' } : die) });
  for (let i = 0; i < 4 && qidOf(r); i++) r = await wturn(w, { ...o, runId: 'A', ...die, start: false, approvals: { [qidOf(r)!]: true } });
  trail.push(`A died (${where}): ${r.signal}; ${await side(w)} effects=${effectRuns(w).join(',')} record=${JSON.stringify(await recordOfA(w))?.slice(0, 200)}`);
  expect(r.signal, `setup: A died:\n${trail.join('\n')}\n${briefR(r)}`).toBe('SIGKILL');
  expect(count(w, 'A'), `setup: A's effect ${where === 'body' ? 'landed' : 'never ran'}:\n${trail.join('\n')}`).toBe(where === 'body' ? 1 : 0);
  if (where === 'claim') {
    expect(await rawMarkers(w), `setup: NO marker stands for A:\n${trail.join('\n')}`).toEqual([]);
    expect(await rawXids(w), `setup: NO id stands for A:\n${trail.join('\n')}`).toEqual([]);
    expect(await rawSems(w), `setup: NO semantic record stands for A:\n${trail.join('\n')}`).toEqual([]);
  } else {
    expect((await rawMarkers(w)).map((x) => `${x.firstRunId}:${x.inFlight === true}`), `setup: A's own in-flight marker stands:\n${trail.join('\n')}`).toEqual(['A:true']);
    expect((await rawXids(w)).map((x) => `${x.first?.runId}:${x.inFlight === true}`), `setup: A's own in-flight id stands:\n${trail.join('\n')}`).toEqual(['A:true']);
  }
}

interface Held { done: Promise<any>; ready: string; release: () => void }
/** B asked naming A, approved, holding in its body BEFORE its effect (it took the marker and the id over, K12-39). */
async function bHoldingBeforeEffect(w: OWorld, p: Pol, trail: string[]): Promise<Held> {
  const r: any = await wturn(w, { ...optsOf(p), runId: 'B', body: 'ok' });
  const stored = await openQuestionOf(w, 'B');
  trail.push(`B asked ${qidOf(r) ?? '-'} list=${show(stored?.list)} "${reasonOfR(r).slice(0, 140)}" ${qidOf(r) ? '' : briefR(r)}`);
  expect(qidOf(r), `setup: B is asked:\n${trail.join('\n')}`).toBeTruthy();
  const ready = join(w.dir, `B-in-${seq++}`); const go = `${ready}-go`;
  const done = wturn(w, { ...optsOf(p), runId: 'B', body: 'hold-pre', holdReady: ready, holdRelease: go, start: false, approvals: { [qidOf(r)!]: true } }, 300_000);
  const entered = await Promise.race([untilFileO(ready, 60_000).then(() => true), done.then(() => false)]).catch(() => false);
  if (!entered) expect.fail(`setup: B's approval enters its body:\n${trail.join('\n')}\n${briefR(await done)}`);
  trail.push(`B in its body (before its effect); ${await side(w)} effects=${effectRuns(w).join(',')}`);
  expect((await rawMarkers(w)).map((x) => `${x.firstRunId}:${x.inFlight === true}`), `setup: B took the marker over (K12-39):\n${trail.join('\n')}`).toEqual(['B:true']);
  expect((await rawXids(w)).map((x) => `${x.first?.runId}:${x.inFlight === true}`), `setup: B took the id over (K12-39):\n${trail.join('\n')}`).toEqual(['B:true']);
  return { done, ready, release: () => writeFileSync(go, 'go') };
}

/** A's in-doubt call as `gnl pending` lists it, and its "it ran" answer through `journal`. */
async function declareA(s: any, journal: Journal, beforeAnswer?: () => void): Promise<boolean | 'not-listed'> {
  const seen = await pendingWork(s.runs);
  const a = seen.inDoubt.find((c: any) => c.runId === 'A');
  if (!a) return 'not-listed';
  beforeAnswer?.();
  return declareInDoubtDone(journal, a, { by: 'operator' });
}

/**
 * The race: two "it ran" answers fired at the same time, each from a store handle of its own. The settler's read and write
 * are one locked store operation (B4 S2.2), so a test cannot hold an answer between them; the race is run for real instead.
 */
async function twoAnswersAtOnce(w: OWorld, trail: string[]): Promise<{ d1: boolean | string; d2: boolean | string }> {
  const [d1, d2] = await Promise.all([
    withOrderStorage(w, async (s) => declareA(s, s.runs as Journal)),
    withOrderStorage(w, async (s) => declareA(s, s.runs as Journal)),
  ]);
  trail.push(`two answers at once: ${d1} / ${d2}; ${await side(w)}`);
  return { d1, d2 };
}

interface ETurn { ran: boolean; refused: boolean; qid?: string; reason: string; list?: ListedTwin[]; approvedOn?: string }
/** E: the same business identity, another amount. Approved at every question it gets, up to MAX_APPROVALS. */
async function eTurns(w: OWorld, p: Pol, trail: string[]): Promise<ETurn[]> {
  const turns: ETurn[] = [];
  const o = { ...optsOf(p), runId: 'E', body: 'ok', amount: E_AMOUNT };
  let r: any = await wturn(w, o);
  let approvedOn: string | undefined;
  for (let i = 0; ; i++) {
    const stored = qidOf(r) ? await openQuestionOf(w, 'E') : undefined;
    const t: ETurn = { ran: ranOf(r) && count(w, 'E') > 0, refused: isRefusal(r), ...(qidOf(r) ? { qid: qidOf(r)! } : {}), reason: reasonOfR(r) || String(r?.result?.message ?? ''), ...(stored?.list ? { list: stored.list } : {}), ...(approvedOn !== undefined ? { approvedOn } : {}) };
    turns.push(t);
    trail.push(`E (amount ${E_AMOUNT}) ${i === 0 ? 'first turn' : `approval ${i}`}: ran=${t.ran} refused=${t.refused} next=${t.qid ?? '-'} list=${show(t.list)} "${t.reason.slice(0, 300)}" ${t.qid || t.ran ? '' : briefR(r)} effects=${effectRuns(w).join(',')}`);
    if (!t.qid || count(w, 'E') > 0 || i >= MAX_APPROVALS) break;
    approvedOn = `${t.reason} ${show(t.list)}`;
    r = await wturn(w, { ...o, start: false, approvals: { [t.qid]: true } });
  }
  return turns;
}
const saysCompleted = (t: ETurn): boolean => COMPLETED.test(t.reason) || (t.list ?? []).some((x) => runOfListed(x) === 'A' && x.state === 'completed');

const titleOf = (c: Cell): string => ({
  'nomark-one': 'A killed before its marker claim; one "it ran" answer (guard)',
  'nomark-dd': 'A killed before its marker claim; two "it ran" answers race, the first id writer loses the record',
  'own-dd': 'A dead in its body (its own claims stand); two "it ran" answers race on the id (guard)',
  'beside-dd': 'B in its body over dead A; two "it ran" answers race on the marker; B dies',
  'sem-nomark-one': 'no user, semantic layer; A killed before its marker claim; one "it ran" answer (guard)',
  'sem-nomark-dd': 'no user, semantic layer; A killed before its marker claim; two "it ran" answers race, the first semantic writer loses the record',
})[c];

async function runCell(kind: string, w: OWorld, p: Pol, cell: Cell): Promise<void> {
  const trail: string[] = [];
  const tag = cell === 'beside-dd' ? 'BEYOND K12-43 (needs a ruling: a completion beside a live holder is on the marker only, never on the id)' : 'K12-43';
  await deadA(w, p, cell === 'own-dd' || cell === 'beside-dd' ? 'body' : 'claim', trail);
  const b = cell === 'beside-dd' ? await bHoldingBeforeEffect(w, p, trail) : undefined;
  let bAlive = b !== undefined;
  try {
    if (cell.endsWith('-one')) {
      const d = await withOrderStorage(w, async (s) => declareA(s, s.runs as Journal));
      trail.push(`A declared "it ran": ${d}; ${await side(w)}`);
      expect(d, `setup: A is listed and declared "it ran":\n${trail.join('\n')}`).toBe(true);
    } else {
      const { d1, d2 } = await twoAnswersAtOnce(w, trail);
      expect([d1, d2].filter((x) => x === true).length, `setup: exactly one of the two answers settles A:\n${trail.join('\n')}`).toBe(1);
      // The settler's read and write are one locked store operation, so the other answer either finds the winner's record (`false`)
      // or, arriving after it, no longer finds A listed (`not-listed`): it never settles A a second time.
      expect([d1, d2].filter((x) => x === false || x === 'not-listed').length, `setup: the other loses (the winner wrote A's record):\n${trail.join('\n')}`).toBe(1);
    }
    const xids = await rawXids(w);
    const sems = await rawSems(w);
    const recA = await recordOfA(w);
    trail.push(`after the answers: A's record status=${recA?.status}; ${await side(w)}`);
    expect(recA?.status, `setup: A's record says succeeded:\n${trail.join('\n')}`).toBe('succeeded');
    if (b) {
      process.kill(Number(readFileSync(b.ready, 'utf8')), 'SIGKILL'); bAlive = false;
      const rb: any = await b.done;
      trail.push(`B SIGKILLed before its effect (${rb.signal}); ${await side(w)} effects=${effectRuns(w).join(',')}`);
      expect(rb.signal, `setup: B died in its body:\n${trail.join('\n')}`).toBe('SIGKILL');
      expect(count(w, 'B'), `setup: B's effect never landed:\n${trail.join('\n')}`).toBe(0);
    }
    const turns = await eTurns(w, p, trail);
    const log = trail.join('\n');
    console.log(`[${kind}] ${cell} ${p}\n${log}`);
    expect(turns[0]!.ran, `${tag}: E (same identity, another amount) ran on its first turn over A's completed work, nobody asked:\n${log}`).toBe(false);
    if (turns[0]!.refused) expect(isBlock(p), `only \`block\` refuses here:\n${log}`).toBe(true);
    else {
      expect(turns[0]!.qid, `E is asked (or refused under \`block\`):\n${log}`).toBeTruthy();
      expect(saysCompleted(turns[0]!), `${tag}: E's first question does not say A COMPLETED:\n${log}`).toBe(true);
    }
    for (const t of turns) if (t.ran) expect(COMPLETED.test(t.approvedOn ?? ''), `${tag}: E ran on a question that never said the work COMPLETED:\n${log}`).toBe(true);
    expect(count(w, 'E'), `E's effect count:\n${log}`).toBeLessThanOrEqual(1);
    // The store, right after the answers: the success stands in the side record.
    if (cell.startsWith('sem-')) {
      expect(sems.map((x) => `${x.firstRunId}`), `K12-43: after the answers A's semantic record stands:\n${log}`).toEqual(['A']);
    } else if (cell !== 'beside-dd') {
      expect(xids.map((x) => `${x.first?.runId}:${x.released === true}`), `K12-43: after the answers the id names A and is not a released slot:\n${log}`).toEqual(['A:false']);
    }
  } finally { if (b && bAlive) { b.release(); await b.done; } await disposeOrderWorld(w); }
}

for (const kind of KINDS) {
  describe.skipIf(skipKind(kind))(`K12-43: two "it ran" answers at once never free the id or semantic record of a call that succeeded (${kind})`, () => {
    for (const p of ID_POLICIES) {
      for (const cell of ID_CELLS) {
        it(`${cell}, ${p}: ${titleOf(cell)} — E (same identity, another amount) is told A completed`, T, async () => {
          await runCell(kind, await orderWorld(kind), p, cell);
        });
      }
    }
    for (const cell of SEM_CELLS) {
      it(`${cell}, suspend-sem: ${titleOf(cell)} — E (same identity, another amount) is told A completed`, T, async () => {
        await runCell(kind, await orderWorld(kind), 'suspend-sem', cell);
      });
    }
    for (const cell of ['nomark-dd', 'own-dd', 'beside-dd', 'sem-nomark-dd'] as const) {
      it(`race x${RACES}, ${cell}: two "it ran" answers fired at once never free the id, take off the completion or remove the semantic record`, T, async () => {
        const p: Pol = cell.startsWith('sem-') ? 'suspend-sem' : 'suspend-nosem';
        for (let round = 0; round < RACES; round++) {
          const w = await orderWorld(kind);
          const trail: string[] = [`round ${round}`];
          await deadA(w, p, cell === 'own-dd' || cell === 'beside-dd' ? 'body' : 'claim', trail);
          const b = cell === 'beside-dd' ? await bHoldingBeforeEffect(w, p, trail) : undefined;
          try {
            const { d1, d2 } = await twoAnswersAtOnce(w, trail);
            const log = trail.join('\n');
            expect([d1, d2].filter((x) => x === true).length, `K12-43: exactly one of two simultaneous "it ran" answers settles A:\n${log}`).toBe(1);
            expect((await recordOfA(w))?.status, `A's record says succeeded:\n${log}`).toBe('succeeded');
            if (cell.startsWith('sem-')) expect((await rawSems(w)).map((x) => `${x.firstRunId}`), `K12-43: A's semantic record stands:\n${log}`).toEqual(['A']);
            else if (cell === 'beside-dd') expect((await rawMarkers(w)).map((x) => `${x.firstRunId}:${x.inFlight === true}:${x.completedBy?.runId ?? '-'}`), `the marker keeps A's completion beside B:\n${log}`).toEqual(['B:true:A']);
            else expect((await rawXids(w)).map((x) => `${x.first?.runId}:${x.released === true}`), `K12-43: the id names A and is not a released slot:\n${log}`).toEqual(['A:false']);
          } finally { if (b) { b.release(); await b.done; } await disposeOrderWorld(w); }
        }
      });
    }
  });
}
