// K-7a, ruling T2: the tombstone rule lives at the ONE point where a run is born (`claimRunOwner`, the same point
// that already refuses an erased id), not in copies at the doors. So every entry that gives birth to a run — with
// or without a door — meets it:
//   - `durableTool` used directly with a journal and a run id;
//   - a standalone `@gnldev/workflow` `wf.run(input, { runId, journal })` over a durable journal;
//   - `resumeRun` on a swept id (it answers RunSweptError, not "no recorded input");
//   - FAKE-FIX CATCHER: a new way of giving birth to a run that calls ONLY `claimRunOwner` (no door, no gate of
//     its own) is refused too, in the root journal and in an organization's view.
//
// PROPOSED SURFACE: none new. `RunSweptError`, `sweepRuns({ olderThanMs, now })`, `claimRunOwner` (exported).
// Postgres runs when GNL_PG_URL is set (a database of its own per test).
import { describe, it, expect, beforeAll, afterEach, vi } from 'vitest';
import { stepCountIs } from 'ai';
import { createRequire } from 'node:module';
import { InMemoryStorage, sweepRuns, toJournal, withOrg, durableTool, claimRunOwner, resumeRun, runDurable, user, type Storage } from '../src/index.js';
import { SqliteStorage } from '../src/sqlite-storage.js';
import { PostgresStorage } from '../src/postgres-storage.js';
import { workflow, step } from '@gnldev/workflow';
import { seedModelStep, modelRecord } from './store-seed.js';
import { scopeOf } from '../src/store-scope.js';
import { engineOf } from '../src/store/port.js';
import type { SqlEngine } from '../src/store/sql-dialect/dialect.js';
import { createMockModel, countToolResults, toolCallResult, finalTextResult } from './mock.js';

beforeAll(() => { vi.spyOn(console, 'warn').mockImplementation(() => {}); });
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
    const name = `k7a_b_${process.pid}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    const admin = new pg.Client({ connectionString: PG_URL });
    await admin.connect();
    await admin.query(`CREATE DATABASE ${name}`);
    const u = new URL(PG_URL); u.pathname = `/${name}`;
    const s = new PostgresStorage({ connectionString: u.toString() });
    ends.push(async () => { await s.close(); await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`); await admin.end(); });
    return s;
  }]);
}

const HOUR = 3_600_000;
const unique = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const outcomeOf = (p: Promise<unknown>): Promise<string> => p.then(() => 'ran', (e: { name?: string }) => e?.name ?? 'error');
/** The row count of every table of the store: what a refused birth must leave as it was. */
async function rowCounts(j: unknown): Promise<Record<string, number>> {
  const e = engineOf((await scopeOf(j as never, 'rows')).store) as SqlEngine;
  const names = (e.dialect.name === 'sqlite'
    ? await e.query(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`)
    : await e.query(`SELECT table_name AS name FROM information_schema.tables WHERE table_schema = current_schema() ORDER BY 1`)).rows.map((r: any) => String(r.name));
  const out: Record<string, number> = {};
  for (const name of names) out[name] = (await e.query(`SELECT * FROM "${name}"`)).rows.length;
  return out;
}
const sweepAll = (journal: unknown) => sweepRuns(journal as never, { olderThanMs: HOUR, now: Date.now() + 24 * HOUR } as never);

describe.each(STORES)('a swept id is refused where a run is born — %s', (_name, make) => {
  it('durableTool used directly: the same journal and run id after the sweep is refused and the tool does not run again', async () => {
    const s = await make(); const j = toJournal(s.runs); const id = `dt-${unique()}`;
    let runs = 0;
    // A tool per call, as a host's loop builds one per request (a new process's view of the same run id).
    const tool = () => durableTool({ description: 'x', execute: async () => { runs++; return { ok: runs }; } } as never, { journal: j, runId: id } as never, 'x');
    await (tool() as any).execute({ a: 1 }, { toolCallId: 'c1' });
    expect((await sweepAll(j)).purged, 'the run was swept').toContain(id);
    const outcome = await outcomeOf((tool() as any).execute({ a: 1 }, { toolCallId: 'c1' }));
    expect(runs, 'the swept work ran again: executions after the repeat').toBe(1);
    expect(outcome, 'the repeat on a swept run id').toBe('RunSweptError');
  });

  it('a standalone workflow over a durable journal: wf.run with the same run id after the sweep is refused and the step does not run again', async () => {
    const s = await make(); const j = toJournal(s.runs); const id = `sw-${unique()}`;
    let runs = 0;
    const wf = workflow<number>().then(step('s1', async (x: number) => { runs++; return x + 1; }));
    await (wf as any).run(1, { runId: id, journal: j });
    expect((await sweepAll(j)).purged, 'the run was swept').toContain(id);
    const outcome = await outcomeOf((wf as any).run(1, { runId: id, journal: j }));
    expect(runs, 'the swept step ran again').toBe(1);
    expect(outcome, 'the repeat on a swept run id').toBe('RunSweptError');
  });

  it('resumeRun on a swept id answers RunSweptError (not "no recorded input"), and runs nothing', async () => {
    const s = await make(); const j = toJournal(s.runs); const id = `rs-${unique()}`;
    let runs = 0;
    const tools = { charge: { description: 'c', sideEffect: true, recover: async () => ({ done: false as const }), execute: async () => { runs++; return { ok: 1 }; } } };
    const model = () => createMockModel(async ({ prompt }: any) => countToolResults(prompt) === 0 ? toolCallResult('charge', 'c-0', {}) : finalTextResult('done'));
    await runDurable({ journal: j, runId: id, model: model(), tools, prompt: 'x', stopWhen: stepCountIs(4) } as never);
    expect((await sweepAll(j)).purged).toContain(id);
    const err = await resumeRun(id, { journal: j, model: model(), tools, stopWhen: stepCountIs(4) } as never).then(() => ({ name: 'ran', message: '' }), (e: Error) => e);
    expect(runs).toBe(1);
    expect(err.name, `what resumeRun said: ${err.message.slice(0, 100)}`).toBe('RunSweptError');
  });

  it('FAKE-FIX CATCHER: a new birth path that calls only claimRunOwner (no door) is refused for a swept id', async () => {
    const s = await make(); const j = toJournal(s.runs); const id = `fx-${unique()}`;
    // A door of its own: begins a run with the one birth function and writes its records. It has no gate of its own.
    let writes = 0;
    const newDoor = async (journal: any) => {
      await claimRunOwner(journal, id, user('ayse'));
      writes++;
      await seedModelStep(journal, id, modelRecord(2), { caller: user('ayse') });
    };
    await newDoor(j);
    expect((await sweepAll(j)).purged, 'the run was swept').toContain(id);
    const before = await rowCounts(j);
    expect(Object.values(before).reduce((a, b) => a + b, 0), 'the store holds rows to compare').toBeGreaterThan(0);
    expect(await outcomeOf(newDoor(j)), 'the birth of a swept id').toBe('RunSweptError');
    expect(writes, 'the new door went on to write after its birth was refused').toBe(1);
    expect(await rowCounts(j), 'nothing of the refused run was written').toEqual(before);
  });

  it('FAKE-FIX CATCHER: the same, in an organization\'s partition (the tombstone lives in the organization\'s view)', async () => {
    const s = await make(); const root = toJournal(s.runs); const org = withOrg(root, 'acme'); const id = `fo-${unique()}`;
    await claimRunOwner(org as never, id, user('ayse', 'acme'));
    await seedModelStep(org, id, modelRecord(2), { caller: user('ayse', 'acme') });
    // The organization's own sweep.
    expect((await sweepAll(org)).purged.length, 'the run was swept').toBeGreaterThan(0);
    expect(await outcomeOf(claimRunOwner(org as never, id, user('ayse', 'acme'))), 'the birth of a swept id in the organization').toBe('RunSweptError');
  });

  it('SIBLING: an id nobody swept is born, and a different id after a sweep is born', async () => {
    const s = await make(); const j = toJournal(s.runs);
    await claimRunOwner(j as never, `ok-${unique()}`, user('ayse'));
    const old = `old-${unique()}`;
    await claimRunOwner(j as never, old, user('ayse'));
    await seedModelStep(j, old, modelRecord(2), { caller: user('ayse') });
    await sweepAll(j);
    await claimRunOwner(j as never, `fresh-${unique()}`, user('ayse'));
  });
});
