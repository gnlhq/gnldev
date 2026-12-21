// T5 (O4) — a settler killed at ANY point of its writes leaves a call in ONE of two states, never a third.
//
// MOVED (S2.2/S2.3): a call-mode call is settled by ONE store operation, `toolCalls.settleCall`, which writes the call's
// success and the side rows it plans in one transaction, so the torn state "side records done, success missing" no
// longer exists. The kill points are the settler's writes as they are today (journal writes and store operations,
// counted in place: fixtures/hook-writes.ts); W2's settler dies at the nearest real moment, right before its settleCall
// (the side rows as the dead attempt left them, in flight), and every row is read from the store.
//
// The settler (`declareInDoubtDone`, `recoverInDoubt` with the tool's recover()) answers a call in doubt from
// OUTSIDE the engine: it writes the call's success and the dedup side records that success plans (duplicate
// marker, cross-channel id, semantic record). A kill between those writes must not leave a duplicate check
// reading "started earlier, has not finished" for a call that is no longer listed anywhere: nobody can answer
// that question, and the owning run, read by nobody, never repairs it. After a kill at any point:
//   (a) the call is STILL LISTED in pending work (the settle did not land): a duplicate (B) is met exactly as
//       before the answer; the person answers again (the answer works, the call is settled); then the same work
//       from another run (B2) is met exactly as after a normal success, whatever B left behind (U4); or
//   (b) the call is SETTLED: a duplicate (B) is met exactly as after a normal success.
// Either way the effect count is 1 and the answer of the dead owning run is never read again.
//
// Scenario (real Postgres, real processes: A, the settler and every B each run in a process of their own):
//   control    A runs and succeeds; B issues the same work (the "normal success" B).
//   unanswered A dies after its effect; nobody answers; B (the "before the answer" B).
//   normal     A dies; the settler runs without a kill; the write sequence it made is recorded (kind, key).
//   kill #k    A dies; the settler is SIGKILLed (exact pid, in its own process) before its k-th journal write,
//              k = 0 .. N (N = the writes of the normal run; k = N kills it after the last write, before it
//              returns). With today's order: #0 before the settle write, #1 between the settle write and the
//              first side record, #2.. between / after the side records, #N after all of them.
// The kill point is the k-th write of the settler's journal (put / putIfAbsent / putIfMatch / claim /
// applyBatch ...), so the points follow whatever order and batching the settler uses.
// Layers (as the R24 test configures them) and actions: thread and xid under suspend and skip; semantic under
// suspend only (config validation refuses any other action there). Settlers: declareInDoubtDone and
// recoverInDoubt.
//
// Today: kill #0 (settle not written) and #N (everything written) are GREEN; the points in between are RED
// (the call is settled, no side record yet: B is told "started earlier, has not finished", or fails with
// DuplicateSideEffectError, while the call is no longer listed). Points above N for a layer are skipped.
//
// W2 (second describe block): the settler of "it ran" is killed after the side records and before the settle write
// (the call stays listed); the person then answers the OPPOSITE, declareInDoubtNotDone. B is met as after a call
// that did NOT run (control: an unanswered call answered "did not run" with no kill), and no success side record is
// left behind.
//
// PROPOSED SURFACE: none beyond today's API (ruling T5: one atomic batch where the store port allows it,
// otherwise side records first and the settle last).
import { describe, it, expect, afterAll } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDatabaseSync, dropDatabaseSync, helperPool } from '../../../test/support/pg-admin.js';
import { PostgresStorage } from '../src/postgres-storage.js';
import { declareInDoubtDone, declareInDoubtNotDone, recoverInDoubt } from '../src/index.js';
import { runProcess, observe } from './outcome-unknown/harness.js';
import { sideRowsSnapshot, callIdsOnStore, nameCallIds } from './store-side-rows.js';

const here = dirname(fileURLToPath(import.meta.url));
const WORKER = join(here, 'fixtures', 'person-answered-dedup-worker.ts');
const SETTLER = join(here, 'fixtures', 'settler-killed-mid-write-worker.ts');
const EFFECTS = 'person_answered_effects';
const PG = process.env.GNL_PG_URL;
const RESOURCE = 'u-t5';

const cleanups: Array<() => void> = [];
afterAll(() => { for (const c of cleanups.reverse()) { try { c(); } catch { /* best effort */ } } });

let seq = 0;
type Db = { url: string; dir: string };
function freshDb(): Db {
  const name = `k1_t5_${process.pid}_${Date.now().toString(36)}_${seq++}`;
  const dir = mkdtempSync(join(tmpdir(), 'gnl-t5-'));
  const rmDir = () => rmSync(dir, { recursive: true, force: true });
  let url: string;
  try { url = createDatabaseSync(name); } catch (e) { rmDir(); throw e; }
  cleanups.push(() => { rmDir(); dropDatabaseSync(name); });
  return { url, dir };
}

type Layer = 'thread' | 'xid' | 'semantic';
type Action = 'suspend' | 'skip';
type How = 'done' | 'recover';

let fileSeq = 0;
const resultFile = (db: Db) => join(db.dir, `r-${fileSeq++}.json`);
function turn(db: Db, o: { layer: Layer; action: Action; runId: string; threadId: string; ref: string; start: boolean; crash: boolean }) {
  const result = resultFile(db);
  return runProcess(WORKER, { db: db.url, resourceId: RESOURCE, result, ...o }, result);
}
function settler(db: Db, o: { runId: string; how: How; killAt?: number }) {
  const result = resultFile(db);
  return runProcess(SETTLER, { db: db.url, result, ...o }, result);
}

async function effects(db: Db): Promise<number> {
  const pool = helperPool(db.url);
  try {
    await pool.query(`CREATE TABLE IF NOT EXISTS ${EFFECTS} (id bigserial PRIMARY KEY, pid int NOT NULL)`);
    return Number((await pool.query(`SELECT count(*)::int AS n FROM ${EFFECTS}`)).rows[0].n);
  } finally { await pool.end(); }
}

async function withStorage<T>(db: Db, f: (s: PostgresStorage) => Promise<T>): Promise<T> {
  const storage = new PostgresStorage({ connectionString: db.url });
  (storage as any).pool?.on?.('error', () => {});
  try { return await f(storage); } finally { await storage.close?.().catch(() => {}); }
}

const payTool = (db: Db) => ({
  recover: async () => ((await effects(db)) > 0 ? { done: true as const, output: { paid: true, recovered: true } } : { done: false as const }),
});

interface Plan { threadA: string; threadB: string; refA: string; refB: string }
const planOf = (layer: Layer): Plan => ({
  threadA: 'th-t5',
  threadB: layer === 'xid' ? 'th-t5-other' : 'th-t5',
  refA: layer === 'semantic' ? 'Order 0042' : 'F-9',
  refB: layer === 'semantic' ? 'order 42' : 'F-9',
});

/** Run ids, call ids and the relative times normalised away. */
const normalise = (v: unknown, runIds: string[]): any =>
  JSON.parse(
    runIds.reduce((s, r, i) => s.split(r).join(i === 0 ? '<A>' : '<B>'), JSON.stringify(v ?? null))
      .replace(/call-[\w.\-<>]+/g, '<call>')
      // Every relative time the question text gives (question-text.ts `ago`: "just now", "N min ago", "N h ago", "N d ago"),
      // the parentheses around it kept, so "(just now)" and "(1 min ago)" normalise alike (AQ3).
      .replace(/just now|\d+\s*(?:ms|s|sec\w*|min\w*|h|hours?|d|days?)\s+ago/g, '<when>'),
  );
const textOf = (b: unknown): string => JSON.stringify(b);
const reasonOf = (b: any): string => String(b?.interrupts?.[0]?.reason ?? b?.message ?? '');

/** A dies after its effect (its process is SIGKILLed inside the body); asserts that is what happened. */
async function aDies(db: Db, layer: Layer, action: Action, runId: string) {
  const p = planOf(layer);
  const died = await turn(db, { layer, action, runId, threadId: p.threadA, ref: p.refA, start: true, crash: true });
  if (died.signal !== 'SIGKILL') throw new Error(`setup: A was meant to die inside the body: ${textOf(died.result)} ${died.stderr.slice(-400)}`);
}
async function bTurn(db: Db, layer: Layer, action: Action, runId: string, runIds: string[]) {
  const p = planOf(layer);
  const t = await turn(db, { layer, action, runId, threadId: p.threadB, ref: p.refB, start: true, crash: false });
  return normalise(t.result ?? { noResult: t.stderr.slice(-300) }, runIds);
}

interface Control { b: any; effectsAfterB: number }
interface Unanswered { b: any; effectsAfterB: number }
interface Write { kind: string; key: string }
interface Killed {
  k: number; signal: string | null; settlerSaid: any; listed: boolean; effectsAfterA: number;
  b: any; effectsAfterB: number;
  /** Only when the call was still listed: what answering it again said, then B2 (issued after the re-answer). */
  reanswered?: string; b2?: any; effectsAfterB2?: number;
}

async function normalSuccess(layer: Layer, action: Action): Promise<Control> {
  const db = freshDb(); const p = planOf(layer); const tag = `t5-${layer}-${action}-ctl`;
  const t = await turn(db, { layer, action, runId: `${tag}-a`, threadId: p.threadA, ref: p.refA, start: true, crash: false });
  if (!t.result?.ok || t.result.text !== 'paid') throw new Error(`setup: the normal run did not succeed: ${textOf(t.result)} ${t.stderr.slice(-400)}`);
  const b = await bTurn(db, layer, action, `${tag}-b`, [`${tag}-a`, `${tag}-b`]);
  return { b, effectsAfterB: await effects(db) };
}
async function unanswered(layer: Layer, action: Action): Promise<Unanswered> {
  const db = freshDb(); const tag = `t5-${layer}-${action}-un`;
  await aDies(db, layer, action, `${tag}-a`);
  const seen = await observe(db, `${tag}-a`);
  if (!seen.pending.inDoubt.some((c) => c.runId === `${tag}-a`)) throw new Error('setup: A is not listed in doubt');
  const b = await bTurn(db, layer, action, `${tag}-b`, [`${tag}-a`, `${tag}-b`]);
  return { b, effectsAfterB: await effects(db) };
}
/** The settler without a kill: its write sequence. */
async function normalSettle(layer: Layer, action: Action, how: How): Promise<Write[]> {
  const db = freshDb(); const tag = `t5-${layer}-${action}-${how}-n`;
  await aDies(db, layer, action, `${tag}-a`);
  const s = await settler(db, { runId: `${tag}-a`, how });
  if (!s.result?.listed || s.signal !== null) throw new Error(`setup: the unkilled settler did not settle: ${textOf(s.result)} ${s.stderr.slice(-400)}`);
  return s.result.writes as Write[];
}
/**
 * One world per kill point: A dies, the settler is killed at point k. With A never read again, what does the
 * store say, and what does the same work from another run (B) meet? Where the call is still listed: B first (met
 * as before the answer), then the person answers again, then B2 asks (U4: once the settle is complete every
 * duplicate is met as after a normal success, whatever was issued before the re-answer).
 */
async function killedAt(layer: Layer, action: Action, how: How, k: number): Promise<Killed> {
  const db = freshDb(); const tag = `t5-${layer}-${action}-${how}-k${k}`;
  const A = `${tag}-a`, B = `${tag}-b`, B2 = `${tag}-c`;
  await aDies(db, layer, action, A);
  const s = await settler(db, { runId: A, how, killAt: k });
  const seen = await observe(db, A);
  const call = seen.pending.inDoubt.find((c) => c.runId === A);
  const effectsAfterA = await effects(db);
  // Semantic layer, call still listed: no B before the re-answer. What a semantic duplicate meets while the call is
  // unanswered (today its body runs, on 0.18 too: .impl/t5-sem-inflight-*.log) is outside T5 and pinned in neither
  // direction here.
  const b = layer === 'semantic' && call ? undefined : await bTurn(db, layer, action, B, [A, B]);
  const out: Killed = { k, signal: s.signal, settlerSaid: s.result, listed: !!call, effectsAfterA, b, effectsAfterB: await effects(db) };
  if (call) {
    await withStorage(db, async (st) => {
      out.reanswered = how === 'recover'
        ? String(await recoverInDoubt(st.runs as any, call, payTool(db)))
        : String(await declareInDoubtDone(st.runs as any, call, { by: 'operator' }));
    });
    out.b2 = await bTurn(db, layer, action, B2, [A, B2]);
    out.effectsAfterB2 = await effects(db);
  }
  return out;
}

/** At most `n` at a time. */
async function pool<T, R>(items: T[], n: number, f: (x: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length); let next = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    for (;;) { const i = next++; if (i >= items.length) return; out[i] = await f(items[i]!); }
  }));
  return out;
}

const MAX_POINTS = 8; // kill points 0 .. 7 are tested; a settler making more writes than that is asked about in the setup test

describe.skipIf(!PG)('a settler killed mid-write leaves a call in one of two states', () => {
  for (const layer of ['thread', 'xid', 'semantic'] as const) {
    for (const action of ['suspend', 'skip'] as const) {
      if (layer === 'semantic' && action === 'skip') continue;
      for (const how of ['done', 'recover'] as const) {
        describe(`layer '${layer}', action '${action}', settler ${how === 'done' ? 'declareInDoubtDone' : 'recoverInDoubt'}`, () => {
          let control: Control; let before: Unanswered; let sequence: Write[] = [];
          const killed: Killed[] = [];

          it('setup: the controls, the settler\'s write sequence, and one world per kill point', async () => {
            const [c, u, seqn] = await Promise.all([normalSuccess(layer, action), unanswered(layer, action), normalSettle(layer, action, how)]);
            control = c; before = u; sequence = seqn;
            expect(sequence.length, `the settler must write something to settle a call; got ${textOf(sequence)}`).toBeGreaterThan(0);
            expect(sequence.length, `this test covers kill points 0..${MAX_POINTS - 1}; the settler made ${sequence.length} writes: ${textOf(sequence)}`).toBeLessThan(MAX_POINTS);
            const ks = Array.from({ length: sequence.length + 1 }, (_, i) => i);
            expect(control.effectsAfterB, 'control: the repeat after a normal success must not run the body').toBe(1);
            killed.push(...(await pool(ks, 4, (k) => killedAt(layer, action, how, k))));
          }, 600_000);

          for (let k = 0; k < MAX_POINTS; k++) {
            it(`kill before write #${k} (the last point kills after the final write): one of the two states`, (ctx) => {
              const x = killed.find((e) => e.k === k);
              if (!x) return ctx.skip();
              const trail = `settler writes (normal run): ${sequence.map((w, i) => `#${i} ${w.kind} ${w.key}`).join(' | ')}`;
              expect(x.signal, `the settler was meant to die by SIGKILL at point ${k}: ${textOf(x.settlerSaid)}`).toBe('SIGKILL');
              expect(x.effectsAfterA, 'the settler never runs the body: still one effect').toBe(1);
              if (x.listed && layer === 'semantic') {
                // State (a) at the semantic layer: still in doubt and answerable again; a semantic duplicate issued
                // AFTER the settle is complete does not run its body. Nothing is asserted about a duplicate issued while
                // the call is unanswered (see killedAt).
                expect(x.reanswered, `listed: answering the question again must work, got ${x.reanswered}`).toBe(how === 'recover' ? 'happened' : 'true');
                expect(x.effectsAfterB2, `listed: a semantic duplicate issued after the settle ran its body.\n  got: ${textOf(x.b2)}\n  ${trail}`).toBe(x.effectsAfterA);
              } else if (x.listed) {
                // State (a): the question is still listed. B is met exactly as before the answer (the same, whatever
                // it is: the semantic layer cannot know an unanswered call, so its B runs); the answer still works;
                // then B2, asked after the answer (whatever was issued before it), is met as after a normal success (U4).
                expect(x.b, `listed: B must be met exactly as before the answer.\n  before: ${textOf(before.b)}\n  got:    ${textOf(x.b)}\n  ${trail}`).toEqual(before.b);
                expect(x.effectsAfterB, `listed: B's effect count differs from the unanswered call's (${before.effectsAfterB})`).toBe(before.effectsAfterB);
                expect(x.reanswered, `listed: answering the question again must work, got ${x.reanswered}`).toBe(how === 'recover' ? 'happened' : 'true');
                expect(x.effectsAfterB2, 'B2, asked after the second answer, ran the body again').toBe(x.effectsAfterB);
                expect(x.b2, `listed, B asked first, then answered again: B2 must be met as after a normal success.\n  control: ${textOf(control.b)}\n  got:     ${textOf(x.b2)}\n  ${trail}`).toEqual(control.b);
              } else {
                // State (b): settled. B is met exactly as after a normal success, never as an unfinished call.
                expect(x.effectsAfterB, `settled: B ran the body again.\n  ${trail}`).toBe(1);
                expect(reasonOf(x.b), `third state: the call is no longer listed (nobody can answer it) yet B is told it has not finished.\n  control: ${reasonOf(control.b)}\n  got:     ${reasonOf(x.b)}\n  ${trail}`).not.toMatch(/has not finished|may have run/);
                expect(x.b, `settled: B was met differently from a normal success.\n  control: ${textOf(control.b)}\n  got:     ${textOf(x.b)}\n  ${trail}`).toEqual(control.b);
              }
            });
          }
        });
      }
    }
  }
});

interface Torn { listed: boolean; signal: string | null; notDone: string; b: any; effectsAfterB: number; rows: Record<string, string | null> }

/** The settle in a settler's write sequence: the store operation that settles the call (written in one transaction with its side rows). */
const SETTLE = 'toolCalls.settleCall';

/**
 * The per-process values of a side record (`proc`: the writing process, `hold`: its hold token) differ in every world by
 * construction; they are masked wherever they are PRESENT, so a row that lacks them still differs from one that has them
 * (ruling AA1: everything else in the row must equal the control's). The name of the call a side record carries
 * (`callKey`: `first.callKey` on a cross-channel id, `callKey` on a duplicate marker) is ignored whether present or not
 * (ruling AB2, X4: a side record may name its call). A row that is absent stays absent (`null`): the completed semantic
 * record the torn world keeps where the control has none is part of AA1.
 */
const maskPerProcess = (v: unknown): unknown => {
  if (Array.isArray(v)) return v.map(maskPerProcess);
  if (v === null || typeof v !== 'object') return v;
  return Object.fromEntries(Object.entries(v as Record<string, unknown>)
    .filter(([k]) => k !== 'callKey')
    .map(([k, x]) => [k, k === 'proc' || k === 'hold' ? '<per-process>' : maskPerProcess(x)]));
};

/**
 * Every side row on the store (store-side-rows.ts `sideRowsSnapshot`), run and call ids normalised, per-process values
 * masked. A store call id a row carries (`holder_call_id`, `completed_by_call_id`, `prior_holder_call_id`) is named by the
 * run it belongs to (`<call of <A>>`): the id is a hash of the world's own run, so the fact compared is WHOSE call holds
 * the row; an id of no run of the world stays as it is (and differs).
 */
async function rowsOf(db: Db, runIds: string[]): Promise<Record<string, string | null>> {
  const [rows, ids] = await withStorage(db, async (st) => [await sideRowsSnapshot(st.runs), await Promise.all(runIds.map((r) => callIdsOnStore(st.runs, r)))] as const);
  const out: Record<string, string | null> = {};
  for (const [key, row] of Object.entries(rows)) {
    const named = JSON.parse(nameCallIds(JSON.stringify(row), ids, (i) => (i === 0 ? '<A>' : '<B>')));
    out[key.replace(/call-[\w.\-<>]+/g, '<call>')] = JSON.stringify(maskPerProcess(normalise(named, runIds))).replace(/\d{10,}/g, '<n>');
  }
  return out;
}

/**
 * A dies after its effect. `how` (a settler of "it ran") is killed before write #killAt (none when undefined: the
 * control). The person then answers "it did not run" over what is still listed, then B issues the same work.
 */
async function answeredOpposite(layer: Layer, action: Action, how: How | 'none', killAt: number | undefined, tag: string): Promise<Torn> {
  const db = freshDb();
  const A = `${tag}-a`, B = `${tag}-b`;
  await aDies(db, layer, action, A);
  let signal: string | null = null;
  if (how !== 'none') signal = (await settler(db, { runId: A, how, killAt })).signal;
  const seen = await observe(db, A);
  const call = seen.pending.inDoubt.find((c) => c.runId === A);
  let notDone = 'not listed';
  if (call) await withStorage(db, async (st) => { notDone = String(await declareInDoubtNotDone(st.runs as any, call, { by: 'operator' })); });
  const b = await bTurn(db, layer, action, B, [A, B]);
  return { listed: !!call, signal, notDone, b, effectsAfterB: await effects(db), rows: await rowsOf(db, [A, B]) };
}

describe.skipIf(!PG)('a torn "it ran" answered the opposite leaves no success side record (W2)', () => {
  for (const layer of ['thread', 'xid', 'semantic'] as const) {
    for (const action of ['suspend', 'skip'] as const) {
      if (layer === 'semantic' && action === 'skip') continue;
      for (const how of ['done', 'recover'] as const) {
        describe(`layer '${layer}', action '${action}', settler ${how === 'done' ? 'declareInDoubtDone' : 'recoverInDoubt'} killed before its settle write`, () => {
          let sequence: Write[] = [];
          let control: Torn; let torn: Torn;
          const tag = `t5w2-${layer}-${action}-${how}`;

          it('setup: the settler\'s write sequence, the "did not run" control, the torn world', async () => {
            sequence = await normalSettle(layer, action, how);
            const settleAt = sequence.findIndex((w) => w.kind === SETTLE);
            expect(settleAt, `the settler settles the call with ${SETTLE}; got ${textOf(sequence)}`).toBeGreaterThanOrEqual(0);
            [control, torn] = await Promise.all([
              answeredOpposite(layer, action, 'none', undefined, `${tag}-ctl`),
              answeredOpposite(layer, action, how, settleAt, `${tag}-torn`),
            ]);
          }, 600_000);

          it('the settler dies right before its settle: the call is still listed and "did not run" is accepted', () => {
            const trail = `settler writes (normal run): ${sequence.map((w, i) => `#${i} ${w.kind} ${w.key}`).join(' | ')}`;
            expect(torn.signal, `the settler was meant to die by SIGKILL before its ${SETTLE}`).toBe('SIGKILL');
            expect(torn.listed, `the settle write was not made, so the call must still be listed.\n  ${trail}`).toBe(true);
            expect(torn.notDone, 'declareInDoubtNotDone over the still-listed call').toBe('true');
            expect(control.notDone, 'control: declareInDoubtNotDone over the unanswered call').toBe('true');
          });

          it('B is met as after a call that did not run (not as after a success)', () => {
            const trail = `settler writes (normal run): ${sequence.map((w, i) => `#${i} ${w.kind} ${w.key}`).join(' | ')}`;
            // Effects: "did not run" lets the body run again when B is allowed to, so the count is not fixed at 1; it
            // is the same as after the same answer with no kill (the torn side records must not change it).
            expect(torn.effectsAfterB, `effects after B must equal the "did not run" control's (${control.effectsAfterB}); a leftover success record makes B skip its body.\n  ${trail}`).toBe(control.effectsAfterB);
            expect(torn.b, `B was met differently from a call that did not run.\n  control: ${textOf(control.b)}\n  got:     ${textOf(torn.b)}\n  ${trail}`).toEqual(control.b);
          });

          it('no success side record is left behind (each side row on the store reads as in the "did not run" control)', () => {
            const trail = `settler writes (normal run): ${sequence.map((w, i) => `#${i} ${w.kind} ${w.key}`).join(' | ')}`;
            // Every differing row is reported at once; `proc`/`hold` are masked (maskPerProcess), all else must be equal.
            const differing = Object.keys({ ...control.rows, ...torn.rows }).filter((key) => torn.rows[key] !== control.rows[key]);
            expect(
              differing.map((key) => `side record '${key}' differs from the "did not run" control.\n  control: ${control.rows[key]}\n  got:     ${torn.rows[key]}`),
              `a side record left after "it did not run" must be in the control's (in-flight) form.\n  ${trail}`,
            ).toEqual([]);
          });
        });
      }
    }
  }
});
