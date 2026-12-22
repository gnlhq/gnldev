// THE SCHEMA DOMAIN (A1): the tables are created from the five checked-in schema files, PACKAGE-GATED (a
// package's tables only when that package is used; core always), each table and index only when absent, so
// opening twice is a no-op; and the format mark goes in with the core tables.
import { describe, expect, it } from 'vitest';
import { LEGS, legIt } from '../harness.js';
import { readMongoSchema, readSqlSchema, STORE_PACKAGES, tablesOfPackage, type DdlFile } from '../../../src/store/schema/ddl.js';
import { engineOf } from '../../../src/store/port.js';
import { StoreFormatError } from '../../../src/store/errors.js';
import { STORE_FORMAT } from '../../../src/store/schema/types.js';

const FILES: DdlFile[] = ['postgres', 'mysql', 'mariadb', 'sqlite'];
/** The design's §11 "Which package owns which table": the count of each package (the queue's four `work_*` tables came with CHANGELOG ~1021). */
const COUNTS = { core: 41, cache: 1, memory: 5, queue: 8, scheduler: 2, events: 4, staff: 7, extension: 1 } as const;

describe('the schema files, as the store reads them', () => {
  it('every file has the 69 tables, each under the package §11 gives it, the same on all five files', () => {
    const map = (rows: ReadonlyArray<{ table: string; pkg: string }>) => Object.fromEntries(rows.map((r) => [r.table, r.pkg]));
    const pg = map(readSqlSchema('postgres').tables);
    expect(Object.keys(pg)).toHaveLength(69);
    for (const f of FILES) expect(map(readSqlSchema(f).tables), f).toEqual(pg);
    expect(map(readMongoSchema())).toEqual(pg);
    for (const p of STORE_PACKAGES) expect(tablesOfPackage(p).length, p).toBe(COUNTS[p]);
    expect(tablesOfPackage('core')).toEqual(expect.arrayContaining(['store_facts', 'schema_migrations', 'organizations', 'runs', 'counters']));
    expect(tablesOfPackage('queue').sort()).toEqual(['job_lanes', 'job_type_slots', 'jobs', 'queue_workers', 'work_acks', 'work_ready_set', 'work_record_seq', 'work_records']);
  });

  it('every statement of every file is placed under its table (182 on Postgres and SQLite, 179 on MySQL and MariaDB)', () => {
    const count = (f: DdlFile) => readSqlSchema(f).tables.reduce((a, t) => a + t.statements.length, 0);
    expect(count('postgres')).toBe(182);
    expect(count('sqlite')).toBe(182);
    expect(count('mysql')).toBe(179);
    expect(count('mariadb')).toBe(179);
    expect(readMongoSchema().filter((b) => b.ops[0]?.op === 'createCollection')).toHaveLength(69);
  });
});

/** The index names a file creates for the given packages (beyond the keys), by table. */
function expectedIndexes(kind: string, pkgs: Set<string>): string[] {
  if (kind === 'mongodb') {
    return readMongoSchema().filter((b) => pkgs.has(b.pkg)).flatMap((b) => b.ops.flatMap((o) => (o.op === 'createIndex' ? [`${b.table}/${String(o.options.name)}`] : [])));
  }
  const file = kind as DdlFile;
  return readSqlSchema(file).tables.filter((t) => pkgs.has(t.pkg)).flatMap((t) => t.statements.flatMap((s) => (s.kind === 'index' ? [`${t.table}/${s.index}`] : [])));
}

for (const leg of LEGS) {
  describe(`package-gated creation on ${leg.name}`, () => {
    legIt(leg, 'creates core and the asked package only, every index of them; a second open creates nothing', async () => {
      const t = await leg.fresh();
      const s = await t.open({ packages: ['queue'] });
      const want = new Set([...tablesOfPackage('core'), ...tablesOfPackage('queue')]);
      const cat = await s.schema.catalog();
      expect([...cat.tables].sort()).toEqual([...want].sort());
      for (const absent of [...tablesOfPackage('events'), ...tablesOfPackage('memory'), ...tablesOfPackage('staff')]) expect(cat.tables.has(absent), absent).toBe(false);
      for (const i of expectedIndexes(s.kind, new Set(['core', 'queue']))) expect(cat.indexes.has(i), i).toBe(true);

      // Twice is a no-op: nothing created, nothing changed.
      const again = await s.schema.ensurePackages(['queue']);
      expect(again.created).toEqual([]);
      expect(await s.schema.catalog()).toEqual(cat);

      // A package used later gets its tables then.
      const ev = await s.schema.ensurePackages(['events']);
      expect([...ev.created].sort()).toEqual([...tablesOfPackage('events')].sort());
      expect((await s.schema.catalog()).tables.size).toBe(want.size + 4);
      await s.close();

      if (!leg.memory) {
        const r = await t.open({ packages: ['queue', 'events'] });
        expect((await r.schema.catalog()).tables.size).toBe(want.size + 4);
        await r.close();
      }
    });

    legIt(leg, 'every package at once: the 69 tables and every index the schema file names', async () => {
      const t = await leg.fresh();
      const s = await t.open({ packages: STORE_PACKAGES.filter((p) => p !== 'core') });
      const cat = await s.schema.catalog();
      expect(cat.tables.size).toBe(69);
      const idx = expectedIndexes(s.kind, new Set(STORE_PACKAGES));
      // gnl_runs_open_across (run list across organizations) added one index to every schema file, MongoDB included.
      expect(idx.length).toBe(s.kind === 'mongodb' ? 69 + 110 : s.kind === 'mysql' || s.kind === 'mariadb' ? 110 : 113);
      for (const i of idx) expect(cat.indexes.has(i), i).toBe(true);
      await s.close();
    });

    legIt(leg, 'the format mark is written with the core tables, and a store of another format is refused', async () => {
      const t = await leg.fresh();
      const s = await t.open();
      expect((await s.schema.readFact('schema_version'))?.valueNumber).toBe(STORE_FORMAT);
      await s.schema.checkFormat();
      // Another format (as a later version would write it): the check refuses, and so does a reopen.
      const e = engineOf(s);
      if (e.family === 'sql') await e.query(`UPDATE ${e.dialect.table('store_facts')} SET value_number = $1 WHERE fact_key = $2`, [e.dialect.bindInt(STORE_FORMAT + 1), 'schema_version']);
      else await e.coll('store_facts').updateOne({ fact_key: 'schema_version' }, { $set: { value_number: (await import('mongodb')).Long.fromNumber(STORE_FORMAT + 1) } });
      await expect(s.schema.checkFormat()).rejects.toBeInstanceOf(StoreFormatError);
      await s.close();
      if (!leg.memory) await expect(t.open()).rejects.toBeInstanceOf(StoreFormatError);
    });
  });
}
