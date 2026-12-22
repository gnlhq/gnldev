// A store of its own for one in-process scenario: the in-memory journal, a SQLite file, or a `k12_` Postgres database
// (GNL_PG_URL), removed by `close()`.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDatabaseSync, helperPool } from '../../../../test/support/pg-admin.js';
import { InMemoryJournal } from '../../src/journal.js';
import { SqliteStorage } from '../../src/sqlite-storage.js';
import { PostgresStorage } from '../../src/postgres-storage.js';
import { PG } from './harness.js';

export type InProc = 'memory' | 'sqlite' | 'pg';
let seq = 0;
export async function inProcessStore(kind: InProc, tag: string): Promise<{ journal: any; close(): Promise<void> }> {
  if (kind === 'memory') return { journal: new InMemoryJournal(), close: async () => {} };
  if (kind === 'sqlite') {
    const dir = mkdtempSync(join(tmpdir(), `gnl-k12-${tag}-`));
    const s = new SqliteStorage(join(dir, 'gnl.db'));
    return { journal: s.runs, close: async () => { try { await (s as any).close?.(); } catch { /* best effort */ } rmSync(dir, { recursive: true, force: true }); } };
  }
  const name = `k12_${tag}_${process.pid}_${Date.now().toString(36)}_${seq++}`;
  const s = new PostgresStorage({ connectionString: createDatabaseSync(name) });
  (s as any).pool?.on?.('error', () => {});
  return {
    journal: s.runs,
    close: async () => {
      try { await (s as any).close?.(); } catch { /* best effort */ }
      const admin = helperPool(PG!);
      try { await admin.query(`DROP DATABASE IF EXISTS ${name}`); } finally { await admin.end(); }
    },
  };
}
