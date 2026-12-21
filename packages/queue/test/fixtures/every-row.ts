// Every row of every table of a SQL-backed store (the in-memory and SQLite stores), as `{ table, row }` with each value
// as text, for the tests that assert what an erasure or a deletion left in ANY table. It reads through the store's own
// engine (the built `@gnldev/durable`'s, the one module instance a queue test's imports share).
import { scopeOf } from '../../../durable/dist/store-scope.js';
import { engineOf } from '../../../durable/dist/store/port.js';

export interface AnyRow { table: string; row: Record<string, string | null> }

const text = (v: unknown): string | null => v === null || v === undefined ? null : Buffer.isBuffer(v) || v instanceof Uint8Array ? Buffer.from(v).toString('hex') : String(v);

export async function everyRow(given: unknown): Promise<AnyRow[]> {
  const e: any = engineOf((await scopeOf(given, 'everyRow')).store);
  if (e.family !== 'sql') throw new Error('everyRow reads SQL stores (in-memory, SQLite)');
  const out: AnyRow[] = [];
  for (const t of (await e.query(`SELECT name FROM sqlite_master WHERE type = 'table'`, [])).rows as Array<{ name: string }>) {
    for (const r of (await e.query(`SELECT * FROM "${t.name}"`, [])).rows as Array<Record<string, unknown>>) {
      out.push({ table: t.name, row: Object.fromEntries(Object.entries(r).map(([k, v]) => [k, text(v)])) });
    }
  }
  return out;
}

/** A row as one line of text (table and every value), for substring checks over all tables. */
export const lineOf = (r: AnyRow): string => `${r.table} ${Object.values(r.row).join(' ')}`;
