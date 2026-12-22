// K-7b ruling B64 — an exact resend of the request that answered a question (same approvals, same content: an
// at-least-once retry after a lost response) is NOT new content: not warned, not refused under `strictInput` (K18 in
// faz4-critical stands). The same answered approval with DIFFERENT content IS content (B56 stands): warned, refused
// under strict. To tell them apart the answering request's fingerprint rides on the write that records the answer —
// answering costs no extra write. An answer recorded by the base code (no such fingerprint): a resend is treated as
// content only if it differs from the run's recorded input; a pure resend is never refused.
//
// Expected on 6d10eb3e (sixth pass, B64 not yet in): (1) red — the exact-resend cells are K18's case.
import { describe, it, expect, afterEach, beforeEach, afterAll } from 'vitest';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { InMemoryStorage, toJournal, type Storage } from '../src/index.js';
import { SqliteStorage } from '../src/sqlite-storage.js';
import { PostgresStorage } from '../src/postgres-storage.js';
import { runDurable } from '../src/run.js';
import { scopeOf } from '../src/store-scope.js';
import { TEST_KEY } from './store/harness.js';
import { createGnl } from '../src/registry.js';
import { roleAuth } from '../../auth/src/index.js';
import { createRestApi } from '../../server/src/index.js';
// The REST door reads the store through the package's own copy of durable, so the storage it serves must be that copy's.
import { InMemoryStorage as PackageInMemoryStorage } from '@gnldev/durable';
import { captureWarnings, type Captured } from './k7b2/warnings.js';
import { countJournal, countPgStatements } from './k7b2/cost.js';
import { ANSWER, answerRig } from './k7b10/answer-defs.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const pg = createRequire(import.meta.url)('pg');
let w: Captured;
const ends: Array<() => unknown> = [];
const dirs: string[] = [];
beforeEach(() => { w = captureWarnings(); });
afterEach(async () => { w.restore(); for (const e of ends.splice(0).reverse()) await e(); });
afterAll(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const PG_URL = process.env.GNL_PG_URL;
const STORES: Array<[string, () => Promise<Storage>]> = [
  ['in-memory', async () => new InMemoryStorage()],
  ['sqlite', async () => { const s = new SqliteStorage(':memory:'); ends.push(() => s.close()); return s; }],
];
if (PG_URL) STORES.push(['postgres (real)', async () => {
  const name = `k7b10_${process.pid}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  const admin = new pg.Client({ connectionString: PG_URL }); await admin.connect(); await admin.query(`CREATE DATABASE ${name}`);
  const u = new URL(PG_URL); u.pathname = `/${name}`;
  const s = new PostgresStorage({ connectionString: u.toString() });
  ends.push(async () => { await s.close(); await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`); await admin.end(); });
  return s;
}]);
const unique = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const outcome = (p: Promise<any>) => p.then((r) => ({ ok: true as const, text: r?.text as string | undefined }), (e: { name?: string }) => ({ ok: false as const, err: e?.name ?? String(e) }));
const OTHER = [{ role: 'user', content: 'K7B10 something else entirely' }];

/** Ask, then answer with the grown body; returns the call that answers (to resend). */
async function askedAndAnswered(j: unknown, runId: string, strict: boolean) {
  const { model, tools, st } = answerRig();
  const s = strict ? { strictInput: true } : {};
  const first: any = await runDurable({ journal: j, model: model(), tools, runId, messages: [...ANSWER.first], ...s } as never);
  const asked = first.interrupts[0].toolCallId;
  const answer = (messages: unknown[]) => runDurable({ journal: j, model: model(), tools, runId, messages, approvals: { [asked]: true }, ...s } as never);
  expect(await outcome(answer([...ANSWER.grown])), 'precondition: the answer is accepted').toMatchObject({ ok: true, text: 'Booked.' });
  expect(st.booked).toBe(1);
  return { st, asked, answer };
}

describe.each(STORES)('K-7b B64: an answer resent — %s', (_s, make) => {
  for (const strict of [false, true]) {
    const tag = strict ? 'strictInput' : 'default';
    it(`[${tag}] (1) the EXACT request that answered, sent again: the recorded answer, nothing runs again, no warning, not refused (K18)`, async () => {
      const s = await make(); const j = toJournal(s.runs); const id = `k7b10-resend-${unique()}`;
      const { st, answer } = await askedAndAnswered(j, id, strict);
      w.clear();
      expect(await outcome(answer([...ANSWER.grown])), 'B64: an exact resend is not new content').toMatchObject({ ok: true, text: 'Booked.' });
      expect(st.booked, 'UNCHANGED: replay, not a re-fire').toBe(1);
      expect(w.about(id)).toEqual([]);
    });
    it(`[${tag}] (2) the answered approval sent with DIFFERENT content: ${strict ? 'refused (RunInputMismatchError)' : 'warned once'}, nothing runs again`, async () => {
      const s = await make(); const j = toJournal(s.runs); const id = `k7b10-other-${unique()}`;
      const { st, answer } = await askedAndAnswered(j, id, strict);
      w.clear();
      const r = await outcome(answer(OTHER));
      if (strict) expect(r, 'B56/B64: content under strictInput is refused').toMatchObject({ ok: false, err: 'RunInputMismatchError' });
      else { expect(r).toMatchObject({ ok: true }); expect(w.about(id).length, 'B56/B64: content is warned about').toBe(1); }
      expect(st.booked).toBe(1);
    });
  }

  it('(1) through gnl.run under strictInput: the exact answering request resent — accepted, no warning', async () => {
    const s = await make(); const j = toJournal(s.runs); const id = `k7b10-gnl-${unique()}`;
    const { model, tools, st } = answerRig();
    const gnl = createGnl({ journal: j, agents: { a: { model: model() as never, tools: tools as never, maxSteps: 4 } } });
    const first: any = await gnl.run('a', { runId: id, messages: [...ANSWER.first], strictInput: true } as never);
    const asked = first.interrupts[0].toolCallId;
    const answer = () => outcome(gnl.run('a', { runId: id, messages: [...ANSWER.grown], approvals: { [asked]: true }, strictInput: true } as never));
    expect(await answer()).toMatchObject({ ok: true });
    w.clear();
    expect(await answer(), 'B64 at gnl.run').toMatchObject({ ok: true });
    expect(st.booked).toBe(1);
    expect(w.about(id)).toEqual([]);
  });
});

describe('K-7b B64 at REST (preset critical)', () => {
  const api = () => {
    const { model, tools, st } = answerRig();
    const h: any = createRestApi({ storage: new PackageInMemoryStorage(), memory: false, preset: 'critical', agents: { a: { model: model(), tools: { book: { ...tools.book, sideEffect: false } } } } } as never, { auth: roleAuth({ admin: { token: 'STAFF', orgId: 'acme' } })!, org: {}, protectionsBanner: false } as never);
    const post = async (path: string, body: unknown) => { const r = await h(new Request(`http://x${path}`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer STAFF' }, body: JSON.stringify(body) })); return { status: r.status, text: await r.text() }; };
    return { st, post };
  };
  it('(1) /run: the exact answering request (grown messages + approvals) resent — 200, no warning', async () => {
    const { st, post } = api(); const id = `k7b10-rest-${unique()}`;
    const first = await post('/agents/a/run', { runId: id, messages: [...ANSWER.first] });
    const asked = /"toolCallId":\s*"([^"]+)"/.exec(first.text)?.[1];
    expect(asked, 'precondition: asked').toBeTruthy();
    const body = { runId: id, messages: [...ANSWER.grown], approvals: { [asked!]: true } };
    expect((await post('/agents/a/run', body)).status).toBe(200);
    w.clear();
    const again = await post('/agents/a/run', body);
    expect(again.status, `B64: an exact resend is not refused (${again.text.slice(0, 160)})`).toBe(200);
    expect(st.booked).toBe(1);
    expect(w.k7b()).toEqual([]);
  });
  it('(1) /resume: the same answer resent — 200, no warning', async () => {
    const { st, post } = api(); const id = `k7b10-rres-${unique()}`;
    const first = await post('/agents/a/run', { runId: id, messages: [...ANSWER.first] });
    const asked = /"toolCallId":\s*"([^"]+)"/.exec(first.text)?.[1];
    const body = { runId: id, approvals: { [asked!]: true } };
    expect((await post('/agents/a/resume', body)).status).toBe(200);
    w.clear();
    expect((await post('/agents/a/resume', body)).status).toBe(200);
    expect(st.booked).toBe(1);
    expect(w.k7b()).toEqual([]);
  });
});

// ── (1) across a restart: each step its own Node process on one SQLite file ─────────────────────────────────────
function proc(env: Record<string, string>): Promise<any> {
  return new Promise((resolve, reject) => {
    const c = spawn(process.execPath, ['--import', 'tsx', join(HERE, 'k7b10', 'answer-proc.ts')], { env: { ...process.env, ...env }, cwd: join(HERE, '..') });
    let out = ''; c.stdout.on('data', (d) => { out += String(d); }); c.stderr.on('data', (d) => { out += String(d); });
    c.on('error', reject);
    c.on('exit', () => { const last = out.trim().split('\n').filter((l) => l.startsWith('{')).pop(); resolve(last ? JSON.parse(last) : { raw: out.slice(-400) }); });
  });
}
describe('K-7b B64 across a restart (real processes)', () => {
  for (const strict of ['0', '1']) {
    it(`[${strict === '1' ? 'strictInput' : 'default'}] ask (process 1), answer (process 2), the exact answer resent (process 3): accepted, no warning, nothing runs again`, async () => {
      const dir = mkdtempSync(join(tmpdir(), 'k7b10-')); dirs.push(dir);
      const env = { FILE: join(dir, 'a.db'), RUN_ID: `k7b10-proc-${strict}`, STRICT: strict };
      const p1 = await proc({ ...env, STEP: 'start' });
      expect(p1.asked, `precondition: asked (${JSON.stringify(p1)})`).toBeTruthy();
      const p2 = await proc({ ...env, STEP: 'answer', ASKED: p1.asked });
      expect(p2.outcome).toBe('Booked.');
      const p3 = await proc({ ...env, STEP: 'resend', ASKED: p1.asked });
      expect(p3, 'B64 across a restart: the exact resend is replayed').toMatchObject({ outcome: 'Booked.', warnings: 0, booked: 0 });
    }, 120_000);
  }
});

// ── (3) answers recorded by the base code (no stored request fingerprint) ──────────────────────────────────────
const FIXTURE = fileURLToPath(new URL('./k7b10/fixtures/base-answered-2cf7b992.db', import.meta.url));
async function baseStore() {
  const dir = mkdtempSync(join(tmpdir(), 'k7b10-base-')); dirs.push(dir);
  const f = join(dir, 'b.db'); copyFileSync(FIXTURE, f);
  // The fixture is a 0.18 file: refused until `upgrade()`, then served by today's store (the answers it carries are moved onto it).
  const was = process.env.GNL_HMAC_KEY; process.env.GNL_HMAC_KEY = TEST_KEY;
  const s = new SqliteStorage(f);
  ends.push(async () => { await s.close(); if (was === undefined) delete process.env.GNL_HMAC_KEY; else process.env.GNL_HMAC_KEY = was; });
  await s.upgrade();
  return toJournal(s.runs);
}
const askedOf = async (j: any, runId: string) => {
  const sc = await scopeOf(j, 'askedOf');
  const rows = await sc.store.toolCalls.listRunCalls({ ...sc.at, runId } as never);
  const asked = rows.map((r: { toolCallId: string }) => r.toolCallId).find((id: string) => id.startsWith('call_0'));
  expect(asked, `precondition: the upgraded store holds the asked call of ${runId}`).toBeTruthy();
  return asked as string;
};
describe('K-7b B64: an answer the base code recorded', () => {
  for (const strict of [false, true]) {
    const tag = strict ? 'strictInput' : 'default';
    it(`[${tag}] (3a) answered with the run's own recorded content; the pure resend — never refused, no warning`, async () => {
      const j = await baseStore(); const { model, tools, st } = answerRig();
      const asked = await askedOf(j, ANSWER.sameRun);
      const r = await outcome(runDurable({ journal: j, model: model(), tools, runId: ANSWER.sameRun, messages: [...ANSWER.first], approvals: { [asked]: true }, ...(strict ? { strictInput: true } : {}) } as never));
      expect(r, 'B64: a pure resend is never refused').toMatchObject({ ok: true });
      expect(st.booked).toBe(0);
      expect(w.about(ANSWER.sameRun)).toEqual([]);
    });
    // B66/B67: an answer recorded before this change carries no fingerprint, so a resend and changed content cannot be
    // told apart — neither is compared: accepted, no warning, not refused, as on the base.
    it(`[${tag}] (3b) answered with a GROWN body; the same request resent — accepted, no warning, not refused (B66)`, async () => {
      const j = await baseStore(); const { model, tools, st } = answerRig();
      const asked = await askedOf(j, ANSWER.grownRun);
      const r = await outcome(runDurable({ journal: j, model: model(), tools, runId: ANSWER.grownRun, messages: [...ANSWER.grown], approvals: { [asked]: true }, ...(strict ? { strictInput: true } : {}) } as never));
      expect(r, 'B66: as on the base').toMatchObject({ ok: true, text: 'Booked.' });
      expect(w.about(ANSWER.grownRun), 'B66: an old answer is never compared').toEqual([]);
      expect(st.booked, 'nothing runs again').toBe(0);
    });
    it(`[${tag}] (3c) the base-recorded answer sent with DIFFERENT content — accepted, no warning, not refused, as on the base (B66/B67)`, async () => {
      const j = await baseStore(); const { model, tools, st } = answerRig();
      const asked = await askedOf(j, ANSWER.sameRun);
      const r = await outcome(runDurable({ journal: j, model: model(), tools, runId: ANSWER.sameRun, messages: OTHER, approvals: { [asked]: true }, ...(strict ? { strictInput: true } : {}) } as never));
      expect(r, 'B67: cannot be told from a resend — as on the base').toMatchObject({ ok: true });
      expect(w.about(ANSWER.sameRun), 'B67: an old answer is never compared').toEqual([]);
      expect(st.booked).toBe(0);
    });
  }
});

// ── (4) answering costs no extra write ─────────────────────────────────────────────────────────────────────────
// MEASURED on the base (2cf7b992), the answering turn (grown body + approval), 3 runs: see k7b-testler.md "8. tur".
// 3 runs identical (`impl-018/t-k7b/.impl/t-k7b10-base-1..3.log`): in-memory / sqlite 41 reads, 15 writes (journal calls);
// Postgres 41 read statements, 41 write statements.
// PL135 (review finding 5): in-memory / sqlite now count Journal calls + the store's statements (k7b2/cost.ts countJournal,
// test/store-statements.ts; the store's BEGIN/COMMIT folded into writes): the run lock and the run's details moved onto the
// store. 41 / 15 were Journal calls only, not this unit, so their base is MEASURED on HEAD e52991c1 (+ the PL135 working-tree
// edits), 2026-12-04, smallest of three, both stores: reads 47 = Journal 40 + store 7; writes 20 = Journal 15 + store 3 + 2
// (BEGIN/COMMIT). Postgres is unchanged (its statement count already held the store's).
// RESTATED IN STORE UNITS (db16/b18): the Journal carries nothing of the run now, the answering turn is the store's statements:
// MEASURED on this branch, in-memory and sqlite alike: reads 66, writes 59 = store 39 + 20 (BEGIN/COMMIT). Postgres: the server
// cell measured writes 66 (its statement counter sees every statement; reads are not asserted).
const ANSWER_BASE: Record<string, { reads: number; writes: number }> = { 'in-memory': { reads: 66, writes: 59 }, sqlite: { reads: 66, writes: 59 }, 'postgres (real)': { reads: 41, writes: 66 } };
describe.each(STORES)('K-7b B64 (4): the answer\'s write count — %s', (store, make) => {
  it('the answering turn writes no more than on the base (smallest of three, as the other cost cells)', async () => {
    const s = await make(); const isPg = store.startsWith('postgres');
    // Local legs: Journal calls + the store's statements (PL135); Postgres: its statement counter sees both.
    const { journal: j, count } = await countJournal(toJournal(s.runs), { store: !isPg });
    let best = { reads: Infinity, writes: Infinity };
    for (let k = 0; k < 3; k++) {
      const id = `k7b10-cost-${unique()}`; const { model, tools } = answerRig();
      const first: any = await runDurable({ journal: j, model: model(), tools, runId: id, messages: [...ANSWER.first] } as never);
      const asked = first.interrupts[0].toolCallId;
      count.reset(); const c = isPg ? countPgStatements(pg) : undefined;
      await runDurable({ journal: j, model: model(), tools, runId: id, messages: [...ANSWER.grown], approvals: { [asked]: true } } as never);
      c?.stop();
      const one = isPg ? { reads: c!.reads, writes: c!.writes } : { reads: count.reads, writes: count.writes };
      best = { reads: Math.min(best.reads, one.reads), writes: Math.min(best.writes, one.writes) };
    }
    w.restore();
    // The last window's parts (Journal calls; the store's statements) beside the sums.
    const parts = isPg ? undefined : { journal: count.journal, storeStatements: { reads: count.store!.reads, writes: count.store!.writes, tx: count.store!.tx } };
    process.stdout.write(`K7B10-ANSWER-COST ${JSON.stringify({ store, ...best, parts })}\n`);
    const base = ANSWER_BASE[store]!;
    expect(best.writes, `B64: answering costs no extra write (base ${base.writes})`).toBeLessThanOrEqual(base.writes);
  }, 120_000);
});
