// K-7b — the same run id with a DIFFERENT input: the recorded answer is still returned (unchanged), and now an
// explanatory WARNING says what happened, why, and how to fix it, with an example.
//
// Decision (product owner, 2026-11-13): the default does not change — same identity + different input
// returns the old answer; refusing stays opt-in (`strictInput`, as today); ADDED: when the mismatch is seen, a
// warning with an example is given. Measured on the base (0.18.0 + K-7a, 2cf7b992): the old answer comes back
// and nothing at all is said — no console line, no event, no field.
//
// WHEN IS "THE MISMATCH SEEN"? These tests hold the warning to the SAME predicate `strictInput` refuses on
// (run.ts `assertRunAdmissible`): the fingerprint frozen at `:input.hash` differs from the raw input's, and none
// of strictInput's escapes applies (the engine continuing its own run, the recorded content sent back
// verbatim, only the agent's own `system` text changed, an approval for a call this run recorded). A call
// strictInput would accept is not warned about; a call strictInput would refuse is (B4: same escapes; a
// strictInput refusal carries no extra warning — B21: and does not use up the warning).
//
// DECIDED (k7b-kararlar.md): the channel is console.warn (B1, checked through `w.warned`); once per identity per
// process, bounded memory, nothing persisted (B2, B17); input = what strictInput compares (B3); no content (B5).
// NOT PINNED: the wording beyond the what/why/fix/example checks.
//
// Postgres runs when GNL_PG_URL is set (one database per test, dropped after it).
import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import { z } from 'zod';
import { createRequire } from 'node:module';
import { InMemoryStorage, toJournal, type Storage } from '../src/index.js';
import { SqliteStorage } from '../src/sqlite-storage.js';
import { PostgresStorage } from '../src/postgres-storage.js';
import { mysqlStores, mongoStores } from './real-backends.js';
import { runDurable, streamDurable, resumeRun } from '../src/run.js';
import { createGnl } from '../src/registry.js';
import { scopeOf } from '../src/store-scope.js';
import { engineOf, type Store } from '../src/store/port.js';
import type { MongoEngine } from '../src/store/mongo-engine.js';
import { rowOf } from './store/admission/fixture.js';
import { createMockModel, countToolResults, toolCallResult, finalTextResult } from './mock.js';
import { captureWarnings, expectExplanatoryWarning, type Captured } from './k7b/warnings.js';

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
    const name = `k7b_t_${process.pid}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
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
const PROMPT_A = 'K7B-PROMPT-A-5531 book me a table for two';
const PROMPT_B = 'K7B-PROMPT-B-5531 cancel my subscription';
const PROMPT_C = 'K7B-PROMPT-C-5531 what is the weather';
const CONTENTS = [PROMPT_A, PROMPT_B, PROMPT_C];

/** A model that answers `ANSWER#<n>`, n = how many times it was really called. A replay answers ANSWER#1. */
function counting() {
  const state = { calls: 0 };
  const model = () => createMockModel(async () => { state.calls++; return finalTextResult(`ANSWER#${state.calls}`); });
  return { state, model };
}

/** The four agent entries a host calls directly; each answers the run's final text. */
type Entry = (j: unknown, opts: { runId: string; prompt: string; strictInput?: boolean; system?: string }) => Promise<string>;
function entries(model: () => unknown): Array<[string, Entry]> {
  return [
    ['runDurable', async (j, o) => (await runDurable({ journal: j, model: model(), ...o } as never)).text],
    ['streamDurable', async (j, o) => { const r = await streamDurable({ journal: j, model: model(), ...o } as never); return await r.text; }],
    ['gnl.run', async (j, o) => {
      const { runId, prompt, ...rest } = o;
      const gnl = createGnl({ journal: j as never, agents: { a: { model: model() as never, maxSteps: 4, ...(rest.system ? { system: rest.system } : {}) } } });
      return (await gnl.run('a', { runId, prompt, ...(rest.strictInput !== undefined ? { strictInput: rest.strictInput } : {}) } as never)).text;
    }],
    ['gnl.stream', async (j, o) => {
      const { runId, prompt, ...rest } = o;
      const gnl = createGnl({ journal: j as never, agents: { a: { model: model() as never, maxSteps: 4, ...(rest.system ? { system: rest.system } : {}) } } });
      const r: any = await gnl.stream('a', { runId, prompt, ...(rest.strictInput !== undefined ? { strictInput: rest.strictInput } : {}) } as never);
      return await r.text;
    }],
  ];
}

/** A run with no fingerprint on record (what a pre-fingerprint writer leaves): its `run_details` hash columns emptied, the same way on every store. */
async function dropFingerprint(store: Store, runId: string): Promise<void> {
  const e = engineOf(store);
  if (e.family === 'sql') {
    const d = e.dialect;
    await e.query(`UPDATE ${d.table('run_details')} SET input_hash = NULL, input_hash_form = NULL WHERE org_id = $1 AND run_id = $2`, ['', runId]);
  } else {
    await (e as MongoEngine).coll('run_details').updateOne({ org_id: '', run_id: runId }, { $set: { input_hash: null, input_hash_form: null } });
  }
}

const errOf =(p: Promise<unknown>) => p.then(() => undefined, (e: { name?: string; code?: string; message?: string }) => e);

describe.each(STORES)('K-7b: same run id, different input — %s', (_store, make) => {
  for (const [entry] of entries(() => undefined)) {
    it(`${entry}: the recorded answer is returned, the model is not called again, and ONE explanatory warning names the run`, async () => {
      const s = await make(); const j = toJournal(s.runs); const id = `k7b-${entry}-${unique()}`;
      const { state, model } = counting();
      const call = entries(model).find(([n]) => n === entry)![1];
      expect(await call(j, { runId: id, prompt: PROMPT_A })).toBe('ANSWER#1');
      expect(w.about(id), 'precondition: the first call of a run is not a mismatch').toEqual([]);
      const again = await call(j, { runId: id, prompt: PROMPT_B });
      expect(again, 'UNCHANGED DEFAULT: the same id with a different input returns the recorded answer').toBe('ANSWER#1');
      expect(state.calls, 'UNCHANGED DEFAULT: the different input is not run').toBe(1);
      const said = w.about(id);
      expect(said.length, `the mismatch was not warned about (everything seen: ${JSON.stringify(w.all.slice(-5))})`).toBe(1);
      expectExplanatoryWarning(said[0]!, id, CONTENTS, w.warned);
    });

    it(`${entry} SIBLING: the same id with the SAME input returns the recorded answer and warns about nothing`, async () => {
      const s = await make(); const j = toJournal(s.runs); const id = `k7b-same-${entry}-${unique()}`;
      const { state, model } = counting();
      const call = entries(model).find(([n]) => n === entry)![1];
      await call(j, { runId: id, prompt: PROMPT_A });
      expect(await call(j, { runId: id, prompt: PROMPT_A })).toBe('ANSWER#1');
      expect(await call(j, { runId: id, prompt: PROMPT_A })).toBe('ANSWER#1');
      expect(state.calls).toBe(1);
      expect(w.k7b(), 'a replay with the same input is not a mismatch').toEqual([]);
    });

    it(`${entry} UNCHANGED: strictInput: true still refuses with RunInputMismatchError (run_input_mismatch) and runs nothing`, async () => {
      const s = await make(); const j = toJournal(s.runs); const id = `k7b-strict-${entry}-${unique()}`;
      const { state, model } = counting();
      const call = entries(model).find(([n]) => n === entry)![1];
      await call(j, { runId: id, prompt: PROMPT_A, strictInput: true });
      const err = await errOf(call(j, { runId: id, prompt: PROMPT_B, strictInput: true }));
      expect(err?.name, 'strictInput must still refuse').toBe('RunInputMismatchError');
      // (The error carries no `code` field today; `run_input_mismatch` is mapped from its name — errors.ts.)
      expect(err?.message, "the refusal's text is today's").toMatch(new RegExp(`run '${id}' was started with DIFFERENT input \\(fingerprint [0-9a-f]{16} != [0-9a-f]{16}\\) — one runId carries one request; use a fresh runId for new content\\.`));
      expect(state.calls).toBe(1);
      // The same input under strictInput is still a plain replay.
      expect(await call(j, { runId: id, prompt: PROMPT_A, strictInput: true })).toBe('ANSWER#1');
    });
  }

  it('ONCE PER IDENTITY: three later calls with two different inputs give one warning for the id; another id gets its own', async () => {
    const s = await make(); const j = toJournal(s.runs);
    const id1 = `k7b-once-1-${unique()}`; const id2 = `k7b-once-2-${unique()}`;
    const { state, model } = counting();
    const call = (runId: string, prompt: string) => runDurable({ journal: j, model: model(), runId, prompt } as never).then((r) => r.text);
    await call(id1, PROMPT_A);
    expect(await call(id1, PROMPT_B)).toBe('ANSWER#1');
    expect(await call(id1, PROMPT_C)).toBe('ANSWER#1');
    expect(await call(id1, PROMPT_B)).toBe('ANSWER#1');
    expect(w.about(id1).length, `one warning per identity, not per call (seen: ${JSON.stringify(w.about(id1))})`).toBe(1);
    await call(id2, PROMPT_A);
    expect(await call(id2, PROMPT_C)).toBe('ANSWER#2');
    expect(w.about(id2).length, 'a second identity is warned about on its own').toBe(1);
    expect(w.about(id1).length, 'and the first is not warned about again').toBe(1);
    expect(state.calls).toBe(2);
  });

  it('a run waiting for an approval, called again with a different prompt and no answer: it stays on its question, one warning', async () => {
    const s = await make(); const j = toJournal(s.runs); const id = `k7b-waiting-${unique()}`;
    const state = { calls: 0, booked: 0 };
    const model = () => createMockModel(async ({ prompt }: any) => { state.calls++; return countToolResults(prompt) === 0 ? toolCallResult('book', 'c-1', { slot: 9 }) : finalTextResult('Booked.'); });
    const tools = { book: { description: 'book', inputSchema: z.object({ slot: z.number() }), confirm: true, execute: async () => { state.booked++; return { ok: true }; } } };
    const first: any = await runDurable({ journal: j, model: model(), tools, runId: id, prompt: PROMPT_A } as never);
    expect(first.interrupts?.length, 'precondition: the run waits on its question').toBe(1);
    const again: any = await runDurable({ journal: j, model: model(), tools, runId: id, prompt: PROMPT_B } as never);
    expect(again.interrupts?.map((i: any) => i.toolCallId), 'UNCHANGED: the run continues its recorded input — the same question').toEqual(first.interrupts.map((i: any) => i.toolCallId));
    expect(state.booked).toBe(0);
    const said = w.about(id);
    expect(said.length, 'the mismatch on a waiting run was not warned about').toBe(1);
    expectExplanatoryWarning(said[0]!, id, CONTENTS, w.warned);
  });

  // ── what strictInput accepts is not a mismatch: no warning (the escapes of assertRunAdmissible) ──────────────

  it("ESCAPE: only the agent's own system text changed (a deploy, a clock in it) — no warning", async () => {
    const s = await make(); const j = toJournal(s.runs); const id = `k7b-sys-${unique()}`;
    const { model } = counting();
    await runDurable({ journal: j, model: model(), runId: id, prompt: PROMPT_A, system: 'Now is 10:41.' } as never);
    expect((await runDurable({ journal: j, model: model(), runId: id, prompt: PROMPT_A, system: 'Now is 10:42.' } as never)).text).toBe('ANSWER#1');
    expect(w.k7b(), 'a changed system text with the same content is not a different request').toEqual([]);
  });

  it('ESCAPE: resumeRun (the engine re-sends the recorded input) — no warning', async () => {
    const s = await make(); const j = toJournal(s.runs); const id = `k7b-resume-${unique()}`;
    const state = { booked: 0 };
    const model = () => createMockModel(async ({ prompt }: any) => (countToolResults(prompt) === 0 ? toolCallResult('book', 'c-1', { slot: 9 }) : finalTextResult('Booked.')));
    const tools = { book: { description: 'book', inputSchema: z.object({ slot: z.number() }), confirm: true, execute: async () => { state.booked++; return { ok: true }; } } };
    const first: any = await runDurable({ journal: j, model: model(), tools, runId: id, prompt: PROMPT_A } as never);
    const asked = first.interrupts[0].toolCallId;
    const r: any = await resumeRun(id, { journal: j, model: model(), tools, approvals: { [asked]: true } } as never);
    expect(r.text).toBe('Booked.');
    expect(state.booked).toBe(1);
    expect(w.k7b(), 'resuming from the recorded input is not a mismatch').toEqual([]);
  });

  it('ESCAPE: an answer to a question this run recorded, carried by a grown body — no warning', async () => {
    const s = await make(); const j = toJournal(s.runs); const id = `k7b-approve-${unique()}`;
    const state = { booked: 0 };
    const model = () => createMockModel(async ({ prompt }: any) => (countToolResults(prompt) === 0 ? toolCallResult('book', 'c-1', { slot: 9 }) : finalTextResult('Booked.')));
    const tools = { book: { description: 'book', inputSchema: z.object({ slot: z.number() }), confirm: true, execute: async () => { state.booked++; return { ok: true }; } } };
    const turn1 = [{ role: 'user', content: PROMPT_A }];
    const first: any = await runDurable({ journal: j, model: model(), tools, runId: id, messages: turn1 } as never);
    const asked = first.interrupts[0].toolCallId;
    // The client sends its whole conversation back with the answer: the body grew by the assistant's turn.
    const grown = [...turn1, { role: 'assistant', content: 'May I book slot 9?' }];
    const r: any = await runDurable({ journal: j, model: model(), tools, runId: id, messages: grown, approvals: { [asked]: true } } as never);
    expect(r.text).toBe('Booked.');
    expect(w.k7b(), 'an approval round that strictInput accepts is not warned about').toEqual([]);
  });

  // ── unchanged neighbours ────────────────────────────────────────────────────────────────────────────────────

  it('UNCHANGED: a work key (engine-derived id) with different content is still refused, as today', async () => {
    const s = await make(); const j = toJournal(s.runs); const key = `inv-${unique()}`;
    const { state, model } = counting();
    const gnl = createGnl({ journal: j, agents: { a: { model: model() as never, maxSteps: 4 } } });
    await gnl.run('a', { workKey: key, resourceId: 'u-ayse', prompt: PROMPT_A } as never);
    const err = await errOf(gnl.run('a', { workKey: key, resourceId: 'u-ayse', prompt: PROMPT_B } as never));
    expect(err?.name).toBe('RunInputMismatchError');
    expect(err?.message).toMatch(/this workKey already names DIFFERENT work/);
    expect(state.calls).toBe(1);
  });

  it("UNCHANGED: preset 'critical' (strictInput on by default) still refuses a raw id with different content", async () => {
    const s = await make(); const j = toJournal(s.runs); const id = `k7b-critical-${unique()}`;
    const { state, model } = counting();
    const gnl = createGnl({ journal: j, preset: 'critical', agents: { a: { model: model() as never, maxSteps: 4 } } } as never);
    await gnl.run('a', { runId: id, prompt: PROMPT_A } as never);
    const err = await errOf(gnl.run('a', { runId: id, prompt: PROMPT_B } as never));
    expect(err?.name).toBe('RunInputMismatchError');
    expect(state.calls).toBe(1);
  });

  // ── a record with no fingerprint (written before fingerprints existed, or by a writer that stores none) ──────

  it('NO FINGERPRINT ON RECORD: no false warning, and a later call does not become the fingerprint (A, B, A, B: no warning)', async () => {
    // SIMULATED old record: `:input` as written today, `hash` removed. Measured: every agent record 0.9.0 and
    // 0.16.0 wrote carries `hash` (fixtures in packages/upgrade-tests), so this shape is what a pre-fingerprint
    // writer leaves; the 0.16.0 records themselves are tested in upgrade-tests (k7b-old-runs-same-id).
    const s = await make(); const j = toJournal(s.runs); const id = `k7b-nohash-${unique()}`;
    const { state, model } = counting();
    const call = (prompt: string) => runDurable({ journal: j, model: model(), runId: id, prompt } as never).then((r) => r.text);
    await call(PROMPT_A);
    // PL135: the fingerprint is the run's `run_details.input_hash` (+ `input_hash_form`); the old record's `hash` field.
    const sc = await scopeOf(j, 't');
    const was = await rowOf(sc.store, 'run_details', { org_id: '', run_id: id }, { input_hash_form: 'text', input_hash: 'bytes' });
    expect((was?.input_hash as Buffer | null)?.length, 'precondition: today the record carries a fingerprint').toBeGreaterThan(0);
    await dropFingerprint(sc.store, id);
    const gone = await rowOf(sc.store, 'run_details', { org_id: '', run_id: id }, { input_hash_form: 'text', input_hash: 'bytes' });
    expect(gone, 'the fingerprint is gone, the run row stays').toMatchObject({ input_hash_form: null, input_hash: null });
    expect(await call(PROMPT_B)).toBe('ANSWER#1');
    expect(await call(PROMPT_A)).toBe('ANSWER#1');
    expect(await call(PROMPT_B)).toBe('ANSWER#1');
    expect(state.calls).toBe(1);
    // (Behaviour only: a fingerprint recomputed from the RECORDED content would be legitimate; one taken from a
    // later call's input would make the A after a B look different — that is what the sequence catches.)
    expect(w.k7b(), "a run that never had a fingerprint cannot be said to have a different input, and a later call's input is not its fingerprint").toEqual([]);
  });
});
