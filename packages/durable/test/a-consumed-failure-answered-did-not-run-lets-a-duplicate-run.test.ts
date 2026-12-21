// Ruling Y1, second case (K-1 round 6; X4(a), W2): a call that will NEVER run again - here a consumed failure (R31/T1:
// the call failed, the model saw the error, a later model step was recorded) - answered "it did not run" removes its
// duplicate side records at the answer, and a duplicate (another run, the same work) RUNS, exactly as after a call that
// did not run: the body runs once for B; B is not told "already succeeded" and not told "has not finished".
// (The first case - a call its own run will still attempt - keeps its marker; it is the existing controls' business.)
//
// The world: a run written by 0.18.0 (fixtures/a-consumed-failure-dedup-journal-018-pg.json, generated on main @ 7cfef901
// by ONE turn of fixtures/a-consumed-failure-dedup-worker.ts, a copy of the T1 worker whose `payCard` is declared for the
// duplicate layers: thread marker + cross-channel id). `payCard` (sideEffect) threw once, step 2 paid by bank, `ship`
// waits on its approval. The branch's `pendingWork` lists payCard in doubt (R20); the person answers "it did not run"
// (declareInDoubtNotDone); then B (another run, same order) issues payCard. Layers: 'thread' (B in the same thread),
// 'xid' (B in another thread); actions 'suspend' and 'skip'.
//
// Which world: the 0.18 journal, not the branch's own R31 path - on this branch a side-effecting throw asks recover() and
// then the run waits, so no run of the branch consumes such a failure. Measured on the generated journal: 0.18 itself
// already marked both side records `released` when the body threw (the duplicate check does not hold a released
// marker), so this cell pins what the person's answer must not undo: no side record that still names the call as
// open, and a duplicate that runs. For the case where the markers DO still stand (a kill between the call's failed
// record and the release leaves that), a second group restores the same journal with the release stripped from both
// side records: a manufactured but reachable state, the one the answer must clean up (the kill worlds are T5's).
//
// Real things: one real OS process per turn (exact pid, node --import tsx), real Postgres (GNL_PG_URL), effects are
// lines in a file. PROPOSED SURFACE: none beyond today's API.
import { describe, it, expect, afterEach } from 'vitest';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFileSync, writeFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { createDatabaseSync } from '../../../test/support/pg-admin.js';
import { PG_BASE, runProcess, type Exit } from './outcome-unknown/harness.js';
import { PostgresStorage } from '../src/postgres-storage.js';
import { restore018Upgraded } from './legacy-018-pg.js';
import { sideRowsSnapshot } from './store-side-rows.js';

const here = dirname(fileURLToPath(import.meta.url));
const WORKER = join(here, 'fixtures', 'a-consumed-failure-dedup-worker.ts');
const T = { timeout: 120_000 };
const pgPath = createRequire(join(here, '..', 'package.json')).resolve('pg');

interface Env { name: string; url: string; dir: string; effects: string }
const envs: Env[] = [];
let seq = 0;
afterEach(() => {
  for (const e of envs.splice(0)) {
    rmSync(e.dir, { recursive: true, force: true });
    try {
      execFileSync(process.execPath, ['-e', 'const pg=require(process.argv[1]);const c=new pg.Client({connectionString:process.env.GNL_PG_URL});c.connect().then(()=>c.query("DROP DATABASE IF EXISTS "+process.argv[2])).then(()=>c.end(),(e)=>{console.error(e.message);process.exit(1)})', pgPath, e.name], { stdio: 'pipe' });
    } catch { /* best effort */ }
  }
});
function newEnv(): Env {
  const name = `t6k1_y146c_${process.pid}_${Date.now().toString(36)}_${seq++}`;
  const dir = mkdtempSync(join(tmpdir(), 'gnl-y146c-'));
  const url = createDatabaseSync(name);
  const env = { name, url, dir, effects: join(dir, 'effects.log') };
  envs.push(env);
  return env;
}

function turn(env: Env, runId: string, o: { action: 'suspend' | 'skip'; dupThread?: string; dupRunId?: string; ops: string[] }): Promise<Exit> {
  const result = join(env.dir, `turn-${seq++}.json`);
  return runProcess(WORKER, { db: env.url, runId, threadId: 'th-y1', resourceId: 'u-y1', effects: env.effects, result, ...o }, result);
}
const logOf = (x: Exit, what: string): any[] => {
  expect(x.result?.log, `${what}: the worker returned a result: ${x.stderr.slice(-300)}`).toBeDefined();
  return x.result.log;
};

/**
 * `unreleased`: the duplicate side records are restored as if the release 0.18 wrote at the throw had not landed (a
 * manufactured state: the markers still stand for the call). How it is reached: 0.18 gives the markers back in a write
 * of its own AFTER the failure record (attempt.ts releaseHeldDup / xid.ts releaseXid, a compare-and-set each), so a
 * process killed between the failure record and those give-backs leaves exactly this state (ruling Z2).
 */
async function restore018(env: Env, unreleased: boolean): Promise<string> {
  const fx = JSON.parse(readFileSync(join(here, 'fixtures', 'a-consumed-failure-dedup-journal-018-pg.json'), 'utf8')) as { runId: string; effects: string; seen: string; tables: Record<string, Array<Record<string, unknown>>> };
  writeFileSync(env.effects, fx.effects);
  writeFileSync(`${env.effects}.seen`, fx.seen);
  if (unreleased) {
    for (const row of fx.tables.gnl_run_journal!) {
      if (/^xthr:/.test(String(row.key))) row.value = String(row.value).replace(/,"released":true/, '');
      // 0.18 gives the cross-channel id back by writing ONE record over it (`identity: {}`, `amounts: {}`, `released: true`; xid.ts
      // releaseXid), so dropping the flag alone leaves a record no 0.18 process ever held: its identity is blank, and the key's digest
      // is the real identity's. The state before the release is the record as 0.18 wrote it at the claim: the worker's
      // `semanticIdentity` keys (`order`, normalised) and amount fields (`amount`) — the identity whose digest is the key's.
      if (/^xid:/.test(String(row.key))) {
        const rec = JSON.parse(String(row.value)) as { json: Record<string, unknown> };
        delete rec.json.released;
        rec.json.identity = { order: 'a-1' };
        rec.json.amounts = { amount: 50 };
        row.value = JSON.stringify(rec);
      }
    }
  }
  // The real 0.18 PostgresStorage makes the 0.18 tables, the captured rows go in, today's upgrade() serves them.
  await restore018Upgraded(env.url, { tables: fx.tables });
  return fx.runId;
}
const n = (env: Env, w: string) => (existsSync(env.effects) ? readFileSync(env.effects, 'utf8').split('\n').filter((l) => l.startsWith(`${w} `)).length : 0);
/** Duplicate side records (thread marker `xthr:`, cross-channel id `xid:`) that still name the call as OPEN (not released), serialized. */
async function openSideRecords(env: Env): Promise<string[]> {
  const storage = new PostgresStorage({ connectionString: env.url });
  (storage as any).pool?.on?.('error', () => {});
  try {
    const rows = await sideRowsSnapshot(storage.runs);
    return Object.entries(rows)
      .filter(([, r]) => (r.kind === 'dup' || r.kind === 'xid') && r.state !== 'released' && r.state !== 'erased' && JSON.stringify(r, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)).includes('call-card'))
      .map(([k, r]) => `${k} ${JSON.stringify(r, (_x, v) => (typeof v === 'bigint' ? v.toString() : v))}`);
  } finally { await storage.close?.().catch(() => {}); }
}

describe.skipIf(!PG_BASE)('Y1 · a consumed failure (0.18 journal) answered "it did not run": the side records are gone and a duplicate runs', () => {
  for (const unreleased of [false, true]) for (const layer of ['thread', 'xid'] as const) {
    for (const action of ['suspend', 'skip'] as const) {
      it(`${unreleased ? 'markers still standing for the call (the release did not land)' : 'markers as 0.18 left them (released at the throw)'}, layer '${layer}', action '${action}': B runs payCard's body once; B is not told "already succeeded" nor "has not finished"; no open side record names the call`, T, async () => {
        const env = newEnv();
        const runId = await restore018(env, unreleased);
        expect({ bodies: n(env, 'payCard-body'), card: n(env, 'card-charged'), bank: n(env, 'bank-charged') }, 'setup: what 0.18 left').toEqual({ bodies: 1, card: 0, bank: 1 });
        const p = logOf(await turn(env, runId, { action, ops: ['pending'] }), 'pending')[0];
        expect(p.r.inDoubt.some((c: string) => c.startsWith('call-card')), `setup: payCard is listed in doubt (R20); ${JSON.stringify(p)}`).toBe(true);
        // Setup, read BEFORE the answer (AA4): in the unreleased world the restored side records still stand for the call.
        if (unreleased) {
          const standing = await openSideRecords(env);
          expect(standing.length, 'setup: the restored side records stand for the call before the answer').toBeGreaterThan(0);
          // Both layers' rows: the upgrade names the cross-channel id only when its identity's digest is the key's (a blank-identity record would be dropped).
          expect(standing.some((r) => r.startsWith('xid ')), `setup: the cross-channel id stands for the call before the answer: ${standing.join(' | ')}`).toBe(true);
        }
        const answered = logOf(await turn(env, runId, { action, ops: ['answer-notdone'] }), 'answer')[0];
        expect(answered.r.ok, `setup: the answer was recorded; ${JSON.stringify(answered)}`).toBe(true);
        const open = await openSideRecords(env);
        expect(open, `the answer left a duplicate side record that still names the call as open:\n${open.join('\n')}`).toEqual([]);
        const b = logOf(await turn(env, runId, { action, dupRunId: `y1-b-${layer}-${action}`, dupThread: layer === 'thread' ? 'th-y1' : 'th-y1-other', ops: ['dup'] }), 'duplicate')[0];
        const say = JSON.stringify(b.r);
        console.log(`[y1] ${unreleased ? 'unreleased' : 'as-0.18'} ${layer}/${action} bodies=${n(env, 'payCard-body')} card=${n(env, 'card-charged')} B=${say.slice(0, 300)}`);
        expect(b.r.ok, `B's run finished (it did not suspend or fail on a stale marker): ${say}`).toBe(true);
        expect(say, 'B was told the work already succeeded').not.toMatch(/already succeeded|already (?:ran|done|paid)/i);
        expect(say, 'B was told the earlier call has not finished').not.toMatch(/has not finished|started earlier|may have run/i);
        expect(n(env, 'payCard-body'), 'B ran the body once (bodies: the 0.18 one + B\'s)').toBe(2);
        expect(n(env, 'card-charged'), 'B charged the card once').toBe(1);
      });
    }
  }
});
