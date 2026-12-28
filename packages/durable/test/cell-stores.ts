// THE STORES OF ONE TEST, CLOSED WHEN IT ENDS. A test file of many cells opens a store in each, and on a server a store
// holds a pool and a liveness session: left open to the file's end, ten of them held every Postgres connection the file
// may have (test/pg-connection-budget.setup.ts), and a hundred of them every connection of a MySQL server, for the files
// beside it too. So what a cell opens is closed after it, before the next cell starts; the file fails if one is left.
//
// ONE DATABASE A FILE, NOT ONE A CELL. A database is some 65 tables or collections, and making them takes longer than
// most cells. A database a passed cell gave back is emptied (its rows, never its tables) and given to the next one, so a
// cell still starts from a store that holds nothing. Two stores of one cell are two databases. A database whose cell
// FAILED is never given again (its work may still be running): it is dropped with the file's others.
// GNL_TEST_FRESH_DATABASES=1 gives every cell a database of its own: to tell a fault of the sharing from one of a test's.
//
// No import of the store: the caller gives its own copy's (cancel-test-stores.ts `src`, cancel-test-stores-dist.ts `dist`).
import { afterAll, afterEach } from 'vitest';

interface Closing { close(): Promise<unknown> }
export interface Server<S> {
  /** A new, empty database's URL; dropped at the file's end by the one that made it. */
  fresh(): string | Promise<string>;
  open(url: string): S;
  /** Every row of the store deleted (store/clear-tables.ts). */
  empty(store: S): Promise<void>;
}

interface Opened { readonly store: Closing; giveBack?(): void }

/** The file's cells: `keep` for a store with no server, `on` for one on a server. Call it once, while the file is collected. */
export function cellStores() {
  let cell: Opened[] = [];
  let opened = 0; let closed = 0; let most = 0;
  const hold = <S extends Closing>(store: S, giveBack?: () => void): S => {
    cell.push({ store, giveBack });
    opened++;
    most = Math.max(most, cell.length);
    return store;
  };

  afterEach(async ({ task }) => {
    const mine = cell.reverse();
    cell = [];
    const errors: unknown[] = [];
    for (const o of mine) {
      try { await o.store.close(); closed++; } catch (e) { errors.push(e); continue; }
      if (task.result?.state === 'pass') o.giveBack?.();
    }
    if (errors.length) throw new AggregateError(errors, `${errors.length} store(s) of this cell did not close`);
  });
  afterAll(() => {
    if (process.env.GNL_TEST_COUNT_STORES) console.log(`[stores] opened ${opened}, closed ${closed}, at most ${most} at once`);
    if (opened !== closed) throw new Error(`${opened - closed} of the ${opened} stores this file opened were not closed`);
  });

  return {
    keep: hold,
    on<S extends Closing>(server: Server<S>): () => Promise<S> {
      const free: string[] = [];
      return async () => {
        let url = free.pop();
        if (url === undefined) url = await server.fresh();
        else {
          // Emptied by a store of its own, closed before the cell's opens: what a store writes of itself as it opens stays.
          const before = server.open(url);
          try { await server.empty(before); } finally { await before.close(); }
        }
        const mine = url;
        return hold(server.open(mine), process.env.GNL_TEST_FRESH_DATABASES ? undefined : () => { free.push(mine); });
      };
    },
  };
}
