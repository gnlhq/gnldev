// The schema domain's ONE shared SQL implementation (Postgres, MySQL/MariaDB, SQLite), over the dialect layer.
import { StoreFormatError } from '../errors.js';
import { forgetTablesOf, rememberTablesOf } from '../scheduler/installed.js';
import { firstWinsInsert, lockedRead } from '../sql-helpers.js';
import type { Row, SqlDialect, SqlEngine, SqlTx } from '../sql-dialect/dialect.js';
import { STORE_NOW } from '../time.js';
import { gateId, wholeNumber } from '../values.js';
import { CLASHING_TABLES, legacyName } from '../upgrade/names.js';
import { replaceEmptyStrays } from '../upgrade/stray.js';
import { readSqlSchema, type DdlFile, type StorePackage } from './ddl.js';
import {
  FACT_KEY_LIMIT, STORE_FORMAT, prefixEnd,
  type DebtNote, type Fact, type FactValue, type SchemaOps, type SchemaStep, type StepEnd, type StepState, type StepTransition,
} from './types.js';

const ddlFileOf = (d: SqlDialect): DdlFile => d.name;

function factOf(d: SqlDialect, r: Row): Fact {
  return { key: d.readText(r.fact_key)!, value: d.readText(r.value), valueNumber: d.readInt(r.value_number), updatedAt: d.readTime(r.updated_at)! };
}
const factColumns = (d: SqlDialect) => `fact_key, ${d.id('value')}, value_number, ${d.exactTimeRead('updated_at')} AS updated_at`;

function stepOf(d: SqlDialect, r: Row): SchemaStep {
  return {
    step: d.readText(r.step)!,
    state: d.readText(r.state) as StepState,
    attempts: d.readInt(r.attempts)!,
    lastError: d.readText(r.last_error),
    blockedBy: d.readText(r.blocked_by),
    register: d.readText(r.register),
    dataVersion: d.readText(r.data_version),
    packageVersion: d.readText(r.package_version),
    detail: d.readText(r.detail),
    startedAt: d.readTime(r.started_at)!,
    finishedAt: d.readTime(r.finished_at),
  };
}
const stepColumns = (d: SqlDialect) => ['step', 'state', 'attempts', 'last_error', 'blocked_by', d.id('register'), 'data_version', 'package_version', 'detail',
  `${d.exactTimeRead('started_at')} AS started_at`, `${d.exactTimeRead('finished_at')} AS finished_at`].join(', ');

function factValues(tx: SqlTx, key: string, v: FactValue): Record<string, unknown> {
  gateId('fact_key', key, FACT_KEY_LIMIT);
  if ('value' in v) {
    if (typeof v.value !== 'string') throw new TypeError('@gnldev/durable: a text fact needs a string value');
    return { value: v.value, value_number: null, updated_at: STORE_NOW };
  }
  return { value: null, value_number: tx.dialect.bindInt(wholeNumber('value_number', v.valueNumber)), updated_at: STORE_NOW };
}

/** THE FORMAT CHECK inside a transaction (the admission write reads it there, §7b B-5). */
export async function checkFormatIn(tx: Pick<SqlTx, 'dialect' | 'query'>): Promise<void> {
  const r = await tx.query(`SELECT value_number FROM ${tx.dialect.table('store_facts')} WHERE fact_key = $1`, ['schema_version']);
  const found = r.rows[0] ? tx.dialect.readInt(r.rows[0].value_number) ?? undefined : undefined;
  if (found !== STORE_FORMAT) throw new StoreFormatError(found, STORE_FORMAT);
}

/** A fact written first-wins inside the caller's transaction. */
export function insertFactIn(tx: SqlTx, key: string, v: FactValue): Promise<'inserted' | 'existed'> {
  return firstWinsInsert(tx, { table: 'store_facts', key: { fact_key: gateId('fact_key', key, FACT_KEY_LIMIT) }, values: factValues(tx, key, v) });
}

export async function readFactIn(tx: Pick<SqlTx, 'dialect' | 'query'>, key: string): Promise<Fact | undefined> {
  const d = tx.dialect;
  const r = await tx.query(`SELECT ${factColumns(d)} FROM ${d.table('store_facts')} WHERE fact_key = $1`, [gateId('fact_key', key, FACT_KEY_LIMIT)]);
  return r.rows[0] ? factOf(d, r.rows[0]) : undefined;
}

export function sqlSchemaOps(engine: SqlEngine): SchemaOps {
  const d = engine.dialect;
  const t = (s: string) => d.table(s);
  return {
    async ensurePackages(packages: readonly StorePackage[]) {
      const wanted = new Set<StorePackage>(['core', ...packages]);
      const schema = readSqlSchema(ddlFileOf(d));
      const created: string[] = [];
      // A store that holds every wanted table and index and its format mark is opened WITHOUT a write transaction: no
      // schema session, no first-wins insert. Read plainly first, so opening an up-to-date store writes nothing and
      // waits on no other connection's write lock (on SQLite a write transaction is BEGIN IMMEDIATE, queued behind it).
      type Catalog = { tables: ReadonlySet<string>; indexes: ReadonlySet<string> };
      const missing = (cat: Catalog, of: ReadonlySet<StorePackage> = wanted) => schema.tables.some((block) => of.has(block.pkg)
        && block.statements.some((s) => (s.kind === 'table' ? !cat.tables.has(s.table) : !cat.indexes.has(`${s.table}/${s.index}`))));
      // THE FORMAT BEFORE ANY TABLE: a store that records another format is refused before a missing table of a package is
      // created in it (this version's shape in a store of another format). A new database holds no `store_facts`, and one
      // whose first open was killed before its mark holds no fact: neither records a format, so both are created here.
      const refuseOtherFormat = async (query: SqlTx['query'], tables: ReadonlySet<string>): Promise<Fact | undefined> => {
        if (!tables.has('store_facts')) return undefined;
        const fact = await readFactIn({ dialect: d, query }, 'schema_version');
        if (fact && fact.valueNumber !== STORE_FORMAT) throw new StoreFormatError(fact.valueNumber ?? undefined, STORE_FORMAT);
        return fact;
      };
      const found = await engine.catalog(engine.query);
      const format = await refuseOtherFormat(engine.query, found.tables);
      const ready = !missing(found) && format !== undefined;
      if (ready) {
        // The catalog just read is the store's tables: the open's next need (`tablesOf`) takes them from here, not
        // from a second read of the catalog (on MySQL/MariaDB two information_schema statements per open).
        rememberTablesOf(engine, found.tables);
        return { created };
      }
      await engine.schemaSession(async (q) => {
        created.length = 0; // a retried session starts over
        for (const p of schema.preamble) if (!/^PRAGMA\b/i.test(p)) await q(p); // SQLite's PRAGMA is set on the connection at open
        const cat = await engine.catalog(q);
        const mark = await refuseOtherFormat(q, cat.tables); // again under the schema lock: another process may have made the store meanwhile
        // A TABLE OF 0.18'S SHAPE UNDER A NAME OF OURS (upgrade/stray.ts), in a store that records its format or beside its
        // own renamed 0.18 table (an upgrade's build): a 0.18 process that still ran made it. Asked only for a package that is there in part (never on a normal open or a
        // package's first creation): such a table has none of our indexes, and each package with a clashing name has an
        // index on the LAST such table it creates (vectors, cache), so a package cut anywhere before its end is asked.
        const suspects = CLASHING_TABLES.map((n) => n.slice('gnl_'.length)).filter((n) => cat.tables.has(n) && (mark !== undefined || cat.tables.has(legacyName(n).slice('gnl_'.length)))
          && schema.tables.some((b) => b.table === n && wanted.has(b.pkg) && missing(cat, new Set([b.pkg]))));
        for (const n of suspects.length ? await replaceEmptyStrays(d, q, suspects, mark !== undefined) : []) {
          cat.tables.delete(n);
          for (const i of [...cat.indexes]) if (i.startsWith(`${n}/`)) cat.indexes.delete(i);
        }
        const todo: string[] = [];
        // MySQL/MariaDB: a table made here is made WITH its indexes, in its one CREATE TABLE. Each separate CREATE INDEX
        // is an online ALTER of a table just made (measured on the test server: a fresh store's open took 4.4 s, its
        // ~110 indexes most of it); an index missing from a table that is already there is still added by itself.
        const inline = d.name === 'mysql' || d.name === 'mariadb';
        for (const block of schema.tables) {
          if (!wanted.has(block.pkg)) continue;
          let made: { at: number; indexes: string[] } | undefined;
          for (const s of block.statements) {
            if (s.kind === 'table') {
              if (cat.tables.has(s.table)) continue;
              made = { at: todo.length, indexes: [] };
              todo.push(s.sql);
              created.push(s.table);
            } else if (!cat.indexes.has(`${s.table}/${s.index}`)) {
              const m = inline && made ? /^CREATE (UNIQUE )?INDEX (`[a-z0-9_]+`) ON `[a-z0-9_]+` (\(.*\))$/s.exec(s.sql) : null;
              if (m && made) made.indexes.push(`${m[1] ?? ''}INDEX ${m[2]} ${m[3]}`);
              else todo.push(s.sql);
            }
          }
          if (made && made.indexes.length) {
            const sql = todo[made.at]!;
            const end = sql.lastIndexOf('\n)');
            if (end < 0) throw new Error(`@gnldev/durable: the CREATE TABLE of a ${d.name} table has no closing line: ${sql.slice(0, 80)}`);
            todo[made.at] = `${sql.slice(0, end)},\n  ${made.indexes.join(',\n  ')}${sql.slice(end)}`;
          }
        }
        // Postgres takes the missing tables and indexes in ONE round trip (a parameterless multi-statement query, in the
        // session's transaction: all of them or none): a fresh store was about 160 round trips (1.5 s measured) before.
        // The other engines run them one by one (MySQL commits each DDL statement itself; SQLite's are local calls).
        if (d.name === 'postgres') { if (todo.length) await q(todo.join(';\n')); } else for (const sql of todo) await q(sql);
      });
      // The format mark goes in with the core tables, first-wins: a store a later format wrote keeps its own.
      await engine.transaction((tx) => insertFactIn(tx, 'schema_version', { valueNumber: STORE_FORMAT }), { label: 'schema_version' });
      // The catalog is read again at the next need, whoever created the tables: a package ANOTHER process created
      // first (nothing created here) is held by this store from now on too — kept stale, a thread's removal skipped
      // every memory table as "not held" and its thread row's delete met the messages' foreign key.
      forgetTablesOf(engine);
      return { created };
    },
    catalog: () => engine.catalog(engine.query),
    readFact: (key) => readFactIn({ dialect: d, query: engine.query }, key),
    async readFactsWithPrefix(prefix) {
      gateId('prefix', prefix, FACT_KEY_LIMIT);
      const r = await engine.query(`SELECT ${factColumns(d)} FROM ${t('store_facts')} WHERE fact_key >= $1 AND fact_key < $2 ORDER BY fact_key`, [prefix, prefixEnd(prefix)]);
      return r.rows.map((row) => factOf(d, row));
    },
    insertFactFirstWins: (key, v) => engine.transaction((tx) => insertFactIn(tx, key, v), { label: 'insertFact' }),
    deleteFact: (key) => engine.transaction(async (tx) => (await tx.query(`DELETE FROM ${t('store_facts')} WHERE fact_key = $1`, [gateId('fact_key', key, FACT_KEY_LIMIT)])).rowCount > 0, { label: 'deleteFact' }),
    // A plain read (one statement): opening a store takes no write transaction to check its format.
    checkFormat: () => checkFormatIn({ dialect: d, query: engine.query }),
    async recordDebtNote(note: DebtNote) {
      const step = gateId('step', note.step);
      return engine.transaction((tx) => firstWinsInsert(tx, {
        table: 'schema_migrations',
        key: { step },
        values: {
          state: 'blocked', attempts: 0, last_error: null, blocked_by: note.blockedBy, register: note.register ?? null,
          data_version: note.dataVersion ?? null, package_version: note.packageVersion ?? null, detail: note.detail ?? null,
          started_at: STORE_NOW, finished_at: null,
        },
      }), { label: 'recordDebtNote' });
    },
    async recordStepEnd(end: StepEnd) {
      const step = gateId('step', end.step);
      return engine.transaction(async (tx): Promise<StepTransition> => {
        const read = () => lockedRead(tx, { table: 'schema_migrations', key: { step }, mode: 'exclusive', columns: ['state'] });
        let row = await read();
        if (!row) {
          const won = await firstWinsInsert(tx, {
            table: 'schema_migrations',
            key: { step },
            values: {
              state: end.outcome, attempts: 1, last_error: end.outcome === 'failed' ? end.error ?? null : null, blocked_by: null,
              register: end.register ?? null, data_version: end.dataVersion ?? null, package_version: end.packageVersion ?? null,
              detail: end.detail ?? null, started_at: STORE_NOW, finished_at: STORE_NOW,
            },
          });
          if (won === 'inserted') return { kind: 'inserted', to: end.outcome };
          row = await read();
        }
        const from = d.readText(row!.state) as StepState;
        if (from === 'done' && !end.again) return { kind: 'unchanged', state: 'done' };
        // blocked -> done, blocked -> failed, failed -> done, failed -> failed (a failed step run again updates its row).
        const r = await tx.query(
          `UPDATE ${t('schema_migrations')} SET state = $1, attempts = attempts + 1, last_error = CASE WHEN $1 = 'failed' THEN $2 ELSE last_error END, detail = ${end.again ? 'COALESCE($3, detail)' : '$3'}, `
          + `package_version = COALESCE($4, package_version), data_version = COALESCE($5, data_version), finished_at = ${d.storeNow} `
          + `WHERE step = $6 AND state = $7`,
          [end.outcome, end.error ?? null, end.detail ?? null, end.packageVersion ?? null, end.dataVersion ?? null, step, from],
        );
        if (r.rowCount !== 1) throw new Error(`@gnldev/durable: the step ${step} moved while its row was locked`);
        return { kind: 'moved', from, to: end.outcome };
      }, { label: 'recordStepEnd' });
    },
    async readSteps() {
      const r = await engine.query(`SELECT ${stepColumns(d)} FROM ${t('schema_migrations')} ORDER BY step`);
      return r.rows.map((row) => stepOf(d, row));
    },
  };
}
