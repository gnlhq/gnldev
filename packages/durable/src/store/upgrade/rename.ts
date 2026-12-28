// THE RENAME STEP (plan A15, PL4, PL130a; design R0 "THE RENAME MOVES THE OLD TABLE AND EVERY INDEX AND CONSTRAINT
// OF IT OUT OF THE WAY"): the upgrade's first step, before the new schema is built. Per engine:
//   - Postgres: `ALTER TABLE … RENAME TO <legacy>`, then in the same transaction every named constraint of the
//     table (`RENAME CONSTRAINT`, a primary key's index renamed with it) and every index left (`ALTER INDEX …
//     RENAME TO`), so every old name carries the legacy prefix;
//   - SQLite: the table renamed and its SECONDARY indexes DROPPED (an index cannot be renamed; the key's
//     `sqlite_autoindex_*` moves with the table), in one transaction: the upgrade reads a legacy table by its
//     primary key only (legacy.ts);
//   - MySQL/MariaDB: `RENAME TABLE` alone (index names are per table, a primary key is always `PRIMARY`); each
//     rename is atomic on its own, so a kill between two leaves each table either old or renamed;
//   - MongoDB: the collection renamed (index names are per collection).
// RESUMABLE: a table is renamed only while it is the OLD table (no `org_id` column; on MongoDB no validator) and
// its legacy name is free; a table already renamed, a new table, or an absent one is left alone. Run again after
// a kill anywhere, it finishes what is left and changes nothing else.
import type { MongoEngine } from '../mongo-engine.js';
import type { SqlDialect, SqlEngine, SqlQuery } from '../sql-dialect/dialect.js';
import { CLASHING_TABLES, isLegacyName, legacyName } from './names.js';

export interface RenameReport {
  /** The old tables renamed by this call, as `old -> legacy`. */
  readonly renamed: readonly string[];
  /** Postgres: the indexes and constraints renamed with them, as `old -> legacy`. */
  readonly renamedObjects: readonly string[];
  /** SQLite: the secondary indexes of the old tables dropped. */
  readonly droppedIndexes: readonly string[];
  /** The legacy tables there are after the call (renamed now or by an earlier call). */
  readonly legacyTables: readonly string[];
}

type Shape = 'absent' | 'old' | 'new';

async function sqlShape(engine: SqlEngine, q: SqlQuery, table: string): Promise<Shape> {
  const d = engine.dialect;
  if (d.name === 'sqlite') {
    const t = await q(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = $1`, [table]);
    if (!t.rows.length) return 'absent';
    const c = await q(`SELECT name FROM pragma_table_info($1) WHERE name = 'org_id'`, [table]);
    return c.rows.length ? 'new' : 'old';
  }
  const schema = d.name === 'postgres' ? 'current_schema()' : 'DATABASE()';
  const t = await q(`SELECT table_name FROM information_schema.tables WHERE table_schema = ${schema} AND table_name = $1`, [table]);
  if (!t.rows.length) return 'absent';
  const c = await q(`SELECT column_name FROM information_schema.columns WHERE table_schema = ${schema} AND table_name = $1 AND column_name = 'org_id'`, [table]);
  return c.rows.length ? 'new' : 'old';
}

/**
 * SQLite: 0.18's two triggers on its journal that write `gnl_runs` (`gnl_run_unplace_insert`, `_update`), dropped when the
 * runs table they name is not there: SQLite then refuses every ALTER TABLE in the file. They follow a rename and are made
 * again by a 0.18 boot, so they name a table that is gone once one made again was dropped (recreated.ts), or by hand.
 * They only keep two columns of 0.18's own index of runs, which no upgrade reads.
 */
export async function dropOrphanGuards(q: SqlQuery): Promise<void> {
  for (const r of (await q(`SELECT name, sql FROM main.sqlite_master WHERE type = 'trigger' AND tbl_name = 'gnl_run_journal' AND name IN ('gnl_run_unplace_insert', 'gnl_run_unplace_update')`)).rows) {
    const names = /\bUPDATE\s+"?(gnl_\w*runs\w*)"?\s+SET\b/i.exec(String(r.sql))?.[1];
    if (names && !(await q(`SELECT name FROM main.sqlite_master WHERE type = 'table' AND name = $1`, [names])).rows.length) await q(`DROP TRIGGER main."${String(r.name)}"`);
  }
}

/**
 * One table renamed with every index and constraint of it (`nameOf`: each one's new name), or, on SQLite, its secondary
 * indexes dropped; MySQL/MariaDB rename the table alone (see the file's head).
 */
export async function renameTable(d: SqlDialect, q: SqlQuery, table: string, to: string, nameOf: (name: string) => string): Promise<{ renamedObjects: string[]; droppedIndexes: string[] }> {
  const id = (n: string) => d.id(n);
  const renamedObjects: string[] = [];
  const droppedIndexes: string[] = [];
  if (d.name === 'postgres') {
    await q(`ALTER TABLE ${id(table)} RENAME TO ${id(to)}`);
    // A key or unique constraint first: its index is renamed with it.
    const cons = await q(`SELECT conname FROM pg_constraint WHERE conrelid = to_regclass($1) ORDER BY conname`, [id(to)]);
    for (const r of cons.rows) {
      const name = String(r.conname);
      if (nameOf(name) === name) continue;
      await q(`ALTER TABLE ${id(to)} RENAME CONSTRAINT ${id(name)} TO ${id(nameOf(name))}`);
      renamedObjects.push(`${name} -> ${nameOf(name)}`);
    }
    const idx = await q(`SELECT indexname FROM pg_indexes WHERE schemaname = current_schema() AND tablename = $1 ORDER BY indexname`, [to]);
    for (const r of idx.rows) {
      const name = String(r.indexname);
      if (nameOf(name) === name) continue;
      await q(`ALTER INDEX ${id(name)} RENAME TO ${id(nameOf(name))}`);
      renamedObjects.push(`${name} -> ${nameOf(name)}`);
    }
  } else if (d.name === 'sqlite') {
    await dropOrphanGuards(q);
    await q(`ALTER TABLE ${id(table)} RENAME TO ${id(to)}`);
    // `sql IS NOT NULL`: the key's own autoindex has no statement and cannot be dropped; it moved with the table.
    const idx = await q(`SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = $1 AND sql IS NOT NULL ORDER BY name`, [to]);
    for (const r of idx.rows) {
      await q(`DROP INDEX ${id(String(r.name))}`);
      droppedIndexes.push(String(r.name));
    }
  } else {
    await q(`RENAME TABLE ${id(table)} TO ${id(to)}`);
  }
  return { renamedObjects, droppedIndexes };
}

/** The rename step on a SQL store, in the schema session (one creator at a time). */
export async function renameLegacySql(engine: SqlEngine): Promise<RenameReport> {
  const d = engine.dialect;
  const renamed: string[] = [];
  const renamedObjects: string[] = [];
  const droppedIndexes: string[] = [];
  const legacyTables: string[] = [];
  const one = async (q: SqlQuery, table: string): Promise<void> => {
    const legacy = legacyName(table);
    const [own, moved] = [await sqlShape(engine, q, table), await sqlShape(engine, q, legacy)];
    if (moved !== 'absent') {
      if (own === 'old') throw new Error(`@gnldev/durable: the upgrade finds both ${table} (a 0.18 table) and ${legacy}; a 0.18 process made it while the upgrade ran. Stop every 0.18 process, then run the upgrade again: it takes that one out of the way.`);
      legacyTables.push(legacy);
      return;
    }
    if (own !== 'old') return;
    const moved018 = await renameTable(d, q, table, legacy, (n) => (isLegacyName(n) ? n : legacyName(n)));
    renamedObjects.push(...moved018.renamedObjects);
    droppedIndexes.push(...moved018.droppedIndexes);
    renamed.push(`${table} -> ${legacy}`);
    legacyTables.push(legacy);
  };
  if (d.name === 'mysql' || d.name === 'mariadb') {
    // DDL commits on its own there: one table at a time, each rename atomic.
    for (const table of CLASHING_TABLES) await engine.schemaSession((q) => one(q, table));
  } else {
    await engine.schemaSession(async (q) => {
      renamed.length = 0; renamedObjects.length = 0; droppedIndexes.length = 0; legacyTables.length = 0; // a retried session starts over
      for (const table of CLASHING_TABLES) await one(q, table);
    });
  }
  return { renamed, renamedObjects, droppedIndexes, legacyTables };
}

async function mongoShape(engine: MongoEngine, name: string): Promise<Shape> {
  const [c] = await engine.db.listCollections({ name }).toArray();
  if (!c) return 'absent';
  // The new schema creates every collection with its validator (store/ddl/mongodb.js); 0.18's had none.
  return c.options?.validator ? 'new' : 'old';
}

/** The rename step on MongoDB: each old collection renamed (its indexes go with it). */
export async function renameLegacyMongo(engine: MongoEngine): Promise<RenameReport> {
  const renamed: string[] = [];
  const legacyTables: string[] = [];
  for (const table of CLASHING_TABLES) {
    const legacy = legacyName(table);
    const [own, moved] = [await mongoShape(engine, table), await mongoShape(engine, legacy)];
    if (moved !== 'absent') {
      if (own === 'old') throw new Error(`@gnldev/durable: the upgrade finds both ${table} (a 0.18 collection) and ${legacy}; a 0.18 process made it while the upgrade ran. Stop every 0.18 process, then run the upgrade again: it takes that one out of the way.`);
      legacyTables.push(legacy);
      continue;
    }
    if (own !== 'old') continue;
    await engine.db.collection(table).rename(legacy);
    renamed.push(`${table} -> ${legacy}`);
    legacyTables.push(legacy);
  }
  return { renamed, renamedObjects: [], droppedIndexes: [], legacyTables };
}
