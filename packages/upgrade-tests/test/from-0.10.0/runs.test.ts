// Upgrade from 0.10.0: the store 0.10.0 left (fixtures/0.10.0, written by generate/0.10.0.mjs with the
// published 0.10.0 — runs of every kind, an erased person, an organization; see generate/runs.mjs),
// opened by the current code. This version upgrades from 0.18 only (CHANGELOG, "`gnl upgrade` upgrades from 0.18 only": a
// store an earlier release wrote "is refused with 'upgrade to 0.18 first': run 0.18's `gnl upgrade`, then this release's"),
// so the 0.10.0 store reaches it through that chain: the published 0.18.0's upgrade (GNL_018_ROOT), then this version's.
// What has to hold, on Sqlite and on a real Postgres:
//
//   U1 opening the store, asking any port, a dry run, the upgrade and an `--only` that is refused change nothing; the
//      refusal names the whole chain (0.18's `gnl upgrade`, then this one);
//   U2 after `gnl upgrade`, every answer — every run's status, person, thread and agent; each status
//      filter; counts; a person's runs; a thread's runs and owner; the thread gate for four callers on
//      every thread; usage — is the answer of a store this version wrote with the same history, in the
//      root scope and the organization's; a second upgrade finds nothing to do;
//   U3 the shortest stop of 0.18's upgrade (`--only run-status,schema`, before 0.18's `thread-records` and `relations`),
//      then this version's upgrade, leaves a store that answers all of that exactly. (0.18 served the store between the
//      two; this version serves no store holding 0.18's tables: CHANGELOG, "a database holding 0.18's tables is refused
//      (`StoreUpgradeRequiredError`) until `gnl upgrade` carries it in place", and "The upgrade order".)
//   U4 what a user does next — approve, approve again, re-run finished runs, resume a canceled one, an
//      intruder, a new run — does what it does on that store: every side effect once.
//
// Postgres runs with GNL_INTEGRATION=1 against GNL_PG_URL (a URL that may CREATE DATABASE), as the other
// real-backend tests here; its databases are named GNL_TEST_DB_PREFIX (default `gnl_upgrade_`) + a suffix.
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import * as durable from '@gnldev/durable';
import { SqliteStorage } from '@gnldev/durable/sqlite';
import { PostgresStorage } from '@gnldev/durable/postgres';
import { AgentMemory } from '@gnldev/memory';
import { z } from 'zod';
import { describeChain, providerIds } from '../support.js';
import { sqliteSnapshot, upgradeWith018At } from '../from-0.16.0/chain.js';
import { writeRuns, probeRuns, continueRuns } from '../../generate/runs.mjs';

const FIXTURES = fileURLToPath(new URL('../../fixtures/0.10.0/', import.meta.url));
const m = { durable, AgentMemory, z };
const written0100 = JSON.parse(readFileSync(join(FIXTURES, 'notes-sqlite.json'), 'utf8')).notes.written;
const require = createRequire(import.meta.url);

const RUN_PG = process.env.GNL_INTEGRATION === '1' && !!process.env.GNL_PG_URL;
const PG_URL = process.env.GNL_PG_URL ?? '';
const DB_PREFIX = process.env.GNL_TEST_DB_PREFIX ?? 'gnl_upgrade_';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

/** A store and what can be asked of it from outside the code under test. */
interface Backend {
  name: string;
  /** The 0.10.0 store, loaded fresh from the fixture: a new storage object on it each call. */
  old(): Promise<{ open(): durable.Storage; snapshot(): Promise<string>; with018(only?: string[]): Array<{ name: string; ran: boolean; error: unknown }> }>;
  /** A new, empty store this version writes. */
  fresh(): Promise<durable.Storage>;
}

const steps = (r: durable.UpgradeReport, what: 'ran' | 'pending') => r.steps.filter((x) => (what === 'ran' ? x.ran : x.pending)).map((x) => x.name);

const sqlite: Backend = {
  name: 'Sqlite',
  async old() {
    const dir = mkdtempSync(join(tmpdir(), 'gnl-upgrade-0100-'));
    const file = join(dir, 'runs.db');
    copyFileSync(join(FIXTURES, 'runs.db'), file);
    const opened: durable.Storage[] = [];
    cleanups.push(async () => { for (const s of opened) await s.close?.(); rmSync(dir, { recursive: true, force: true }); });
    return {
      open() { const s = new SqliteStorage(file); opened.push(s); return s; },
      async snapshot() { return sqliteSnapshot(file); },
      with018: (only) => upgradeWith018At('sqlite', file, only),
    };
  },
  async fresh() {
    const dir = mkdtempSync(join(tmpdir(), 'gnl-upgrade-fresh-'));
    const s = new SqliteStorage(join(dir, 'runs.db'));
    cleanups.push(async () => { await s.close(); rmSync(dir, { recursive: true, force: true }); });
    return s;
  },
};

async function pgDatabase(): Promise<{ url: string; query(sql: string): Promise<any[]> }> {
  const pg = require('pg');
  const admin = new pg.Client({ connectionString: PG_URL });
  await admin.connect();
  const db = `${DB_PREFIX}${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
  await admin.query(`CREATE DATABASE ${db}`);
  const u = new URL(PG_URL);
  u.pathname = `/${db}`;
  const client = new pg.Client({ connectionString: u.toString() });
  await client.connect();
  cleanups.push(async () => {
    await client.end();
    await admin.query(`DROP DATABASE IF EXISTS ${db} WITH (FORCE)`);
    await admin.end();
  });
  return { url: u.toString(), query: async (sql) => (await client.query(sql)).rows };
}

const postgres: Backend = {
  name: 'Postgres',
  async old() {
    const db = await pgDatabase();
    await db.query(readFileSync(join(FIXTURES, 'postgres-runs.sql'), 'utf8'));
    const opened: durable.Storage[] = [];
    cleanups.push(async () => { for (const s of opened) await s.close?.(); });
    return {
      open() { const s = new PostgresStorage({ connectionString: db.url }); opened.push(s); return s; },
      with018: (only) => upgradeWith018At('postgres', db.url, only),
      async snapshot() {
        const out: Record<string, unknown> = {
          columns: await db.query(`SELECT table_name, column_name, data_type, is_nullable, column_default FROM information_schema.columns WHERE table_schema = 'public' ORDER BY 1, 2`),
          indexes: await db.query(`SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = 'public' ORDER BY 1`),
          triggers: await db.query(`SELECT tgname FROM pg_trigger WHERE NOT tgisinternal ORDER BY 1`),
          functions: await db.query(`SELECT proname FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'public' ORDER BY 1`),
        };
        for (const { t } of await db.query(`SELECT table_name AS t FROM information_schema.tables WHERE table_schema = 'public' ORDER BY 1`)) {
          out[t] = await db.query(`SELECT * FROM "${t}" ORDER BY 1`);
        }
        return JSON.stringify(out);
      },
    };
  },
  async fresh() {
    const db = await pgDatabase();
    const s = new PostgresStorage({ connectionString: db.url });
    cleanups.push(async () => { await s.close(); });
    return s;
  },
};

/** A store this version wrote with the same history — what every answer of the upgraded store is compared with. */
/**
 * The fresh store's answers as the upgraded store must give them. One difference is history, not the upgrade: 0.10.0's
 * `eraseSubject('erin')` (generate/runs.mjs, `erase-erin`) gave erin's spend back to the root's usage when it ran on
 * 0.10.0; this version does not (CHANGELOG: "Deleting a run no longer gives its spend back to the budget. [...] In 0.18
 * every run deletion subtracted the run's cost."). The upgrade carries usage as the old store kept it, so the upgraded
 * root's tokens are the fresh root's minus what that erasure gave back on 0.10.0: 15 tokens, one model step of the
 * generator's `usage` (10 input + 5 output), measured on the committed fixture (the upgraded root reads 315 where the
 * fresh one reads 330, on SQLite and Postgres alike). Every other answer is compared exactly.
 */
const GIVEN_BACK_BY_0100_ERASURE = 15;
function as0100History<T extends { root?: { usage?: { tokens?: number } } }>(fresh: T): T {
  const tokens = fresh.root?.usage?.tokens;
  expect(typeof tokens, 'the fresh root reports its usage').toBe('number');
  return { ...fresh, root: { ...fresh.root, usage: { ...fresh.root!.usage, tokens: tokens! - GIVEN_BACK_BY_0100_ERASURE } } };
}

async function freshWith(b: Backend): Promise<durable.Storage> {
  const s = await b.fresh();
  await s.init?.();
  const hooks: { stop?: () => Promise<void> } = {};
  const out = await writeRuns(m, s, hooks);
  cleanups.push(() => hooks.stop?.()); // before the store closes: the run left `running` holds a claim it renews
  // The one field this version adds to an answer 0.10.0 gave: CHANGELOG, "The report gains `erasureId`, the receipt's id."
  const asOf0100 = { ...out, 'erase-erin': (out['erase-erin'] as string[]).filter((k) => k !== 'erasureId') };
  expect(out['erase-erin'], 'the erasure names its receipt').toContain('erasureId');
  expect(asOf0100, 'the current code answers the history as 0.10.0 did').toEqual(written0100);
  return s;
}

/** The 0.18 steps a 0.10.0 store is due for, in 0.18's order (what 0.18's `gnl upgrade` ran on it). */
const STEPS_018 = ['run-status', 'schema', 'thread-records', 'relations'];
/** This version's upgrade ran on the store 0.18 upgraded: the steps it ran, without error. */
const chained = async (old: Awaited<ReturnType<Backend['old']>>) => {
  const s018 = old.with018();
  expect(s018.filter((x) => x.error), JSON.stringify(s018)).toEqual([]);
  expect(s018.filter((x) => x.ran).map((x) => x.name)).toEqual(expect.arrayContaining(STEPS_018));
  const now = await old.open().upgrade!();
  expect(steps(now, 'ran')).toEqual(expect.arrayContaining(['legacy-rename', 'legacy-runs', 'legacy-threads', 'legacy-drop']));
  return now;
};

for (const b of [sqlite, ...(RUN_PG ? [postgres] : [])]) {
  describe(`upgrade from 0.10.0 — ${b.name} (store side, no older code)`, () => {
    it('U1: opening it, every port, a dry run, the upgrade and a refused `--only` change nothing; the refusal names the whole chain', async () => {
      const old = await b.old();
      const before = await old.snapshot();
      const s = old.open();
      // CHANGELOG: "a database holding 0.18's tables is refused (`StoreUpgradeRequiredError`) until `gnl upgrade` carries it in place".
      const refused = (e: unknown) => expect((e as Error)?.name, String(e)).toBe('StoreUpgradeRequiredError');
      await (s.init?.() ?? Promise.resolve()).then(() => { throw new Error('init served a 0.10.0 store'); }, refused);
      await s.runs.listRuns().then(() => { throw new Error('listRuns served a 0.10.0 store'); }, refused);
      await s.memory!.getThread('t-alice-1').then(() => { throw new Error('getThread served a 0.10.0 store'); }, refused);
      // CHANGELOG: "`gnl upgrade` upgrades from 0.18 only. A store written by an earlier release is refused with 'upgrade to
      // 0.18 first': run 0.18's `gnl upgrade`, then this release's." The refusal names the chain, and the 0.18 steps pending.
      const chain = /'run-status', 'schema' are pending[\s\S]*Upgrade to 0\.18 first: run `gnl upgrade` with 0\.18, then this upgrade/;
      await expect(s.upgrade!({ dryRun: true })).rejects.toThrow(chain);
      await expect(s.upgrade!()).rejects.toThrow(chain);
      // CHANGELOG: "`storage.upgrade({ only: [...] })` ... with a 0.18 step name (`run-status`, `schema`, ...) are refused, naming
      // the steps the store has"; and "A step named in `only` needs the steps before it ... naming the missing steps; nothing is written".
      await expect(s.upgrade!({ only: ['schema'] })).rejects.toThrow(/'schema' is not a step of this store[\s\S]*legacy-rename/);
      await expect(s.upgrade!({ only: ['legacy-runs'] })).rejects.toThrow(/'legacy-runs' needs the steps before it[\s\S]*legacy-rename, legacy-debt-notes, legacy-counters, legacy-tombstones[\s\S]*Nothing was written/);
      expect(await old.snapshot()).toEqual(before);
    });
  });

  describeChain(`upgrade from 0.10.0 — ${b.name}, through 0.18's upgrade`, () => {
    it('U2: after 0.18\'s `gnl upgrade` and this one, every answer is the answer of a store this version wrote with the same history; a second upgrade finds nothing', async () => {
      const old = await b.old();
      await chained(old);
      const fresh = await freshWith(b);
      const upgraded = old.open();
      expect(providerIds(await probeRuns(m, upgraded))).toEqual(as0100History(providerIds(await probeRuns(m, fresh))));
      expect(steps(await old.open().upgrade!({ dryRun: true }), 'pending')).toEqual([]);
      expect(steps(await old.open().upgrade!(), 'ran')).toEqual([]);
    });

    it('U3: the shortest stop of 0.18\'s upgrade (`--only run-status,schema`), then this upgrade: the store answers exactly; a second upgrade finds nothing', async () => {
      const old = await b.old();
      const stop = old.with018(['run-status', 'schema']);
      expect(stop.filter((x) => x.ran).map((x) => x.name)).toEqual(['run-status', 'schema']);
      // 0.18's `thread-records` and `relations` are left: this version's upgrade places the runs' persons and threads itself.
      const now = await old.open().upgrade!();
      expect(steps(now, 'ran')).toEqual(expect.arrayContaining(['legacy-rename', 'legacy-runs', 'legacy-threads', 'legacy-drop']));
      const fresh = await freshWith(b);
      expect(providerIds(await probeRuns(m, old.open()))).toEqual(as0100History(providerIds(await probeRuns(m, fresh))));
      expect(steps(await old.open().upgrade!({ dryRun: true }), 'pending')).toEqual([]);
    });

    it('U4: what a user does next does on the upgraded store what it does on the new one — every side effect once', async () => {
      const old = await b.old();
      await chained(old);
      const fresh = await freshWith(b);
      const next = await continueRuns(m, old.open());
      expect(next).toEqual(await continueRuns(m, fresh));
      // One payment per approved run (alice's, dave's), whatever was asked twice; nothing finished ran again.
      expect(next.effects).toEqual(['pay:{"amt":5}', 'pay:{"amt":5}']);
    });
  });
}
