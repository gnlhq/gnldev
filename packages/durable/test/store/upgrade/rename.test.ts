// THE RENAME STEP (plan A15, PL130a; design R0): a 0.18 store, renamed, then the new schema created on it, twice (a
// kill between the rename and the build, then the resume); every name of R0's list carries the legacy prefix or is
// gone, and the new objects exist with A1's counts. THE OLD SQLITE TABLES READ BY KEY (PL131c): each read of a renamed
// table plans on its primary key or a stated full scan, never a dropped index. THE GATE: an older store is refused.
// SQLite here (a file written by today's SqliteStorage, and the committed fixtures); the other engines' rename is
// the same code path per dialect and runs on the servers (plan §2.2), not here.
import { describe, expect, it } from 'vitest';
import { readSqlSchema, STORE_PACKAGES } from '../../../src/store/schema/ddl.js';
import { openSqlite } from '../../../src/store/sql-dialect/sqlite.js';
import { CLASHING_TABLES, legacyName, STORE_UPGRADE_STEPS } from '../../../src/store/upgrade/names.js';
import { renameLegacySql } from '../../../src/store/upgrade/rename.js';
import { upgradeFrom018 } from '../../../src/store/upgrade/upgrade.js';
import { faultSeams, InjectedFault } from '../faults.js';
import { copyFixture, DatabaseSync, objectsOf, openNew, sqliteOptions, write018 } from './fixture.js';

/** R0's clashing names on SQLite: the nine tables and the four secondary indexes the new files also create. */
const CLASHING_INDEXES = ['gnl_runs_open', 'gnl_runs_thread', 'gnl_runs_created', 'gnl_vectors_doc'];

const seed018 = () => write018(async (j) => {
  await j.put('r1:model:0', { usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } });
  await j.incrBy('dev-counter', { hits: 1 });
});

function newSchemaCounts(): { tables: number; indexes: number } {
  const s = readSqlSchema('sqlite');
  return { tables: s.tables.length, indexes: s.tables.reduce((n, t) => n + t.statements.filter((x) => x.kind === 'index').length, 0) };
}

describe('the rename step (SQLite)', () => {
  it('renames the nine tables, drops their secondary indexes, and the new schema is then created on the file', async () => {
    const path = await seed018();
    const before = objectsOf(path);
    for (const t of ['gnl_runs', 'gnl_counters', 'gnl_threads']) expect(before.some((o) => o.type === 'table' && o.name === t)).toBe(true);
    const e = await openSqlite({ path });
    const r = await renameLegacySql(e);
    await e.close();
    expect(r.renamed.length).toBeGreaterThan(0);
    const after = objectsOf(path);
    for (const t of CLASHING_TABLES) expect(after.some((o) => o.name === t)).toBe(false);
    for (const i of CLASHING_INDEXES) expect(after.some((o) => o.name === i)).toBe(false);
    // Only the key's autoindex is left on a renamed table.
    for (const o of after.filter((x) => x.type === 'index' && x.tbl_name.startsWith('gnl_legacy018_'))) expect(o.name).toMatch(/^sqlite_autoindex_gnl_legacy018_/);
    // The build: every new table and index there, with the counts of the schema file (A1).
    const s = await openNew(path, { packages: STORE_PACKAGES.filter((p) => p !== 'core') });
    const cat = await s.schema.catalog();
    const want = newSchemaCounts();
    const own = readSqlSchema('sqlite').tables;
    expect(own.filter((t) => cat.tables.has(t.table)).length).toBe(want.tables);
    expect(own.reduce((n, t) => n + t.statements.filter((x) => x.kind === 'index' && cat.indexes.has(`${t.table}/${x.index}`)).length, 0)).toBe(want.indexes);
    for (const t of CLASHING_TABLES) expect(cat.tables.has(legacyName(t).slice(4)) || !before.some((o) => o.name === t)).toBe(true);
  });

  it('a kill between the rename and the build, then the resume: the same end, the rename recorded once', async () => {
    const path = await seed018();
    // The kill: the build's first statement after the rename fails (openStore's schema session).
    const f = faultSeams([{ operation: 'schema.ensurePackages', statement: 1, mode: { kind: 'throw' } }]);
    await expect(upgradeFrom018({ store: sqliteOptions(path, { seams: { faults: f.seams } }), only: ['legacy-rename'] })).rejects.toBeInstanceOf(InjectedFault);
    expect(objectsOf(path).some((o) => o.name === 'gnl_legacy018_runs')).toBe(true);
    expect(objectsOf(path).some((o) => o.name === 'gnl_store_facts')).toBe(false);
    const again = await upgradeFrom018({ store: sqliteOptions(path), only: ['legacy-rename'] });
    expect(again.steps[0]).toMatchObject({ step: 'legacy-rename', state: 'ran' });
    const third = await upgradeFrom018({ store: sqliteOptions(path), only: ['legacy-rename'] });
    expect(third.steps[0]).toMatchObject({ step: 'legacy-rename', state: 'done' });
    const s = await openNew(path);
    const rows = (await s.schema.readSteps()).filter((x) => x.step === 'legacy-rename');
    expect(rows).toMatchObject([{ state: 'done', attempts: 1 }]);
  });

  it('a kill at every statement of the rename resumes to the same objects', async () => {
    const clean = await seed018();
    const f0 = faultSeams();
    await upgradeFrom018({ store: sqliteOptions(clean, { seams: { faults: f0.seams } }), only: ['legacy-rename'] });
    const n = f0.statements.filter((x) => x.operation === 'upgrade.legacy-rename').length;
    expect(n).toBeGreaterThan(9);
    const want = objectsOf(clean).map((o) => `${o.type} ${o.name}`);
    for (let k = 1; k <= n; k++) {
      const path = await seed018();
      const f = faultSeams([{ operation: 'upgrade.legacy-rename', statement: k, mode: { kind: 'throw' } }]);
      await expect(upgradeFrom018({ store: sqliteOptions(path, { seams: { faults: f.seams } }), only: ['legacy-rename'] })).rejects.toBeInstanceOf(InjectedFault);
      // The rename is one transaction on SQLite: a kill leaves the 0.18 tables as they were.
      expect(objectsOf(path).some((o) => o.name === 'gnl_runs' && o.type === 'table')).toBe(true);
      await upgradeFrom018({ store: sqliteOptions(path), only: ['legacy-rename'] });
      expect(objectsOf(path).map((o) => `${o.type} ${o.name}`)).toEqual(want);
    }
  }, 60_000);

  it('refuses an older store before writing anything ("upgrade to 0.18 first")', async () => {
    for (const rel of ['0.10.0/runs.db', '0.9.0/queue.db']) {
      const path = copyFixture(rel);
      const before = objectsOf(path).map((o) => o.name);
      await expect(upgradeFrom018({ store: sqliteOptions(path) })).rejects.toThrow(/Upgrade to 0\.18 first/);
      expect(objectsOf(path).map((o) => o.name)).toEqual(before);
    }
  });

  it('refuses a 0.18 step name in only, naming its own steps', async () => {
    for (const name of ['relations', 'verify-relations']) {
      await expect(upgradeFrom018({ store: sqliteOptions('/nowhere.db'), only: [name] })).rejects.toThrow(/is not a step of this store\. Its steps: legacy-rename, format-2, legacy-debt-notes, legacy-counters, legacy-tombstones, legacy-runs, legacy-windows, legacy-sides, legacy-executions, legacy-questions, legacy-request-totals, legacy-threads, legacy-vectors, legacy-working-memory, legacy-cache, legacy-jobs, legacy-triggers, legacy-events, legacy-metrics, legacy-organizations, legacy-budget, legacy-pricing, legacy-policy, legacy-agents, legacy-mcp-pins, legacy-idem-ledger, legacy-suggestions, legacy-staff, legacy-journal-delete, legacy-drop\./);
    }
  });
});

describe('the old SQLite tables are read by their key (PL131c)', () => {
  // Each committed 0.18.0 SQLite fixture: the whole upgrade, every statement recorded; each read of a legacy table
  // (renamed, or today's journal) planned again with EXPLAIN QUERY PLAN on the upgraded file.
  for (const rel of ['0.18.0/r3-world.db', '0.18.0/r3-half.db', '0.18.0/r3-sched.db', '0.18.0/r3-cost.db', '0.18.0/r4-shapes.db']) {
    it(`${rel}: the upgrade completes, and no read of an old table uses a dropped index`, async () => {
      const path = copyFixture(rel);
      const f = faultSeams();
      // `legacy-drop` is left out: the reads below are of the renamed tables, which it would drop.
      const report = await upgradeFrom018({ store: sqliteOptions(path, { seams: { faults: f.seams } }), only: STORE_UPGRADE_STEPS.filter((s) => s !== 'legacy-drop') });
      expect(report.from).toBe('0.18');
      expect(report.steps.filter((s) => s.step !== 'legacy-drop').every((s) => s.state === 'ran')).toBe(true);
      const dropped = new Set((report.steps[0]!.detail as { droppedIndexes: string[] }).droppedIndexes);
      const old = /"(gnl_legacy018_[a-z_]+|gnl_run_journal|gnl_meta)"/;
      const reads = f.statements.filter((x) => /^SELECT/i.test(x.text) && old.test(x.text) && x.operation.startsWith('upgrade.'));
      expect(reads.length).toBeGreaterThan(0);
      const db = new DatabaseSync(path);
      try {
        for (const r of reads) {
          const sql = r.text.replace(/\$(\d+)/g, '?$1');
          const plan = (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...(r.params as never[])) as Array<{ detail: string }>).map((p) => p.detail);
          for (const line of plan) {
            for (const name of dropped) expect(line).not.toContain(name);
            // A search goes through the table's key; a scan is the whole-table page read the upgrade states.
            if (/^SEARCH gnl_legacy018_/.test(line)) expect(line).toMatch(/USING (INDEX sqlite_autoindex_|PRIMARY KEY|INTEGER PRIMARY KEY)/);
            if (/^SCAN gnl_legacy018_/.test(line)) expect(line).toMatch(/^SCAN gnl_legacy018_[a-z_]+( USING (COVERING )?INDEX sqlite_autoindex_\S+)?$/);
          }
        }
      } finally { db.close(); }
    }, 60_000);
  }
});
