// R24 — a call a person answered ("it happened") or that recoverInDoubt settled is met by later duplicates
// exactly as a call that succeeded normally, also when the run that owned it is never read again.
//
// When a run's process dies after its effect, the call waits on the outcome question. `declareInDoubtDone`
// (a person's "it happened") and `recoverInDoubt` (the tool's recover(), asked by `gnl pending`) settle it
// from OUTSIDE the engine. Today the dedup SIDE records (duplicate marker, semantic record, cross-channel
// id, cross-run window record) of such a call are written only when the owning run reads its record again
// (`sideRecordsDue`). A run nobody drives again never writes them: the same work issued by another run
// is then met with "started earlier … has not finished" (suspend) or a DuplicateSideEffectError (skip)
// instead of "already succeeded" / the earlier result. R24: the side records are writable by whoever settles
// the call, so the answer does not depend on the owning run being read again.
//
// Scenario (real Postgres, real processes; the settlers run in THIS process, after A's process died):
//   control    A runs and succeeds; then B issues the same work.
//   declared   A dies after its effect; declareInDoubtDone; A is NEVER read again; then B.
//   recovered  A dies after its effect; recoverInDoubt(tool with recover()); A is NEVER read again; then B.
//   reread     A dies; declareInDoubtDone; A is read again (resumeRun) and completes; then B (sibling, GREEN).
// Layers, one configuration each, and the action `suspend` / `skip` for each:
//   thread    the thread's duplicate marker (B: same thread, same arguments)
//   xid       the cross-channel id (B: ANOTHER thread, same person, same work: no thread marker can answer)
//   semantic  the semantic record (B: textually different, semantically identical arguments, so only the
//             semantic layer can recognise it: different arguments hash, different id)
//   window    the cross-run window record (idempotencyWindow: 'cross-run')
// Compared with the control: the question text under suspend, the result under skip, and the effect count.
//
// PROPOSED SURFACE: none beyond today's API.
import { windowLabelsOnStore } from './store-window-rows.js';
import { threadMarkersOnStore, semRecordsOnStore, xidRowsOnStore } from './store-side-rows.js';
import { describe, it, expect, afterAll } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDatabaseSync, dropDatabaseSync, helperPool } from '../../../test/support/pg-admin.js';
import { PostgresStorage } from '../src/postgres-storage.js';
import { declareInDoubtDone, recoverInDoubt } from '../src/index.js';
import { runProcess, observe, inDoubtOf } from './outcome-unknown/harness.js';

const here = dirname(fileURLToPath(import.meta.url));
const WORKER = join(here, 'fixtures', 'person-answered-dedup-worker.ts');
const EFFECTS = 'person_answered_effects';
const PG = process.env.GNL_PG_URL;

const cleanups: Array<() => void> = [];
afterAll(() => { for (const c of cleanups.reverse()) { try { c(); } catch { /* best effort */ } } });

let seq = 0;
type Db = { url: string; dir: string };
function freshDb(): Db {
  const name = `k1_r24_${process.pid}_${Date.now().toString(36)}_${seq++}`;
  const dir = mkdtempSync(join(tmpdir(), 'gnl-r24-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  let url: string;
  try { url = createDatabaseSync(name); } catch (e) { rmSync(dir, { recursive: true, force: true }); throw e; }
  cleanups.push(() => dropDatabaseSync(name));
  return { url, dir };
}

type Layer = 'thread' | 'xid' | 'semantic' | 'window';
type Action = 'suspend' | 'skip';
type Way = 'control' | 'declared' | 'recovered' | 'reread';
const RESOURCE = 'u-r24';

let turnSeq = 0;
function turn(db: Db, o: { layer: Layer; action: Action; runId: string; threadId: string; ref: string; start: boolean; crash: boolean }) {
  const result = join(db.dir, `turn-${turnSeq++}.json`);
  return runProcess(WORKER, { db: db.url, resourceId: RESOURCE, result, ...o }, result);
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
/** Every entry key of every run the store holds (`<run>:<kind>:…`, as `readRun` gives them): what `listKeys('')` listed of the runs. */
async function runKeysOnStore(runs: { listRuns(q?: object): Promise<unknown>; readRun(id: string): Promise<Array<{ key: string }>> }): Promise<string[]> {
  const page = (await runs.listRuns({ limit: 1000 })) as Array<{ runId: string }> | { items: Array<{ runId: string }> };
  const out: string[] = [];
  for (const r of Array.isArray(page) ? page : page.items) for (const e of await runs.readRun(r.runId)) out.push(e.key);
  return out;
}

// What the store holds of each layer, named the way the journal's keys were: the layers' records are the store's side rows
// (a thread's duplicate marker, a cross-channel id, a semantic record) and its window rows (a cross-run record).
const keysOf = (db: Db): Promise<string[]> => withStorage(db, async (s) => {
  const named: string[] = [];
  for (const thread of ['th-r24', 'th-r24-other']) {
    for (const m of await threadMarkersOnStore(s.runs, thread, 'pay')) named.push(`xthr:${thread}:dup-pay-${m.firstToolCallId ?? ''}`);
    for (const r of await semRecordsOnStore(s.runs, thread, 'pay')) named.push(`xthr:${thread}:sem-pay-${r.firstToolCallId ?? ''}`);
  }
  for (let i = 0; i < await xidRowsOnStore(s.runs, RESOURCE); i++) named.push(`xid:${RESOURCE}:${i}`);
  return [...(await runKeysOnStore(s.runs)), ...(await windowLabelsOnStore(s.runs)), ...named].sort();
});

/** The tool's own word about the world, as `gnl pending` asks it: the effect landed (a row exists) or it did not. */
const payTool = (db: Db) => ({
  recover: async () => ((await effects(db)) > 0 ? { done: true as const, output: { paid: true, recovered: true } } : { done: false as const }),
});

interface Plan { threadA: string; threadB: string; refA: string; refB: string }
const planOf = (layer: Layer): Plan => ({
  threadA: 'th-r24',
  threadB: layer === 'xid' ? 'th-r24-other' : 'th-r24',
  refA: layer === 'semantic' ? 'Order 0042' : 'F-9',
  refB: layer === 'semantic' ? 'order 42' : 'F-9',
});
const KIND: Record<Layer, (p: Plan) => string> = {
  thread: (p) => `xthr:${p.threadA}:dup-`,
  xid: () => 'xid:',
  semantic: (p) => `xthr:${p.threadA}:sem-`,
  window: () => 'xrun:args-pay-',
};

interface World { way: Way; keys: string[]; effectsAfterA: number; effectsAfterB: number; aSaid: any; settled?: string; b: any }

async function world(layer: Layer, action: Action, way: Way): Promise<World> {
  const db = freshDb();
  const p = planOf(layer);
  const tag = `r24-${layer}-${action}-${way}`;
  const A = `${tag}-a`, B = `${tag}-b`;
  let aSaid: any; let settled: string | undefined;
  if (way === 'control') {
    const t = await turn(db, { layer, action, runId: A, threadId: p.threadA, ref: p.refA, start: true, crash: false });
    if (!t.result?.ok || t.result.text !== 'paid') throw new Error(`setup: the normal run did not succeed: ${JSON.stringify(t.result)} ${t.stderr.slice(-400)}`);
    aSaid = t.result;
  } else {
    const died = await turn(db, { layer, action, runId: A, threadId: p.threadA, ref: p.refA, start: true, crash: true });
    if (died.signal !== 'SIGKILL') throw new Error(`setup: A was meant to die inside the body: ${JSON.stringify(died.result)} ${died.stderr.slice(-400)}`);
    const seen = await observe(db, A);
    const call = seen.pending.inDoubt.find((c) => c.runId === A);
    if (!call) throw new Error(`setup: gnl pending does not list A's call in doubt: ${JSON.stringify(seen.pending.inDoubt.map((c) => [c.runId, c.toolCallId]))}`);
    expect(inDoubtOf(seen.pending, A, call.toolCallId!)).toBeDefined();
    await withStorage(db, async (s) => {
      if (way === 'recovered') settled = String(await recoverInDoubt(s.runs as any, call, payTool(db)));
      else settled = String(await declareInDoubtDone(s.runs as any, call, { by: 'operator' }));
    });
    if (way === 'reread') {
      const again = await turn(db, { layer, action, runId: A, threadId: p.threadA, ref: p.refA, start: false, crash: false });
      if (!again.result?.ok) throw new Error(`setup: reading A again failed: ${JSON.stringify(again.result)} ${again.stderr.slice(-400)}`);
      aSaid = again.result;
    }
  }
  const effectsAfterA = await effects(db);
  const keys = await keysOf(db);
  // The same work again, from ANOTHER run. A healthy process; its body must not run.
  const bTurn = await turn(db, { layer, action, runId: B, threadId: p.threadB, ref: p.refB, start: true, crash: false });
  const effectsAfterB = await effects(db);
  return { way, keys, effectsAfterA, effectsAfterB, aSaid, settled, b: normalise(bTurn.result, [A, B]) };
}

/** Run ids, call ids and the relative times ("just now", "3 seconds ago") normalised away. */
const normalise = (v: unknown, runIds: string[]): any =>
  JSON.parse(
    runIds.reduce((s, r, i) => s.split(r).join(i === 0 ? '<A>' : '<B>'), JSON.stringify(v ?? null))
      .replace(/call-[\w.\-<>]+/g, '<call>')
      .replace(/\(?just now\)?|\d+\s*(?:ms|s|sec\w*|min\w*|h|hours?)\s+ago/g, '<when>'),
  );

const textOf = (b: any): string => JSON.stringify(b);
const reasonOf = (b: any): string => String(b?.interrupts?.[0]?.reason ?? b?.message ?? '');

describe.skipIf(!PG)('a call a person answered is seen by later duplicate checks', () => {
  for (const layer of ['thread', 'xid', 'semantic', 'window'] as const) {
    for (const action of ['suspend', 'skip'] as const) {
      // The semantic gate exists only under `suspend` (config validation refuses any other action).
      if (layer === 'semantic' && action === 'skip') continue;
      describe(`layer '${layer}', action '${action}'`, () => {
        const w = {} as Record<Way, World>;
        it('setup: the four worlds, no second effect from the settlers', async () => {
          const all = await Promise.all((['control', 'declared', 'recovered', 'reread'] as const).map((way) => world(layer, action, way)));
          for (const x of all) w[x.way] = x;
          expect(w.control.effectsAfterA, 'control: the normal run lands its effect once').toBe(1);
          for (const way of ['declared', 'recovered', 'reread'] as const) {
            expect(w[way].effectsAfterA, `${way}: the settled call's effect must have landed exactly once`).toBe(1);
          }
          expect(w.declared.settled, 'declareInDoubtDone must accept the listed call').toBe('true');
          expect(w.recovered.settled, 'recoverInDoubt must find the effect through the tool recover()').toBe('happened');
        }, 240_000);

        it('control: the normal path exercises this layer (its record exists, and B is answered as a repeat of a success)', () => {
          const kind = KIND[layer](planOf(layer));
          expect(w.control.keys.some((k) => k.startsWith(kind)), `the configuration must make the normal path write a '${kind}' record, or this test compares nothing.\n  keys: ${JSON.stringify(w.control.keys)}`).toBe(true);
          expect(w.control.effectsAfterB, 'control: the repeat after a normal success must not run the body').toBe(1);
          if (layer === 'window') {
            // The cross-run window answers a repeat with the earlier result under either action: no question.
            expect(w.control.b.ok && w.control.b.text === 'paid' && w.control.b.interrupts.length === 0, `control: the window hands B the earlier result: ${textOf(w.control.b)}`).toBe(true);
          } else if (action === 'suspend') {
            expect(reasonOf(w.control.b), 'control: B must be asked as a repeat of a call that already succeeded').toMatch(/already succeeded|already completed/);
          } else {
            expect(w.control.b.ok, `control: under skip B gets the earlier result: ${textOf(w.control.b)}`).toBe(true);
            expect(w.control.b.text).toBe('paid');
          }
        });

        for (const way of ['declared', 'recovered'] as const) {
          it(`${way}, owning run never read again: B is met as after a normal success`, () => {
            const got = w[way];
            expect(got.effectsAfterB, `${way}: the repeat ran the body again (a second effect)`).toBe(1);
            if (action === 'suspend' && layer !== 'window') {
              expect(reasonOf(got.b), `${way}: B's question speaks of an unfinished call, not a succeeded one.\n  control: ${reasonOf(w.control.b)}\n  ${way}:  ${reasonOf(got.b)}`).not.toMatch(/has not finished|may have run/);
            } else {
              expect(got.b.ok, `${way}: B was refused instead of getting the earlier result: ${textOf(got.b)}`).toBe(true);
            }
            expect(got.b, `${way}: B was answered differently from the control.\n  control: ${textOf(w.control.b)}\n  ${way}:  ${textOf(got.b)}`).toEqual(w.control.b);
          });
          it(`${way}, owning run never read again: the settled call left the layer's record`, () => {
            const kind = KIND[layer](planOf(layer));
            expect(w[way].keys.some((k) => k.startsWith(kind)), `${way}: no '${kind}' record exists after the settler returned.\n  keys: ${JSON.stringify(w[way].keys)}`).toBe(true);
          });
        }

        it('sibling: the owning run is read again after the answer, then B is met as after a normal success', () => {
          const got = w.reread;
          expect(got.aSaid.ok, `A, read again, completes: ${textOf(got.aSaid)}`).toBe(true);
          expect(got.effectsAfterB, 'the repeat ran the body again').toBe(1);
          expect(got.b, `B differs from the control.\n  control: ${textOf(w.control.b)}\n  reread:  ${textOf(got.b)}`).toEqual(w.control.b);
        });
      });
    }
  }
});
