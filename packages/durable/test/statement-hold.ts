// Holds the statements a store sends, on the store's OWN connection (the engine every store operation runs on: the seam
// the conformance kit's faults use). A pool handed to a store is not that connection: the store opens its own from the
// URL, so a hook on the given pool sees nothing. `holdStatements(store)` wraps the engine's one-statement `query` and the
// `query` of every transaction it opens; a statement matching an armed pattern waits, once each, until released.
import { scopeOf } from '../src/store-scope.js';
import { engineOf } from '../src/store/port.js';

const gate = () => { let open!: () => void; const p = new Promise<void>((r) => { open = r; }); return { p, open }; };

export async function holdStatements(storage: { runs: unknown }, track: RegExp = /message_batches/i) {
  const engine = engineOf((await scopeOf(storage.runs as never, 'statement-hold')).store) as any;
  const holds: Array<{ at: RegExp; param?: string; reached: ReturnType<typeof gate>; release: ReturnType<typeof gate>; hit: boolean }> = [];
  /** Every statement matching `track`, in the order sent: a hold that never fires says what the store sent instead. */
  const seen: string[] = [];
  const hold = async (sql: string, params?: readonly unknown[]) => {
    if (track.test(sql)) seen.push(sql.replace(/\s+/g, ' ').trim().slice(0, 160));
    const h = holds.find((x) => !x.hit && x.at.test(sql) && (x.param === undefined || (params ?? []).includes(x.param)));
    if (!h) return;
    h.hit = true;
    h.reached.open();
    await h.release.p;
  };
  const wrap = (q: (sql: string, params?: readonly unknown[]) => Promise<unknown>) => async (sql: string, params?: readonly unknown[]) => { await hold(String(sql), params); return q(sql, params); };
  const query = engine.query.bind(engine);
  engine.query = wrap(query);
  const transaction = engine.transaction.bind(engine);
  engine.transaction = (fn: (tx: any) => Promise<unknown>, opts?: unknown) => transaction((tx: any) => {
    const q = wrap(tx.query.bind(tx));
    return fn(new Proxy(tx, { get: (t, k) => (k === 'query' ? q : Reflect.get(t, k)) }));
  }, opts);
  return {
    seen,
    /** `param`: only a statement carrying this parameter. */
    arm(at: RegExp, param?: string) {
      const h = { at, param, reached: gate(), release: gate(), hit: false };
      holds.push(h);
      // `fired()`: a statement matched this hold (a pattern that matches nothing is found out here, not by a timeout).
      return { reached: h.reached.p, release: () => h.release.open(), fired: () => h.hit };
    },
  };
}
