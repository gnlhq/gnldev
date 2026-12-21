// R17 — a call that recover() settled is as visible to later duplicate checks as a call that ran.
//
// When a takeover finds a side-effecting call whose process died after its effect, the tool's recover()
// says "it happened" and the call's success record is written from that answer, BEFORE the gates run.
// The normal success path also writes the dedup SIDE records of the call (the thread's duplicate marker,
// the semantic record, the cross-channel id, the cross-run window record). A call settled by recover()
// must leave the same ones, or the same work issued again in another run is not recognised as a repeat.
//
// Scenario (real Postgres, real processes): a `sideEffect: true` tool `pay` with a recover() that looks
// the effect up in a table.
//   A. normal:   one process runs the call; it succeeds.
//   B. recovered: one process runs the call and is killed (SIGKILL of its own pid) right after the effect;
//                 a healthy process takes the run over and recover() settles the call (no second effect).
// Two configurations, each run as A and B:
//   'thread'  sideEffectDuplicates { action: 'suspend', scope: 'thread', semantic } + semanticIdentity
//             (the thread marker, the semantic record, the cross-channel id)
//   'window'  idempotencyWindow: 'cross-run' (the cross-run window record) + sideEffectDuplicates suspend
// Compared: (1) the set of journal keys the two runs left, ids normalised; (2) what the same work does
// when another run on the same thread issues it (same question / same deduplicated answer, no new effect).
//
// PROPOSED SURFACE: none beyond today's API.
import { windowLabelsOnStore } from './store-window-rows.js';
import { threadMarkersOnStore, semRecordsOnStore, xidRowsOnStore } from './store-side-rows.js';
import { describe, it, expect, afterAll } from 'vitest';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDatabaseSync, dropDatabaseSync, helperPool } from '../../../test/support/pg-admin.js';
import { PostgresStorage } from '../src/postgres-storage.js';
import { runProcess } from './outcome-unknown/harness.js';

const here = dirname(fileURLToPath(import.meta.url));
const WORKER = join(here, 'fixtures', 'recover-settled-dedup-worker.ts');
const EFFECTS = 'recover_settled_effects';
const PG = process.env.GNL_PG_URL;

const cleanups: Array<() => void> = [];
afterAll(() => { for (const c of cleanups.reverse()) { try { c(); } catch { /* best effort */ } } });

let seq = 0;
function freshDb(): { url: string; dir: string } {
  const name = `k1_r17_${process.pid}_${Date.now().toString(36)}_${seq++}`;
  const dir = mkdtempSync(join(tmpdir(), 'gnl-r17-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  let url: string;
  try { url = createDatabaseSync(name); } catch (e) { rmSync(dir, { recursive: true, force: true }); throw e; }
  cleanups.push(() => dropDatabaseSync(name));
  return { url, dir };
}

type Scenario = 'thread' | 'window';
let turnSeq = 0;
function turn(db: { url: string; dir: string }, o: { scenario: Scenario; runId: string; start: boolean; crash: boolean }) {
  const result = join(db.dir, `turn-${turnSeq++}.json`);
  return runProcess(WORKER, { db: db.url, threadId: 'th-r17', resourceId: 'u-r17', result, ...o }, result);
}

async function effects(db: { url: string }): Promise<number> {
  const pool = helperPool(db.url);
  try {
    await pool.query(`CREATE TABLE IF NOT EXISTS ${EFFECTS} (id bigserial PRIMARY KEY, pid int NOT NULL)`);
    return Number((await pool.query(`SELECT count(*)::int AS n FROM ${EFFECTS}`)).rows[0].n);
  } finally { await pool.end(); }
}

/** Every entry key of every run the store holds (`<run>:<kind>:…`, as `readRun` gives them): what `listKeys('')` listed of the runs. */
async function runKeysOnStore(runs: { listRuns(q?: object): Promise<unknown>; readRun(id: string): Promise<Array<{ key: string }>> }): Promise<string[]> {
  const page = (await runs.listRuns({ limit: 1000 })) as Array<{ runId: string }> | { items: Array<{ runId: string }> };
  const out: string[] = [];
  for (const r of Array.isArray(page) ? page : page.items) for (const e of await runs.readRun(r.runId)) out.push(e.key);
  return out;
}

/** Every key the store holds, with the run ids and call ids of this scenario normalised. */
async function keysOf(db: { url: string }, runIds: string[]): Promise<string[]> {
  const storage = new PostgresStorage({ connectionString: db.url });
  (storage as any).pool?.on?.('error', () => {});
  try {
    const keys = await runKeysOnStore(storage.runs);
    // The dedup records are the store's rows, each named as its journal key was (a thread's duplicate marker `xthr:<thread>:dup-…`,
    // a semantic record `xthr:<thread>:sem-…`, a cross-channel id `xid:…`, the window's `xrun:args-<tool>-…`), one label per row.
    const named: string[] = [];
    (await threadMarkersOnStore(storage.runs, 'th-r17', 'pay')).forEach((_m, i) => named.push(`xthr:th-r17:dup-pay-${i}`));
    (await semRecordsOnStore(storage.runs, 'th-r17', 'pay')).forEach((_r, i) => named.push(`xthr:th-r17:sem-pay-${i}`));
    for (let i = 0; i < await xidRowsOnStore(storage.runs, 'u-r17'); i++) named.push(`xid:u-r17:${i}`);
    return [...keys, ...(await windowLabelsOnStore(storage.runs)), ...named].map((k) => runIds.reduce((s, r, i) => s.split(`call-${r}`).join(`<call${i + 1}>`).split(r).join(`<run${i + 1}>`), k)).sort();
  } finally { await storage.close?.().catch(() => {}); }
}

/** Dedup records are the ones that are not the run's own bookkeeping (`<run1>:...`) — window, thread and id records. */
const dedupKeys = (keys: string[]): string[] => keys.filter((k) => !k.startsWith('<run1>') && !k.startsWith('<run2>'));

interface World { db: { url: string; dir: string }; keys: string[]; second: any; effectsAfterFirst: number; effectsAfterSecond: number; firstText: string | undefined }

async function world(scenario: Scenario, how: 'normal' | 'recovered'): Promise<World> {
  const db = freshDb();
  const first = `r17-${how === 'normal' ? 'n' : 'c'}1`;
  const second = `r17-${how === 'normal' ? 'n' : 'c'}2`;
  let firstText: string | undefined;
  if (how === 'normal') {
    const t = await turn(db, { scenario, runId: first, start: true, crash: false });
    if (!t.result?.ok) throw new Error(`setup: the normal run failed: ${JSON.stringify(t.result)} ${t.stderr.slice(-400)}`);
    firstText = t.result.text;
  } else {
    const died = await turn(db, { scenario, runId: first, start: true, crash: true });
    if (died.signal !== 'SIGKILL') throw new Error(`setup: the first process was meant to die inside the body: ${JSON.stringify(died.result)} ${died.stderr.slice(-400)}`);
    const took = await turn(db, { scenario, runId: first, start: false, crash: false });
    if (!took.result?.ok) throw new Error(`setup: the takeover failed: ${JSON.stringify(took.result)} ${took.stderr.slice(-400)}`);
    firstText = took.result.text;
  }
  const effectsAfterFirst = await effects(db);
  const keys = await keysOf(db, [first, second]);
  // The same work, again, from ANOTHER run on the same thread. A healthy process; its body must not run.
  const again = await turn(db, { scenario, runId: second, start: true, crash: false });
  const effectsAfterSecond = await effects(db);
  return { db, keys, second: normalise(again.result, [first, second]), effectsAfterFirst, effectsAfterSecond, firstText };
}

const normalise = (v: unknown, runIds: string[]): unknown =>
  JSON.parse(runIds.reduce((s, r, i) => s.split(`call-${r}`).join(`<call${i + 1}>`).split(r).join(`<run${i + 1}>`), JSON.stringify(v ?? null)));

describe.skipIf(!PG)('a call settled by recover() is seen by later duplicate checks', () => {
  for (const scenario of ['thread', 'window'] as const) {
    describe(`configuration '${scenario}'`, () => {
      let normal: World;
      let recovered: World;
      it('setup: recover() settles the call without a second effect, and the normal call ran once', async () => {
        normal = await world(scenario, 'normal');
        recovered = await world(scenario, 'recovered');
        expect(normal.effectsAfterFirst).toBe(1);
        expect(normal.firstText).toBe('paid');
        expect(recovered.effectsAfterFirst, 'recover() said the effect landed: the body must not run again').toBe(1);
        expect(recovered.firstText).toBe('paid');
      }, 180_000);

      it('the dedup records of the settled call are the same SET as those of a call that ran', () => {
        const want = dedupKeys(normal.keys);
        const got = dedupKeys(recovered.keys);
        const kinds = scenario === 'thread' ? ['xthr:th-r17:dup-', 'xthr:th-r17:sem-', 'xid:'] : ['xrun:args-pay-'];
        for (const kind of kinds) {
          expect(want.some((k) => k.startsWith(kind)), `the configuration must make the normal path write a '${kind}' record, or this test compares nothing`).toBe(true);
        }
        expect(got, `a call settled by recover() left a different set of dedup records than the same call run normally.\n  normal:    ${JSON.stringify(want)}\n  recovered: ${JSON.stringify(got)}`).toEqual(want);
      });

      it('the same work from another run is met the same way after a settled call as after a call that ran', () => {
        expect(normal.effectsAfterSecond, 'control: the repeat after a normal call must not run the body').toBe(1);
        expect(recovered.effectsAfterSecond, 'the repeat after a recover()-settled call ran the body again (a second effect)').toBe(normal.effectsAfterSecond);
        expect(recovered.second, `the repeat was answered differently.\n  normal:    ${JSON.stringify(normal.second)}\n  recovered: ${JSON.stringify(recovered.second)}`).toEqual(normal.second);
      });
    });
  }
});
