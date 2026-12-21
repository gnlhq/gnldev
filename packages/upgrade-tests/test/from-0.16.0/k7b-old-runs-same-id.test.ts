// K-7b over records the PUBLISHED 0.16.0 wrote (fixtures/0.16.0/runs.db and postgres-runs.sql): the completed
// run `r-done` asked for again with its own prompt replays with no warning — the fingerprint 0.16.0 stored
// still matches today's — and asked for with another prompt returns its recorded answer and gives ONE
// explanatory warning. A formula change would turn every such replay into a false warning after an upgrade.
//
// Postgres runs with GNL_INTEGRATION=1 against GNL_PG_URL, as the other real-backend tests here.
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as durable from '@gnldev/durable';
import { SqliteStorage } from '@gnldev/durable/sqlite';
import { PostgresStorage } from '@gnldev/durable/postgres';
import { z } from 'zod';
import { RUNS, THREAD, gnlOf } from '../../generate/crash-runs.mjs';
import { describeChain } from '../support.js';
import { upgradeWith018At } from './chain.js';
import { captureWarnings, expectExplanatoryWarning, type Captured } from '../../../durable/test/k7b/warnings.js';

const FIXTURES = fileURLToPath(new URL('../../fixtures/0.16.0/', import.meta.url));
const m = { durable, z };
const require = createRequire(import.meta.url);
const written = JSON.parse(readFileSync(join(FIXTURES, 'notes-runs-sqlite.json'), 'utf8')).notes.written;
const RUN_PG = process.env.GNL_INTEGRATION === '1' && !!process.env.GNL_PG_URL;
const PG_URL = process.env.GNL_PG_URL ?? '';
const DB_PREFIX = process.env.GNL_TEST_DB_PREFIX ?? 'gnl_upgrade_';

const cleanups: Array<() => Promise<void> | void> = [];
let w: Captured;
beforeEach(() => { w = captureWarnings(); });
afterEach(async () => { w.restore(); while (cleanups.length) await cleanups.pop()!(); });

/**
 * The 0.16.0 store after the documented chain (CHANGELOG, "`gnl upgrade` upgrades from 0.18 only": "run 0.18's `gnl
 * upgrade`, then this release's"), opened by the current code.
 */
const chain = async (s018: Array<{ error: unknown }>, now: durable.Storage) => {
  expect(s018.filter((x) => x.error), JSON.stringify(s018)).toEqual([]);
  try { await now.upgrade!(); } finally { await now.close?.(); }
};
const backends: Array<[string, () => Promise<durable.Storage>]> = [
  ['Sqlite', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gnl-upgrade-k7b-'));
    const file = join(dir, 'runs.db');
    copyFileSync(join(FIXTURES, 'runs.db'), file);
    await chain(upgradeWith018At('sqlite', file), new SqliteStorage(file));
    const s = new SqliteStorage(file);
    cleanups.push(async () => { await s.close(); rmSync(dir, { recursive: true, force: true }); });
    return s;
  }],
];
if (RUN_PG) {
  backends.push(['Postgres', async () => {
    const pg = require('pg');
    const admin = new pg.Client({ connectionString: PG_URL });
    await admin.connect();
    const db = `${DB_PREFIX}k7b_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
    await admin.query(`CREATE DATABASE ${db}`);
    const u = new URL(PG_URL); u.pathname = `/${db}`;
    const client = new pg.Client({ connectionString: u.toString() });
    await client.connect();
    await client.query(readFileSync(join(FIXTURES, 'postgres-runs.sql'), 'utf8'));
    await client.end();
    await chain(upgradeWith018At('postgres', u.toString()), new PostgresStorage({ connectionString: u.toString() }));
    const s = new PostgresStorage({ connectionString: u.toString() });
    cleanups.push(async () => { await s.close(); await admin.query(`DROP DATABASE IF EXISTS ${db} WITH (FORCE)`); await admin.end(); });
    return s;
  }]);
}

for (const [name, open] of backends) {
  describeChain(`K-7b over 0.16.0 records — ${name}`, () => {
    it('r-done with its own prompt: the recorded answer, no tool, no warning', async () => {
      const env = { effects: [] as string[], gateway: new Map<string, unknown>() };
      const { run } = gnlOf(m, await open(), env, { sweep: false }) as { run: (a: string, id: string, who: string, t?: string, extra?: object) => Promise<string> };
      expect(await run('noter', RUNS.done, 'alice', THREAD.done)).toBe(written[RUNS.done]);
      expect(env.effects).toEqual([]);
      expect(w.k7b(), 'a replay of a 0.16.0 record with its own input is not a mismatch').toEqual([]);
    });

    it('r-done with another prompt: the recorded answer, no tool, ONE explanatory warning', async () => {
      const env = { effects: [] as string[], gateway: new Map<string, unknown>() };
      const { run } = gnlOf(m, await open(), env, { sweep: false }) as { run: (a: string, id: string, who: string, t?: string, extra?: object) => Promise<string> };
      const other = 'K7B-0160-OTHER-PROMPT something else entirely';
      expect(await run('noter', RUNS.done, 'alice', THREAD.done, { prompt: other })).toBe(written[RUNS.done]);
      expect(env.effects).toEqual([]);
      const said = w.about(RUNS.done);
      expect(said.length, `a real mismatch against a 0.16.0 record was not warned about (seen: ${JSON.stringify(w.all.slice(-5)).slice(0, 300)})`).toBe(1);
      expectExplanatoryWarning(said[0]!, RUNS.done, [other, `go ${RUNS.done}`], w.warned);
    });
  });
}
