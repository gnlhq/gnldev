// Y10 / AA2 (K-1, rounds 6 and 7) — the engine's own success path, SIGKILLed after its side records and BEFORE its
// success write, leaves the call OPEN: listed, answerable, met by a duplicate as before the answer.
//
// Write order after a call's body returned (durable-tool.ts writeToolTerminal -> settleWithSideRecords, the one writer
// the settlers use too): the side records first (cross-channel id, semantic record, duplicate marker), the call's
// `succeeded` record LAST, by compare-and-set. The window "success written, side records missing" (W5) no longer
// exists on this path; the window that exists is "side records written, success not written". The owning process is
// SIGKILLed (exact pid, in its own process) before the k-th journal write after the body returned, k = 0 .. the
// success write (the last point: every side record is written, the success is not). The trace of the unkilled run
// gives the points and is printed in each failure message.
//
// What must hold at every point (ruling AA2):
//   - effects <= 1: A's effect landed once; no duplicate runs its body over it;
//   - the call is listed by pendingWork (its outcome is open);
//   - a duplicate at each layer (B, the same work from another run) is met EXACTLY as before the answer (X4: the side
//     record names an open call): the in-flight baseline, A killed inside its body;
//   - answered "it ran" (declareInDoubtDone): the same work from another run afterwards (B2) is met exactly as after a
//     normal success (T5/U4);
//   - answered "it did not run" (declareInDoubtNotDone): the call's run will attempt it again, so the work is still
//     that run's (Y1, first case): B is met exactly as in the control "A killed inside its body, answered 'did not
//     run', then B", with the same effect count;
//   - a resume of A asks the ladder: recover() first; recover() says done (honestly: it reads the effects table), so
//     the body does not run, the run reaches its answer, and B2 is then met as after a normal success.
// Semantic layer: what a semantically-same call meets while the call is unanswered is decision K-12's, not K-1's (a
// semantic repeat of an unfinished attempt is asked about; ruling AB1) — before the semantic record exists and while it
// stands over an open call alike. So no B is issued before an answer at the semantic layer here (as in the T5 test); the
// cells where the semantic record stands over an open call belong to K-12's test set. Listing, "it ran", "it did not
// run" and the resume are asserted here at every point, the semantic layer included.
//
// Scenario (real Postgres, real processes: A, every B and every resume run in a process of their own):
//   control      A runs and succeeds; B issues the same work (the "normal success" B).
//   in-flight    A dies inside its body; B is issued (the "before the answer" B).
//   not-run ctl  A dies inside its body; the person answers "it did not run"; B is issued.
//   kill #k      three worlds each: (listed, B, "it ran", B2), ("it did not run", B), (resume, B2).
// Layers (as the T5 test configures them) and actions: thread and xid under suspend and skip; semantic under suspend
// only (config validation refuses any other action there).
//
// PROPOSED SURFACE: none beyond today's API.
import { describe, it, expect, afterAll } from 'vitest';
import { mkdtempSync, rmSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDatabaseSync, dropDatabaseSync, helperPool } from '../../../test/support/pg-admin.js';
import { PostgresStorage } from '../src/postgres-storage.js';
import { declareInDoubtDone, declareInDoubtNotDone } from '../src/index.js';
import { runProcess, observe } from './outcome-unknown/harness.js';

const here = dirname(fileURLToPath(import.meta.url));
const WORKER = join(here, 'fixtures', 'an-engine-killed-before-its-success-write-worker.ts');
const EFFECTS = 'engine_success_kill_effects';
const PG = process.env.GNL_PG_URL;
const RESOURCE = 'u-aa2';

const cleanups: Array<() => void> = [];
afterAll(() => { for (const c of cleanups.reverse()) { try { c(); } catch { /* best effort */ } } });

let seq = 0;
type Db = { url: string; dir: string };
function freshDb(): Db {
  const name = `t7k1_aa2_${process.pid}_${Date.now().toString(36)}_${seq++}`;
  const dir = mkdtempSync(join(tmpdir(), 'gnl-aa2-'));
  const rmDir = () => rmSync(dir, { recursive: true, force: true });
  let url: string;
  try { url = createDatabaseSync(name); } catch (e) { rmDir(); throw e; }
  cleanups.push(() => { rmDir(); dropDatabaseSync(name); });
  return { url, dir };
}

type Layer = 'thread' | 'xid' | 'semantic';
type Action = 'suspend' | 'skip';
interface Trace { kind: string; keys: string[]; side: boolean; success: boolean }

let fileSeq = 0;
async function turn(db: Db, o: { layer: Layer; action: Action; runId: string; threadId: string; ref: string; start: boolean; crash: boolean; killAfterBody?: number }) {
  const result = join(db.dir, `r-${fileSeq++}.json`);
  const trace = join(db.dir, `t-${fileSeq++}.jsonl`);
  const e = await runProcess(WORKER, { db: db.url, resourceId: RESOURCE, result, trace, recoverLog: join(db.dir, 'recover.log'), ...o }, result);
  const writes: Trace[] = existsSync(trace) ? readFileSync(trace, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
  return { ...e, writes };
}
async function effects(db: Db): Promise<number> {
  const pool = helperPool(db.url);
  try {
    await pool.query(`CREATE TABLE IF NOT EXISTS ${EFFECTS} (id bigserial PRIMARY KEY, run_id text NOT NULL, pid int NOT NULL)`);
    return Number((await pool.query(`SELECT count(*)::int AS n FROM ${EFFECTS}`)).rows[0].n);
  } finally { await pool.end(); }
}
const recoverAsked = (db: Db, runId: string): number => {
  const f = join(db.dir, 'recover.log');
  return existsSync(f) ? readFileSync(f, 'utf8').split('\n').filter((l) => l === runId).length : 0;
};
async function withStorage<T>(db: Db, f: (s: PostgresStorage) => Promise<T>): Promise<T> {
  const storage = new PostgresStorage({ connectionString: db.url });
  (storage as any).pool?.on?.('error', () => {});
  try { return await f(storage); } finally { await storage.close?.().catch(() => {}); }
}

interface Plan { threadA: string; threadB: string; refA: string; refB: string }
const planOf = (layer: Layer): Plan => ({
  threadA: 'th-aa2',
  threadB: layer === 'xid' ? 'th-aa2-other' : 'th-aa2',
  refA: layer === 'semantic' ? 'Order 0042' : 'F-9',
  refB: layer === 'semantic' ? 'order 42' : 'F-9',
});

/** Run ids, call ids and the relative times normalised away. */
const normalise = (v: unknown, runIds: string[]): any =>
  JSON.parse(
    runIds.reduce((s, r, i) => s.split(r).join(i === 0 ? '<A>' : '<B>'), JSON.stringify(v ?? null))
      .replace(/call-[\w.\-<>]+/g, '<call>')
      // Every relative time the question text gives (question-text.ts `ago`: "just now", "N min ago", "N h ago", "N d ago"),
      // the parentheses around it kept, so "(just now)" and "(1 min ago)" normalise alike (AO4).
      .replace(/just now|\d+\s*(?:ms|s|sec\w*|min\w*|h|hours?|d|days?)\s+ago/g, '<when>'),
  );
const textOf = (b: unknown): string => JSON.stringify(b);

async function bTurn(db: Db, layer: Layer, action: Action, runId: string, runIds: string[]) {
  const p = planOf(layer);
  const t = await turn(db, { layer, action, runId, threadId: p.threadB, ref: p.refB, start: true, crash: false });
  return normalise(t.result ?? { noResult: t.stderr.slice(-300) }, runIds);
}
async function aDies(db: Db, layer: Layer, action: Action, runId: string) {
  const p = planOf(layer);
  const died = await turn(db, { layer, action, runId, threadId: p.threadA, ref: p.refA, start: true, crash: true });
  if (died.signal !== 'SIGKILL') throw new Error(`setup: A was meant to die inside the body: ${textOf(died.result)} ${died.stderr.slice(-400)}`);
}
async function aKilledAt(db: Db, layer: Layer, action: Action, runId: string, k: number) {
  const p = planOf(layer);
  return turn(db, { layer, action, runId, threadId: p.threadA, ref: p.refA, start: true, crash: false, killAfterBody: k });
}
const callOf = async (db: Db, runId: string) => (await observe(db, runId)).pending.inDoubt.find((c) => c.runId === runId);

interface Control { b: any; effectsAfterB: number; writes: Trace[] }
interface Before { b: any; effectsAfterB: number }
interface Killed {
  k: number; signal: string | null; astderr: string; effectsAfterA: number; listed: boolean; blocking: boolean;
  b?: any; effectsAfterB: number; ran?: string; b2?: any; effectsAfterB2?: number;
}
interface NotRun { k: number; signal: string | null; listed: boolean; notDone: string; b: any; effectsAfterB: number }
interface Resumed { k: number; signal: string | null; resumed: any; effectsAfterResume: number; recoverAsked: number; b2: any; effectsAfterB2: number }

async function control(layer: Layer, action: Action): Promise<Control> {
  const db = freshDb(); const p = planOf(layer); const tag = `aa2-${layer}-${action}-ctl`;
  const t = await turn(db, { layer, action, runId: `${tag}-a`, threadId: p.threadA, ref: p.refA, start: true, crash: false });
  if (!t.result?.ok || t.result.text !== 'paid') throw new Error(`setup: the normal run did not succeed: ${textOf(t.result)} ${t.stderr.slice(-400)}`);
  const b = await bTurn(db, layer, action, `${tag}-b`, [`${tag}-a`, `${tag}-b`]);
  return { b, effectsAfterB: await effects(db), writes: t.writes };
}
async function inFlight(layer: Layer, action: Action): Promise<Before> {
  const db = freshDb(); const tag = `aa2-${layer}-${action}-un`;
  await aDies(db, layer, action, `${tag}-a`);
  if (!(await callOf(db, `${tag}-a`))) throw new Error('setup: A, killed inside its body, is not listed in doubt');
  const b = await bTurn(db, layer, action, `${tag}-b`, [`${tag}-a`, `${tag}-b`]);
  return { b, effectsAfterB: await effects(db) };
}
async function notRunControl(layer: Layer, action: Action): Promise<NotRun> {
  const db = freshDb(); const tag = `aa2-${layer}-${action}-nrc`;
  const A = `${tag}-a`;
  await aDies(db, layer, action, A);
  const call = await callOf(db, A);
  let notDone = 'not listed';
  if (call) await withStorage(db, async (st) => { notDone = String(await declareInDoubtNotDone(st.runs as any, call, { by: 'operator' })); });
  const b = await bTurn(db, layer, action, `${tag}-b`, [A, `${tag}-b`]);
  return { k: -1, signal: null, listed: !!call, notDone, b, effectsAfterB: await effects(db) };
}

/** World 1: A killed at k; is the call listed; B (before any answer); "it ran"; B2. */
async function killedAt(layer: Layer, action: Action, k: number, issueB: boolean): Promise<Killed> {
  const db = freshDb(); const tag = `aa2-${layer}-${action}-k${k}`;
  const A = `${tag}-a`, B = `${tag}-b`, B2 = `${tag}-c`;
  const died = await aKilledAt(db, layer, action, A, k);
  const seen = await observe(db, A);
  const call = seen.pending.inDoubt.find((c) => c.runId === A);
  const effectsAfterA = await effects(db);
  const b = issueB ? await bTurn(db, layer, action, B, [A, B]) : undefined;
  const out: Killed = { k, signal: died.signal, astderr: died.stderr.slice(-300), effectsAfterA, listed: !!call, blocking: seen.pending.blocking, b, effectsAfterB: await effects(db) };
  if (call) {
    await withStorage(db, async (st) => { out.ran = String(await declareInDoubtDone(st.runs as any, call, { by: 'operator' })); });
    out.b2 = await bTurn(db, layer, action, B2, [A, B2]);
    out.effectsAfterB2 = await effects(db);
  }
  return out;
}
/** World 2: A killed at k; "it did not run"; B. */
async function killedThenNotRun(layer: Layer, action: Action, k: number): Promise<NotRun> {
  const db = freshDb(); const tag = `aa2-${layer}-${action}-k${k}-nr`;
  const A = `${tag}-a`, B = `${tag}-b`;
  const died = await aKilledAt(db, layer, action, A, k);
  const call = await callOf(db, A);
  let notDone = 'not listed';
  if (call) await withStorage(db, async (st) => { notDone = String(await declareInDoubtNotDone(st.runs as any, call, { by: 'operator' })); });
  const b = await bTurn(db, layer, action, B, [A, B]);
  return { k, signal: died.signal, listed: !!call, notDone, b, effectsAfterB: await effects(db) };
}
/** World 3: A killed at k; A is resumed (the ladder: recover() first); B2. */
async function killedThenResumed(layer: Layer, action: Action, k: number): Promise<Resumed> {
  const db = freshDb(); const p = planOf(layer); const tag = `aa2-${layer}-${action}-k${k}-rs`;
  const A = `${tag}-a`, B2 = `${tag}-c`;
  const died = await aKilledAt(db, layer, action, A, k);
  const r = await turn(db, { layer, action, runId: A, threadId: p.threadA, ref: p.refA, start: false, crash: false });
  const resumed = normalise(r.result ?? { noResult: r.stderr.slice(-300) }, [A]);
  const effectsAfterResume = await effects(db);
  const b2 = await bTurn(db, layer, action, B2, [A, B2]);
  return { k, signal: died.signal, resumed, effectsAfterResume, recoverAsked: recoverAsked(db, A), b2, effectsAfterB2: await effects(db) };
}

async function pool<T, R>(items: T[], n: number, f: (x: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length); let next = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    for (;;) { const i = next++; if (i >= items.length) return; out[i] = await f(items[i]!); }
  }));
  return out;
}

const MAX_POINTS = 8;

describe.skipIf(!PG)('an engine killed after its side records and before its success write leaves the call open', () => {
  for (const layer of ['thread', 'xid', 'semantic'] as const) {
    for (const action of ['suspend', 'skip'] as const) {
      if (layer === 'semantic' && action === 'skip') continue;
      describe(`layer '${layer}', action '${action}'`, () => {
        let ctl: Control; let before: Before; let nrc: NotRun; let successAt = -1;
        const killed: Killed[] = []; const notRun: NotRun[] = []; const resumed: Resumed[] = [];
        const sequence = () => ctl.writes.map((w, i) => `#${i} ${w.kind} ${w.keys.join(',')}${w.side ? ' [side]' : ''}${w.success ? ' [success]' : ''}`).join(' | ');

        it('setup: the controls, the engine write order after the body, and three worlds per kill point', async () => {
          [ctl, before, nrc] = await Promise.all([control(layer, action), inFlight(layer, action), notRunControl(layer, action)]);
          successAt = ctl.writes.findIndex((w) => w.success);
          console.log(`[aa2] ${layer}/${action} write order after the body: ${sequence()}`);
          console.log(`[aa2] ${layer}/${action} CONTROL b=${textOf(ctl.b)} effects=${ctl.effectsAfterB}`);
          console.log(`[aa2] ${layer}/${action} IN-FLIGHT b=${textOf(before.b)} effects=${before.effectsAfterB}`);
          console.log(`[aa2] ${layer}/${action} NOT-RUN CONTROL listed=${nrc.listed} notDone=${nrc.notDone} b=${textOf(nrc.b)} effects=${nrc.effectsAfterB}`);
          expect(successAt, `the engine writes the call's success after its body; got ${sequence()}`).toBeGreaterThanOrEqual(0);
          // RETIRED (kararlar-ek.md ~4927, R29 / AD2 / T5): "the side records are written BEFORE the success" is no longer a
          // write order: a call-mode call's success is ONE store op, `toolCalls.endCall`, that lands the side rows in the same
          // transaction, so the torn window is gone. The kill point moved to the nearest real moment (the body returned, right
          // before that endCall: point #0 here), and every exactly-once assertion below is kept. What is still pinned of the order:
          // one success op that carries the side rows, and no side record written after it.
          expect(ctl.writes.filter((w) => w.success).length, `exactly ONE op writes the call's success; got ${sequence()}`).toBe(1);
          expect(ctl.writes[successAt]?.side, `the success op itself carries the side records; got ${sequence()}`).toBe(true);
          expect(ctl.writes.slice(successAt + 1).some((w) => w.side), `Y10: no side record is written after the success; got ${sequence()}`).toBe(false);
          expect(successAt, `this test covers kill points 0..${MAX_POINTS - 1}`).toBeLessThan(MAX_POINTS);
          expect(ctl.effectsAfterB, 'control: the repeat after a normal success must not run the body').toBe(1);
          expect(nrc.notDone, 'not-run control: "it did not run" over the call killed inside its body').toBe('true');
          const ks = Array.from({ length: successAt + 1 }, (_, i) => i);
          const issueB = (_k: number) => layer !== 'semantic';
          const [a, n, r] = await Promise.all([
            pool(ks, 2, (k) => killedAt(layer, action, k, issueB(k))),
            pool(ks, 1, (k) => killedThenNotRun(layer, action, k)),
            pool(ks, 1, (k) => killedThenResumed(layer, action, k)),
          ]);
          killed.push(...a); notRun.push(...n); resumed.push(...r);
          for (const x of killed) console.log(`[aa2] ${layer}/${action} KILL#${x.k} (before ${ctl.writes[x.k]?.kind} ${ctl.writes[x.k]?.keys.join(',')}) signal=${x.signal} effectsA=${x.effectsAfterA} listed=${x.listed} b=${textOf(x.b)} effectsB=${x.effectsAfterB} ran=${x.ran} b2=${textOf(x.b2)} effectsB2=${x.effectsAfterB2}`);
          for (const x of notRun) console.log(`[aa2] ${layer}/${action} KILL#${x.k} NOT-RUN signal=${x.signal} listed=${x.listed} notDone=${x.notDone} b=${textOf(x.b)} effects=${x.effectsAfterB}`);
          for (const x of resumed) console.log(`[aa2] ${layer}/${action} KILL#${x.k} RESUME signal=${x.signal} resumed=${textOf(x.resumed)} effects=${x.effectsAfterResume} recoverAsked=${x.recoverAsked} b2=${textOf(x.b2)} effectsB2=${x.effectsAfterB2}`);
        }, 900_000);

        for (let k = 0; k < MAX_POINTS; k++) {
          const label = `kill before write #${k} after the body (the last point: every side record written, the success not)`;
          it(`${label}: listed, effects <= 1, B met as before the answer; "it ran" then B2 as after a normal success`, (ctx) => {
            const x = killed.find((e) => e.k === k);
            if (!x) return ctx.skip();
            const trail = `engine writes (normal run): ${sequence()}`;
            expect(x.signal, `the owner was meant to die by SIGKILL at point ${k}: ${x.astderr}`).toBe('SIGKILL');
            expect(x.effectsAfterA, 'the body ran once before the kill').toBe(1);
            expect(x.listed, `the success was not written, so the call's outcome is open and pendingWork must list it.\n  ${trail}`).toBe(true);
            expect(x.blocking, 'an open call blocks a shutdown').toBe(true);
            expect(x.effectsAfterB, `B ran its body over a call whose effect landed.\n  got: ${textOf(x.b)}\n  ${trail}`).toBe(1);
            if (x.b !== undefined && layer !== 'semantic') {
              expect(x.b, `B must be met exactly as before the answer (X4: the side record names an open call).\n  before: ${textOf(before.b)}\n  got:    ${textOf(x.b)}\n  ${trail}`).toEqual(before.b);
            }
            expect(x.ran, '"it ran" over the listed call').toBe('true');
            expect(x.effectsAfterB2, 'B2, after "it ran", ran the body').toBe(1);
            expect(x.b2, `after "it ran", B2 must be met as after a normal success.\n  control: ${textOf(ctl.b)}\n  got:     ${textOf(x.b2)}\n  ${trail}`).toEqual(ctl.b);
          });
          it(`${label}: "it did not run", then B is met as in the not-run control`, (ctx) => {
            const x = notRun.find((e) => e.k === k);
            if (!x) return ctx.skip();
            const trail = `engine writes (normal run): ${sequence()}`;
            expect(x.signal, `the owner was meant to die by SIGKILL at point ${k}`).toBe('SIGKILL');
            expect(x.listed, `the call must be listed.\n  ${trail}`).toBe(true);
            expect(x.notDone, '"it did not run" over the listed call').toBe('true');
            expect(x.effectsAfterB, `effects after B must equal the not-run control's (${nrc.effectsAfterB}).\n  ${trail}`).toBe(nrc.effectsAfterB);
            expect(x.b, `B must be met as in the not-run control (Y1: the call's run will attempt it again).\n  control: ${textOf(nrc.b)}\n  got:     ${textOf(x.b)}\n  ${trail}`).toEqual(nrc.b);
          });
          it(`${label}: a resume asks recover() first, does not run the body, and completes; then B2 as after a normal success`, (ctx) => {
            const x = resumed.find((e) => e.k === k);
            if (!x) return ctx.skip();
            const trail = `engine writes (normal run): ${sequence()}`;
            expect(x.signal, `the owner was meant to die by SIGKILL at point ${k}`).toBe('SIGKILL');
            expect(x.recoverAsked, `the resume must ask recover() (the ladder).\n  resumed: ${textOf(x.resumed)}\n  ${trail}`).toBeGreaterThan(0);
            expect(x.effectsAfterResume, `recover() said done, so the body must not run again.\n  resumed: ${textOf(x.resumed)}\n  ${trail}`).toBe(1);
            expect({ ok: x.resumed?.ok, text: x.resumed?.text }, `the resumed run reaches its answer.\n  resumed: ${textOf(x.resumed)}\n  ${trail}`).toEqual({ ok: true, text: 'paid' });
            expect(x.effectsAfterB2, 'B2 ran the body after the resume').toBe(1);
            expect(x.b2, `after the resume, B2 must be met as after a normal success.\n  control: ${textOf(ctl.b)}\n  got:     ${textOf(x.b2)}\n  ${trail}`).toEqual(ctl.b);
          });
        }
      });
    }
  }
});
