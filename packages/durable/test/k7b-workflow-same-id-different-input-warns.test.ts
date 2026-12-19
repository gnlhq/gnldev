// K-7b — the workflow doors: a workflow run started again with the same raw run id and a DIFFERENT input returns
// its recorded output (unchanged) and gives the explanatory warning.
//
// Measured on the base (2cf7b992): `gnl.runWorkflow` fingerprints a run only under preset 'critical' or for an
// engine-derived id (registry.ts `assertWorkflowAdmissible`); a raw id on any other profile writes NO
// fingerprint at all (`:wf:_input` absent — fixtures/base-2cf7b992.db), so today nothing could warn. The
// standalone `@gnldev/workflow` `wf.run` has no fingerprint on any profile. This is where "the fingerprint
// must be taken on every run" (architect's note) bites.
//
// The standalone `wf.run` cell is included because it is a door with a caller-chosen id over a durable journal
// (K-7a T2 treats it as one); B10 puts it in scope. B84: its warning may be the B75 sentence ("steps already recorded
// keep their results …") — the matcher accepts "result(s)".
//
// Postgres runs when GNL_PG_URL is set (one database per test, dropped after it).
import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import { createRequire } from 'node:module';
import { workflow, step, waitForResume } from '@gnldev/workflow';
import { InMemoryStorage, toJournal, type Storage } from '../src/index.js';
import { SqliteStorage } from '../src/sqlite-storage.js';
import { PostgresStorage } from '../src/postgres-storage.js';
import { mysqlStores, mongoStores } from './real-backends.js';
import { createGnl } from '../src/registry.js';
import { captureWarnings, expectExplanatoryWarning, type Captured } from './k7b/warnings.js';
import { expectNotFinishedSentence } from './k7b12/sentence.js';

const ends: Array<() => Promise<unknown>> = [];
let w: Captured;
beforeEach(() => { w = captureWarnings(); });
afterEach(async () => { w.restore(); for (const e of ends.splice(0).reverse()) await e(); });

const PG_URL = process.env.GNL_PG_URL;
const STORES: Array<[string, () => Promise<Storage>]> = [
  ['in-memory', async () => new InMemoryStorage()],
  ['sqlite', async () => new SqliteStorage(':memory:')],
];
if (PG_URL) {
  STORES.push(['postgres (real)', async () => {
    const pg = createRequire(import.meta.url)('pg');
    const name = `k7b_w_${process.pid}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    const admin = new pg.Client({ connectionString: PG_URL });
    await admin.connect();
    await admin.query(`CREATE DATABASE ${name}`);
    const u = new URL(PG_URL); u.pathname = `/${name}`;
    const s = new PostgresStorage({ connectionString: u.toString() });
    ends.push(async () => { await s.close(); await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`); await admin.end(); });
    return s;
  }]);
}

// MySQL / MariaDB / MongoDB when GNL_MYSQL_URL / GNL_MARIADB_URL / GNL_MONGO_URL are set (real-backends.ts: a
// database of their own each, dropped when the file ends; the store is closed after its test).
for (const [name, open] of [...mysqlStores(), ...mongoStores()]) {
  STORES.push([`${name} (real)`, async () => { const s = await open(); ends.push(async () => { await (s as { close?: () => Promise<void> }).close?.(); }); return s as unknown as Storage; }]);
}

const unique = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const NOTE_A = 'K7B-WF-NOTE-A-8812'; const NOTE_B = 'K7B-WF-NOTE-B-8812';
const A = { amount: 100, note: NOTE_A }; const B = { amount: 999, note: NOTE_B };

function rig(j: unknown, preset?: string) {
  const state = { charges: 0 };
  const pay = workflow<{ amount: number; note?: string }>().then(step('charge', async (i: { amount: number }) => { state.charges++; return { charged: i.amount }; }));
  const gated = workflow<{ amount: number; note?: string }>().then(waitForResume('approve')).then(step('charge', async (i: unknown) => { state.charges++; return { charged: 'approved', got: i }; }));
  const gnl = createGnl({ journal: j as never, ...(preset ? { preset } : {}), workflows: { pay, gated } as never } as never);
  return { state, gnl, pay };
}
const errOf = (p: Promise<unknown>) => p.then(() => undefined, (e: { name?: string; message?: string }) => e);

describe.each(STORES)('K-7b: workflow, same run id, different input — %s', (_store, make) => {
  it('gnl.runWorkflow (raw id, default profile): the recorded output is returned, the step does not run again, ONE explanatory warning', async () => {
    const s = await make(); const j = toJournal(s.runs); const id = `k7b-wf-${unique()}`;
    const { state, gnl } = rig(j);
    expect((await gnl.runWorkflow('pay', A, { runId: id } as never)).output).toEqual({ charged: 100 });
    expect(w.about(id)).toEqual([]);
    const again = await gnl.runWorkflow('pay', B, { runId: id } as never);
    expect(again.output, 'UNCHANGED DEFAULT: the recorded output').toEqual({ charged: 100 });
    expect(state.charges, 'UNCHANGED DEFAULT: the step does not run for the new input').toBe(1);
    const said = w.about(id);
    expect(said.length, `the workflow mismatch was not warned about (seen: ${JSON.stringify(w.all.slice(-5))})`).toBe(1);
    expectExplanatoryWarning(said[0]!, id, [NOTE_A, NOTE_B], w.warned);
  });

  it('gnl.runWorkflow SIBLING: the same input again — recorded output, no warning', async () => {
    const s = await make(); const j = toJournal(s.runs); const id = `k7b-wf-same-${unique()}`;
    const { state, gnl } = rig(j);
    await gnl.runWorkflow('pay', A, { runId: id } as never);
    expect((await gnl.runWorkflow('pay', { note: NOTE_A, amount: 100 }, { runId: id } as never)).output, 'key order does not make it different').toEqual({ charged: 100 });
    expect(state.charges).toBe(1);
    expect(w.k7b()).toEqual([]);
  });

  it('gnl.runWorkflow ONCE PER IDENTITY: B, A, B after A — one warning', async () => {
    const s = await make(); const j = toJournal(s.runs); const id = `k7b-wf-once-${unique()}`;
    const { gnl } = rig(j);
    await gnl.runWorkflow('pay', A, { runId: id } as never);
    for (const input of [B, { amount: 5 }, B]) expect((await gnl.runWorkflow('pay', input, { runId: id } as never)).output).toEqual({ charged: 100 });
    expect(w.about(id).length, `one warning per identity, not per call (seen: ${JSON.stringify(w.about(id))})`).toBe(1);
  });

  it('ESCAPE: resuming a waiting workflow (no input, a resume payload) — no warning; and the same input with the payload — no warning', async () => {
    const s = await make(); const j = toJournal(s.runs);
    const id1 = `k7b-wf-resume-1-${unique()}`; const id2 = `k7b-wf-resume-2-${unique()}`;
    const { state, gnl } = rig(j);
    expect((await gnl.runWorkflow('gated', A, { runId: id1 } as never)).suspended).toBe(true);
    const r1 = await gnl.runWorkflow('gated', undefined, { runId: id1, resume: { approve: 'yes' } } as never);
    expect(r1.suspended).toBe(false);
    expect((await gnl.runWorkflow('gated', A, { runId: id2 } as never)).suspended).toBe(true);
    const r2 = await gnl.runWorkflow('gated', A, { runId: id2, resume: { approve: 'yes' } } as never);
    expect(r2.suspended).toBe(false);
    expect(state.charges).toBe(2);
    expect(w.k7b(), 'a resume is not new content').toEqual([]);
  });

  it("UNCHANGED: preset 'critical' still refuses a raw id with a different input", async () => {
    const s = await make(); const j = toJournal(s.runs); const id = `k7b-wf-critical-${unique()}`;
    const { state, gnl } = rig(j, 'critical');
    await gnl.runWorkflow('pay', A, { runId: id } as never);
    const err = await errOf(gnl.runWorkflow('pay', B, { runId: id } as never));
    expect(err?.name).toBe('RunInputMismatchError');
    expect(err?.message).toMatch(/workflow run '.*' was started with DIFFERENT input/);
    expect(state.charges).toBe(1);
  });

  it('UNCHANGED: a work key (engine-derived id) with a different input is still refused', async () => {
    const s = await make(); const j = toJournal(s.runs); const key = `rec-${unique()}`;
    const { state, gnl } = rig(j);
    await gnl.runWorkflow('pay', A, { workKey: key, resourceId: 'u-ayse' } as never);
    const err = await errOf(gnl.runWorkflow('pay', B, { workKey: key, resourceId: 'u-ayse' } as never));
    expect(err?.name).toBe('RunInputMismatchError');
    expect(state.charges).toBe(1);
  });

  it('standalone wf.run over the journal: the recorded output, ONE explanatory warning (B10)', async () => {
    const s = await make(); const j = toJournal(s.runs); const id = `k7b-wf-standalone-${unique()}`;
    const { state, pay } = rig(j);
    expect(await pay.run(A, { runId: id, journal: j as never })).toEqual({ charged: 100 });
    expect(await pay.run(B, { runId: id, journal: j as never }), 'UNCHANGED DEFAULT: the recorded output').toEqual({ charged: 100 });
    expect(state.charges).toBe(1);
    const said = w.about(id);
    expect(said.length, 'the standalone workflow mismatch was not warned about').toBe(1);
    expectExplanatoryWarning(said[0]!, id, [NOTE_A, NOTE_B], w.warned);
    // B84: standalone `wf.run` cannot know, without an extra read, that the run finished — it may say the B75 sentence
    // (true for a finished run too); where it does know, "it returns its recorded output".
    if (!/\breturns its recorded output\b/i.test(said[0]!)) expectNotFinishedSentence(said[0]!, id);
  });
});
