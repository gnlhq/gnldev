// AI4 (K-1 round 11; Q2, AG1): where the store knows the holder's process is alive, NO answer is taken — a person's
// "it ran" (`declareInDoubtDone`) is refused (`false`) like "it did not run": the outcome is not unknown while the body
// is running. Once the holder is dead, the answer is accepted.
//
// The world (real processes, real Postgres): P1 runs A with the store's process liveness; the body of `pay` runs 24 s
// and writes its effect at the end; claim TTL 3 s. As the body starts P1 is cut off from its journal (every journal call
// throws) but keeps its liveness session — its claim is not renewed, so a reader WITHOUT liveness lists the call by its
// TTL, and the person holds that item. The answer is given through a store that knows process liveness:
//   alive-ran      "it ran" while P1 lives                → false (refused);
//   alive-not-run  "it did not run" while P1 lives        → false (AG1, green on 4996b7ef: the control);
//   dead-ran       P1 is SIGKILLed (exact pid, its own `dieFile`), then "it ran" → true, and the record is succeeded.
// Setup in each: a reader WITH the store's liveness sees the call running while P1 lives (the holder is known alive)
// and lists it in doubt once P1 is dead.
// AI6 (the architect's answer): `recoverInDoubt` — the tool's own recover() asked from gnl pending — is refused the same
// way (`false`) while the holder's process is known alive, and recover() is NOT called; once the holder is dead it is
// asked as today. The cells count recover() calls (an honest recover(): the effect has not landed, so "not done"):
//   alive-recover  recoverInDoubt while P1 lives          → false, recover() called 0 times;
//   dead-recover   P1 SIGKILLed, then recoverInDoubt      → asked (1 call), 'not-happened'.
// Tools: `sideEffect: true` and one declaring nothing. PROPOSED SURFACE: none.
import { describe, it, expect, afterAll } from 'vitest';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeFileSync, rmSync, existsSync } from 'node:fs';
import { PG, freshDb, cleanupAll, runProcess, withStorage, listing, textOf, pool, callRecordOf, sql, type Db, type Exit, untilFileOrExit } from './call-record-truth/harness.js';
import { PostgresStorage } from '../src/postgres-storage.js';
import { pendingWork, declareInDoubtDone, declareInDoubtNotDone, recoverInDoubt } from '../src/index.js';

afterAll(cleanupAll);
const here = dirname(fileURLToPath(import.meta.url));
const WORKER = join(here, 'fixtures', 'a-holder-cut-off-from-the-store-worker.ts');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const TTL = 3000, BODY = 24000, LOOK_AT = 6500;
type Decl = 'side' | 'none';
type World = 'alive-ran' | 'alive-not-run' | 'dead-ran' | 'alive-recover' | 'dead-recover';

let n = 0;
function proc(db: Db, o: Record<string, unknown>): Promise<Exit> {
  const result = join(db.dir, `p-${n++}.json`);
  return runProcess(WORKER, { db: db.url, threadId: 'th-t11', resourceId: 'u-t11', ref: 'F-9', layer: 'none', ...o, result }, result, 80_000);
}
async function bare(db: Db): Promise<any> {
  const storage = new PostgresStorage({ connectionString: db.url });
  (storage as any).pool?.on?.('error', () => {});
  try { return await pendingWork(storage.runs as any); } finally { await storage.close?.().catch(() => {}); }
}
const itemOf = (pw: any) => pw.inDoubt.find((c: any) => c.runId === 'A');

interface Seen { recoverCalls?: number; setup: string[]; answer?: string; recAfter?: any; liveBefore?: string; liveAfterDeath?: string }
async function world(decl: Decl, w: World): Promise<Seen> {
  const db = freshDb(`t11-ans-${decl}-${w}`);
  const setup: string[] = [];
  const partition = join(db.dir, 'partition'), started = join(db.dir, 'started'), die = join(db.dir, 'die');
  const p1 = proc(db, { runId: 'A', decl, claimTtlMs: TTL, start: true, body: 'ok', bodyMs: BODY, partition, started, dieFile: die });
  // Wait for the body to start, however long the process takes to come up under load (bounded by its own watchdog).
  await untilFileOrExit(started, p1);
  if (!existsSync(started)) setup.push('P1 never started its body');
  const tStart = Date.now();
  writeFileSync(partition, 'x');
  await sleep(LOOK_AT);
  const out: Seen = { setup };
  const live = await listing(db);
  out.liveBefore = `inDoubt=${live.inDoubt.filter((c: any) => c.runId === 'A').length} running=${live.running.filter((r: any) => r.runId === 'A').length}`;
  if (live.inDoubt.some((c: any) => c.runId === 'A')) setup.push(`a reader with the store's liveness lists the call in doubt while P1 lives: ${out.liveBefore}`);
  let item = itemOf(await bare(db));
  if (!item) setup.push('a reader without liveness did not list the unrenewed claim');
  const dies = w === 'dead-ran' || w === 'dead-recover';
  if (dies) {
    writeFileSync(die, 'x');
    const r1 = await p1;
    if (r1.signal !== 'SIGKILL') setup.push(`P1 was meant to die: ${r1.signal}`);
    await sleep(1500);
    const l2 = await listing(db);
    out.liveAfterDeath = `inDoubt=${l2.inDoubt.filter((c: any) => c.runId === 'A').length}`;
    if (!l2.inDoubt.some((c: any) => c.runId === 'A')) setup.push(`after P1's death a reader with liveness does not list the call: ${textOf(l2).slice(0, 200)}`);
    item = itemOf(await bare(db)) ?? item;
  }
  if (item) {
    out.answer = await withStorage(db, async (st) => {
      try {
        if (w === 'alive-recover' || w === 'dead-recover') {
          out.recoverCalls = 0;
          const recover = async () => {
            out.recoverCalls!++;
            const done = Number((await sql(db, 'SELECT count(*)::int AS n FROM k1_t10_effects').catch(() => [{ n: 0 }]))[0].n) > 0;
            return done ? { done: true, output: { paid: true } } : { done: false };
          };
          return String(await recoverInDoubt(st.runs as any, item, { recover } as any));
        }
        return String(w === 'alive-not-run' ? await declareInDoubtNotDone(st.runs as any, item, { by: 'operator' }) : await declareInDoubtDone(st.runs as any, item, { by: 'operator' }));
      } catch (e: any) { return `threw ${e?.name}: ${String(e?.message).slice(0, 160)}`; }
    });
  }
  out.recAfter = (await callRecordOf(db, 'A'))?.rec;
  if (Date.now() - tStart > BODY - 2000 && !dies) setup.push('too slow: the answer came near the end of the body');
  rmSync(partition, { force: true });
  if (!dies) { writeFileSync(die, 'x'); await p1; }
  return out;
}

describe.skipIf(!PG)('AI4 · no answer is taken while the holder\'s process is known alive', () => {
  for (const decl of ['side', 'none'] as const) {
    describe(`a tool declaring ${decl === 'side' ? 'sideEffect: true' : 'nothing'}`, () => {
      const seen = new Map<World, Seen>();
      it('setup: five worlds (each ~10–30 s)', { timeout: 300_000 }, async () => {
        const ws: World[] = ['alive-ran', 'alive-not-run', 'dead-ran', 'alive-recover', 'dead-recover'];
        const res = await pool(ws, 3, (w) => world(decl, w));
        ws.forEach((w, i) => seen.set(w, res[i]!));
        for (const [w, s] of seen) console.log(`[t11-ans] ${decl}/${w} setup=${textOf(s.setup)} liveBefore=${s.liveBefore} liveAfterDeath=${s.liveAfterDeath} answer=${s.answer} recoverCalls=${s.recoverCalls} rec=${textOf({ status: s.recAfter?.status, declaredBy: s.recAfter?.declaredBy !== undefined, declaredNotDone: s.recAfter?.declaredNotDone !== undefined })}`);
      });
      it('"it ran" while the holder\'s process is known alive is refused (false), and the record stays the holder\'s claim', () => {
        const s = seen.get('alive-ran')!;
        expect(s.setup, 'setup').toEqual([]);
        expect(s.answer, `AI4: the body is running, its outcome is not unknown — no answer is taken (record after: ${textOf(s.recAfter).slice(0, 300)})`).toBe('false');
        expect(s.recAfter?.status, 'the record is still the running claim').toBe('running');
      });
      it('control: "it did not run" while the holder lives is refused (false) (AG1)', () => {
        const s = seen.get('alive-not-run')!;
        expect(s.setup, 'setup').toEqual([]);
        expect(s.answer, 'AG1: refused while the holder lives').toBe('false');
      });
      it('"it ran" once the holder is dead is accepted (true), and the call is settled as succeeded', () => {
        const s = seen.get('dead-ran')!;
        expect(s.setup, 'setup').toEqual([]);
        expect(s.answer, 'AI4: the holder is dead, the answer is taken').toBe('true');
        expect(s.recAfter?.status, `the call is settled: ${textOf(s.recAfter).slice(0, 300)}`).toBe('succeeded');
      });
      it('AI6: recoverInDoubt while the holder\'s process is known alive is refused (false), and recover() is not called', () => {
        const s = seen.get('alive-recover')!;
        expect(s.setup, 'setup').toEqual([]);
        expect({ answer: s.answer, recoverCalls: s.recoverCalls }, `AI6: no answer is taken while the body runs, the tool is not asked (record after: ${textOf(s.recAfter).slice(0, 200)})`).toEqual({ answer: 'false', recoverCalls: 0 });
      });
      it('AI6: recoverInDoubt once the holder is dead asks recover() as today (once; honest "not done")', () => {
        const s = seen.get('dead-recover')!;
        expect(s.setup, 'setup').toEqual([]);
        expect({ answer: s.answer, recoverCalls: s.recoverCalls }, 'asked as today').toEqual({ answer: 'not-happened', recoverCalls: 1 });
      });
    });
  }
});
