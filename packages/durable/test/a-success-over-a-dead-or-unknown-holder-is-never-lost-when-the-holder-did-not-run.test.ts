// K-12 K12-44 (the K12-43 implementer's finding): A SUCCESS OVER A SIDE RECORD HELD BY A DEAD OR UNKNOWN HOLDER IS NEVER LOST
// WHEN THAT HOLDER IS LATER ANSWERED "DID NOT RUN".
//
// The case. A success lands on a side record that another call B holds in flight, and B is dead, or its liveness is unknown
// (nobody can answer: a partition). Today the three side records take it three ways:
//   - the duplicate marker: the K-1 rule, the success REPLACES B's claim;
//   - the cross-channel id (xid): the success writes NOTHING — the id stays "B in flight";
//   - the semantic record: the success replaces B's provisional record.
// B is then answered "did not run" (true: it died before its effect) and its run is canceled (it will never run again). The xid
// is given back as a free slot although A succeeded, and the next call E with the same business identity and OTHER arguments
// (so the marker, keyed by the arguments, does not apply) runs over A's completed work — with no question under `suspend`, or
// on a question that never said the work completed.
//
// The ruling (K12-44, AMENDED for mixed versions): ONE function decides how a success lands on a side record, for all three.
// Over a foreign holder that is dead or unknown, A's success becomes the PRIMARY value (an older reader sees it completed, as
// under K-1) and the displaced holder is kept as `priorHolder`, so a new reader can still say "B may also have run". A later
// "did not run" for B removes only `priorHolder`, never A's success.
//
// The scenario (real processes, one per turn; the K12-43 order worker and its seams):
//   1. A dies in its body after its effect (SIGKILL): its claims stand, its outcome is open.
//   2. B (same arguments as A) is asked naming A, approved, takes the claims over (K12-39) and holds in its body BEFORE its
//      effect.
//   3. holder `dead`:    B is SIGKILLed; then the operator answers A "it ran" (`declareInDoubtDone`): A's success lands over
//                        the dead B.
//      holder `unknown`: B is frozen in its body (SIGSTOP: alive, cut off from the store, cannot renew), the operator answers A
//                        "it ran"; then B is SIGKILLed.
//      In both, B's lease has run out on the store's clock before the answer: the store judges a side row's holder by its lease
//      (a holder killed seconds ago still reads live until the lease is out), so the test lets the store's clock pass it
//      (`ageSideRows`, as the store's own tests do) — what 30 s of silence is in production.
//   4. B is answered "did not run" (`declareInDoubtNotDone`), and its run is canceled.
//   5. E: the same business identity, another amount (70; A's and B's are 50). Approved at every question, up to 4 times.
// Records:
//   dup  the tool declares no identity (`noIdentity`); E has A's arguments (amount 50): the marker is the only witness.
//   xid  the tool declares `semanticIdentity`; E has another amount: only the id can stop it.
//   sem  no user (`anonymous`: no id at all), the semantic layer on; E has another amount: only the semantic record can.
// Policies: `suspend` / `suspend`+`confirm` / `block`+`confirm` for dup and xid (no semantic layer); `suspend` with the semantic
// layer for sem (an anonymous run has no caller to confirm). SQLite always, Postgres (GNL_PG_URL), MySQL (GNL_MYSQL_URL).
//
// Assertions, every cell: E never runs on its first turn; `block` alone refuses, and its refusal names A's completion; otherwise
// E's first question says the work COMPLETED (it may also say B may have run); E runs only on a question that said it
// completed; E runs at most once. Then the store: right after A's success the side record is A's success with `priorHolder`
// B (`A:done:-:B`); after B's "did not run" and cancel it is still A's success, `priorHolder` removed (`A:done:-:-`).
//
// Expected at 2306e022: every cell RED. xid: E runs with no question (`suspend`) or on a plain confirmation (the confirm
// policies); dup and sem: E is told "completed" (the K-1 replace kept A's success), red on the store (no `priorHolder`).
import { readFileSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect, afterAll } from 'vitest';
import { pendingWork, declareInDoubtDone, declareInDoubtNotDone, cancelPendingRun } from '../src/index.js';
import { runProcess } from './outcome-unknown/harness.js';
import { KINDS, skipKind, orderWorld, effectRuns, ranOf, qidOf, reasonOfR, briefR, runOrderCleanups, openQuestionOf, untilFileO, withOrderStorage, type OWorld, type ListedTwin } from './semantic-in-doubt/order-harness.js';

afterAll(runOrderCleanups, 120_000);
const WORKER = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'k12-success-beside-live-worker.ts');
const T = { timeout: 900_000 };
const THREAD = 'th-k1244';
const RESOURCE = 'u-k1244';
const MAX_APPROVALS = 4;
const E_AMOUNT = 70; // A's and B's are 50

type Rec = 'dup' | 'xid' | 'sem';
type Holder = 'dead' | 'unknown';
type Pol = 'suspend-nosem' | 'suspend-nosem+confirm' | 'block+confirm' | 'suspend-sem';
const ID_POLICIES: Pol[] = ['suspend-nosem', 'suspend-nosem+confirm', 'block+confirm'];
const optsOf = (r: Rec, p: Pol) => r === 'sem'
  ? { threadId: THREAD, resourceId: RESOURCE, channel: 'chat', ref: 'order 42', anonymous: true, confirm: false }
  : { threadId: THREAD, resourceId: RESOURCE, channel: 'chat', ref: 'order 42', ...(r === 'dup' ? { noIdentity: true } : {}), policy: p.startsWith('block') ? 'block' : 'suspend-nosem', confirm: p.endsWith('+confirm') };
const isBlock = (p: Pol) => p.startsWith('block');
const eAmountOf = (r: Rec) => (r === 'dup' ? 50 : E_AMOUNT);

let seq = 0;
function wturn(w: OWorld, o: Record<string, unknown>, timeoutMs = 120_000) {
  const result = join(w.dir, `k1244-${seq++}.json`);
  return runProcess(WORKER, { store: w.kind, db: w.db, effects: w.effectsFile, result, ...o }, result, timeoutMs);
}
const count = (w: OWorld, id: string) => effectRuns(w).filter((x) => x === id).length;
const runOfListed = (t: ListedTwin) => t.id.split('/')[0]!;
const show = (l?: ListedTwin[]) => (l ? `[${l.map((t) => `${t.id}:${t.state}`).join(' ')}]` : '(no list)');
const isRefusal = (r: any) => r?.result?.ok === false && /DuplicateSideEffect/.test(`${r.result.name} ${r.result.code} ${r.result.message}`);
const refusalText = (r: any) => `${r?.result?.message ?? ''} ${JSON.stringify(r?.result?.stepErrors ?? [])}`;
const COMPLETED = /completed|already succeeded/i;

const sideRecords = (w: OWorld, kind: 'dup' | 'xid' | 'sem', scopeKind: string, scopeId: string) =>
  withOrderStorage(w, async (s) => (await import('./store-side-rows.js')).sideRecordsOnStore(s.runs, kind, scopeKind, scopeId, 'pay'));
const rawMarkers = (w: OWorld) => sideRecords(w, 'dup', 'thread', THREAD);
const rawXids = (w: OWorld) => sideRecords(w, 'xid', 'subject', RESOURCE);
const rawSems = (w: OWorld) => sideRecords(w, 'sem', 'thread', THREAD);
async function side(w: OWorld): Promise<string> {
  const m = (await rawMarkers(w)).map(({ firstRunId, inFlight, released, completedBy }) => ({ firstRunId, inFlight, released, completedBy: completedBy?.runId }));
  const x = (await rawXids(w)).map((r) => ({ runId: r.first?.runId, inFlight: r.inFlight, released: r.released, completedBy: r.completedBy?.runId }));
  const s = (await rawSems(w)).map((r) => ({ firstRunId: r.firstRunId, provisional: r.provisional, completedBy: r.completedBy?.runId }));
  return `marker=${JSON.stringify(m)} xid=${JSON.stringify(x)} sem=${JSON.stringify(s)}`;
}

/** A, approved at every question, dead in its body after its effect. */
async function deadA(w: OWorld, r: Rec, p: Pol, trail: string[]): Promise<void> {
  const o = optsOf(r, p);
  const die = { body: 'die-after-effect' };
  let res: any = await wturn(w, { ...o, runId: 'A', ...(o.confirm ? { body: 'ok' } : die) });
  for (let i = 0; i < 4 && qidOf(res); i++) res = await wturn(w, { ...o, runId: 'A', ...die, start: false, approvals: { [qidOf(res)!]: true } });
  trail.push(`A died (body): ${res.signal}; ${await side(w)} effects=${effectRuns(w).join(',')}`);
  expect(res.signal, `setup: A died:\n${trail.join('\n')}\n${briefR(res)}`).toBe('SIGKILL');
  expect(count(w, 'A'), `setup: A's effect landed:\n${trail.join('\n')}`).toBe(1);
}

interface Held { done: Promise<any>; ready: string; release: () => void }
/** B (A's arguments) asked naming A, approved, holding in its body BEFORE its effect: it took the claims over (K12-39). */
async function bHoldingBeforeEffect(w: OWorld, r: Rec, p: Pol, trail: string[]): Promise<Held> {
  const res: any = await wturn(w, { ...optsOf(r, p), runId: 'B', body: 'ok' });
  const stored = await openQuestionOf(w, 'B');
  trail.push(`B asked ${qidOf(res) ?? '-'} list=${show(stored?.list)} "${reasonOfR(res).slice(0, 140)}" ${qidOf(res) ? '' : briefR(res)}`);
  expect(qidOf(res), `setup: B is asked:\n${trail.join('\n')}`).toBeTruthy();
  const ready = join(w.dir, `B-in-${seq++}`); const go = `${ready}-go`;
  const done = wturn(w, { ...optsOf(r, p), runId: 'B', body: 'hold-pre', holdReady: ready, holdRelease: go, start: false, approvals: { [qidOf(res)!]: true } }, 300_000);
  const entered = await Promise.race([untilFileO(ready, 60_000).then(() => true), done.then(() => false)]).catch(() => false);
  if (!entered) expect.fail(`setup: B's approval enters its body:\n${trail.join('\n')}\n${briefR(await done)}`);
  trail.push(`B in its body (before its effect); ${await side(w)} effects=${effectRuns(w).join(',')}`);
  expect((await rawMarkers(w)).map((x) => `${x.firstRunId}:${x.inFlight === true}`), `setup: B took the marker over (K12-39):\n${trail.join('\n')}`).toEqual(['B:true']);
  if (r === 'xid') expect((await rawXids(w)).map((x) => `${x.first?.runId}:${x.inFlight === true}`), `setup: B took the id over (K12-39):\n${trail.join('\n')}`).toEqual(['B:true']);
  if (r === 'sem') expect((await rawSems(w)).map((x) => `${x.firstRunId}:${x.provisional === true}`), `setup: B's provisional semantic record stands:\n${trail.join('\n')}`).toEqual(['B:true']);
  return { done, ready, release: () => writeFileSync(go, 'go') };
}

/** B's lease has run out on the store's clock (what 30 s of silence from a dead or cut-off holder is in production). */
async function lapseLeases(w: OWorld, trail: string[]): Promise<void> {
  const n = await withOrderStorage(w, async (s) => (await import('./store-side-rows.js')).lapseSideLeases(s.runs));
  trail.push(`the store's clock passes B's lease (${n} side row(s) aged); ${await side(w)}`);
}

/** The operator answers A "it ran" (the store judges the holder of the side rows by its lease). */
async function declareA(w: OWorld): Promise<boolean | 'not-listed'> {
  return withOrderStorage(w, async (s) => {
    const seen = await pendingWork(s.runs);
    const a = seen.inDoubt.find((c: any) => c.runId === 'A');
    if (!a) return 'not-listed';
    return declareInDoubtDone(s.runs, a, { by: 'operator' });
  });
}

/** B answered "did not run" (it died before its effect), then its run canceled: it will never run again. */
async function bDidNotRun(w: OWorld, trail: string[]): Promise<void> {
  const ans = await withOrderStorage(w, async (s) => {
    const seen = await pendingWork(s.runs);
    const b = seen.inDoubt.find((c: any) => c.runId === 'B');
    if (!b) return `not-listed (${JSON.stringify(seen.inDoubt.map((c: any) => c.runId))})`;
    return String(await declareInDoubtNotDone(s.runs, b, { by: 'operator' }));
  });
  trail.push(`B answered "did not run": ${ans}; ${await side(w)}`);
  expect(ans, `setup: B is listed and answered "did not run":\n${trail.join('\n')}`).toBe('true');
  await withOrderStorage(w, async (s) => cancelPendingRun(s.runs, { runId: 'B' }, 'did not run; not to be run again'));
  trail.push(`B's run canceled; ${await side(w)}`);
}

interface ETurn { ran: boolean; refused: boolean; refusal: string; qid?: string; reason: string; list?: ListedTwin[]; approvedOn?: string }
/** E: the same business identity (another amount, except for dup). Approved at every question, up to MAX_APPROVALS. */
async function eTurns(w: OWorld, r: Rec, p: Pol, trail: string[]): Promise<ETurn[]> {
  const turns: ETurn[] = [];
  const o = { ...optsOf(r, p), runId: 'E', body: 'ok', amount: eAmountOf(r) };
  let res: any = await wturn(w, o);
  let approvedOn: string | undefined;
  for (let i = 0; ; i++) {
    const stored = qidOf(res) ? await openQuestionOf(w, 'E') : undefined;
    const t: ETurn = { ran: ranOf(res) && count(w, 'E') > 0, refused: isRefusal(res), refusal: isRefusal(res) ? refusalText(res) : '', ...(qidOf(res) ? { qid: qidOf(res)! } : {}), reason: reasonOfR(res) || String(res?.result?.message ?? ''), ...(stored?.list ? { list: stored.list } : {}), ...(approvedOn !== undefined ? { approvedOn } : {}) };
    turns.push(t);
    trail.push(`E (amount ${eAmountOf(r)}) ${i === 0 ? 'first turn' : `approval ${i}`}: ran=${t.ran} refused=${t.refused} next=${t.qid ?? '-'} list=${show(t.list)} "${t.reason.slice(0, 300)}" ${t.qid || t.ran ? '' : briefR(res)} effects=${effectRuns(w).join(',')}`);
    if (!t.qid || count(w, 'E') > 0 || i >= MAX_APPROVALS) break;
    approvedOn = `${t.reason} ${show(t.list)}`;
    res = await wturn(w, { ...o, start: false, approvals: { [t.qid]: true } });
  }
  return turns;
}
const saysCompleted = (t: ETurn): boolean => COMPLETED.test(t.reason) || (t.list ?? []).some((x) => runOfListed(x) === 'A' && x.state === 'completed');

/** The side record of `r`, raw: `<who it names>:<in-flight|released|done>:<completedBy>:<priorHolder>`. */
async function recordNow(w: OWorld, r: Rec): Promise<string[]> {
  const tail = (x: any) => `${x.completedBy?.runId ?? '-'}:${x.priorHolder?.runId ?? '-'}`;
  if (r === 'dup') return (await rawMarkers(w)).map((x) => `${x.firstRunId}:${x.inFlight === true ? 'in-flight' : x.released === true ? 'released' : 'done'}:${tail(x)}`);
  if (r === 'xid') return (await rawXids(w)).map((x) => `${x.first?.runId}:${x.inFlight === true ? 'in-flight' : x.released === true ? 'released' : 'done'}:${tail(x)}`);
  return (await rawSems(w)).map((x) => `${x.firstRunId}:${x.provisional === true ? 'in-flight' : 'done'}:${tail(x)}`);
}

async function runCell(kind: string, w: OWorld, r: Rec, h: Holder, p: Pol): Promise<void> {
  const trail: string[] = [];
  await deadA(w, r, p, trail);
  const b = await bHoldingBeforeEffect(w, r, p, trail);
  let bAlive = true;
  const killB = async () => {
    process.kill(Number(readFileSync(b.ready, 'utf8')), 'SIGKILL'); bAlive = false;
    const rb: any = await b.done;
    trail.push(`B SIGKILLed before its effect (${rb.signal}); ${await side(w)} effects=${effectRuns(w).join(',')}`);
    expect(rb.signal, `setup: B died in its body:\n${trail.join('\n')}`).toBe('SIGKILL');
    expect(count(w, 'B'), `setup: B's effect never landed:\n${trail.join('\n')}`).toBe(0);
  };
  try {
    // dead:    B is killed, and its lease runs out on the store's clock.
    // unknown: B is frozen (SIGSTOP: alive for the system, cut off from the store: it cannot renew), its lease runs out, nobody
    //          can say whether it lives; B is killed after the answer.
    if (h === 'dead') await killB();
    else process.kill(Number(readFileSync(b.ready, 'utf8')), 'SIGSTOP');
    await lapseLeases(w, trail);
    const d = await declareA(w);
    trail.push(`A declared "it ran" (B ${h === 'dead' ? 'dead' : 'frozen, cut off from the store'}, its lease out): ${d}; ${await side(w)}`);
    expect(d, `setup: A is listed and declared "it ran":\n${trail.join('\n')}`).toBe(true);
    const after = await recordNow(w, r);
    if (h === 'unknown') await killB();
    await bDidNotRun(w, trail);
    const afterNotRun = await recordNow(w, r);
    const turns = await eTurns(w, r, p, trail);
    const log = trail.join('\n');
    console.log(`[${kind}] ${r} ${h} ${p}\n${log}`);
    expect(turns[0]!.ran, `K12-44: E (same identity${r === 'dup' ? '' : ', another amount'}) ran on its first turn over A's completed work, nobody asked:\n${log}`).toBe(false);
    if (turns[0]!.refused) {
      expect(isBlock(p), `only \`block\` refuses here:\n${log}`).toBe(true);
      expect(turns[0]!.refusal, `K12-44: \`block\`'s refusal names A's COMPLETION, not only "B may have run":\n${log}`).toMatch(COMPLETED);
    } else {
      expect(turns[0]!.qid, `E is asked (or refused under \`block\`):\n${log}`).toBeTruthy();
      expect(saysCompleted(turns[0]!), `K12-44: E's first question does not say A COMPLETED:\n${log}`).toBe(true);
    }
    for (const t of turns) if (t.ran) expect(COMPLETED.test(t.approvedOn ?? ''), `K12-44: E ran on a question that never said the work COMPLETED:\n${log}`).toBe(true);
    expect(count(w, 'E'), `E's effect count:\n${log}`).toBeLessThanOrEqual(1);
    // The store: A's success is primary over the dead/unknown B, B kept as `priorHolder` until B is answered "did not run".
    expect(after, `K12-44 (amended): right after A's success the ${r} record is A's success with \`priorHolder\` B:\n${log}`)
      .toEqual(['A:done:-:B']);
    expect(afterNotRun, `K12-44 (amended): after B's "did not run" (and cancel) the ${r} record is still A's success, \`priorHolder\` removed:\n${log}`)
      .toEqual(['A:done:-:-']);
  } finally { if (bAlive) { b.release(); await b.done; } }
}

const titleOf = (r: Rec, h: Holder) => `${r}: B (${h}) holds the ${r === 'dup' ? 'marker' : r === 'xid' ? 'id' : 'semantic record'}; A's success lands; B answered "did not run" and canceled`;

for (const kind of KINDS) {
  describe.skipIf(skipKind(kind))(`K12-44: a success over a dead or unknown holder is never lost when the holder did not run (${kind})`, () => {
    for (const r of ['dup', 'xid'] as const) {
      for (const h of ['dead', 'unknown'] as const) {
        for (const p of ID_POLICIES) {
          it(`${titleOf(r, h)}, ${p} — E is told A completed`, T, async () => {
            await runCell(kind, await orderWorld(kind), r, h, p);
          });
        }
      }
    }
    for (const h of ['dead', 'unknown'] as const) {
      it(`${titleOf('sem', h)}, suspend-sem — E is told A completed`, T, async () => {
        await runCell(kind, await orderWorld(kind), 'sem', h, 'suspend-sem');
      });
    }
  });
}
