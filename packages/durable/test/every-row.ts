// Every row of every table a store holds, as one line of text each (`<table>|<column>=<value> ¦ ...`), on whichever engine
// it is. Buffers are decoded as text (a text VARBINARY column on MySQL/MariaDB arrives as a Buffer: shown bare, as a text column is), so a person's id or a run id shows in any column, binary ones included. Shared by the
// tests that prove an id is nowhere in the store (an erasure, a sweep, a reserved-key door), or that nothing was written.
// MongoDB's `fence` is left out, and only there: it is not data but that store's row lock. A read SQL takes `FOR UPDATE`
// (which leaves no trace in the row) adds 1 to it (src/store/sql-helpers.ts MONGODB'S FOR UPDATE), and nothing reads it.
import { scopeOf } from '../src/store-scope.js';
import { engineOf } from '../src/store/port.js';
import type { MongoEngine } from '../src/store/mongo-engine.js';
import { tablesOf } from '../src/store/scheduler/installed.js';

const show = (v: unknown): string => JSON.stringify(v, (_k, x) => {
  if (typeof x === 'bigint') return String(x);
  if (x && typeof x === 'object' && (x.type === 'Buffer' || x._bsontype === 'Binary' || x instanceof Uint8Array)) return Buffer.from(x.buffer ?? x.data ?? x).toString('latin1');
  return x;
});

/** `given` is a journal, a storage's `runs` or a view; the lines are sorted by table, then the engine's row order. */
export async function everyRowAsText(given: object): Promise<string[]> {
  const e: any = engineOf((await scopeOf(given, 'everyRowAsText')).store);
  const out: string[] = [];
  for (const table of [...(await tablesOf(e as never))].sort()) {
    const rows: Array<Record<string, unknown>> = e.family === 'sql'
      ? (await e.query(`SELECT * FROM ${e.dialect.table(table)}`, [])).rows
      : (await (e as MongoEngine).coll(table).find({}).toArray()).map(({ _id, fence, ...r }: any) => r);
    for (const r of rows) out.push(`${table}|${Object.entries(r).map(([k, v]) => `${k}=${typeof v === 'string' ? v : Buffer.isBuffer(v) ? v.toString('utf8') : show(v)}`).join(' ¦ ')}`);
  }
  return out;
}
