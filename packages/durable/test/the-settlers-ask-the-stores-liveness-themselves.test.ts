// AJ1 (K-1 round 12; verifier finding H2; AI4, AI6): the rule does not depend on the caller. `declareInDoubtDone`,
// `declareInDoubtNotDone` and `recoverInDoubt` ask the store's process liveness THEMSELVES, whoever calls them and
// however the store was opened. A store that has no process liveness at all is the documented limit; a store that HAS
// it is always asked.
//
// The verifier's H2 setup, in this repo's conventions (real processes, real Postgres): P1 runs A with the store's
// process liveness (Postgres has it); the body of `pay` runs 24 s, claim TTL 3 s. As the body starts P1 is cut off from
// its journal but keeps its liveness session, so its claim is not renewed and a reader without liveness lists the call
// by its TTL. The answer is then given through a FRESHLY OPENED `PostgresStorage` whose liveness the caller never bound
// (no `storeLiveness`) — what every tool other than `gnl pending` does:
//   alive-not-run  declareInDoubtNotDone → false;
//   alive-ran      declareInDoubtDone    → false;
//   alive-recover  recoverInDoubt        → false, the tool's recover() not called.
//   dead-ran       P1 SIGKILLed first (its `dieFile`), then declareInDoubtDone through the same kind of store → true.
// Setup in each: a reader that binds the store's liveness sees the call running while P1 lives.
// Measured on 4375e0a3 by the verifier (H2) for "it did not run": accepted (true), the live holder lost its claim.
// Tools: `sideEffect: true` and one declaring nothing. PROPOSED SURFACE: none.
import { describe, it, expect, afterAll } from 'vitest';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeFileSync, rmSync } from 'node:fs';
import { PG, freshDb, cleanupAll, runProcess, listing, textOf, pool, callRecordOf, untilFileOrExit, type Db, type Exit } from './call-record-truth/harness.js';
import { PostgresStorage } from '../src/postgres-storage.js';
import { pendingWork, declareInDoubtDone, declareInDoubtNotDone, recoverInDoubt } from '../src/index.js';

afterAll(cleanupAll);
const here = dirname(fileURLToPath(import.meta.url));
const WORKER = join(here, 'fixtures', 'a-holder-cut-off-from-the-store-worker.ts');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const TTL = 3000, BODY = 24000, LOOK_AT = 6500;
type Decl = 'side' | 'none';
type World = 'alive-not-run' | 'alive-ran' | 'alive-recover' | 'dead-ran';

let n = 0;
function proc(db: Db, o: Record<string, unknown>): Promise<Exit> {
  const result = join(db.dir, `p-${n++}.json`);
  return runProcess(WORKER, { db: db.url, threadId: 'th-t12', resourceId: 'u-t12', ref: 'F-9', layer: 'none', ...o, result }, result, 80_000);
}
/** A freshly opened store; nobody binds its liveness (as a script, a REST door or a test calls the settlers). */
async function unbound<T>(db: Db, f: (runs: any) => Promise<T>): Promise<T> {
  const storage = new PostgresStorage({ connectionString: db.url });
  (storage as any).pool?.on?.('error', () => {});
  try { return await f(storage.runs as any); } finally { await storage.close?.().catch(() => {}); }
}

interface Seen { setup: string[]; answer?: string; recoverCalls?: number; rec?: any; liveBefore?: string }
async function world(decl: Decl, w: World): Promise<Seen> {
  const db = freshDb(`t12-aj1-${decl}-${w}`);
  const setup: string[] = [];
  const partition = join(db.dir, 'partition'), started = join(db.dir, 'started'), die = join(db.dir, 'die');
  const p1 = proc(db, { runId: 'A', decl, claimTtlMs: TTL, start: true, body: 'ok', bodyMs: BODY, partition, started, dieFile: die });
  if (!(await untilFileOrExit(started, p1))) setup.push('P1 never started its body');
  writeFileSync(partition, 'x');
  await sleep(LOOK_AT);
  const out: Seen = { setup };
  const live = await listing(db);
  out.liveBefore = `inDoubt=${live.inDoubt.filter((c: any) => c.runId === 'A').length} running=${live.running.filter((r: any) => r.runId === 'A').length}`;
  if (live.inDoubt.some((c: any) => c.runId === 'A')) setup.push(`a reader with the store's liveness lists the call in doubt while P1 lives: ${out.liveBefore}`);
  let item = (await unbound(db, (runs) => pendingWork(runs))).inDoubt.find((c: any) => c.runId === 'A');
  if (!item) setup.push('a reader without liveness did not list the unrenewed claim');
  if (w === 'dead-ran') {
    writeFileSync(die, 'x');
    await p1;
    await sleep(1500);
    item = (await unbound(db, (runs) => pendingWork(runs))).inDoubt.find((c: any) => c.runId === 'A') ?? item;
  }
  if (item) {
    out.answer = await unbound(db, async (runs) => {
      try {
        if (w === 'alive-not-run') return String(await declareInDoubtNotDone(runs, item, { by: 'operator' }));
        if (w === 'alive-recover') {
          out.recoverCalls = 0;
          const recover = async () => { out.recoverCalls!++; return { done: false as const }; };
          return String(await recoverInDoubt(runs, item, { recover } as any));
        }
        return String(await declareInDoubtDone(runs, item, { by: 'operator' }));
      } catch (e: any) { return `threw ${e?.name}: ${String(e?.message).slice(0, 160)}`; }
    });
  }
  out.rec = (await callRecordOf(db, 'A'))?.rec;
  rmSync(partition, { force: true });
  if (w !== 'dead-ran') { writeFileSync(die, 'x'); await p1; }
  return out;
}

describe.skipIf(!PG)('AJ1 · the settlers ask the store\'s liveness themselves, on a store whose liveness nobody bound', () => {
  for (const decl of ['side', 'none'] as const) {
    describe(`a tool declaring ${decl === 'side' ? 'sideEffect: true' : 'nothing'}`, () => {
      const seen = new Map<World, Seen>();
      it('setup: four worlds (each ~10–30 s)', { timeout: 300_000 }, async () => {
        const ws: World[] = ['alive-not-run', 'alive-ran', 'alive-recover', 'dead-ran'];
        const res = await pool(ws, 2, (w) => world(decl, w));
        ws.forEach((w, i) => seen.set(w, res[i]!));
        for (const [w, s] of seen) console.log(`[t12-aj1] ${decl}/${w} setup=${textOf(s.setup)} liveBefore=${s.liveBefore} answer=${s.answer} recoverCalls=${s.recoverCalls} rec=${textOf({ status: s.rec?.status, declaredNotDone: s.rec?.declaredNotDone !== undefined, declaredBy: s.rec?.declaredBy !== undefined })}`);
      });
      it('"it did not run" through an unbound store while the holder lives is refused (false)', () => {
        const s = seen.get('alive-not-run')!;
        expect(s.setup, 'setup').toEqual([]);
        expect(s.answer, `AJ1: the store has process liveness, so it is asked (record after: ${textOf(s.rec).slice(0, 200)})`).toBe('false');
      });
      it('"it ran" through an unbound store while the holder lives is refused (false)', () => {
        const s = seen.get('alive-ran')!;
        expect(s.setup, 'setup').toEqual([]);
        expect(s.answer, `AJ1: the store has process liveness, so it is asked (record after: ${textOf(s.rec).slice(0, 200)})`).toBe('false');
      });
      it('recoverInDoubt through an unbound store while the holder lives is refused (false), recover() not called', () => {
        const s = seen.get('alive-recover')!;
        expect(s.setup, 'setup').toEqual([]);
        expect({ answer: s.answer, recoverCalls: s.recoverCalls }, 'AJ1/AI6').toEqual({ answer: 'false', recoverCalls: 0 });
      });
      it('control: once the holder is dead, "it ran" through an unbound store is accepted', () => {
        const s = seen.get('dead-ran')!;
        expect(s.setup, 'setup').toEqual([]);
        expect(s.answer, 'the holder is dead: the answer is taken').toBe('true');
        expect(s.rec?.status, 'the call is settled').toBe('succeeded');
      });
    });
  }
});
