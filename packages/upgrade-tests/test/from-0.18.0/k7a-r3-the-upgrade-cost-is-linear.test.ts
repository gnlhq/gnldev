// K-7a round R3, R-C3 (k7a-kararlar.md "Round R3"; finding 4 of k7a-dogrulama-3.md): the upgrade's cost is one pass over the keys
// ending in `:swept` and one write per tombstone — nothing per neighbour, nothing quadratic in a chain.
//
// The committed `r3-cost` fixture is what the published 0.18.0 left after sweeping a run `T` and then finishing its neighbour `T:m0`.
// Those exact rows are replicated under other ids (generate/k7a-r3.mjs `costRows`) into a store loaded from the same fixture — written
// with the current code's batch write (ASSUMED equivalent: the same keys and values; 180 000 0.18 births would take hours):
//   S0  100 swept roots, no neighbour — the small store the bounds are derived from
//   W0  1 000 swept roots, no neighbour        W  1 000 swept roots × 20 finished neighbours (181 002 keys)
//   D1  10 chains of 100 levels, D 10 chains of 400 levels: `c`, `c:m`, `c:m:m`, … even levels swept, odd levels live
// Each is upgraded (`upgrade({ only: ['run-tombstones'] })`); its statements (every statement the driver runs) and wall time are
// measured and printed. Bounds (c = statements per tombstone on S0, everything included):
//   statements(X) <= c * tombstones(X) + keys(X) / 100 + 50 · statements(W) - statements(W0) <= (keys(W) - keys(W0)) / 100 + 50
//   D <= 4 * D1 * 1.25 · time(X) <= 4 * (time per tombstone on S0 * tombstones(X) + one plain paged read of every key of X) + 2 s
// MEASURED on tip 73398499 (verifier): W 50 416 statements on SQLite, 52 419 on Postgres; D 422 862 statements (43.7 s).
import { describe, it, expect, beforeAll } from 'vitest';
import { createRequire } from 'node:module';
import { R, kinds, restore, open, upgrade, closeAll, type Kind, type Store } from './support-r3.js';

// Today's storage has no key reads or writes (CHANGELOG: "No handle, journal or view can be read or written by key (K34)"), and a
// 0.18 store is refused until upgraded: the shape is written into 0.18's own `gnl_run_journal` table on a raw connection of the
// store's URL, as 0.18 holds it (the template's columns; the run id renamed with the key), before the current code opens it.
const RAW_COLS = 'key, run_id, kind, suspended, value, created_at, owner';
interface Raw { all(sql: string, ...p: unknown[]): Promise<Array<Record<string, any>>>; run(sql: string, ...p: unknown[]): Promise<void>; batch(rows: unknown[][]): Promise<void>; close(): Promise<void> }
async function raw(store: Store): Promise<Raw> {
  if (store.kind === 'sqlite') {
    const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
    const db = new DatabaseSync(store.env.URL);
    const ins = db.prepare(`INSERT INTO gnl_run_journal (${RAW_COLS}) VALUES (?, ?, ?, ?, ?, ?, ?)`);
    return {
      all: async (sql, ...p) => db.prepare(sql).all(...(p as never[])) as Array<Record<string, any>>,
      run: async (sql, ...p) => { db.prepare(sql).run(...(p as never[])); },
      batch: async (rows) => { db.exec('BEGIN'); try { for (const r of rows) ins.run(...(r as never[])); db.exec('COMMIT'); } catch (e) { db.exec('ROLLBACK'); throw e; } },
      close: async () => db.close(),
    };
  }
  const c = new (fromDurable('pg').Client)({ connectionString: store.env.URL }); await c.connect();
  const $ = (sql: string) => { let i = 0; return sql.replace(/\?/g, () => `$${++i}`); };
  return {
    all: async (sql, ...p) => (await c.query($(sql), p)).rows,
    run: async (sql, ...p) => { await c.query($(sql), p); },
    batch: async (rows) => {
      await c.query('BEGIN');
      try { for (const r of rows) await c.query(`INSERT INTO gnl_run_journal (${RAW_COLS}) VALUES ($1, $2, $3, $4, $5, $6, $7)`, r); await c.query('COMMIT'); } catch (e) { await c.query('ROLLBACK'); throw e; }
    },
    close: () => c.end(),
  };
}
/** The template key (`T:swept` or `T:m0:<record>`) a key of the shape was copied from (costRows: `<id>` + the record's suffix). */
const templateKeyOf = (key: string, ids: string[]): string => {
  if (key.endsWith(':swept')) return 'T:swept';
  const id = ids.find((x) => key.startsWith(`${x}:`))!;
  return `T:m0${key.slice(id.length)}`;
};

const fromDurable = createRequire(createRequire(import.meta.url).resolve('@gnldev/durable'));
let counting = false; let statements = 0;
{
  const { StatementSync, DatabaseSync } = createRequire(import.meta.url)('node:sqlite');
  for (const m of ['run', 'get', 'all', 'iterate']) {
    const orig = StatementSync.prototype[m];
    StatementSync.prototype[m] = function (this: unknown, ...a: unknown[]) { if (counting) statements++; return orig.apply(this, a); };
  }
  const exec = DatabaseSync.prototype.exec;
  DatabaseSync.prototype.exec = function (this: unknown, sql: string) { if (counting) statements++; return exec.call(this, sql); };
  const pg = fromDurable('pg');
  const q = pg.Client.prototype.query;
  pg.Client.prototype.query = function (this: unknown, ...a: unknown[]) { if (counting) statements++; return q.apply(this, a); };
}

const SHAPES: Array<[string, { roots: number; nb?: number; depth?: number }]> = [
  ['S0', { roots: 100 }], ['W0', { roots: 1000 }], ['W', { roots: 1000, nb: 20 }], ['D1', { roots: 10, depth: 100 }], ['D', { roots: 10, depth: 400 }],
];
type M = { tombstones: number; keys: number; statements: number; ms: number; passMs: number };

describe.each(kinds())('K-7a R-C3: the upgrade from 0.18.0 costs one pass and one write per tombstone — %s', (kind: Kind) => {
  const m: Record<string, M> = {};

  beforeAll(async () => {
    for (const [name, shape] of SHAPES) {
      const store = await restore(kind, 'r3-cost');
      const db = await raw(store);
      let keys: string[]; let passMs: number;
      try {
        const rows = await db.all(`SELECT ${RAW_COLS} FROM gnl_run_journal WHERE key LIKE 'T%' ORDER BY key`);
        const byKey = new Map(rows.map((r) => [String(r.key), r]));
        const template: Array<[string, unknown]> = rows.map((r) => [String(r.key), (JSON.parse(String(r.value)) as { json: unknown }).json]);
        const nIds = Array.from({ length: shape.roots }, (_, c) => (shape.depth
          ? Array.from({ length: shape.depth }, (_, k) => `c${c}` + ':m'.repeat(k))
          : Array.from({ length: shape.nb ?? 0 }, (_, m) => `c${c}:m${m}`))).flat().sort((a, b) => b.length - a.length);
        for (const puts of R.costRows(template, shape)) {
          await db.batch(puts.map(({ key, value }: { key: string; value: unknown }) => {
            const tkey = templateKeyOf(key, nIds);
            const t = byKey.get(tkey);
            if (!t) throw new Error(`no template row for ${key} (${tkey})`);
            const runId = typeof t.run_id === 'string' ? key.slice(0, key.length - (tkey.length - t.run_id.length)) : null;
            return [key, runId, t.kind, t.suspended, JSON.stringify({ json: value }), t.created_at, null];
          }));
        }
        await db.run("DELETE FROM gnl_run_journal WHERE key LIKE 'T%'"); // the template itself goes: the store holds exactly the shape
        keys = (await db.all('SELECT key FROM gnl_run_journal ORDER BY key')).map((r) => String(r.key));
        // One plain paged read of every key, as the step's own pass reads them (by primary key, 500 a page).
        const t0 = performance.now();
        for (let after = ''; ;) {
          const page = await db.all('SELECT key, value FROM gnl_run_journal WHERE key > ? ORDER BY key LIMIT 500', after);
          if (page.length < 500) break;
          after = String(page[page.length - 1]!.key);
        }
        passMs = performance.now() - t0;
      } finally { await db.close(); }
      const s = await open(store);
      let t = performance.now();
      statements = 0; counting = true; t = performance.now();
      try { await upgrade(s, true); } finally { counting = false; }
      m[name] = { tombstones: keys.filter((k) => k.endsWith(':swept')).length, keys: keys.length, statements, ms: Math.round(performance.now() - t), passMs: Math.round(passMs) };
      await closeAll();
    }
    console.log(`K-7a R-C3 ${kind}:\n` + Object.entries(m).map(([n, x]) => `  ${n.padEnd(3)} tombstones ${String(x.tombstones).padStart(5)}  keys ${String(x.keys).padStart(7)}  statements ${String(x.statements).padStart(7)}  ${x.ms} ms  (plain pass ${x.passMs} ms)`).join('\n'));
  }, 1_800_000);

  const c = () => m.S0!.statements / m.S0!.tombstones;
  const msPer = () => m.S0!.ms / m.S0!.tombstones;
  for (const name of ['W0', 'W', 'D1', 'D']) {
    it(`${name}: statements stay within c × tombstones + one paged pass (c measured on S0)`, () => {
      const x = m[name]!;
      expect(x.statements, `${name}: ${x.tombstones} tombstones, ${x.keys} keys; S0 gave ${m.S0!.statements} statements for ${m.S0!.tombstones} tombstones`).toBeLessThanOrEqual(Math.ceil(c() * x.tombstones + x.keys / 100 + 50));
    });
    it(`${name}: time stays within 4 × (time per tombstone on S0 × tombstones + one plain pass) + 2 s`, () => {
      const x = m[name]!;
      // wall-clock bound: relative to this machine's own rate on S0; it sees the work in memory that the statement count beside it cannot.
      expect(x.ms, `${name}: ${x.ms} ms (S0 ${m.S0!.ms} ms for ${m.S0!.tombstones}; plain pass ${x.passMs} ms)`).toBeLessThanOrEqual(Math.ceil(4 * (msPer() * x.tombstones + x.passMs) + 2000));
    });
  }
  it('20 000 neighbours cost no read each: W − W0 ≤ their keys / 100 + 50 statements', () => {
    expect(m.W!.statements - m.W0!.statements, `W ${m.W!.statements} vs W0 ${m.W0!.statements} statements, ${m.W!.keys - m.W0!.keys} more keys`).toBeLessThanOrEqual(Math.ceil((m.W!.keys - m.W0!.keys) / 100 + 50));
  });
  it('a chain four times deeper costs at most about four times more (no quadratic step): D ≤ 4 × D1 × 1.25 statements', () => {
    expect(m.D!.statements, `D1 ${m.D1!.statements} (${m.D1!.tombstones} tombstones), D ${m.D!.statements} (${m.D!.tombstones})`).toBeLessThanOrEqual(Math.ceil(m.D1!.statements * (m.D!.tombstones / m.D1!.tombstones) * 1.25));
  });
});
