// K-7a — once a run's record is swept, the same work must not silently run again.
//
// A run's dedup evidence lives as long as its record. Retention (`sweepRuns`) deletes the record, and the
// same id arriving afterwards used to read as new work: the side effect ran a second time. Measured on
// the unfixed engine, one crash-free sweep + one repeat: effects 2, no error, on every store.
//
// WHAT THESE TESTS PIN (the approved behaviour):
//   - a plain `sweepRuns({ olderThanMs })` leaves a tombstone, in the same atomic write as the deletion;
//   - a call whose id has a tombstone is REFUSED, by default, with `RunSweptError` (`code run_swept`) — the
//     caller does not have to opt in to the refusal, on any door and for any kind of id;
//   - running the work again anyway is the caller's explicit one-line choice (`tombstonePolicy: 'ignore'`);
//   - the tombstone holds no user content, only a digest and bookkeeping.
//
// PROPOSED SURFACE (nothing here is new API; the decision text is met with names that already exist):
//   - `RunSweptError` (errors.ts, `run_swept`) is the typed refusal.
//   - `tombstonePolicy: 'ignore'` (a `runDurable` / door option that exists today) is "run it again anyway".
//   - `sweepRuns(journal, { olderThanMs, now })` with NO `tombstones` option writes the tombstone.
//
// Sibling cases (green on the unfixed engine, and must stay green): within retention the same id returns the
// recorded answer; a different id runs; an explicit "run again" runs once and leaves a normal record;
// erasure is a different mechanism and behaves as before.
//
// Postgres runs when GNL_PG_URL is set (a database of its own: the sweep takes every old run in it).
import { describe, it, expect, beforeAll, afterEach, vi } from 'vitest';
import { stepCountIs } from 'ai';
import { InMemoryStorage, eraseSubject, sweepRuns, toJournal, type Storage } from '../src/index.js';
import { SqliteStorage } from '../src/sqlite-storage.js';
import { PostgresStorage } from '../src/postgres-storage.js';
import { runDurable } from '../src/run.js';
import { createGnl } from '../src/registry.js';
import { RunSweptError } from '../src/errors.js';
import { readTombstoneOnStore } from './store-seed.js';
import { sideRowsSnapshot } from './store-side-rows.js';
import { withSubjectJournal } from '../src/index.js';
import { createRequire } from 'node:module';
import { createMockModel, countToolResults, toolCallResult, finalTextResult } from './mock.js';

beforeAll(() => { vi.spyOn(console, 'warn').mockImplementation(() => {}); });
// One store (and, on Postgres, one database) per test, closed and dropped right after it: a store left open
// until the end of the file holds its connections, and a dozen of them starve each other.
const ends: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const e of ends.splice(0).reverse()) await e(); });

const PG_URL = process.env.GNL_PG_URL;
const STORES: Array<[string, () => Promise<Storage>]> = [
  ['in-memory', async () => new InMemoryStorage()],
  ['sqlite', async () => new SqliteStorage(':memory:')],
];
if (PG_URL) {
  STORES.push(['postgres (real)', async () => {
    const pg = createRequire(import.meta.url)('pg');
    const name = `k7a_t_${process.pid}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    const admin = new pg.Client({ connectionString: PG_URL });
    await admin.connect();
    await admin.query(`CREATE DATABASE ${name}`);
    const u = new URL(PG_URL); u.pathname = `/${name}`;
    const s = new PostgresStorage({ connectionString: u.toString() });
    ends.push(async () => { await s.close(); await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`); await admin.end(); });
    return s;
  }]);
}

/** The ids of the runs a person owns, as the store lists them. */
const listedFor = async (j: unknown, who: string): Promise<string[]> => ((await withSubjectJournal(j as never, who).listRuns!()) as Array<{ runId: string }>).map((r) => r.runId);

const HOUR = 3_600_000;
const unique = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
/** Retention a day after the work finished: every run in the store is "old". Deliberately NO tombstone option. */
const sweepAll = (journal: unknown, extra: Record<string, unknown> = {}) =>
  sweepRuns(journal as never, { olderThanMs: HOUR, now: Date.now() + 24 * HOUR, ...extra } as never);

/** What a call came to: the name of the error it threw, or 'ran' when it went through (the silent re-run). */
const outcomeOf = (p: Promise<unknown>): Promise<string> => p.then(() => 'ran', (e: { name?: string }) => e?.name ?? 'error');

const SECRET_PROMPT = 'PROMPT-SECRET-4471';
const SECRET_ARGS = 'ARGS-SECRET-4471';
const SECRET_OUT = 'ANSWER-SECRET-4471';

/** One agent turn: a side-effecting tool call, then the final answer. `effects` counts bodies that really ran. */
function rig() {
  const state = { effects: 0 };
  const tools = {
    charge: {
      description: 'charge', sideEffect: true, recover: async () => ({ done: false as const }),
      execute: async (a: { note: string }) => { state.effects++; return { charged: a.note }; },
    },
  };
  const model = () => createMockModel(async ({ prompt }: any) =>
    countToolResults(prompt) === 0 ? toolCallResult('charge', 'c-0', { note: SECRET_ARGS }) : finalTextResult(SECRET_OUT));
  const call = (journal: unknown, extra: Record<string, unknown>) => runDurable({
    journal, model: model(), tools, prompt: SECRET_PROMPT, stopWhen: stepCountIs(4), ...extra,
  } as never);
  return { state, call, tools, model };
}

describe.each(STORES)('a swept run is not run again — %s', (_name, make) => {
  it('a raw run id: after the sweep the same id is refused with RunSweptError and the effect stays at 1', async () => {
    const s = await make(); const j = toJournal(s.runs); const id = `raw-${unique()}`;
    const { state, call } = rig();
    await call(j, { runId: id });
    expect(state.effects).toBe(1);
    expect((await sweepAll(j)).purged).toContain(id);
    expect(await outcomeOf(call(j, { runId: id })), 'the swept work ran again silently instead of being refused').toBe('RunSweptError');
    expect(state.effects, 'the swept work must not run again').toBe(1);
  });

  it('the refusal is typed: the error carries name RunSweptError and code run_swept', async () => {
    const s = await make(); const j = toJournal(s.runs); const id = `typed-${unique()}`;
    const { call } = rig();
    await call(j, { runId: id });
    await sweepAll(j);
    const err = await call(j, { runId: id }).then(() => ({ name: 'ran', code: undefined }), (e: { name?: string; code?: string }) => e);
    expect(err.name, 'the repeat of a swept id must be refused, not run').toBe('RunSweptError');
    expect(err.code).toBe('run_swept');
  });

  it('an id derived from a work key: after the sweep the same work key is refused and the effect stays at 1', async () => {
    const s = await make(); const j = toJournal(s.runs); const key = `invoice-${unique()}`;
    const { state, tools, model } = rig();
    const gnl = createGnl({ journal: j, agents: { pay: { model: model(), tools: tools as never, maxSteps: 4 } } });
    const call = () => gnl.run('pay', { prompt: SECRET_PROMPT, workKey: key, resourceId: 'u-ayse' });
    await call();
    expect(state.effects).toBe(1);
    expect((await sweepAll(j)).purged).toHaveLength(1);
    expect(await outcomeOf(call()), 'the swept work ran again silently instead of being refused').toBe('RunSweptError');
    expect(state.effects).toBe(1);
  });

  it('the slow sweep path (suspended-run expiry on) leaves the same protection', async () => {
    const s = await make(); const j = toJournal(s.runs); const id = `slow-${unique()}`;
    const { state, call } = rig();
    await call(j, { runId: id });
    expect((await sweepAll(j, { suspendedTtlMs: HOUR })).purged).toContain(id);
    expect(await outcomeOf(call(j, { runId: id })), 'the swept work ran again silently instead of being refused').toBe('RunSweptError');
    expect(state.effects).toBe(1);
  });

  it('a workflow door run id: after the sweep the same id is refused and the step does not run again', async () => {
    const s = await make(); const j = toJournal(s.runs); const id = `wf-${unique()}`;
    const runs = { n: 0 };
    const wf = {
      build: () => [{ id: 's1' }],
      // The step's body: it counts how often it really ran (the swept id must be refused before it runs again).
      run: async (input: unknown) => { runs.n++; return { ok: true, input }; },
    };
    const gnl = createGnl({ journal: j, workflows: { w: wf as never } });
    await gnl.runWorkflow('w', { a: 1 }, { runId: id } as never);
    expect(runs.n).toBe(1);
    expect((await sweepAll(j)).purged).toContain(id);
    expect(await outcomeOf(gnl.runWorkflow('w', { a: 1 }, { runId: id } as never)), 'the swept work ran again silently instead of being refused').toBe('RunSweptError');
    expect(runs.n).toBe(1);
  });

  // ---- siblings: green today, must stay green ----
  it('SIBLING: within retention the same id returns the recorded answer and does not run again', async () => {
    const s = await make(); const j = toJournal(s.runs); const id = `young-${unique()}`;
    const { state, call } = rig();
    const first: any = await call(j, { runId: id });
    // Nothing is old enough: the sweep takes nothing, and leaves no refusal behind.
    const swept = await sweepRuns(j as never, { olderThanMs: 24 * HOUR } as never);
    expect(swept.purged).not.toContain(id);
    const again: any = await call(j, { runId: id });
    expect(again.text).toBe(first.text);
    expect(state.effects).toBe(1);
  });

  it('SIBLING: a different id after the sweep is new work and runs', async () => {
    const s = await make(); const j = toJournal(s.runs); const id = `old-${unique()}`;
    const { state, call } = rig();
    await call(j, { runId: id });
    await sweepAll(j);
    await call(j, { runId: `new-${unique()}` });
    expect(state.effects).toBe(2);
  });

  it("SIBLING: 'run it again anyway' (tombstonePolicy 'ignore') runs exactly once and leaves a normal record", async () => {
    const s = await make(); const j = toJournal(s.runs); const id = `again-${unique()}`;
    const { state, call } = rig();
    await call(j, { runId: id });
    await sweepAll(j);
    const second: any = await call(j, { runId: id, tombstonePolicy: 'ignore' });
    expect(state.effects, 'the explicit choice runs the work once more').toBe(2);
    expect(second.text).toBe(SECRET_OUT);
    // A normal record: its answer is recorded, so a repeat under the same explicit choice replays it.
    const third: any = await call(j, { runId: id, tombstonePolicy: 'ignore' });
    expect(third.text).toBe(SECRET_OUT);
    expect(state.effects, 'the re-run left a recorded answer: no third effect').toBe(2);
    expect(await j.readRun!(id), 'the re-run left a normal record on the store').not.toEqual([]);
    expect(await readTombstoneOnStore(j, id), 'and no tombstone').toBeUndefined();
  });

  it('a tombstone exists after a plain sweep and holds no user content: only digests and bookkeeping, nothing of the prompt, args or answer', async () => {
    const s = await make(); const j = toJournal(s.runs); const id = `content-${unique()}`;
    const { call, tools, model } = rig();
    const key = `wk-SECRET-${unique()}`;
    await call(j, { runId: id, resourceId: 'u-secret-ayse' });
    const gnl = createGnl({ journal: j, agents: { 'pay': { model: model(), tools: tools as never, maxSteps: 4 } } });
    await gnl.run('pay', { prompt: SECRET_PROMPT, workKey: key, resourceId: 'u-secret-bob' });
    const purged = (await sweepAll(j)).purged;
    expect(purged.length).toBeGreaterThanOrEqual(2);
    // The tombstones are the store's: one per swept run, read as the store keeps them.
    const keys = purged;
    for (const k of keys) expect(await readTombstoneOnStore(j, k), 'the sweep must leave a tombstone per swept run').toBeDefined();
    const stored = await Promise.all(keys.map(async (k) => [k, await readTombstoneOnStore(j, k)] as const));
    const banned = [SECRET_PROMPT, SECRET_ARGS, SECRET_OUT, 'secret-ayse', 'secret-bob', key];
    for (const [k, v] of stored) {
      const text = k + ' ' + JSON.stringify(v ?? null);
      for (const b of banned) expect(text, `value of ${k} must not hold '${b}'`).not.toContain(b);
      // Every field is a number (a time), a hex digest, or a kind word — never free text.
      const fields = (v && typeof v === 'object' ? Object.values(v as object) : []) as unknown[];
      for (const f of fields) {
        if (typeof f === 'string') expect(f, `string field of ${k}`).toMatch(/^([0-9a-f]{8,128}|resource|org)$/);
        else expect(['number', 'boolean']).toContain(typeof f);
      }
      expect(text.length).toBeLessThan(512);
    }
  });

  it('SIBLING: erasure is a different mechanism and is unchanged: an erased run id is refused as erased, and nothing of the person stays', async () => {
    const s = await make(); const j = toJournal(s.runs); const id = `erased-${unique()}`;
    const { state, call } = rig();
    await call(j, { runId: id, resourceId: 'u-erased', threadId: `T-${id}` });
    const before = JSON.stringify(await j.readRun!(id));
    expect(before, 'the run held the person\'s words before the erasure').toContain(SECRET_ARGS);
    expect(await listedFor(j, 'u-erased'), 'the person\'s run was listed before the erasure').toContain(id);
    await eraseSubject(s, 'u-erased');
    await expect(call(j, { runId: id, resourceId: 'u-erased', threadId: `T-${id}` })).rejects.toMatchObject({ name: 'RunErasedError' });
    expect(state.effects).toBe(1);
    expect(await j.readRun!(id), 'no record of the erased run is left on the store').toEqual([]);
    expect(await listedFor(j, 'u-erased'), 'the person has no run left').toEqual([]);
    const text = JSON.stringify(await sideRowsSnapshot(j));
    for (const b of [SECRET_PROMPT, SECRET_ARGS, SECRET_OUT, 'u-erased']) expect(text, `the store's side rows must not hold '${b}'`).not.toContain(b);
  });
});
