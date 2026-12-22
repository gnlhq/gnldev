// AG1, AG2 (K-1 round 10; verifier finding G1; Q2 restored, AF1 withdrawn): the engine's "concluded dead" mark
// (`concludedDead`, AC7) is evidence only until the holder proves it is alive.
//
// The partition scenario (real processes, real Postgres; the verifier's partition.ts, in this repo's conventions):
//   P1 starts run A; the body of `pay` runs 16 s and writes its effect at the END; claim TTL 3 s.
//   As the body starts, P1 is cut off from the store (every journal call of P1 throws; the effects table — the
//   provider — stays reachable). At ~5 s a second process P2 continues A: the claim is stale by its TTL, the engine
//   refuses with the outcome-unknown error (AC7: from that moment the call is listed and answerable).
//   World 'renews':   the store comes back at ~6 s; P1 renews its claim. At ~9.5 s the operator looks at pendingWork.
//     AG1: after the holder's renewal the call is NOT listed in doubt (it is live again, no question while its body
//     runs), and at the end effects = 1. If it IS listed, the operator answers "it did not run" and a third process
//     continues A (what an operator does with a listed call) — measured on ef51eb10 by the verifier: effects = 2.
//   World 'cut off':  the store does not come back before the look. AC7 stays: the call is listed in doubt (no
//     renewal arrived). Then the store comes back and P1 finishes; nobody answers.
//   World 'liveness': P1 runs WITH the store's process liveness (its session stays up while its journal calls fail).
//     A reader with no liveness lists the call by its TTL; the person answers "it did not run" through a store that
//     knows process liveness. AG1: the answer is refused while the holder's process is known alive (Q2 enforced at
//     the answer). P1 finishes; effects = 1.
//   In the first two worlds the store has no process liveness (claims judged by their TTL alone): `noLiveness`.
// AG2 (wording, from the 'renews' world): P2's refusal does not say "its process died" (the engine only knows the
// claim was not renewed); P1 is not told its claim was "taken over" (nobody took it over). Matched loosely, on what
// must NOT be said.
// Tools: one declaring `sideEffect: true`, one declaring nothing. PROPOSED SURFACE: none (the refused answer's form —
// false or a throw — is not ruled; either counts as refused, and the record must keep no "did not run").
// Known limit (AG1, unchanged from main, not a cell): a holder cut off longer than its TTL with no liveness is listed,
// and a wrong "it did not run" in that window runs the work twice.
import { describe, it, expect, afterAll } from 'vitest';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeFileSync, rmSync, existsSync, readFileSync } from 'node:fs';
import { PG, freshDb, cleanupAll, runProcess, withStorage, sql, textOf, pool, callRecordOf, listing, type Db, type Exit, untilFileOrExit } from './call-record-truth/harness.js';
import { PostgresStorage } from '../src/postgres-storage.js';
import { pendingWork, declareInDoubtNotDone } from '../src/index.js';

afterAll(cleanupAll);
const here = dirname(fileURLToPath(import.meta.url));
const WORKER = join(here, 'fixtures', 'a-holder-cut-off-from-the-store-worker.ts');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
// Times are relative to the body's start (P1), and to P2's refusal: a process start takes seconds under load.
const TTL = 3000, BODY = 24000, RESUME_AT = 5000, HEAL_AFTER_REFUSAL = 1000, LOOK_AFTER_HEAL = 3500, LIVENESS_LOOK_AT = 9500;
type Decl = 'side' | 'none';
type World = 'renews' | 'cut-off' | 'liveness';

let n = 0;
function proc(db: Db, o: Record<string, unknown>): Promise<Exit> {
  const result = join(db.dir, `p-${n++}.json`);
  return runProcess(WORKER, { db: db.url, threadId: 'th-t10', resourceId: 'u-t10', ref: 'F-9', layer: 'none', events: join(db.dir, 'events'), ...o, result }, result, 80_000);
}
/** pendingWork as a reader with NO process liveness registered (the store has none in this scenario). */
async function bare(db: Db): Promise<any> {
  const storage = new PostgresStorage({ connectionString: db.url });
  (storage as any).pool?.on?.('error', () => {});
  try { return await pendingWork(storage.runs as any); } finally { await storage.close?.().catch(() => {}); }
}
const listedA = (pw: any) => pw.inDoubt.filter((c: any) => c.runId === 'A');
async function effectsOf(db: Db): Promise<number> {
  return Number((await sql(db, 'SELECT count(*)::int AS n FROM k1_t10_effects').catch(() => [{ n: 0 }]))[0].n);
}

interface Seen { liveReader?: string; setup: string[]; afterRefusal?: number; atLook?: number; answered?: string; effects: number; rec?: any; p2?: any; p1Warns: string[]; events: string }
async function world(decl: Decl, w: World): Promise<Seen> {
  const db = freshDb(`t10-part-${decl}-${w}`);
  const setup: string[] = [];
  const partition = join(db.dir, 'partition'), started = join(db.dir, 'started');
  const t0 = Date.now();
  const base = { runId: 'A', decl, claimTtlMs: TTL, t0, noLiveness: w !== 'liveness' };
  const p1 = proc(db, { ...base, tag: 'P1', start: true, body: 'ok', bodyMs: BODY, partition, started });
  // Wait for the body to start, however long the process takes to come up under load (bounded by its own watchdog).
  await untilFileOrExit(started, p1);
  if (!existsSync(started)) setup.push('P1 never started its body');
  const tStart = Date.now();
  writeFileSync(partition, 'x');
  await sleep(RESUME_AT - (Date.now() - tStart));
  const out: Seen = { setup, effects: 0, p1Warns: [], events: '' };
  if (w !== 'liveness') {
    const p2 = await proc(db, { ...base, tag: 'P2', start: false, body: 'ok', bodyMs: 0 });
    out.p2 = p2.result;
    if (p2.result?.ok !== false || !/OutcomeUnknown/.test(String(p2.result?.name))) setup.push(`P2 was meant to be refused with the outcome-unknown error: ${textOf(p2.result)}`);
    out.afterRefusal = listedA(await bare(db)).length;
    if (w === 'renews') { await sleep(HEAL_AFTER_REFUSAL); rmSync(partition, { force: true }); await sleep(LOOK_AFTER_HEAL); }
    else await sleep(HEAL_AFTER_REFUSAL + LOOK_AFTER_HEAL);
    if (Date.now() - tStart > BODY - 2000) setup.push(`too slow: the look came ${Date.now() - tStart} ms after the body started (the body runs ${BODY} ms)`);
    const look = await bare(db);
    out.atLook = listedA(look).length;
    if (w === 'renews' && out.atLook > 0) {
      // What an operator does with a listed call: answer it, and the run continues.
      out.answered = await withStorage(db, async (st) => String(await declareInDoubtNotDone(st.runs as any, listedA(look)[0], { by: 'operator' })));
      await proc(db, { ...base, tag: 'P3', start: false, body: 'ok', bodyMs: 0 });
    }
    rmSync(partition, { force: true });
  } else {
    // P1 holds its process liveness session; its journal calls fail, so its claim is not renewed.
    await sleep(Math.max(0, LIVENESS_LOOK_AT - (Date.now() - tStart)));
    const look = await bare(db);
    out.atLook = listedA(look).length;
    if (out.atLook === 0) setup.push(`a reader without liveness did not list the unrenewed claim (nothing to answer): ${textOf(look).slice(0, 300)}`);
    // Setup: the store's process liveness knows the holder is alive (a reader that registers it sees the call running).
    const live = await listing(db);
    out.liveReader = `inDoubt=${listedA({ inDoubt: live.inDoubt }).length} running=${live.running.filter((r: any) => r.runId === 'A').length}`;
    if (listedA({ inDoubt: live.inDoubt }).length !== 0) setup.push(`a reader with the store's liveness also lists the call in doubt (the holder is not known alive): ${out.liveReader}`);
    else {
      out.answered = await withStorage(db, async (st) => {
        try { return String(await declareInDoubtNotDone(st.runs as any, listedA(look)[0], { by: 'operator' })); } catch (e: any) { return `threw ${e?.name}: ${String(e?.message).slice(0, 160)}`; }
      });
    }
    rmSync(partition, { force: true });
  }
  const r1 = await p1;
  if (r1.signal) setup.push(`P1 died: ${r1.signal} ${r1.stderr.slice(-200)}`);
  out.effects = await effectsOf(db);
  out.rec = (await callRecordOf(db, 'A'))?.rec;
  out.events = existsSync(join(db.dir, 'events')) ? readFileSync(join(db.dir, 'events'), 'utf8') : '';
  out.p1Warns = out.events.split('\n').filter((l) => / P1 WARN /.test(l));
  return out;
}

describe.skipIf(!PG)('AG1/AG2 · a holder cut off from the store keeps its call when it renews', () => {
  for (const decl of ['side', 'none'] as const) {
    describe(`a tool declaring ${decl === 'side' ? 'sideEffect: true' : 'nothing'}`, () => {
      const seen = new Map<World, Seen>();
      it('setup: the three worlds (each ~25 s)', { timeout: 300_000 }, async () => {
        const ws: World[] = ['renews', 'cut-off', 'liveness'];
        const res = await pool(ws, 3, (w) => world(decl, w));
        ws.forEach((w, i) => seen.set(w, res[i]!));
        for (const [w, s] of seen) console.log(`[t10-part] ${decl}/${w} setup=${textOf(s.setup)} listedAfterRefusal=${s.afterRefusal} listedAtLook=${s.atLook} liveReader=${s.liveReader} answered=${s.answered} effects=${s.effects} rec=${textOf({ status: s.rec?.status, concludedDead: s.rec?.concludedDead !== undefined, attempts: s.rec?.attempts })}\n  P2=${String(textOf(s.p2)).slice(0, 300)}\n${s.events.split('\n').filter((l) => /WARN|body-|end /.test(l)).map((l) => `  ${l.slice(0, 260)}`).join('\n')}`);
      });
      it('renews: listed at the refusal (AC7); after the holder renewed, NOT listed in doubt; effects = 1', () => {
        const s = seen.get('renews')!;
        expect(s.setup, 'setup').toEqual([]);
        expect(s.afterRefusal, 'AC7: at the moment of the refusal the call is listed').toBe(1);
        expect(s.atLook, `AG1: the holder renewed its claim, so the call is live again and not listed in doubt (record: ${textOf(s.rec)})`).toBe(0);
        expect(s.effects, `AG1: one effect (answered: ${s.answered})`).toBe(1);
      });
      it('cut off: no renewal arrives, the call stays listed (AC7)', () => {
        const s = seen.get('cut-off')!;
        expect(s.setup, 'setup').toEqual([]);
        expect(s.afterRefusal, 'AC7: listed at the refusal').toBe(1);
        expect(s.atLook, 'AC7: no renewal arrived, the call stays listed and answerable').toBe(1);
        expect(s.effects, 'nobody answered: the holder\'s body lands once').toBe(1);
      });
      it('liveness: "it did not run" is refused while the holder\'s process is known alive; effects = 1', () => {
        const s = seen.get('liveness')!;
        expect(s.setup, 'setup').toEqual([]);
        expect(s.answered, `AG1/Q2: a store that knows process liveness refuses "it did not run" while the holder lives (got: ${s.answered})`).toMatch(/^false$|^threw /);
        expect(s.effects, 'one effect').toBe(1);
        expect(s.rec?.status, `the holder's own success stands: ${textOf(s.rec)}`).toBe('succeeded');
      });
      it('AG2 wording: the refusal does not say the process died; the holder is not told it was taken over', () => {
        const s = seen.get('renews')!;
        expect(s.setup, 'setup').toEqual([]);
        expect(String(s.p2?.message ?? ''), 'AG2: the engine only knows the claim was not renewed').not.toMatch(/process died|its process (?:is )?dead/i);
        expect(s.p1Warns.join('\n'), 'AG2: nobody took the holder\'s claim over').not.toMatch(/taken over/i);
      });
    });
  }
});
