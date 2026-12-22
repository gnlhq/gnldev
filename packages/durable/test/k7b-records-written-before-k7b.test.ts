// K-7b — runs whose records were written BEFORE K-7b (0.18.0 + K-7a, commit 2cf7b992): no false warning.
//
// The store `test/k7b/fixtures/base-2cf7b992.db` was written by that code (generator `test/k7b/make-base-store.ts`,
// definitions `test/k7b/base-defs.ts`). Measured in it:
//   - the agent run's `:input` CARRIES a fingerprint (`hash`), as every agent record since 0.9.0 does: a later
//     call with a different prompt is a real mismatch and IS warned about; the same prompt is not;
//   - the two raw-id workflow runs carry NO fingerprint (`:wf:_input` absent): nothing can say their input
//     differs, so no call is warned about — and no later call's input becomes their fingerprint (B, A, B).
//
// Sqlite: the fixture file itself. Postgres (GNL_PG_URL): the same rows, copied key by key into a fresh store
// through the journal API (a restore of those records; the rows are the old code's, the copy is plain get/put).
import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { toJournal, type Storage } from '../src/index.js';
import { SqliteStorage } from '../src/sqlite-storage.js';
import { PostgresStorage } from '../src/postgres-storage.js';
import { createGnl } from '../src/registry.js';
import { scopeOf } from '../src/store-scope.js';
import { restore018Upgraded } from './legacy-018-pg.js';
import { rowOf } from './store/admission/fixture.js';
import { TEST_KEY } from './store/harness.js';
import { BASE, baseModel, baseWorkflows } from './k7b/base-defs.js';
import { captureWarnings, expectExplanatoryWarning, type Captured } from './k7b/warnings.js';

const FIXTURE = fileURLToPath(new URL('./k7b/fixtures/base-2cf7b992.db', import.meta.url));
const ends: Array<() => Promise<unknown>> = [];
let w: Captured;
beforeEach(() => { w = captureWarnings(); });
afterEach(async () => { w.restore(); for (const e of ends.splice(0).reverse()) await e(); });

// PL135: the fixture is a 0.18 file. The records are read where this version keeps them, so the file is UPGRADED
// (`upgrade()`: the runs, their frozen requests and fingerprints move onto the store) and served by today's SqliteStorage,
// under the key the upgrade used.
async function sqliteCopy(): Promise<Storage> {
  const dir = mkdtempSync(join(tmpdir(), 'k7b-base-'));
  const file = join(dir, 'base.db');
  copyFileSync(FIXTURE, file);
  const was = process.env.GNL_HMAC_KEY;
  process.env.GNL_HMAC_KEY = TEST_KEY;
  const s = new SqliteStorage(file);
  ends.push(async () => {
    await s.close();
    if (was === undefined) delete process.env.GNL_HMAC_KEY; else process.env.GNL_HMAC_KEY = was;
    rmSync(dir, { recursive: true, force: true });
  });
  await s.upgrade();
  return s;
}

/** A run's fingerprint columns on its `run_details` row (what `:input.hash` and `:wf:_input` were). */
async function fingerprintOf(journal: object, runId: string) {
  const s = await scopeOf(journal, 't');
  return rowOf(s.store, 'run_details', { org_id: '', run_id: runId }, { input_hash_form: 'text', input_hash: 'bytes' });
}

const PG_URL = process.env.GNL_PG_URL;
const STORES: Array<[string, () => Promise<Storage>]> = [['sqlite (the fixture file)', sqliteCopy]];
if (PG_URL) {
  STORES.push(['postgres (real, rows copied from the fixture)', async () => {
    const pg = createRequire(import.meta.url)('pg');
    const name = `k7b_b_${process.pid}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    const admin = new pg.Client({ connectionString: PG_URL });
    await admin.connect();
    await admin.query(`CREATE DATABASE ${name}`);
    const u = new URL(PG_URL); u.pathname = `/${name}`;
    ends.push(async () => { await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`); await admin.end(); });
    // The fixture's 0.18 rows are written into a 0.18 Postgres database by 0.18's own classes, then today's upgrade() serves them.
    const dir = mkdtempSync(join(tmpdir(), 'k7b-base-pg-'));
    const file = join(dir, 'base.db');
    copyFileSync(FIXTURE, file);
    ends.push(async () => rmSync(dir, { recursive: true, force: true }));
    const was = process.env.GNL_HMAC_KEY;
    process.env.GNL_HMAC_KEY = TEST_KEY;
    ends.push(async () => { if (was === undefined) delete process.env.GNL_HMAC_KEY; else process.env.GNL_HMAC_KEY = was; });
    await restore018Upgraded(u.toString(), {
      write: async (storage, old) => {
        const src = new old.SqliteStorage(file);
        try {
          const from = old.toJournal(src.runs); const to = old.toJournal(storage.runs);
          for (const k of await from.listKeys('')) if (k.startsWith('base-')) await to.put(k, await from.get(k));
        } finally { await src.close(); }
      },
    });
    const s = new PostgresStorage({ connectionString: u.toString() });
    ends.push(() => s.close());
    return s;
  }]);
}

function gnlOver(s: Storage) {
  const state = { calls: 0, charges: 0 };
  const journal = toJournal(s.runs);
  const gnl = createGnl({ journal, agents: { a: { model: baseModel(state) as never, maxSteps: 4 } }, workflows: baseWorkflows(state) as never });
  return { state, gnl, journal };
}

describe.each(STORES)('K-7b: records written before K-7b — %s', (_store, make) => {
  it('precondition: the agent record carries a fingerprint, the workflow records carry none', async () => {
    const { journal } = gnlOver(await make());
    const agent = await fingerprintOf(journal, BASE.agentRun);
    expect(agent?.input_hash_form).toBe('request');
    expect((agent?.input_hash as Buffer).length, 'the agent record carries a fingerprint').toBeGreaterThan(0);
    for (const id of [BASE.wfDone, BASE.wfWaiting]) {
      const row = await fingerprintOf(journal, id);
      expect(row, `${id} has its run row`).toBeDefined();
      expect(row?.input_hash_form, `${id} carries no fingerprint`).toBeNull();
      expect(row?.input_hash).toBeNull();
    }
  });

  it('agent run, same prompt: the recorded answer, no warning (the old fingerprint still matches)', async () => {
    const { state, gnl } = gnlOver(await make());
    expect((await gnl.run('a', { runId: BASE.agentRun, prompt: BASE.agentPrompt } as never)).text).toBe(BASE.agentAnswer);
    expect(state.calls).toBe(0);
    expect(w.k7b(), "a replay of a record the old code wrote is not a mismatch").toEqual([]);
  });

  it('agent run, different prompt: the recorded answer and ONE explanatory warning (the old record has a fingerprint)', async () => {
    const { state, gnl } = gnlOver(await make());
    expect((await gnl.run('a', { runId: BASE.agentRun, prompt: 'K7B-BASE-PROMPT-B cancel it' } as never)).text).toBe(BASE.agentAnswer);
    expect(state.calls).toBe(0);
    const said = w.about(BASE.agentRun);
    expect(said.length, 'a real mismatch against an old record was not warned about').toBe(1);
    expectExplanatoryWarning(said[0]!, BASE.agentRun, [BASE.agentPrompt, 'K7B-BASE-PROMPT-B'], w.warned);
  });

  it('completed workflow run with no fingerprint: B, A, B — the recorded output each time, no warning', async () => {
    const { state, gnl } = gnlOver(await make());
    for (const input of [{ amount: 999 }, BASE.wfInput, { amount: 999 }]) {
      expect((await gnl.runWorkflow('pay', input, { runId: BASE.wfDone } as never)).output).toEqual({ charged: 100 });
    }
    expect(state.charges).toBe(0);
    expect(w.k7b(), 'a run with no fingerprint cannot be said to differ, and a later input is not made its fingerprint').toEqual([]);
  });

  it('waiting workflow run with no fingerprint: a different input, then the resume — no warning, it completes once', async () => {
    const { state, gnl } = gnlOver(await make());
    expect((await gnl.runWorkflow('payAfterApproval', { amount: 1 }, { runId: BASE.wfWaiting } as never)).suspended).toBe(true);
    const r = await gnl.runWorkflow('payAfterApproval', undefined, { runId: BASE.wfWaiting, resume: { approve: 'yes' } } as never);
    expect(r.suspended).toBe(false);
    expect(state.charges).toBe(1);
    expect(w.k7b()).toEqual([]);
  });
});
