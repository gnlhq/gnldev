// K-12 (moved from K-1's engine-window test by ruling AB1): the engine writes a call's side records BEFORE its success
// record (K-1 Y10). Killed in between, it leaves a SEMANTIC record standing over a call whose outcome is still open.
// A semantically-same call B from another run must not run its body over that (effects <= 1): the effect of the first
// call may well have landed. K-12 (the product owner's (a)): a semantic repeat of an unfinished attempt is asked about.
//
// REQUIRES the K-1 branch (side records first, success last; `fixtures/an-engine-killed-before-its-success-write-worker.ts`
// counts on that order); on an older order the setup cell fails on "the semantic record is written before the success".
//
// Scenario (real Postgres, real processes, SIGKILL of an exact pid): A runs `pay` (sideEffect, semantic identity, an
// honest recover()); the process is SIGKILLed before the k-th journal write after the body returned, for every k after
// the semantic record's write up to the success write. Then: is the call listed; B (another run, the same thread, the
// same work in other words); "it ran" (declareInDoubtDone); B2. Asserted exactly as the K-1 cell asserted it:
// SIGKILL, one effect after A, listed, blocking, effects still 1 after B, "it ran" accepted, B2 met as after a normal
// success and does not run.
//
// PROPOSED SURFACE: none beyond today's API.
import { describe, it, expect, afterAll } from 'vitest';
import { mkdtempSync, rmSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDatabaseSync, dropDatabaseSync, helperPool } from '../../../test/support/pg-admin.js';
import { PostgresStorage } from '../src/postgres-storage.js';
import { declareInDoubtDone } from '../src/index.js';
import { runProcess, observe } from './outcome-unknown/harness.js';

const here = dirname(fileURLToPath(import.meta.url));
const WORKER = join(here, 'fixtures', 'an-engine-killed-before-its-success-write-worker.ts');
const EFFECTS = 'engine_success_kill_effects';
const PG = process.env.GNL_PG_URL;
const RESOURCE = 'u-aa2';
const LAYER = 'semantic';
const ACTION = 'suspend';
const THREAD = 'th-aa2';

const cleanups: Array<() => void> = [];
afterAll(() => { for (const c of cleanups.reverse()) { try { c(); } catch { /* best effort */ } } });

let seq = 0;
type Db = { url: string; dir: string };
function freshDb(): Db {
  const name = `k12_semkill_${process.pid}_${Date.now().toString(36)}_${seq++}`;
  const dir = mkdtempSync(join(tmpdir(), 'gnl-k12-semkill-'));
  const rmDir = () => rmSync(dir, { recursive: true, force: true });
  let url: string;
  try { url = createDatabaseSync(name); } catch (e) { rmDir(); throw e; }
  cleanups.push(() => { rmDir(); dropDatabaseSync(name); });
  return { url, dir };
}

interface Trace { kind: string; keys: string[]; side: boolean; success: boolean }
let fileSeq = 0;
async function turn(db: Db, o: { runId: string; ref: string; crash: boolean; killAfterBody?: number }) {
  const result = join(db.dir, `r-${fileSeq++}.json`);
  const trace = join(db.dir, `t-${fileSeq++}.jsonl`);
  const e = await runProcess(WORKER, { db: db.url, resourceId: RESOURCE, layer: LAYER, action: ACTION, threadId: THREAD, start: true, result, trace, recoverLog: join(db.dir, 'recover.log'), ...o }, result);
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
async function withStorage<T>(db: Db, f: (s: PostgresStorage) => Promise<T>): Promise<T> {
  const storage = new PostgresStorage({ connectionString: db.url });
  (storage as any).pool?.on?.('error', () => {});
  try { return await f(storage); } finally { await storage.close?.().catch(() => {}); }
}
const normalise = (v: unknown, runIds: string[]): any =>
  JSON.parse(
    runIds.reduce((s, r, i) => s.split(r).join(i === 0 ? '<A>' : '<B>'), JSON.stringify(v ?? null))
      .replace(/call-[\w.\-<>]+/g, '<call>')
      .replace(/\(?just now\)?|\d+\s*(?:ms|s|sec\w*|min\w*|h|hours?)\s+ago/g, '<when>'),
  );
const textOf = (b: unknown): string => JSON.stringify(b);
const bTurn = async (db: Db, runId: string, runIds: string[]) => {
  const t = await turn(db, { runId, ref: 'order 42', crash: false });
  return normalise(t.result ?? { noResult: t.stderr.slice(-300) }, runIds);
};

interface Killed { k: number; signal: string | null; effectsAfterA: number; listed: boolean; blocking: boolean; b: any; effectsAfterB: number; ran?: string; b2?: any; effectsAfterB2?: number }

async function killedAt(k: number): Promise<Killed> {
  const db = freshDb(); const tag = `k12-sem-k${k}`;
  const A = `${tag}-a`, B = `${tag}-b`, B2 = `${tag}-c`;
  const died = await turn(db, { runId: A, ref: 'Order 0042', crash: false, killAfterBody: k });
  const seen = await observe(db, A);
  const call = seen.pending.inDoubt.find((c) => c.runId === A);
  const effectsAfterA = await effects(db);
  const b = await bTurn(db, B, [A, B]);
  const out: Killed = { k, signal: died.signal, effectsAfterA, listed: !!call, blocking: seen.pending.blocking, b, effectsAfterB: await effects(db) };
  if (call) {
    await withStorage(db, async (st) => { out.ran = String(await declareInDoubtDone(st.runs as any, call, { by: 'operator' })); });
    out.b2 = await bTurn(db, B2, [A, B2]);
    out.effectsAfterB2 = await effects(db);
  }
  return out;
}

const MAX_POINTS = 8;

describe.skipIf(!PG)('K-12 · a semantic record standing over an engine killed before its success write: a semantic repeat does not run', () => {
  let ctlB: any; let writes: Trace[] = []; let successAt = -1;
  const killed: Killed[] = [];
  const sequence = () => writes.map((w, i) => `#${i} ${w.kind} ${w.keys.join(',')}${w.side ? ' [side]' : ''}${w.success ? ' [success]' : ''}`).join(' | ');

  it('setup: the control, the engine write order after the body, the world where the semantic record stands over an open call', async () => {
    const db = freshDb();
    const t = await turn(db, { runId: 'k12-sem-ctl-a', ref: 'Order 0042', crash: false });
    if (!t.result?.ok || t.result.text !== 'paid') throw new Error(`setup: the normal run did not succeed: ${textOf(t.result)} ${t.stderr.slice(-400)}`);
    writes = t.writes;
    ctlB = await bTurn(db, 'k12-sem-ctl-b', ['k12-sem-ctl-a', 'k12-sem-ctl-b']);
    successAt = writes.findIndex((w) => w.success);
    console.log(`[k12-semkill] write order after the body: ${sequence()}`);
    // RETIRED (kararlar-ek.md ~4927, R29 / AD2 / T5): "the semantic record is written before the success (K-1 order)" is no
    // longer a write order. A call-mode call's semantic row is claimed provisional BEFORE its body, and its final form lands in
    // the same store op as the success (`toolCalls.endCall`), so the torn window is gone. The kill is the nearest real moment:
    // the body returned, right before that endCall. What B must meet is unchanged: A's semantic record standing over an OPEN call.
    expect(successAt, `the engine writes the call's success once, after its body; got ${sequence()}`).toBeGreaterThanOrEqual(0);
    expect(writes[successAt]?.side, `the success op carries the call's side rows (the semantic row among them); got ${sequence()}`).toBe(true);
    expect(successAt).toBeLessThan(MAX_POINTS);
    expect(await effects(db), 'control: the repeat after a normal success must not run the body').toBe(1);
    const ks = [successAt]; // before the success op: the semantic row stands (provisional) over the open call
    for (const k of ks) killed.push(await killedAt(k));
    for (const x of killed) console.log(`[k12-semkill] KILL#${x.k} signal=${x.signal} listed=${x.listed} b=${textOf(x.b)} effectsB=${x.effectsAfterB} b2=${textOf(x.b2)} effectsB2=${x.effectsAfterB2}`);
  }, 600_000);

  for (let k = 0; k < MAX_POINTS; k++) {
    it(`kill before write #${k} after the body, the semantic record standing over the open call: B does not run; "it ran" then B2 as after a normal success`, (ctx) => {
      const x = killed.find((e) => e.k === k);
      if (!x) return ctx.skip();
      const trail = `engine writes (normal run): ${sequence()}`;
      expect(x.signal, `the owner was meant to die by SIGKILL at point ${k}`).toBe('SIGKILL');
      expect(x.effectsAfterA, 'the body ran once before the kill').toBe(1);
      expect(x.listed, `the success was not written, so pendingWork must list the call.\n  ${trail}`).toBe(true);
      expect(x.blocking, 'an open call blocks a shutdown').toBe(true);
      expect(x.effectsAfterB, `B ran its body over a call whose effect landed.\n  got: ${textOf(x.b)}\n  ${trail}`).toBe(1);
      expect(x.ran, '"it ran" over the listed call').toBe('true');
      expect(x.effectsAfterB2, 'B2, after "it ran", ran the body').toBe(1);
      expect(x.b2, `after "it ran", B2 must be met as after a normal success.\n  control: ${textOf(ctlB)}\n  got:     ${textOf(x.b2)}\n  ${trail}`).toEqual(ctlB);
    });
  }
});
