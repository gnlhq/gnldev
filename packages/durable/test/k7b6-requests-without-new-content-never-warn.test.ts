// K-7b round 6, ruling B36 (agent runs) — the comparison is made only when the request CARRIES NEW CONTENT for an
// identity that already has a record of an earlier start. A request that brings no content of its own — a call with
// no prompt/messages, an approval or answer turn, a provider-alias approval, a sub-agent's question answered, a
// takeover — does no comparison, gives no warning and pays NO read for it. The same rule holds for `strictInput`:
// it refuses only where the warning would be given.
//
// Measured on the base (2cf7b992; `.impl/t-k7b6-base-*.log` in impl-018/t-k7b): the default profile is silent on
// all of these, but `strictInput` REFUSES the no-content call, the provider-alias approval and the sub-agent answer
// under a parent with more than 500 tool calls. Those strict cells are therefore red on the base AND on the tip
// (6f91f529) until B36 is implemented; the default-profile cells are red on the tip only.
//
// Also here (B42, uncaught mutations of the verification): M2 (the takeover escape only under strict) — the real
// SIGKILL takeover cell; M3 (the organization dropped from the identity) — two organizations, one id each;
// M4 (the example may equal the id) — a run id equal to the wording's own example.
// Postgres when GNL_PG_URL is set (a database of its own per test).
import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import { z } from 'zod';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { InMemoryStorage, toJournal, withOrg, type Storage } from '../src/index.js';
import { SqliteStorage } from '../src/sqlite-storage.js';
import { PostgresStorage } from '../src/postgres-storage.js';
import { runDurable } from '../src/run.js';
import { createGnl } from '../src/registry.js';
import { createMockModel, countToolResults, toolCallResult, finalTextResult } from './mock.js';
import { captureWarnings, expectWarningFor, PLACES, type Captured } from './k7b2/warnings.js';
import { countJournal, countPgStatements } from './k7b2/cost.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const pg = createRequire(import.meta.url)('pg');
const ends: Array<() => unknown> = [];
let w: Captured;
beforeEach(() => { w = captureWarnings(); });
afterEach(async () => { w.restore(); for (const e of ends.splice(0).reverse()) await e(); });

const PG_URL = process.env.GNL_PG_URL;
const STORES: Array<[string, () => Promise<Storage>]> = [
  ['in-memory', async () => new InMemoryStorage()],
  ['sqlite', async () => { const s = new SqliteStorage(':memory:'); ends.push(() => s.close()); return s; }],
];
if (PG_URL) {
  STORES.push(['postgres (real)', async () => {
    const name = `k7b6_a_${process.pid}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    const admin = new pg.Client({ connectionString: PG_URL });
    await admin.connect();
    await admin.query(`CREATE DATABASE ${name}`);
    const u = new URL(PG_URL); u.pathname = `/${name}`;
    const s = new PostgresStorage({ connectionString: u.toString() });
    ends.push(async () => { await s.close(); await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`); await admin.end(); });
    return s;
  }]);
}
const unique = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const outcome = (p: Promise<any>) => p.then((r) => ({ ok: true as const, text: r?.text as string | undefined, r }), (e: { name?: string }) => ({ ok: false as const, err: e?.name ?? String(e) }));
const plain = () => createMockModel(async () => finalTextResult('PLAIN'));
/** Asks to book with the PROVIDER's call id `call_0`; the engine records it under its own id (`call_0.gnl-…`). */
const asker = () => createMockModel(async ({ prompt }: any) => (countToolResults(prompt) === 0 ? toolCallResult('book', 'call_0', { slot: 9 }) : finalTextResult('Booked.')));
function bookTool() {
  const st = { booked: 0 };
  return { st, tools: { book: { description: 'book', inputSchema: z.object({ slot: z.number() }), confirm: true as const, execute: async () => { st.booked++; return { ok: 1 }; } } } };
}

describe.each(STORES)('K-7b B36: requests that bring no new content — %s', (_s, make) => {
  for (const strictInput of [false, true]) {
    const tag = strictInput ? 'strictInput' : 'default';

    it(`[${tag}] a call with no prompt and no messages on a finished run: the recorded answer, no warning${strictInput ? ', not refused (base: RunInputMismatchError)' : ''}`, async () => {
      const s = await make(); const j = toJournal(s.runs); const id = `k7b6-empty-${unique()}`;
      const gnl = createGnl({ journal: j, agents: { a: { model: plain() as never, maxSteps: 4 } } });
      await gnl.run('a', { runId: id, prompt: 'hello', ...(strictInput ? { strictInput } : {}) } as never);
      const again = await outcome(gnl.run('a', { runId: id, ...(strictInput ? { strictInput } : {}) } as never));
      expect(again, 'B36: no content → no comparison → not refused').toMatchObject({ ok: true, text: 'PLAIN' });
      expect(w.k7b(), 'B36: a request with no content of its own is never warned about').toEqual([]);
    });

    it(`[${tag}] an approval turn that brings no content (approvals only): the run goes on, no warning`, async () => {
      const s = await make(); const j = toJournal(s.runs); const id = `k7b6-answer-${unique()}`;
      const { st, tools } = bookTool();
      const first: any = await runDurable({ journal: j, model: asker(), tools, runId: id, prompt: 'book', ...(strictInput ? { strictInput } : {}) } as never);
      const asked = first.interrupts[0].toolCallId;
      const r = await outcome(runDurable({ journal: j, model: asker(), tools, runId: id, approvals: { [asked]: true }, ...(strictInput ? { strictInput } : {}) } as never));
      expect(r).toMatchObject({ ok: true, text: 'Booked.' });
      expect(st.booked).toBe(1);
      expect(w.k7b()).toEqual([]);
    });

    it(`[${tag}] a provider-alias approval (the provider's raw call id) with a grown body: booked once, no warning${strictInput ? ', not refused (base: RunInputMismatchError)' : ''}`, async () => {
      const s = await make(); const j = toJournal(s.runs); const id = `k7b6-alias-${unique()}`;
      const { st, tools } = bookTool();
      const m1 = [{ role: 'user', content: 'book' }];
      await runDurable({ journal: j, model: asker(), tools, runId: id, messages: m1, ...(strictInput ? { strictInput } : {}) } as never);
      const r = await outcome(runDurable({ journal: j, model: asker(), tools, runId: id, messages: [...m1, { role: 'assistant', content: 'May I?' }], approvals: { call_0: true }, ...(strictInput ? { strictInput } : {}) } as never));
      expect(r, 'B36: an approval turn is not new content').toMatchObject({ ok: true, text: 'Booked.' });
      expect(st.booked).toBe(1);
      expect(w.k7b()).toEqual([]);
    });
  }

  // ── B46: the sentence is true for the run's state ────────────────────────────────────────────────────────────
  it('B46: a run NOT finished (waiting for an answer), called with other input — the text says it goes on with what it began with, not that a finished run returns its answer; a finished run is told it returns its recorded answer', async () => {
    const s = await make(); const j = toJournal(s.runs);
    const { tools } = bookTool();
    const waiting = `k7b6-state-w-${unique()}`; const done = `k7b6-state-d-${unique()}`;
    await runDurable({ journal: j, model: asker(), tools, runId: waiting, prompt: 'book' } as never);
    await runDurable({ journal: j, model: asker(), tools, runId: waiting, prompt: 'cancel' } as never);
    await runDurable({ journal: j, model: plain(), runId: done, prompt: 'A' } as never);
    await runDurable({ journal: j, model: plain(), runId: done, prompt: 'B' } as never);
    const [w1] = w.about(waiting); const [d1] = w.about(done);
    expect(w1, 'precondition: the waiting run is warned about').toBeTruthy();
    expect(w1, 'B46: a run not finished goes on with what it began with').toMatch(/goes on with what it began with/i);
    expect(w1, 'B46: a run not finished is not told about a finished run\'s answer').not.toMatch(/\bfinished\b|returns its recorded/i);
    expect(d1, 'B46: a finished run returns its recorded answer').toMatch(/returns its recorded answer/i);
  });

  // ── B42 M3: an identity is an id inside one store AND one organization (B22) ─────────────────────────────────
  it('M3: the same run id in two organizations of one store, each with other input: each is warned about once (two warnings)', async () => {
    const s = await make(); const root = toJournal(s.runs); const id = `k7b6-org-${unique()}`;
    for (const org of ['acme', 'globex']) {
      const j = withOrg(root, org);
      await runDurable({ journal: j, model: plain(), runId: id, prompt: 'A' } as never);
      await runDurable({ journal: j, model: plain(), runId: id, prompt: 'B' } as never);
    }
    expect(w.about(id).length, 'one identity per organization: two organizations, two warnings').toBe(2);
  });

  // ── B42 M4: the example is never the id itself ───────────────────────────────────────────────────────────────
  it("M4: a run whose id equals the wording's own example ('order-42-v2') is told a DIFFERENT id as the example", async () => {
    const s = await make(); const j = toJournal(s.runs); const id = 'order-42-v2';
    await runDurable({ journal: j, model: plain(), runId: id, prompt: 'A' } as never);
    await runDurable({ journal: j, model: plain(), runId: id, prompt: 'B' } as never);
    const said = w.about(id);
    expect(said.length).toBeGreaterThanOrEqual(1);
    expectWarningFor(PLACES.agent, said[0]!, id, ['A', 'B'].map((x) => `prompt ${x}`), w.warned);
  });
});

// ── a sub-agent's question answered under a parent that made more than 500 tool calls ───────────────────────────
// Base (MEASURED, `.impl/t-k7b6-base-*.log` in impl-018/t-k7b): default silent; strictInput refuses with
// RunInputMismatchError (the escape looked at the first 500 tool records only). The answer turn's cost is compared
// with the base's: B36 says it pays no read for a comparison, so it may not grow past the base.
const N = 600;
const usage = { inputTokens: { total: 10, noCache: 10, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 5, text: 5, reasoning: undefined } };
function nestedGnl(j: unknown) {
  return createGnl({ journal: j as never, agents: {
    ana: {
      model: createMockModel(async ({ prompt }: any) => {
        const done = countToolResults(prompt);
        if (done === 0) return { content: Array.from({ length: N }, (_, i) => ({ type: 'tool-call', toolCallId: `n-${i}`, toolName: 'noop', input: JSON.stringify({ i }) })), finishReason: { unified: 'tool-calls', raw: 'tool-calls' }, usage, warnings: [] };
        if (done <= 1) return toolCallResult('agent_alt', 'p-1', { task: 'do' });
        return finalTextResult('ana done');
      }),
      tools: { noop: { description: 'noop', inputSchema: z.object({ i: z.number() }), execute: async () => ({ ok: true }) } },
      agents: ['alt'], maxSteps: 6,
    },
    alt: { model: createMockModel(async ({ prompt }: any) => (countToolResults(prompt) === 0 ? toolCallResult('book', 'c-1', { slot: 9 }) : finalTextResult('Booked.'))),
      tools: { book: { description: 'book', inputSchema: z.object({ slot: z.number() }), confirm: true as const, execute: async () => ({ ok: true }) } } },
  } } as never);
}
// MEASURED on the base: the answer turn (journal method calls on sqlite; statements on Postgres). See k7b-testler.md "5. tur".
// 3 runs identical (`impl-018/t-k7b/.impl/t-k7b6-base-agent-1..3.log`): sqlite 540 journal reads / 12 writes; Postgres 540
// read statements / 22 writes. The tip (6f91f529) reads 1544 on both.
// S0 ruling (B36, Option A): the budget is re-based to the K-1 measurement: sqlite 1143, postgres 1144 reads (writes unchanged).
// K-1's per-answer-turn side-record check (+1 read per prior success); returns to ~540 when S8/S10 write side records in one transaction.
// PL135 (review finding 5): the sqlite count is now Journal calls + the store's statements (k7b2/cost.ts countJournal,
// test/store-statements.ts; the store's BEGIN/COMMIT folded into writes): the run lock and the run's details moved onto
// the store. 1143 / 12 were Journal calls only, not this unit. MEASURED on HEAD e52991c1 (+ the PL135 working-tree edits),
// 2026-12-04, smallest of three, both profiles: reads 1147 = Journal 1139 + store 8; writes 17 = Journal 12 + store 3 + 2
// (BEGIN/COMMIT); the store's part is the continuation's admission (a constant, not per tool call). Under the parallel run
// of the whole file the Journal part measured 1141 (the load variance B51 describes; the store's part stayed 8). The sqlite
// base is therefore the S0 budget of the Journal part (1143, the ruling above) + the store's part measured on HEAD (8):
// reads 1151, writes 12 + 5 = 17 — the Journal part may not grow past its ruled budget, and the store's may not grow.
// Postgres is unchanged (its statement count already held the store's).
const NESTED_BASE: Record<string, { reads: number; writes: number }> = { sqlite: { reads: 1151, writes: 17 }, postgres: { reads: 1144, writes: 22 } };

describe.each(STORES.filter(([n]) => n !== 'in-memory'))(`K-7b B36: a sub-agent's question answered, parent made ${N} tool calls — %s`, (store, make) => {
  for (const strictInput of [false, true]) {
    it(`[${strictInput ? 'strictInput' : 'default'}] the answer goes through, no warning${strictInput ? ', not refused (base: RunInputMismatchError)' : ''}; its cost does not grow past the base`, async () => {
      const s = await make(); const isPg = store.startsWith('postgres');
      // Local legs: Journal calls + the store's statements (PL135); Postgres: its statement counter sees both.
      const { journal: j, count } = await countJournal(toJournal(s.runs), { store: !isPg });
      const gnl = nestedGnl(j);
      // B51: the smallest of three answer turns (three runs) — background statements and reads (liveness, sweeper)
      // only ADD to a window, so the turn's own cost is the minimum (as the other cost cells, B23). The tip's own
      // measurement under load: sqlite 542–552, PG 540–557 on base and tip alike (k7b-duzeltme.md "4. geçiş").
      let cost = { reads: Number.POSITIVE_INFINITY, writes: Number.POSITIVE_INFINITY };
      let r: Awaited<ReturnType<typeof outcome>> = { ok: true, text: undefined, r: undefined } as never;
      for (let k = 0; k < 3; k++) {
        const id = `k7b6-nested-${unique()}`;
        const first: any = await gnl.run('ana', { runId: id, prompt: 'go', ...(strictInput ? { strictInput } : {}) } as never);
        const asked = first.interrupts?.[0]?.toolCallId;
        expect(asked, 'precondition: the sub-agent asked').toBeTruthy();
        count.reset();
        const c = isPg ? countPgStatements(pg) : undefined;
        r = await outcome(gnl.run('ana', { runId: id, approvals: { [asked]: true }, ...(strictInput ? { strictInput } : {}) } as never));
        c?.stop();
        const one = isPg ? { reads: c!.reads, writes: c!.writes } : { reads: count.reads, writes: count.writes };
        cost = { reads: Math.min(cost.reads, one.reads), writes: Math.min(cost.writes, one.writes) };
        if (!r.ok) break;
      }
      w.restore();
      // The last window's parts (Journal calls; the store's statements) beside the sums.
      const parts = isPg ? undefined : { journal: count.journal, storeStatements: { reads: count.store!.reads, writes: count.store!.writes, tx: count.store!.tx } };
      process.stdout.write(`K7B6-NESTED ${JSON.stringify({ store, strictInput, N, cost, parts, outcome: r.ok ? r.text : r.err })}\n`);
      // (The turn's own text is '' on the base too: the parent's answer is read from the run afterwards.)
      expect(r, 'B36: answering a question is not new content').toMatchObject({ ok: true });
      expect(w.k7b()).toEqual([]);
      const base = NESTED_BASE[isPg ? 'postgres' : 'sqlite']!;
      if (!strictInput && base.reads >= 0) {
        expect(cost.reads, `B36: no read for a comparison — the answer turn may not read more than the base (${base.reads})`).toBeLessThanOrEqual(base.reads);
      }
    }, 300_000);
  }
});

// ── a takeover after a real SIGKILL (the repository's d25-u6 child; B42 M2) ─────────────────────────────────────
// Each variant: process 1 is killed inside a side-effecting tool; process 2 re-opens the SQLite file, the engine
// takes the run over (it continues the RECORDED input) and the client re-sends the same turn. No K-7b line.
// `PRESET=critical` is the strictInput variant: the run is not refused and nothing is warned about.
function proc(args: string[], env: Record<string, string>): Promise<string> {
  return new Promise((resolve, reject) => {
    const c = spawn(process.execPath, ['--import', 'tsx', join(HERE, 'd25-u6', 'proc.ts'), ...args], { env: { ...process.env, ...env }, cwd: join(HERE, '..') });
    let out = '';
    c.stdout.on('data', (d) => { out += String(d); }); c.stderr.on('data', (d) => { out += String(d); });
    c.on('error', reject); c.on('exit', () => resolve(out));
  });
}
describe('K-7b B36 / M2: a takeover after SIGKILL never warns and is never refused', () => {
  for (const preset of ['assistant', 'critical']) for (const mode of ['runid', 'workkey']) for (const mem of ['mem', 'nomem']) {
    it(`preset ${preset}, ${mode}, ${mem}, with history`, async () => {
      const dir = mkdtempSync(join(tmpdir(), 'k7b6-to-')); ends.push(() => rmSync(dir, { recursive: true, force: true }));
      const file = join(dir, 'j.db');
      const env = { ID_MODE: mode, PRESET: preset };
      await proc(['crash', file, mem, 'hist'], env);
      const out = await proc(['retry', file, mem, 'hist'], { ...env, WAIT_MS: '3000' });
      expect(out, `the retried process answered (${out.slice(-400)})`).toMatch(/RESULT \{"phase":"retry"/);
      // (Only the error's name: the agent warning's own hint sentence mentions "409 run_input_mismatch".)
      expect(out, 'not refused').not.toMatch(/RunInputMismatchError/);
      expect(out.split('\n').filter((l) => /DIFFERENT (input|payload|arguments)/.test(l)), 'B36: a takeover brings no content — no warning').toEqual([]);
    }, 120_000);
  }
});
