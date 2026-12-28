// Every row of every table the store holds, as text — the journal's table and the store's own (messages, working memory,
// observations, run details, steps, vectors, events, jobs, …). A test that asks "does the person's text appear anywhere
// after an erasure" reads the real storage through this, not only the journal's keys. From `../dist`: the storage a test
// makes comes from the package's one copy (a second copy of the store link would refuse the port).
import { openedStore } from '../dist/bundled-store.js';
import { portOfGiven } from '../dist/store/link.js';
import { engineOf } from '../dist/store/port.js';
import { tablesOf } from '../dist/store/scheduler/installed.js';

const show = (v: unknown): string => JSON.stringify(v, (_k, x) => {
  if (typeof x === 'bigint') return String(x);
  if (x && typeof x === 'object' && (x.type === 'Buffer' || x._bsontype === 'Binary' || x instanceof Uint8Array)) return Buffer.from(x.buffer ?? x.data ?? x).toString('hex');
  return x;
});

/** One line per row (tables named in `skip` left out) of every table of `storage`'s store: `<table>|<column>=<value> ¦ …`, a text column as it is stored (not re-escaped; MySQL/MariaDB return a text VARBINARY column as a Buffer: decoded as text), any other value as JSON. MongoDB's `fence` is left out: that store's row lock, which a locking read adds 1 to and nothing reads (src/store/sql-helpers.ts MONGODB'S FOR UPDATE), not data. */
export async function storeRows(storage: object, skip: readonly string[] = []): Promise<string[]> {
  const store = await openedStore(portOfGiven(storage, 'storeRows').store);
  const e = engineOf(store) as any;
  const out: string[] = [];
  for (const table of [...(await tablesOf(e))].sort()) {
    if (skip.includes(table)) continue;
    const rows: Array<Record<string, unknown>> = e.family === 'sql'
      ? (await e.query(`SELECT * FROM ${e.dialect.table(table)}`, [])).rows
      : (await e.coll(table).find({}).toArray()).map(({ fence, ...r }: Record<string, unknown>) => r);
    for (const r of rows) out.push(`${table}|${Object.entries(r).map(([k, v]) => `${k}=${typeof v === 'string' ? v : Buffer.isBuffer(v) ? v.toString('utf8') : show(v)}`).join(' ¦ ')}`);
  }
  return out;
}

/** The documents of one MongoDB collection of the store (`events`, `event_deliveries`, …), `_id` left out; `undefined` on a SQL store. */
export async function mongoDocsOf(storage: object, table: string): Promise<Array<Record<string, any>> | undefined> {
  const store = await openedStore(portOfGiven(storage, 'mongoDocsOf').store);
  const e = engineOf(store) as any;
  if (e.family === 'sql') return undefined;
  return (await e.coll(table).find({}).toArray()).map(({ _id, ...r }: Record<string, any>) => r);
}
