// What a window costs the store, counted on its SQLite connection (the in-memory and SQLite stores both run on `node:sqlite`):
// the statements it prepares and the transaction controls it execs, as READ (SELECT/WITH without a write), WRITE, or TX
// (BEGIN/COMMIT/ROLLBACK). The connection is found by a probe through the store's engine, so only THIS store is counted.
// The same method as durable/test/store-statements.ts, over the BUILT package's registry (`@gnldev/durable`, the copy the queue
// imports: a store made by one copy is refused by the other, so the src-copy counter cannot be pointed at it).
import { createRequire } from 'node:module';
import { toJournal, type Storage } from '@gnldev/durable';
import { scopeOf } from '../../../durable/dist/store-scope.js';
import { engineOf } from '../../../durable/dist/store/port.js';

export interface Counted { reads: number; writes: number; tx: number; readonly statements: number; reset(): void; stop(): void }
const kindOf = (sql: string): 'read' | 'write' | 'tx' => {
  const s = sql.trimStart();
  if (/^(BEGIN|COMMIT|END|ROLLBACK|SAVEPOINT|RELEASE)\b/i.test(s)) return 'tx';
  if (/^(SELECT|WITH|PRAGMA|VALUES)\b/i.test(s) && !/\b(INSERT|UPDATE|DELETE|REPLACE)\b/i.test(s)) return 'read';
  return 'write';
};

export async function countStoreStatements(storage: Storage): Promise<Counted> {
  const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as { DatabaseSync: { prototype: Record<string, (...a: unknown[]) => unknown> } };
  const proto = DatabaseSync.prototype;
  const prepare = proto.prepare!; const exec = proto.exec!;
  const engine = engineOf((await scopeOf(toJournal(storage.runs), 'countStoreStatements')).store) as { family: string; query(sql: string): Promise<unknown> };
  if (engine.family !== 'sql') throw new Error('countStoreStatements: a SQL store is expected');
  const marker = `gnl_probe_${Math.random().toString(36).slice(2)}`;
  let conn: object | undefined;
  proto.prepare = function (this: object, ...a: unknown[]) { if (String(a[0]).includes(marker)) conn = this; return prepare.apply(this, a); };
  try { await engine.query(`SELECT 1 AS ${marker}`); } finally { proto.prepare = prepare; }
  if (!conn) throw new Error('countStoreStatements: the store does not run on node:sqlite');
  const c: Counted = {
    reads: 0, writes: 0, tx: 0,
    get statements() { return this.reads + this.writes + this.tx; },
    reset() { this.reads = 0; this.writes = 0; this.tx = 0; },
    stop() { proto.prepare = prepare; proto.exec = exec; },
  };
  const note = (sql: string) => { const k = kindOf(sql); if (k === 'read') c.reads++; else if (k === 'write') c.writes++; else c.tx++; };
  proto.prepare = function (this: object, ...a: unknown[]) { if (this === conn) note(String(a[0])); return prepare.apply(this, a); };
  proto.exec = function (this: object, ...a: unknown[]) { if (this === conn) note(String(a[0])); return exec.apply(this, a); };
  return c;
}
