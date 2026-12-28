// K-7b — what a run start costs the store, measured (hook: test/k7b/cost.ts). Every number is printed as a
// `K7B-COST {json}` line for the verifier to compare base vs branch.
//
// ASSERTED (the decision leaves no room): the paths with NO mismatch — a fresh agent run, and the same agent run
// asked for again with the same input — cost no more than on the base. The fingerprint those paths compare is
// already in `:input`, which every agent start already reads (run.ts admitAgentEntry), so a warning that
// "costs nothing until it fires" needs no new read or write there.
//
// ALSO ASSERTED (B10): the workflow door — the fingerprint rides on the `<runId>:input` record every workflow
// run already writes (implementer, k7b-duzeltme.md), so a fresh workflow run, a same-input and a different-input
// replay cost no more than the base. MEASURED ONLY: the agent mismatch paths (B2: per-process memory, no write).
//
// Baseline (MEASURED on 2cf7b992, `.impl/t-k7b-cost-base.log`): filled into BASE below.
import { describe, it, expect, afterAll } from 'vitest';
import { createRequire } from 'node:module';
import { workflow, step } from '@gnldev/workflow';
import { InMemoryStorage, toJournal, type Storage } from '../src/index.js';
import { SqliteStorage } from '../src/sqlite-storage.js';
import { PostgresStorage } from '../src/postgres-storage.js';
import { runDurable, streamDurable } from '../src/run.js';
import { createGnl } from '../src/registry.js';
import { createMockModel, finalTextResult } from './mock.js';
import { countJournal, countPgStatements, isLivenessHeartbeat } from './k7b/cost.js';
import { captureWarnings } from './k7b/warnings.js';

const PG_URL = process.env.GNL_PG_URL;
const pg = createRequire(import.meta.url)('pg');
const ends: Array<() => Promise<unknown>> = [];
afterAll(async () => { for (const e of ends.splice(0).reverse()) await e(); });

const model = () => createMockModel(async () => finalTextResult('ANSWER'));
const pay = () => workflow<{ amount: number }>().then(step('charge', async (i: { amount: number }) => ({ charged: i.amount })));

type Cost = { reads: number; writes: number; journal?: { reads: number; writes: number }; store?: { reads: number; writes: number; tx: number } };
type Scenario = 'agent-fresh' | 'stream-fresh' | 'gnl-run-fresh' | 'gnl-stream-fresh' | 'agent-same' | 'agent-diff-1st' | 'agent-diff-2nd' | 'wf-fresh' | 'wf-same' | 'wf-diff-1st';

/** Per store, per scenario: the base the tip may not exceed. */
// POSTGRES — MEASURED on the base (2cf7b992), three runs identical (`.impl/t-k7b-cost-base-1..3.log`): statements the server
// receives, the store's included (BEGIN/COMMIT count as writes). Measured, not asserted: agent-diff-1st 17/16.
// IN-MEMORY / SQLITE — PL135 (review finding 5): the count is Journal calls + the store's statements (k7b/cost.ts
// countJournal, test/store-statements.ts; the store's BEGIN/COMMIT folded into writes). The base's numbers (2cf7b992:
// Journal calls only, a store did not exist; agent-fresh 31/10, agent-same 17/3, wf-fresh 15/4, wf-same 10/2,
// wf-diff-1st 10/2) are not in this unit, so the base is MEASURED on HEAD e52991c1 (+ the PL135 working-tree edits),
// 2026-12-04, as journal calls (reads/writes) + store statements (reads/writes/tx):
//   in-memory  agent-fresh 34/18 = J 24/8 + S 10/6/4    agent-same 21/8 = J 16/3 + S 5/3/2    wf-fresh 17/10 = J 10/3 + S 7/5/2
//              wf-same 11/2 = J 9/2 + S 2/0/0            wf-diff-1st 11/2 = J 9/2 + S 2/0/0
//   sqlite     agent-fresh 33/18 = J 24/8 + S 9/6/4     (the rest as in-memory; wf-fresh 16/10 = J 10/3 + S 6/5/2)
// Not asserted: agent-diff-1st 22/8, agent-diff-2nd 21/8 (both stores).
// RESTATED IN STORE UNITS (db16/b18): the Journal no longer carries the run's records, so a start is now counted as the store's
// statements (reads / writes + BEGIN and COMMIT) plus the few Journal calls left. The numbers below are MEASURED on this branch
// (in-memory and sqlite are the same store: the K7B-COST line prints the parts), and are the bound a later change may not exceed:
//   agent-fresh 36/37 = S 36/25/12      agent-same 26/15 = S 26/11/4     wf-fresh 22/25 = J 1/0 + S 21/17/8
//   wf-same 20/15 = J 1/0 + S 19/9/6    wf-diff-1st 20/15 = J 1/0 + S 19/9/6     (agent-diff-1st 27/15, agent-diff-2nd 26/15: not asserted)
// WF-FRESH 22/27 (+2 writes) SINCE 98abc295, the registry door records its workflow run `running` at the entry. MEASURED by statement
// text, the old door reproduced by handing the store's admission `writesOutcome: false`: reads and BEGIN/COMMIT unchanged, the run's one
// INSERT carries the outcome, and the two new writes are two upserts of the organization's run counter (`gnl_org_run_counts`: the ending
// moves the run from `running` to `completed`), as k7b12-workflow-healthy-path-cost.test.ts names them.
// POSTGRES WF-FRESH 17/27: the 17/25 measured on 221dff78 (below) plus those same two upserts, which every engine sends. REASONED from the
// statement text on SQLite, NOT yet measured on a Postgres server: it awaits the server run's confirmation.
// POSTGRES: restated in store units from the server run of 221dff78 (db16/t18 HEAD, which includes the db16/b18 store): agent-fresh 29/44,
// agent-same 21/22, agent-diff-1st 22/22 (not asserted), agent-diff-2nd 21/22 (not asserted), wf-fresh 17/25, wf-same 16/15, wf-diff-1st 16/15.
// Every read of an agent start is accounted (aa900fea: the run's own tombstone and its call rows are read once each; the fresh
// reads that remain each serve a later moment of the attempt).
// A HEALTHY RUN TO ITS ANSWER, THROUGH EVERY AGENT DOOR (agent-fresh, stream-fresh, gnl-run-fresh, gnl-stream-fresh; in-memory and
// sqlite): a canceled run's answer is told by the write of the ending itself, so a run nobody canceled asks nothing more. MEASURED on
// the source before that rule (d939d691^) and after it (5267fd24), three runs each, all identical: agent-fresh 26/34, stream-fresh
// 27/34, gnl-run-fresh 75/76, gnl-stream-fresh 74/74. agent-fresh is held to what it costs now, no longer to 36/37, whose slack
// hid ten reads. Postgres: the three new paths are printed, and not asserted until measured on a server.
// gnl-stream-fresh reads one more since fbbb810d (74 -> 75, both stores): "text" is what the output processors returned, and
// that is read once from the run's record after its end; the events it is followed by hold the model's own text. Accepted.
// Its writes are 74 -> 76 with the same change, and no write is new: ".text" now resolves one read later, so the run's two trailing
// writes fall inside the counting window instead of just after it. gnl-run-fresh, which always waited for them, is 76 too.
const BASE: Record<string, Partial<Record<Scenario, Cost>>> = {
  'in-memory': { 'agent-fresh': { reads: 26, writes: 34 }, 'stream-fresh': { reads: 27, writes: 34 }, 'gnl-run-fresh': { reads: 75, writes: 76 }, 'gnl-stream-fresh': { reads: 75, writes: 76 }, 'agent-same': { reads: 26, writes: 15 }, 'wf-fresh': { reads: 22, writes: 27 }, 'wf-same': { reads: 20, writes: 15 }, 'wf-diff-1st': { reads: 20, writes: 15 } },
  sqlite: { 'agent-fresh': { reads: 26, writes: 34 }, 'stream-fresh': { reads: 27, writes: 34 }, 'gnl-run-fresh': { reads: 75, writes: 76 }, 'gnl-stream-fresh': { reads: 75, writes: 76 }, 'agent-same': { reads: 26, writes: 15 }, 'wf-fresh': { reads: 22, writes: 27 }, 'wf-same': { reads: 20, writes: 15 }, 'wf-diff-1st': { reads: 20, writes: 15 } },
  postgres: { 'agent-fresh': { reads: 29, writes: 44 }, 'agent-same': { reads: 21, writes: 22 }, 'wf-fresh': { reads: 17, writes: 27 }, 'wf-same': { reads: 16, writes: 15 }, 'wf-diff-1st': { reads: 16, writes: 15 } },
};

async function measureAll(kind: string, storage: Storage, counter: () => { start(): void; stop(): Cost }, wrap: (j: unknown) => unknown): Promise<Record<Scenario, Cost>> {
  const w = captureWarnings();
  try {
    const raw = toJournal(storage.runs);
    const j = await wrap(raw);
    const out = {} as Record<Scenario, Cost>;
    const at = async (name: Scenario, fn: () => Promise<unknown>) => { const c = counter(); c.start(); await fn(); out[name] = c.stop(); };
    const id = `k7b-cost-${kind}-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    await at('agent-fresh', () => runDurable({ journal: j, model: model(), runId: id, prompt: 'A' } as never));
    await at('agent-same', () => runDurable({ journal: j, model: model(), runId: id, prompt: 'A' } as never));
    await at('agent-diff-1st', () => runDurable({ journal: j, model: model(), runId: id, prompt: 'B' } as never));
    await at('agent-diff-2nd', () => runDurable({ journal: j, model: model(), runId: id, prompt: 'C' } as never));
    const gnl = createGnl({ journal: j as never, workflows: { pay: pay() } as never });
    const wid = `${id}-wf`;
    await at('wf-fresh', () => gnl.runWorkflow('pay', { amount: 1 }, { runId: wid } as never));
    await at('wf-same', () => gnl.runWorkflow('pay', { amount: 1 }, { runId: wid } as never));
    await at('wf-diff-1st', () => gnl.runWorkflow('pay', { amount: 2 }, { runId: wid } as never));
    // After the paths above, so what a registry run still settles behind its answer is in none of their windows.
    // The executor's sweeper ticks every second and reads the store each time: a tick inside a window adds reads that no path asked
    // for (gnl-run-fresh 75 -> 77 under load). It is held (`sweepMs: 0`) so the count is the path's own; the number is not loosened.
    const agents = createGnl({ journal: j as never, agents: { a: { model: model() } } as never, detached: { sweepMs: 0 } } as never);
    await at('stream-fresh', async () => (await streamDurable({ journal: j, model: model(), runId: `${id}-s`, prompt: 'A' } as never)).text);
    await at('gnl-run-fresh', () => agents.run('a', { runId: `${id}-g`, prompt: 'A' } as never));
    await at('gnl-stream-fresh', async () => (await agents.stream('a', { runId: `${id}-gs`, prompt: 'A' } as never)).text);
    return out;
  } finally { w.restore(); }
}

function journalCounter(): { wrap: (j: unknown) => unknown; counter: () => { start(): void; stop(): Cost } } {
  let count: ReturnType<typeof countJournal>['count'] | undefined;
  return {
    // Journal calls + the store's statements (k7b/cost.ts countJournal); the parts are printed beside the sums.
    wrap: async (j) => { const r = await countJournal(j as object); count = r.count; return r.journal; },
    counter: () => ({ start() { count!.reset(); }, stop() { return { reads: count!.reads, writes: count!.writes, journal: { ...count!.journal }, store: { reads: count!.store!.reads, writes: count!.store!.writes, tx: count!.store!.tx } }; } }),
  };
}

const CASES: Array<[string, () => Promise<{ storage: Storage; counter: () => { start(): void; stop(): Cost }; wrap: (j: unknown) => unknown }>]> = [
  ['in-memory', async () => ({ storage: new InMemoryStorage(), ...journalCounter() })],
  ['sqlite', async () => ({ storage: new SqliteStorage(':memory:'), ...journalCounter() })],
];
if (PG_URL) {
  CASES.push(['postgres', async () => {
    const name = `k7b_c_${process.pid}_${Date.now().toString(36)}`;
    const admin = new pg.Client({ connectionString: PG_URL });
    await admin.connect();
    await admin.query(`CREATE DATABASE ${name}`);
    const u = new URL(PG_URL); u.pathname = `/${name}`;
    const storage = new PostgresStorage({ connectionString: u.toString() });
    ends.push(async () => { await storage.close(); await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`); await admin.end(); });
    // Warm the pool and the store's one-time checks, so a birth is measured, not a connection.
    await runDurable({ journal: toJournal(storage.runs), model: model(), runId: `${name}-warm`, prompt: 'warm' } as never);
    return {
      storage, wrap: (j) => j,
      counter: () => { let c: ReturnType<typeof countPgStatements> | undefined; return { start() { c = countPgStatements(pg, isLivenessHeartbeat); }, stop() { c!.stop(); return { reads: c!.reads, writes: c!.writes }; } }; },
    };
  }]);
}

describe.each(CASES)('K-7b: run start cost — %s', (kind, make) => {
  it('no-mismatch agent paths and every workflow path (B10) cost no more than the base; every path is printed as K7B-COST', async () => {
    const { storage, counter, wrap } = await make();
    if (kind !== 'postgres') ends.push(async () => { await (storage as { close?: () => Promise<void> }).close?.(); });
    // B23/B34 (verifier, measured on base AND tip under load): on Postgres the counter sees every statement of the
    // process, so a liveness check or the sweeper that lands in the window adds one (agent-fresh 31→32, wf-same 13→14,
    // on both sides). Such statements only ADD; the path's own cost is the smallest of three measurements.
    // B126 (`k7b-dogrulama-12.md` finding 6): the liveness heartbeat (`process-liveness.ts`, `holdsOwn` every second) is
    // excluded from the count by its exact text (`isLivenessHeartbeat`), so it cannot enter a path's cost even when it lands
    // in all three windows (agent-same 17→18 under load, on base and tip).
    let got = await measureAll(kind, storage, counter, wrap);
    if (kind === 'postgres') {
      for (let i = 0; i < 2; i++) {
        const again = await measureAll(kind, storage, counter, wrap);
        for (const k of Object.keys(got) as Array<keyof typeof got>) got[k] = { reads: Math.min(got[k].reads, again[k].reads), writes: Math.min(got[k].writes, again[k].writes) };
      }
    }
    // Printed after the warning capture is off (it replaces console.log too).
    process.stdout.write(`K7B-COST ${JSON.stringify({ store: kind, ...got })}\n`);
    for (const s of ['agent-fresh', 'stream-fresh', 'gnl-run-fresh', 'gnl-stream-fresh', 'agent-same', 'wf-fresh', 'wf-same', 'wf-diff-1st'] as const) {
      const base = BASE[kind]?.[s];
      if (!base) continue; // not yet measured for this store
      expect(got[s].reads, `${kind} ${s}: reads (base ${base.reads})`).toBeLessThanOrEqual(base.reads);
      expect(got[s].writes, `${kind} ${s}: writes (base ${base.writes})`).toBeLessThanOrEqual(base.writes);
    }
  });
});
