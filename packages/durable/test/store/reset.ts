// THE DATA RESET of the kill-at-every-statement cells. One database per cell (not one per kill: a fresh database is
// 65 tables or collections made and dropped), and between two kills EVERY ROW of it is deleted, so each kill starts
// from the same state as the first and the cost of an iteration does not grow with the kills before it (a purge writes
// tombstones and receipts, which the boot check of every reopen scans across all organizations; measured on MongoDB:
// an open 0.35 s at the first kill, 1.9 s at the thirtieth). The store's format mark and key ring (`store_facts`) and
// its migration notes stay: they are the database's, not a test's.
import { engineOf, type Store } from '../../src/store/port.js';
import { tablesOf } from '../../src/store/scheduler/installed.js';

const KEPT = new Set(['store_facts', 'schema_migrations']);

/** Deletes every row of every table of the store (but the format mark, the key ring and the migration notes). */
export async function clearData(store: Store): Promise<void> {
  const e = engineOf(store);
  // `messages` first: its one foreign key names `threads`; the rest at the pool's width, each a statement of its own.
  const tables = [...await tablesOf(e)].filter((t) => !KEPT.has(t));
  const clear = (t: string) => e.family === 'sql' ? e.query(`DELETE FROM ${e.dialect.table(t)}`) : e.coll(t).deleteMany({});
  if (tables.includes('messages')) await clear('messages');
  const rest = tables.filter((t) => t !== 'messages');
  const WIDTH = 4;
  await Promise.all(Array.from({ length: WIDTH }, async (_, w) => { for (let i = w; i < rest.length; i += WIDTH) await clear(rest[i]!); }));
}
