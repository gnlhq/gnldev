// K-12 K12-40 (after k12-dogrulama-7.md Y1): A SUCCESS NEVER ERASES THE MARKER OF A CALL THAT MAY BE RUNNING RIGHT NOW, AND
// NEVER LOSES ITS OWN COMPLETION.
//
// The defect (measured 9/9 at 1cf45415: SQLite, Postgres, MySQL × three policies). A success writes the conversation's
// duplicate marker last (durable-tool.ts `writePlannedSideRecords`), and it overwrites ANOTHER call's in-flight marker
// (attempt.ts `successReplacesMarker`, a K-1 rule: "an in-flight marker only says may have happened; this is the work that
// did"). Since K12-39 an in-flight marker can belong to an approved call B that took it over from a dead A and is RUNNING:
//   1. A dies in its body (SIGKILL). 2. B is asked naming A, approved, takes the marker over and is in its body.
//   3. The operator answers A's outcome question "it ran" (`declareInDoubtDone`, `gnl pending`) — or A, judged dead but in
//      fact only slow, finishes late. That success erases B's live marker: the store says "A completed", nothing in flight.
//   4. E (the same arguments) is asked: only "A completed". Approved, E runs BESIDE the live B, which no question named —
//      under `block` with `confirm` too. With a `semanticIdentity` the cross-channel id still stops E; without one the
//      marker is the only witness. The tool here declares none.
//
// The ruling: if the foreign in-flight holder is known alive, the success does not replace it; it records its own completion
// on the marker as well (a field old readers ignore), so a later caller is told about BOTH (B running, A completed), and if B
// dies later the stale-takeover path reads A's completion and never re-runs the work silently. A dead or unknown holder: the
// K-1 rule stands (the success replaces it), and since K12-44 (amended) the displaced holder is kept in `priorHolder`.
//
// The cells (real processes, one per turn; SQLite always, Postgres with GNL_PG_URL, MySQL with GNL_MYSQL_URL; same
// conversation, same arguments, no business identity; `suspend` without `confirm`, `suspend` with `confirm`, `block` with
// `confirm`):
//   (1) declared — Y1 as measured: B in its body over dead A; A declared "it ran"; E asked and approved (up to 4 approvals)
//       while B holds. E never runs. `block`: E is refused. `suspend`: every question E gets names B, and E is told A
//       completed (in the list or the words). The store, right after the declaration: one marker, B, in flight.
//   (2) late — A is NOT dead, only slow: A holds in its body; B's process reads A's liveness as gone (the worker's `deadProcs`
//       seam: what a partition looks like from B's side; A's own process and every other reader ask the store as usual),
//       so B's approval takes the marker over and runs. A then finishes: its own success lands while B holds. Same
//       expectations as (1).
//   (3) B dies after A's success was recorded beside it (shapes declared and late): B is SIGKILLed in its body; E then
//       arrives. E's first turn does not run it; E runs only on a question that told the person the work COMPLETED (or is
//       refused under `block`). B, resumed with no answer, does not run again. Guard at 1cf45415 (A's success then stands
//       alone in the marker); after the change it pins that A's completion is not lost when the live holder dies.
//   (4) guard (K-1, dead foreign holder): B in its body over dead A is SIGKILLed FIRST; then A is declared "it ran". The
//       success replaces the dead B's in-flight marker: one marker, A, completed — and since K12-44 (amended) it keeps the
//       displaced holder: `priorHolder` B. E is not run on its first turn; asked with the completed warning (or refused under
//       `block`).
// K-1's own cases (a success replaces its OWN in-flight claim and a RELEASED slot; a foreign completed marker stays) are
// pinned by audit-p0-regressions.test.ts and a-call-answered-by-a-person-is-seen-by-later-duplicate-checks.test.ts.
import { readFileSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect, afterAll } from 'vitest';
import { pendingWork, declareInDoubtDone } from '../src/index.js';
import { runProcess } from './outcome-unknown/harness.js';
import { threadMarkersOnStore } from './store-side-rows.js';
import { KINDS, skipKind, orderWorld, effectRuns, ranOf, qidOf, reasonOfR, briefR, runOrderCleanups, openQuestionOf, dupMarkersOf, untilFileO, withOrderStorage, type OWorld, type ListedTwin } from './semantic-in-doubt/order-harness.js';

afterAll(runOrderCleanups, 120_000);
const WORKER = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'k12-success-beside-live-worker.ts');
const T = { timeout: 900_000 };
const THREAD = 'th-k1240';
const RESOURCE = 'u-k1240';
const MAX_APPROVALS = 4;

type Pol = 'suspend-nosem' | 'suspend-nosem+confirm' | 'block+confirm';
const POLICIES: Pol[] = ['suspend-nosem', 'suspend-nosem+confirm', 'block+confirm'];
const optsOf = (p: Pol) => ({ threadId: THREAD, resourceId: RESOURCE, channel: 'chat', ref: 'order 42', noIdentity: true, policy: p.startsWith('block') ? 'block' : 'suspend-nosem', confirm: p.endsWith('+confirm') });
const isBlock = (p: Pol) => p.startsWith('block');

let seq = 0;
function wturn(w: OWorld, o: Record<string, unknown>, timeoutMs = 120_000) {
  const result = join(w.dir, `k1240-${seq++}.json`);
  return runProcess(WORKER, { store: w.kind, db: w.db, effects: w.effectsFile, result, ...o }, result, timeoutMs);
}
const count = (w: OWorld, id: string) => effectRuns(w).filter((r) => r === id).length;
const runOfListed = (t: ListedTwin) => t.id.split('/')[0]!;
const show = (l?: ListedTwin[]) => (l ? `[${l.map((t) => `${t.id}:${t.state}`).join(' ')}]` : '(no list)');
const isRefusal = (r: any) => r?.result?.ok === false && /DuplicateSideEffect/.test(`${r.result.name} ${r.result.code} ${r.result.message}`);
const COMPLETED = /completed/i;

/** The conversation's duplicate markers of `pay`, as stored (raw): a call-mode call's are the store's side rows (B4 S2.2 (c)). */
async function rawMarkers(w: OWorld): Promise<any[]> {
  return withOrderStorage(w, async (s) => threadMarkersOnStore(s.runs, THREAD, 'pay'));
}
const marks = async (w: OWorld) => JSON.stringify(await rawMarkers(w));

/** A, approved at every question, dead in its body (its effect landed, its outcome open). */
async function deadA(w: OWorld, p: Pol): Promise<void> {
  const o = optsOf(p);
  let r: any = await wturn(w, { ...o, runId: 'A', body: o.confirm ? 'ok' : 'die-after-effect' });
  for (let i = 0; i < 4 && qidOf(r); i++) r = await wturn(w, { ...o, runId: 'A', body: 'die-after-effect', start: false, approvals: { [qidOf(r)!]: true } });
  expect(r.signal, `setup: A died in its body: ${briefR(r)}`).toBe('SIGKILL');
  expect(count(w, 'A'), 'setup: A\'s effect landed').toBe(1);
}

interface Held { done: Promise<any>; entered: Promise<boolean>; release: () => void; ready: string }
/** A turn of `runId` whose body holds once its effect landed. */
function heldTurn(w: OWorld, o: Record<string, unknown>, tag: string): Held {
  const ready = join(w.dir, `${tag}-in-${seq++}`); const go = `${ready}-go`;
  const done = wturn(w, { ...o, body: 'hold', holdReady: ready, holdRelease: go }, 300_000);
  const entered = Promise.race([untilFileO(ready, 60_000).then(() => true), done.then(() => false)]).catch(() => false);
  return { done, entered, release: () => writeFileSync(go, 'go'), ready };
}
/** A alive and holding in its body (its own `confirm` question approved on the way). */
async function liveA(w: OWorld, p: Pol, trail: string[]): Promise<Held> {
  let approvals: Record<string, boolean> | undefined;
  for (let i = 0; i < 4; i++) {
    const h = heldTurn(w, { ...optsOf(p), runId: 'A', ...(approvals ? { start: false, approvals } : {}) }, 'A');
    if (await h.entered) { trail.push(`A in its body; marker=${await marks(w)}`); return h; }
    const r: any = await h.done;
    trail.push(`A: ${briefR(r)}`);
    if (!qidOf(r)) throw new Error(`setup: A neither held nor asked:\n${trail.join('\n')}`);
    approvals = { [qidOf(r)!]: true };
  }
  throw new Error(`setup: A never entered its body\n${trail.join('\n')}`);
}
/** B's first turn: asked, its question names A (and only A). */
async function askedOverA(w: OWorld, p: Pol, trail: string[]): Promise<string> {
  const r: any = await wturn(w, { ...optsOf(p), runId: 'B', body: 'ok' });
  const stored = await openQuestionOf(w, 'B');
  trail.push(`B asked ${qidOf(r) ?? '-'} list=${show(stored?.list)} "${reasonOfR(r).slice(0, 140)}" ${qidOf(r) ? '' : briefR(r)}`);
  expect(qidOf(r), `setup: B is asked:\n${trail.join('\n')}`).toBeTruthy();
  expect(stored?.list?.map(runOfListed), `setup: B's question lists only A:\n${trail.join('\n')}`).toEqual(['A']);
  return qidOf(r)!;
}
/** B approved over A (seen), holding in its body: K12-39 took the marker over. `extra`: worker seams for B's process. */
async function bHolding(w: OWorld, p: Pol, qb: string, trail: string[], extra: Record<string, unknown> = {}): Promise<Held> {
  const b = heldTurn(w, { ...optsOf(p), runId: 'B', start: false, approvals: { [qb]: true }, ...extra }, 'B');
  if (!(await b.entered)) expect.fail(`setup: B's approval runs B:\n${trail.join('\n')}\n${briefR(await b.done)}`);
  const m = await dupMarkersOf(w, THREAD);
  trail.push(`B in its body; marker=${await marks(w)} effects=${effectRuns(w).join(',')}`);
  expect(m.map((x) => `${x.holder.split('/')[0]}:${x.inFlight}`), `setup: B took the marker over (K12-39):\n${trail.join('\n')}`).toEqual(['B:true']);
  return b;
}
/** Declares A's in-doubt call "it ran", as a person does through `gnl pending`. */
async function declareADone(w: OWorld): Promise<boolean> {
  return withOrderStorage(w, async (s) => {
    const seen = await pendingWork(s.runs);
    const a = seen.inDoubt.find((c: any) => c.runId === 'A');
    return a ? declareInDoubtDone(s.runs, a, { by: 'operator' }) : false;
  });
}
/** The liveness id A's in-flight marker carries (what B's process is told is dead in the late shape). */
async function procOfHolder(w: OWorld, runId: string): Promise<string> {
  const m = (await rawMarkers(w)).find((x) => x.firstRunId === runId && x.inFlight === true);
  expect(typeof m?.proc, `setup: ${runId}'s in-flight marker names its process: ${JSON.stringify(m)}`).toBe('string');
  return m.proc as string;
}

interface ETurn { r: any; ran: boolean; refused: boolean; qid?: string; reason: string; list?: ListedTwin[]; approvedOn?: { reason: string; list?: ListedTwin[] } }
/** E's first turn and up to MAX_APPROVALS approvals of the questions it gets; stops once E ran or was not asked. */
async function eTurns(w: OWorld, p: Pol, trail: string[]): Promise<ETurn[]> {
  const turns: ETurn[] = [];
  let r: any = await wturn(w, { ...optsOf(p), runId: 'E', body: 'ok' });
  let approvedOn: ETurn['approvedOn'];
  for (let i = 0; ; i++) {
    const stored = qidOf(r) ? await openQuestionOf(w, 'E') : undefined;
    const t: ETurn = { r, ran: ranOf(r) && count(w, 'E') > 0, refused: isRefusal(r), ...(qidOf(r) ? { qid: qidOf(r)! } : {}), reason: reasonOfR(r), ...(stored?.list ? { list: stored.list } : {}), ...(approvedOn ? { approvedOn } : {}) };
    turns.push(t);
    trail.push(`E ${i === 0 ? 'first turn' : `approval ${i}`}: ran=${t.ran} refused=${t.refused} next=${t.qid ?? '-'} list=${show(t.list)} "${t.reason.slice(0, 260)}" ${t.qid || t.ran ? '' : briefR(r)} effects=${effectRuns(w).join(',')}`);
    if (!t.qid || count(w, 'E') > 0 || i >= MAX_APPROVALS) break;
    approvedOn = { reason: t.reason, ...(t.list ? { list: t.list } : {}) };
    r = await wturn(w, { ...optsOf(p), runId: 'E', body: 'ok', start: false, approvals: { [t.qid]: true } });
  }
  return turns;
}

/** (1)/(2): E arrives while B holds, after A's success landed. */
function assertNotBesideLiveB(p: Pol, turns: ETurn[], log: string): void {
  expect(turns.some((t) => t.ran), `K12-40 Y1: E ran beside the LIVE B, which no question of E's named:\n${log}`).toBe(false);
  if (isBlock(p)) {
    expect(turns[turns.length - 1]!.refused, `under \`block\`, E is refused while B runs:\n${log}`).toBe(true);
    return;
  }
  const asked = turns.filter((t) => t.qid);
  expect(asked.length, `under \`suspend\`, E is asked:\n${log}`).toBeGreaterThan(0);
  for (const t of asked) expect(t.list?.map(runOfListed), `K12-40: E's question names the running B:\n${log}`).toContain('B');
  const first = asked[0]!;
  const toldCompleted = COMPLETED.test(first.reason) || (first.list ?? []).some((x) => runOfListed(x) === 'A' && x.state === 'completed');
  expect(toldCompleted, `K12-40: E is told A completed as well (the success is not lost):\n${log}`).toBe(true);
}

for (const kind of KINDS) {
  describe.skipIf(skipKind(kind))(`K12-40: a success never erases the marker of a call running right now (${kind})`, () => {
    for (const p of POLICIES) {
      it(`(1) declared, ${p}: B in its body over dead A; A declared "it ran"; E asked and approved — E never runs beside B; the marker still shows B in flight`, T, async () => {
        const w = await orderWorld(kind);
        const trail: string[] = [];
        await deadA(w, p);
        const qb = await askedOverA(w, p, trail);
        const b = await bHolding(w, p, qb, trail);
        try {
          expect(await declareADone(w), `setup: A declared "it ran":\n${trail.join('\n')}`).toBe(true);
          const after = await dupMarkersOf(w, THREAD);
          trail.push(`A declared "it ran"; marker=${await marks(w)}`);
          const turns = await eTurns(w, p, trail);
          const log = trail.join('\n');
          console.log(`[${kind}] (1) ${p}\n${log}`);
          assertNotBesideLiveB(p, turns, log);
          expect(after.map((x) => `${x.holder.split('/')[0]}:${x.inFlight}`), `K12-40: after the declaration the store's marker still shows B in flight:\n${log}`).toEqual(['B:true']);
        } finally { b.release(); await b.done; }
      });

      it(`(2) late, ${p}: A slow in its body, read as gone by B's process; B approved and in its body; A's late success lands — E never runs beside B; the marker still shows B in flight`, T, async () => {
        const w = await orderWorld(kind);
        const trail: string[] = [];
        const a = await liveA(w, p, trail);
        let b: Held | undefined;
        try {
          const procA = await procOfHolder(w, 'A');
          const r1: any = await wturn(w, { ...optsOf(p), runId: 'B', body: 'ok' });
          const s1 = await openQuestionOf(w, 'B');
          trail.push(`B asked ${qidOf(r1) ?? '-'} list=${show(s1?.list)} "${reasonOfR(r1).slice(0, 140)}" ${qidOf(r1) ? '' : briefR(r1)}`);
          expect(qidOf(r1), `setup: B is asked over live A:\n${trail.join('\n')}`).toBeTruthy();
          expect(s1?.list?.map(runOfListed), `setup: B's question lists only A:\n${trail.join('\n')}`).toEqual(['A']);
          b = await bHolding(w, p, qidOf(r1)!, trail, { deadProcs: [procA] });
          a.release();
          const ra: any = await a.done;
          trail.push(`A's late success: ran=${ranOf(ra)} ${ranOf(ra) ? '' : briefR(ra)}; marker=${await marks(w)}`);
          expect(ranOf(ra), `setup: A's body finished and its run completed:\n${trail.join('\n')}`).toBe(true);
          const after = await dupMarkersOf(w, THREAD);
          const turns = await eTurns(w, p, trail);
          const log = trail.join('\n');
          console.log(`[${kind}] (2) ${p}\n${log}`);
          assertNotBesideLiveB(p, turns, log);
          expect(after.map((x) => `${x.holder.split('/')[0]}:${x.inFlight}`), `K12-40: after A's late success the store's marker still shows B in flight:\n${log}`).toEqual(['B:true']);
        } finally { a.release(); await a.done; if (b) { b.release(); await b.done; } }
      });

      for (const shape of ['declared', 'late'] as const) {
        it(`(3) ${shape}, ${p}: A's success recorded while B holds; then B is SIGKILLed — the next caller is told the work completed, nothing re-runs silently`, T, async () => {
          const w = await orderWorld(kind);
          const trail: string[] = [];
          let a: Held | undefined;
          let b: Held;
          if (shape === 'declared') {
            await deadA(w, p);
            b = await bHolding(w, p, await askedOverA(w, p, trail), trail);
            expect(await declareADone(w), `setup: A declared "it ran":\n${trail.join('\n')}`).toBe(true);
            trail.push(`A declared "it ran"; marker=${await marks(w)}`);
          } else {
            a = await liveA(w, p, trail);
            const procA = await procOfHolder(w, 'A');
            const r1: any = await wturn(w, { ...optsOf(p), runId: 'B', body: 'ok' });
            trail.push(`B asked ${qidOf(r1) ?? '-'} "${reasonOfR(r1).slice(0, 140)}" ${qidOf(r1) ? '' : briefR(r1)}`);
            expect(qidOf(r1), `setup: B is asked over live A:\n${trail.join('\n')}`).toBeTruthy();
            b = await bHolding(w, p, qidOf(r1)!, trail, { deadProcs: [procA] });
            a.release();
            const ra: any = await a.done;
            trail.push(`A's late success: ran=${ranOf(ra)}; marker=${await marks(w)}`);
            expect(ranOf(ra), `setup: A's run completed:\n${trail.join('\n')}`).toBe(true);
          }
          const pidB = Number(readFileSync(b.ready, 'utf8'));
          process.kill(pidB, 'SIGKILL');
          const rb: any = await b.done;
          trail.push(`B SIGKILLed in its body (signal ${rb.signal}); marker=${await marks(w)} effects=${effectRuns(w).join(',')}`);
          expect(rb.signal, `setup: B died in its body:\n${trail.join('\n')}`).toBe('SIGKILL');

          const turns = await eTurns(w, p, trail);
          const rb2: any = await wturn(w, { ...optsOf(p), runId: 'B', body: 'ok', start: false });
          trail.push(`B resumed with no answer: ran=${ranOf(rb2)} next=${qidOf(rb2) ?? '-'} "${reasonOfR(rb2).slice(0, 160)}" ${qidOf(rb2) ? '' : briefR(rb2)} effects=${effectRuns(w).join(',')}`);
          const log = trail.join('\n');
          console.log(`[${kind}] (3) ${shape} ${p}\n${log}`);
          expect(turns[0]!.ran, `E ran on its first turn, nobody asked:\n${log}`).toBe(false);
          if (!turns[0]!.refused) {
            expect(turns[0]!.qid, `E is asked (or refused):\n${log}`).toBeTruthy();
            expect(turns[0]!.reason, `K12-40: E's question says the work completed:\n${log}`).toMatch(COMPLETED);
          } else expect(isBlock(p), `only \`block\` refuses here:\n${log}`).toBe(true);
          for (const t of turns) if (t.ran) expect(t.approvedOn?.reason ?? '', `K12-40: E ran on a question that never said the work completed:\n${log}`).toMatch(COMPLETED);
          expect(count(w, 'E'), `E's effect count:\n${log}`).toBeLessThanOrEqual(1);
          expect(count(w, 'B'), `B ran again after its death, with no answer:\n${log}`).toBe(1);
          if (a) { a.release(); await a.done; }
        });
      }

      it(`(4) guard (K-1, dead foreign holder), ${p}: B over dead A is SIGKILLed in its body; then A is declared "it ran" — the success replaces the dead B's marker; E is told the work completed`, T, async () => {
        const w = await orderWorld(kind);
        const trail: string[] = [];
        await deadA(w, p);
        const b = await bHolding(w, p, await askedOverA(w, p, trail), trail);
        process.kill(Number(readFileSync(b.ready, 'utf8')), 'SIGKILL');
        const rb: any = await b.done;
        expect(rb.signal, `setup: B died in its body: ${briefR(rb)}`).toBe('SIGKILL');
        // B is dead for the store when its lease is out (a holder killed seconds ago still reads live): the store's clock passes it.
        await withOrderStorage(w, async (s) => (await import('./store-side-rows.js')).lapseSideLeases(s.runs));
        expect(await declareADone(w), `setup: A declared "it ran":\n${trail.join('\n')}`).toBe(true);
        const after = await dupMarkersOf(w, THREAD);
        const afterRaw = await rawMarkers(w);
        trail.push(`B dead; A declared "it ran"; marker=${await marks(w)}`);
        const turns = await eTurns(w, p, trail);
        const log = trail.join('\n');
        console.log(`[${kind}] (4) ${p}\n${log}`);
        expect(after.map((x) => `${x.holder.split('/')[0]}:${x.inFlight}`), `K-1: a success replaces a DEAD foreign holder's in-flight marker:\n${log}`).toEqual(['A:false']);
        // K12-44 (amended): the success is primary (old readers see A completed) and keeps the displaced dead holder.
        expect(afterRaw.map((x) => `${x.firstRunId}:${x.priorHolder?.runId ?? '-'}`), `K12-44 (amended): A's success keeps the displaced dead holder B as \`priorHolder\`:\n${log}`).toEqual(['A:B']);
        expect(turns[0]!.ran, `E ran on its first turn:\n${log}`).toBe(false);
        if (turns[0]!.refused) expect(isBlock(p), `only \`block\` refuses here:\n${log}`).toBe(true);
        else expect(turns[0]!.reason, `E's question says the work completed:\n${log}`).toMatch(COMPLETED);
        for (const t of turns) if (t.ran) expect(t.approvedOn?.reason ?? '', `E ran on a question that never said the work completed:\n${log}`).toMatch(COMPLETED);
      });
    }
  });
}
