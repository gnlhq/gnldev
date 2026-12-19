// X4 (D4) — THE CALL'S OWN RECORD IS THE TRUTH; a duplicate side record (thread marker, cross-channel id, semantic
// record) is an index that names its call. Two scenarios next to the strict T5 file
// (a-settler-killed-mid-write-leaves-one-of-two-states.test.ts, which is X4 (c)):
//
//  (a) RACE. Two opposite answers to one call in doubt run in processes of their own: the "it ran" settler lists the
//      call and is HELD (a file latch in the settler process) before its first journal write; the "it did not run"
//      settler completes; the held settler is released. Afterwards the same work from another run (B) must be met as
//      after a call that did NOT run: no "already succeeded", no prior output. Control: only "it did not run", no race.
//      A side record whose call record says "settled as not run" is stale: ignored (and removed); B is met as the
//      control's B and the effect counts are the same.
//  (b) RETENTION (sibling, GREEN today): the call's record is removed (purgeRun of A) while its side record is still
//      alive. A call record that no longer exists leaves the side record speaking as today: B does not run the body.
//
// Real Postgres, real processes (A, each settler and each B run in a process of their own).
// PROPOSED SURFACE: none beyond today's API.
import { describe, it, expect, afterAll } from 'vitest';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDatabaseSync, dropDatabaseSync, helperPool } from '../../../test/support/pg-admin.js';
import { PostgresStorage } from '../src/postgres-storage.js';
import { purgeRun } from '../src/index.js';
import { runProcess, observe, TSX_LOADER, sleep } from './outcome-unknown/harness.js';
import { spawnFixtureEnv } from './fixtures/watchdog.js';

const here = dirname(fileURLToPath(import.meta.url));
const WORKER = join(here, 'fixtures', 'person-answered-dedup-worker.ts');
const SETTLER = join(here, 'fixtures', 'settler-killed-mid-write-worker.ts');
const EFFECTS = 'person_answered_effects';
const PG = process.env.GNL_PG_URL;
const RESOURCE = 'u-x4';

const cleanups: Array<() => void> = [];
afterAll(() => { for (const c of cleanups.reverse()) { try { c(); } catch { /* best effort */ } } });

let seq = 0;
type Db = { url: string; dir: string };
function freshDb(): Db {
  const name = `k1_x4_${process.pid}_${Date.now().toString(36)}_${seq++}`;
  const dir = mkdtempSync(join(tmpdir(), 'gnl-x4-'));
  const rmDir = () => rmSync(dir, { recursive: true, force: true });
  let url: string;
  try { url = createDatabaseSync(name); } catch (e) { rmDir(); throw e; }
  cleanups.push(() => { rmDir(); dropDatabaseSync(name); });
  return { url, dir };
}

type Layer = 'thread' | 'xid' | 'semantic';
type Action = 'suspend' | 'skip';
let fileSeq = 0;
const resultFile = (db: Db) => join(db.dir, `r-${fileSeq++}.json`);
function turn(db: Db, o: { layer: Layer; action: Action; runId: string; threadId: string; ref: string; start: boolean; crash: boolean }) {
  const result = resultFile(db);
  return runProcess(WORKER, { db: db.url, resourceId: RESOURCE, result, ...o }, result);
}
function settle(db: Db, o: { runId: string; how: 'done' | 'notdone'; pause?: boolean; paused?: string; go?: string }) {
  const result = resultFile(db);
  return runProcess(SETTLER, { db: db.url, result, ...o }, result);
}
/** A settler that is NOT awaited to its end: the handle lets the test release it later. */
function heldSettler(db: Db, o: { runId: string; paused: string; go: string }) {
  const result = resultFile(db);
  const child = spawn(process.execPath, ['--import', TSX_LOADER, SETTLER, JSON.stringify({ db: db.url, result, runId: o.runId, how: 'done', pause: true, paused: o.paused, go: o.go })], { stdio: ['ignore', 'ignore', 'pipe'], env: spawnFixtureEnv() });
  let stderr = ''; child.stderr!.on('data', (d) => { stderr += String(d); });
  const done = new Promise<{ signal: string | null; result: any; stderr: string }>((resolve) =>
    child.once('exit', (_c, signal) => resolve({ signal, result: existsSync(result) ? JSON.parse(readFileSync(result, 'utf8')) : undefined, stderr: stderr.slice(-300) })));
  return { pid: child.pid!, done };
}
async function waitFor(f: () => boolean, what: string, ms = 40_000) {
  const end = Date.now() + ms;
  while (!f()) { if (Date.now() > end) throw new Error(`timed out waiting for ${what}`); await sleep(50); }
}

async function effects(db: Db): Promise<number> {
  const pool = helperPool(db.url);
  try {
    await pool.query(`CREATE TABLE IF NOT EXISTS ${EFFECTS} (id bigserial PRIMARY KEY, pid int NOT NULL)`);
    return Number((await pool.query(`SELECT count(*)::int AS n FROM ${EFFECTS}`)).rows[0].n);
  } finally { await pool.end(); }
}

const planOf = (layer: Layer) => ({
  threadA: 'th-x4',
  threadB: layer === 'xid' ? 'th-x4-other' : 'th-x4',
  refA: layer === 'semantic' ? 'Order 0042' : 'F-9',
  refB: layer === 'semantic' ? 'order 42' : 'F-9',
});
const normalise = (v: unknown, runIds: string[]): any =>
  JSON.parse(
    runIds.reduce((s, r, i) => s.split(r).join(i === 0 ? '<A>' : '<B>'), JSON.stringify(v ?? null))
      .replace(/call-[\w.\-<>]+/g, '<call>')
      // Every relative time the question text gives (question-text.ts `ago`: "just now", "N min ago", "N h ago", "N d ago"),
      // the parentheses around it kept, so "(just now)" and "(1 min ago)" normalise alike.
      .replace(/just now|\d+\s*(?:ms|s|sec\w*|min\w*|h|hours?|d|days?)\s+ago/g, '<when>'),
  );
const textOf = (b: unknown): string => JSON.stringify(b);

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

interface Out { held?: any; notDone: any; listedAfter: boolean; b: any; effectsAfterB: number }
/** A dies; (race) the "it ran" settler is held, "it did not run" completes, the held one is released; then B. */
async function opposite(layer: Layer, action: Action, race: boolean): Promise<Out> {
  const db = freshDb(); const tag = `x4-${layer}-${action}-${race ? 'race' : 'ctl'}`;
  const A = `${tag}-a`, B = `${tag}-b`;
  await aDies(db, layer, action, A);
  let held: any;
  let h: ReturnType<typeof heldSettler> | undefined;
  const paused = join(db.dir, 'paused'), go = join(db.dir, 'go');
  if (race) {
    h = heldSettler(db, { runId: A, paused, go });
    await waitFor(() => existsSync(paused), 'the "it ran" settler to be held before its first write');
  }
  const nd = await settle(db, { runId: A, how: 'notdone' });
  if (!nd.result?.listed || nd.result.settled !== 'true') throw new Error(`setup: "it did not run" did not settle: ${textOf(nd.result)} ${nd.stderr.slice(-300)}`);
  if (h) {
    const { writeFileSync } = await import('node:fs');
    writeFileSync(go, 'go');
    const r = await h.done;
    if (r.signal !== null) throw new Error(`setup: the held settler died: ${r.signal} ${r.stderr}`);
    held = r.result;
  }
  const listedAfter = (await observe(db, A)).pending.inDoubt.some((c) => c.runId === A);
  const b = await bTurn(db, layer, action, B, [A, B]);
  return { held, notDone: nd.result.settled, listedAfter, b, effectsAfterB: await effects(db) };
}

describe.skipIf(!PG)('X4 (a): opposite answers racing leave the call met as a call that did not run', () => {
  for (const layer of ['thread', 'xid', 'semantic'] as const) {
    for (const action of ['suspend', 'skip'] as const) {
      if (layer === 'semantic' && action === 'skip') continue;
      describe(`layer '${layer}', action '${action}'`, () => {
        let control: Out; let raced: Out;
        it('setup: the "it did not run" control (no race) and the race', async () => {
          [control, raced] = await Promise.all([opposite(layer, action, false), opposite(layer, action, true)]);
        }, 300_000);
        it('B after the race is met exactly as after "it did not run" alone: no "already succeeded", no prior output', () => {
          const t = `held settler said: ${textOf(raced.held)}`;
          expect(textOf(raced.b), `B must not be told the call already succeeded.\n  ${t}`).not.toMatch(/already succeeded|already completed|\"output\"|declaredDone/);
          expect(raced.effectsAfterB, `effects after B must equal the "did not run" control's (${control.effectsAfterB}).\n  ${t}`).toBe(control.effectsAfterB);
          expect(raced.b, `B was met differently from a call that did not run.\n  control: ${textOf(control.b)}\n  got:     ${textOf(raced.b)}\n  ${t}`).toEqual(control.b);
          expect(raced.listedAfter, 'whether the call is still listed after the race must equal the control\'s').toBe(control.listedAfter);
        });
      });
    }
  }
});

describe.skipIf(!PG)('X4 (b): a call record removed by retention leaves the side record speaking as today', () => {
  for (const layer of ['thread', 'xid', 'semantic'] as const) {
    for (const action of ['suspend', 'skip'] as const) {
      if (layer === 'semantic' && action === 'skip') continue;
      it(`layer '${layer}', action '${action}': A succeeded, A's records are purged, B does not run the body`, async () => {
        const db = freshDb(); const tag = `x4b-${layer}-${action}`;
        const A = `${tag}-a`, B = `${tag}-b`; const p = planOf(layer);
        const ok = await turn(db, { layer, action, runId: A, threadId: p.threadA, ref: p.refA, start: true, crash: false });
        expect(ok.result?.text, `setup: A must succeed: ${textOf(ok.result)}`).toBe('paid');
        const storage = new PostgresStorage({ connectionString: db.url });
        (storage as any).pool?.on?.('error', () => {});
        try { await purgeRun(storage.runs as any, A); } finally { await storage.close?.().catch(() => {}); }
        const gone = (await observe(db, A)).status;
        expect(gone, 'setup: the run list must no longer hold A').toBeUndefined();
        const b = await bTurn(db, layer, action, B, [A, B]);
        expect(await effects(db), `B ran the body although the side record outlived the call record.\n  got: ${textOf(b)}`).toBe(1);
        // Under 'suspend' the duplicate is held for a person (interrupts); under 'skip' the body is skipped (the model's
        // reply is the mock's own "paid" either way), so only the effect count tells there.
        if (action === 'suspend') expect(b?.interrupts?.length, `B is met as a duplicate held for a person: ${textOf(b)}`).toBeGreaterThan(0);
      }, 120_000);
    }
  }
});
