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
import { R, kinds, restore, open, upgrade, rootOf, closeAll, type Kind } from './support-r3.js';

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
      const s = await open(await restore(kind, 'r3-cost'));
      const j = rootOf(s);
      const template: Array<[string, unknown]> = [];
      for (const k of (await j.listKeys('T')) as string[]) template.push([k, await j.get(k)]);
      for (const puts of R.costRows(template, shape)) await j.applyBatch({ puts });
      await j.deletePrefix('T'); // the template itself goes: the store holds exactly the shape
      const keys: string[] = await j.listKeys('');
      let t = performance.now();
      for (let after: string | undefined; ;) {
        const page: Array<[string, unknown]> = await j.readRange('', { limit: 500, ...(after !== undefined ? { after } : {}) });
        if (page.length < 500) break;
        after = page[page.length - 1]![0];
      }
      const passMs = performance.now() - t;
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
