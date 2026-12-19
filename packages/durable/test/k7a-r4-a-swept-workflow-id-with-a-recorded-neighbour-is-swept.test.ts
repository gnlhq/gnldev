// K-7a round R4, R-D3 (k7a-kararlar.md "Round R4"; finding 4 of k7a-dogrulama-4.md, mutation M7): the doors that enter through
// `admitRun` ask the tombstone FIRST, before the ownership question is answered. A swept id X whose neighbour `X:m1` is recorded
// (a chat turn, a composed child) reads as "someone else's run" to the ownership question; asked in that order the caller gets
// `RunOwnerMismatchError`, which sends them to the wrong remedy. The answer must be `RunSweptError`, and nothing runs.
//
// This file: the workflow door (`runWorkflow` with a raw run id). The MCP door lives in packages/mcp/test, the queue door in
// packages/queue/test (same file name stem). Real SQLite always, real Postgres when GNL_PG_URL is set.
import { describe, it, expect, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import { InMemoryStorage, createGnl, sweepRuns, toJournal, claimRunOwner, user, type Storage } from '../src/index.js';
import { workflow, step } from '@gnldev/workflow';
import { seedModelStep, modelRecord } from './store-seed.js';
import { scopeOf } from '../src/store-scope.js';
import { engineOf } from '../src/store/port.js';
import type { SqlEngine } from '../src/store/sql-dialect/dialect.js';
import { SqliteStorage } from '../src/sqlite-storage.js';
import { PostgresStorage } from '../src/postgres-storage.js';

const PG_URL = process.env.GNL_PG_URL;
const ends: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const e of ends.splice(0).reverse()) await e(); });
const STORES: Array<[string, () => Promise<Storage>]> = [
  ['in-memory', async () => new InMemoryStorage()],
  ['sqlite', async () => new SqliteStorage(':memory:') as unknown as Storage],
];
if (PG_URL) STORES.push(['postgres (real)', async () => {
  const pg = createRequire(import.meta.url)('pg');
  const name = `k7a_r4w_${process.pid}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  const admin = new pg.Client({ connectionString: PG_URL });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${name}`);
  const u = new URL(PG_URL); u.pathname = `/${name}`;
  const s = new PostgresStorage({ connectionString: u.toString() }) as unknown as Storage;
  ends.push(async () => { await (s as any).close?.(); await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`); await admin.end(); });
  return s;
}]);

const HOUR = 3_600_000;
const unique = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const outcomeOf = (p: Promise<unknown>): Promise<string> => p.then(() => 'ran', (e: { name?: string }) => e?.name ?? 'error');

/** A workflow whose only step is a side effect counted OUTSIDE the engine. */
const countingWorkflow = (runs: { n: number }) => workflow<unknown>().then(step('s1', async (input: unknown) => { runs.n++; return { ok: true, input }; }));

/** The row count of every table of the store: what a refused call must leave as it was. */
async function rowCounts(j: unknown): Promise<Record<string, number>> {
  const e = engineOf((await scopeOf(j as never, 'rows')).store) as SqlEngine;
  const names = (e.dialect.name === 'sqlite'
    ? await e.query(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`)
    : await e.query(`SELECT table_name AS name FROM information_schema.tables WHERE table_schema = current_schema() ORDER BY 1`)).rows.map((r: any) => String(r.name));
  const out: Record<string, number> = {};
  for (const name of names) out[name] = (await e.query(`SELECT * FROM "${name}"`)).rows.length;
  return out;
}

describe.each(STORES)('R-D3: a swept workflow run id whose neighbour is recorded is refused as swept — %s', (_name, make) => {
  it('X swept, `X:m1` recorded: runWorkflow(X) answers RunSweptError (not RunOwnerMismatchError) and the step does not run', async () => {
    const s = await make(); const j = toJournal(s.runs); const id = `wr4-${unique()}`;
    const runs = { n: 0 };
    const gnl = createGnl({ journal: j, workflows: { pay: countingWorkflow(runs) as never } });
    await gnl.runWorkflow('pay', { a: 1 }, { runId: id } as never);
    expect(runs.n, 'the workflow ran once').toBe(1);
    expect((await sweepRuns(j as never, { olderThanMs: HOUR, now: Date.now() + 24 * HOUR } as never)).purged, 'the run was swept').toContain(id);
    // The neighbour is born AFTER the sweep, by someone else: a recorded run `X:m1` (the id X itself is not it).
    await claimRunOwner(j as never, `${id}:m1`, user('mehmet'));
    await seedModelStep(j, `${id}:m1`, modelRecord(2), { caller: user('mehmet') });
    const before = await rowCounts(j);
    expect(Object.values(before).reduce((a, b) => a + b, 0), 'the store holds rows to compare').toBeGreaterThan(0);
    const outcome = await outcomeOf(gnl.runWorkflow('pay', { a: 1 }, { runId: id } as never));
    expect(outcome, `a swept id with a recorded neighbour must be refused as swept`).toBe('RunSweptError');
    expect(runs.n, 'nothing ran: the step executions after the refused call').toBe(1);
    expect(await rowCounts(j), 'the refused call wrote nothing').toEqual(before);
  });

  it('SIBLING: the neighbour alone is not refused as swept — `X:m1` is its own id, only X is swept', async () => {
    const s = await make(); const j = toJournal(s.runs); const id = `wr4s-${unique()}`;
    const runs = { n: 0 };
    const gnl = createGnl({ journal: j, workflows: { pay: countingWorkflow(runs) as never } });
    await gnl.runWorkflow('pay', { a: 1 }, { runId: id } as never);
    await sweepRuns(j as never, { olderThanMs: HOUR, now: Date.now() + 24 * HOUR } as never);
    expect(await outcomeOf(gnl.runWorkflow('pay', { a: 1 }, { runId: `${id}:m1` } as never)), 'a neighbour id that was never swept').toBe('ran');
    expect(runs.n).toBe(2);
  });
});
