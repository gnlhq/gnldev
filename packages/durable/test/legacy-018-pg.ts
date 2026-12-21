// A 0.18 POSTGRES world made by the PUBLISHED 0.18.0 `PostgresStorage` (`legacy-018.ts`), the Postgres twin of
// `write018` in store/upgrade/fixture.ts: 0.18's own class makes the 0.18 tables (and its `gnl_meta` row), then the rows
// of a captured 0.18 journal go into them. The caller then runs TODAY'S `upgrade()` (or `restore018Upgraded`, which does).
// Callers no longer INSERT 0.18 JSON into `gnl_run_journal` by hand, and never run today's `init` on a 0.18 database
// (today's store would refuse it before `upgrade()`).
//
// PG-only: it needs a real Postgres database (`freshDb`/`real-backends`); not run in the local SQLite checks.
import { helperPool } from '../../../test/support/pg-admin.js';
import { PostgresStorage } from '../src/postgres-storage.js';
import { legacy018 } from './legacy-018.js';

/** Rows of a captured 0.18 journal, per table (the shape of the committed `*-journal-018*.json` fixtures' `tables`). */
export type Legacy018Tables = Record<string, ReadonlyArray<Record<string, unknown>>>;

export interface Write018PostgresOptions {
  /** Rows of a capture, inserted verbatim after 0.18 made its tables; a row already there (0.18's own `gnl_meta` row) is kept. */
  tables?: Legacy018Tables;
  /** Writes through 0.18's own storage and its root journal (`storage.runs`, `toJournal(...)` as in `write018`), before `tables`. */
  write?: (storage: any, old: Awaited<ReturnType<typeof legacy018>>) => Promise<void>;
}

/**
 * Makes the 0.18 tables in the Postgres database at `url` with the real 0.18 `PostgresStorage`, writes what `write` and
 * `tables` give, and closes. The database is a 0.18 database afterwards: today's store refuses it until `upgrade()`.
 */
export async function write018Postgres(url: string, opts: Write018PostgresOptions = {}): Promise<void> {
  const old = await legacy018();
  const { PostgresStorage: Old } = (await old.load('durable', 'postgres-storage.js')) as { PostgresStorage: new (o: { connectionString: string }) => any };
  const storage = new Old({ connectionString: url });
  try {
    await storage.init();
    if (opts.write) await opts.write(storage, old);
  } finally {
    await storage.close();
  }
  if (!opts.tables) return;
  const pool = helperPool(url);
  try {
    for (const [table, rows] of Object.entries(opts.tables)) {
      if (rows.length === 0) continue;
      await pool.query(`INSERT INTO ${table} SELECT * FROM json_populate_recordset(NULL::${table}, $1::json) ON CONFLICT DO NOTHING`, [JSON.stringify(rows)]);
    }
  } finally { await pool.end(); }
}

/** Today's `upgrade()` on the 0.18 database at `url` (what `write018Postgres`'s callers run next). */
export async function upgradePostgres(url: string): Promise<void> {
  const storage = new PostgresStorage({ connectionString: url });
  (storage as any).pool?.on?.('error', () => {});
  try { await storage.upgrade(); } finally { await storage.close?.().catch(() => {}); }
}

/** `write018Postgres` then `upgradePostgres`: the database holds the 0.18 rows as today's store serves them. */
export async function restore018Upgraded(url: string, opts: Write018PostgresOptions = {}): Promise<void> {
  await write018Postgres(url, opts);
  await upgradePostgres(url);
}
