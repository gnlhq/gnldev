// MOVED (S2.2): a call-mode call's success is ONE store operation (toolCalls.endCall with a `succeeded` ending) that
// lands the side rows it claimed in flight before its body in the same transaction, so the torn "side records done,
// success missing" state no longer exists. The torn world dies at the nearest real moment — after the body returned,
// its side rows in flight, right before that endCall — and every row is read from the store (call-record-truth harness).
//
// AD2 (K-1 round 8, added to AC10; AA1/AD1): the two call sites of `sideRecordsOfACallThatDidNotRun` (durable-tool.ts)
// that had no test of their own — `recoverInDoubt` when recover() answers "not done", and the engine's own ladder when
// recover() says "not done" on a continuation — each set the side records of a torn "it ran" to the CONTROL's form.
//
// The torn "it ran": the engine's success path is SIGKILLed after its side records (completed, naming the call) and
// before its success write (Y10/AA2) — and the effect did NOT land (the body returned without it), so an honest
// recover() says "not done". The control: the same call dies inside its body (no side record completed, the in-flight
// form its attempt left), then the same "not done". Its run is open and will attempt the call again (Y1, first case),
// so the control's form is the in-flight form of the dead attempt (AA1).
//
//   recoverInDoubt   the `gnl pending` path: pendingWork lists the call; recoverInDoubt(journal, call, { recover })
//                    with the honest recover() returns 'not-happened'; then the side records are read.
//   engine ladder    A's continuation asks recover() (honest: "not done"); the process is SIGKILLed right before the
//                    next attempt's claim (its first write to the call record after recover() was asked), so what the
//                    ladder wrote is what stands; then the side records are read.
//
// Rows are compared with the per-process values masked (`proc`, `hold`), `callKey` ignored (AB2), the run ids, call
// ids and times normalised; everything else must equal the control's. Each cell must go red when its call site is
// removed (shown by a temporary mutation; see k1-testler.md "8. tur").
// Real Postgres, real processes, exact-pid SIGKILL. PROPOSED SURFACE: none.
import { describe, it, expect, afterAll } from 'vitest';
import {
  PG, freshDb, cleanupAll, turn, effects, sideRecords, listing, inDoubtOf, withStorage, normalise, textOf, sql, EFFECTS,
  type Db,
} from './call-record-truth/harness.js';
import { pendingWork, recoverInDoubt } from '../src/index.js';
import { callIdsOnStore, nameCallIds } from './store-side-rows.js';

afterAll(cleanupAll);
const T = { timeout: 300_000 };

const mask = (v: any): any => {
  if (v === null || typeof v !== 'object') return v;
  if (Array.isArray(v)) return v.map(mask);
  const out: any = {};
  for (const [k, x] of Object.entries(v)) {
    if (k === 'callKey') continue;
    out[k] = k === 'proc' || k === 'hold' ? '<per-process>' : mask(x);
  }
  return out;
};
/** A store call id a row carries is named by its run (`<call of <run0>>`): the id hashes the world's own run (WHOSE call it is is compared). */
async function rows(db: Db, A: string): Promise<Record<string, unknown>> {
  const ids = [await withStorage(db, (st) => callIdsOnStore(st.runs, A))];
  const out: Record<string, unknown> = {};
  for (const s of await sideRecords(db)) out[s.key] = normalise(mask(JSON.parse(nameCallIds(JSON.stringify(s.value), ids, () => '<run0>'))), [A]);
  return out;
}

type Site = 'recoverInDoubt' | 'engine-ladder';
interface Seen { setup: string[]; rows: Record<string, unknown>; said?: string }
async function world(site: Site, torn: boolean): Promise<Seen> {
  const tag = `ad2-${site === 'recoverInDoubt' ? 'rid' : 'eng'}-${torn ? 'torn' : 'ctl'}`;
  const db = freshDb(tag); const A = `${tag}-a`; const setup: string[] = [];
  const died = await turn(db, torn
    ? { runId: A, action: 'suspend', start: true, body: 'ok-no-effect', killAtSuccess: true }
    : { runId: A, action: 'suspend', start: true, body: 'crash-no-effect' });
  if (died.signal !== 'SIGKILL') setup.push(`A did not die: ${died.stderr.slice(-300)}`);
  // The trace holds the write the kill stopped (logged before it reached the store): the success, carrying the side rows.
  if (torn && !(died.writes.at(-1)?.success && died.writes.at(-1)?.side)) setup.push(`not the moment before the success: ${textOf(died.writes)}`);
  if (await effects(db) !== 0) setup.push('an effect landed');
  const before = await sideRecords(db);
  // Both worlds: the dead attempt's side rows, in flight, none completed (the success that would complete them never landed).
  const inFlight = before.filter((s) => s.value?.inFlight === true).length;
  const completed = before.filter((s) => s.value && s.value.inFlight !== true && s.value.released !== true).length;
  if (inFlight < 2 || completed !== 0) setup.push(`side records before the answer (in flight: ${inFlight}, completed: ${completed}): ${textOf(before)}`);
  let said: string | undefined;
  if (site === 'recoverInDoubt') {
    if (!inDoubtOf(await listing(db), A)) setup.push('A is not listed');
    said = await withStorage(db, async (st) => {
      const call = (await pendingWork(st.runs as any)).inDoubt.find((c: any) => c.runId === A);
      if (!call) return 'not listed';
      const recover = async () => {
        const n = Number((await sql(db, `SELECT count(*)::int AS n FROM ${EFFECTS} WHERE run_id = $1`, [A]))[0].n);
        return n > 0 ? { done: true, output: { paid: true } } : { done: false };
      };
      return String(await recoverInDoubt(st.runs as any, call, { recover } as any));
    });
    if (said !== 'not-happened') setup.push(`recoverInDoubt: ${said}`);
  } else {
    const c = await turn(db, { runId: A, action: 'suspend', start: false, body: 'ok', recover: 'honest', killAtClaimAfterRecover: true });
    said = c.signal === 'SIGKILL' ? 'killed before the next claim' : textOf(c.result);
    if (c.signal !== 'SIGKILL') setup.push(`the continuation was meant to die before its next claim: ${said} ${c.stderr.slice(-300)}`);
    if (await effects(db) !== 0) setup.push('the continuation ran the body');
  }
  return { setup, rows: await rows(db, A), said };
}

describe.skipIf(!PG)('AD2 · recover() "not done" over a torn "it ran" leaves the side records in the control\'s form', () => {
  for (const site of ['recoverInDoubt', 'engine-ladder'] as const) {
    it(`${site}: the side records end exactly as in the control (A died inside its body, the same "not done")`, T, async () => {
      const [ctl, torn] = await Promise.all([world(site, false), world(site, true)]);
      console.log(`[t8-ad2] ${site} CONTROL setup=${textOf(ctl.setup)} said=${ctl.said} rows=${textOf(ctl.rows)}`);
      console.log(`[t8-ad2] ${site} TORN    setup=${textOf(torn.setup)} said=${torn.said} rows=${textOf(torn.rows)}`);
      expect(ctl.setup, 'control setup').toEqual([]);
      expect(torn.setup, 'torn setup').toEqual([]);
      const diff = Object.keys({ ...ctl.rows, ...torn.rows }).filter((k) => textOf(ctl.rows[k]) !== textOf(torn.rows[k]))
        .map((k) => `${k}\n    control: ${textOf(ctl.rows[k])}\n    torn:    ${textOf(torn.rows[k])}`);
      expect(diff, `AD2/AA1: after recover() said "not done" (${site}), a side record differs from the control's form:\n  ${diff.join('\n  ')}`).toEqual([]);
    });
  }
});
