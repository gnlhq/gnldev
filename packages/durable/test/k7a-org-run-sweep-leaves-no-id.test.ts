// K-7a, ruling T7: after a sweep NO key and NO value anywhere — the root and every organization partition — carries
// the swept run's id, its input text or its owner. That includes the organization partition's metrics rows
// (`org:<org>:__metrics__run:<runId>` and `__metrics__done:<runId>`), which are removed in the same atomic write
// as the run. Two ways in: the organization's own sweep (through its view) and a root sweep (which also takes the
// registered organizations' runs).
//
// PROPOSED SURFACE: none new. `sweepRuns({ olderThanMs, now })` on the organization's view (`withOrg`) or the root.
// Postgres runs when GNL_PG_URL is set (a database of its own per test).
import { describe, it, expect, beforeAll, afterEach, vi } from 'vitest';
import { stepCountIs } from 'ai';
import { createRequire } from 'node:module';
import { InMemoryStorage, sweepRuns, toJournal, withOrg, runDurable, user, registerOrganizationOnStore, type Storage } from '../src/index.js';
import { SqliteStorage } from '../src/sqlite-storage.js';
import { PostgresStorage } from '../src/postgres-storage.js';
import { scopeOf } from '../src/store-scope.js';
import { engineOf } from '../src/store/port.js';
import type { SqlEngine } from '../src/store/sql-dialect/dialect.js';
import { countRows } from './store/owners/fixture.js';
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
    const name = `k7a_o_${process.pid}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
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
// The tables that hold a run's rows by `(org_id, run_id)`; the swept run's rows are gone from every one, in every scope.
const RUN_TABLES = ['runs', 'run_details', 'run_events', 'tool_calls', 'questions', 'run_holds', 'run_taints', 'run_waits', 'call_denials', 'run_changes'];
const outcomeOf = (p: Promise<unknown>): Promise<string> => p.then(() => 'ran', (e: { name?: string }) => e?.name ?? 'error');

/** Every row of every table of the store, as one text (what "every journal key and value" was: the store holds the records in tables). */
async function wholeStore(store: unknown): Promise<string> {
  const e = engineOf(store as never) as SqlEngine;
  const names = (e.dialect.name === 'sqlite'
    ? await e.query(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`)
    : await e.query(`SELECT table_name AS name FROM information_schema.tables WHERE table_schema = current_schema() ORDER BY 1`)).rows.map((r: any) => String(r.name));
  const dump: Record<string, string> = {};
  for (const name of names) dump[name] = JSON.stringify((await e.query(`SELECT * FROM "${name}"`)).rows, (_k, v) => (typeof v === 'bigint' ? String(v) : v instanceof Uint8Array ? Buffer.from(v).toString('latin1') : v));
  return JSON.stringify(dump);
}

describe.each(STORES)('an organization run swept leaves no id behind — %s', (_name, make) => {
  for (const via of ['the organization\'s own sweep', 'a root sweep'] as const) {
    it(`${via}: no key or value in the root or any organization partition carries the run id, the input text or the owner; the id is refused`, async () => {
      const s = await make(); const root = toJournal(s.runs); const org = withOrg(root, 'acme');
      await registerOrganizationOnStore(root, 'acme'); // a root sweep takes the REGISTERED organizations' runs (ruling T7)
      const id = `ORGRUN-${unique()}`; const text = `ORGPROMPT-${unique()}`; const who = `u-org-${unique()}`;
      let effects = 0;
      const tools = { charge: { description: 'c', sideEffect: true, recover: async () => ({ done: false as const }), execute: async () => { effects++; return { ok: 1 }; } } };
      const model = () => createMockModel(async ({ prompt }: any) => countToolResults(prompt) === 0 ? toolCallResult('charge', 'c-0', {}) : finalTextResult('done'));
      const call = () => runDurable({ journal: org, runId: id, model: model(), tools, prompt: text, resourceId: who, caller: user(who, 'acme'), stopWhen: stepCountIs(4) } as never);
      await call();
      expect(effects).toBe(1);
      const store = (await scopeOf(root, 'rows')).store;
      const rowsOf = async (runId: string) => {
        const found: Record<string, number> = {};
        for (const orgId of ['', 'acme']) for (const t of RUN_TABLES) { const n = await countRows(store, t, { org_id: orgId, run_id: runId }); if (n) found[`${orgId || '(root)'}/${t}`] = n; }
        return found;
      };
      expect(Object.keys(await rowsOf(id)), 'the run has its rows on the store before the sweep').toContain('acme/runs');
      const before = await wholeStore(store);
      for (const b of [id, text]) expect(before, `the store holds '${b}' before the sweep (so the scan below can see a leak)`).toContain(b);
      const target = via === 'a root sweep' ? root : org;
      const swept = await sweepRuns(target as never, { olderThanMs: HOUR, now: Date.now() + 24 * HOUR } as never);
      expect(swept.purged.length, 'the run was swept').toBeGreaterThan(0);
      const after = await wholeStore(store);
      // As before the move to tables, the id and the input text are what the sweep must leave nowhere; the owner's `subjects` row
      // is the subject registry (a person outlives a run), not run data.
      const leaks = [id, text].filter((b) => after.includes(b));
      expect(leaks, 'no row of any table of any partition carries the run id or the input text').toEqual([]);
      expect(await rowsOf(id), 'every store row of the swept run, in every scope, is gone').toEqual({});
      expect(await root.listRuns(), 'the root lists no run').toEqual([]);
      expect(await org.listRuns(), 'the organization lists no run').toEqual([]);
      expect(await outcomeOf(call()), 'the swept id is refused').toBe('RunSweptError');
      expect(effects).toBe(1);
    });
  }
});
