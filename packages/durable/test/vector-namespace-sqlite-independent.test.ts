// The namespace column against a REAL sqlite file, and against one written before it existed.
//
// `CREATE TABLE IF NOT EXISTS` does nothing to a table that is already there, so a database created by
// an earlier version keeps its four-column `gnl_vectors`. Without the `ALTER TABLE` migration every
// upsert fails with "no such column: namespace" — the store is bricked, not degraded, and an isolation
// feature takes down the data it was meant to partition. That path is the one nobody exercises,
// because every test starts from an empty database.
//
// The `WHERE namespace IS ?` detail is tested for the same reason: `=` is never true against NULL in
// SQL, so a query for the un-namespaced partition would silently match nothing.
import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteStorage } from '../src/sqlite-storage.js';

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
function tmpDb(): string {
  const d = mkdtempSync(join(tmpdir(), 'gnl-ns-'));
  dirs.push(d);
  return join(d, 'test.db');
}

const Q = [1, 0, 0];

// The cases of "a database written before the namespace column existed" (migrated on open, writes accepted afterwards, its rows
// kept un-namespaced and readable, opening twice) are gone: a store of an earlier format is not served at all, and only its
// upgrade changes it (CHANGELOG "A store of an earlier format is not served at all, by the store's format check"; asserted by
// an-earlier-store-is-changed-only-by-its-upgrade.test.ts W1/W5), so the in-place `ALTER TABLE` they exercised no longer exists.

describe('sqlite namespace matching', () => {
  /**
   * `WHERE namespace IS ?` is CORRECT but currently UNREACHABLE, and that is worth writing down.
   *
   * The `IS` exists so that a query for the un-namespaced partition is not silently empty — `= NULL`
   * is never true in SQL. But the production branch above it routes `opts?.namespace === undefined` to
   * the unrestricted SELECT, and `{ namespace: undefined }` is indistinguishable from `{}` in JS. So no
   * caller can ask for the legacy partition, the parameterised branch only ever receives a non-null
   * string, and `IS` and `=` behave identically there.
   *
   * Measured: mutating `IS` to `=` fails NOTHING across both vector suites. An earlier version of this
   * file asserted the `IS` semantics with raw SQL — that tested SQLite, not gnl, and would have passed
   * whatever the production code did. It is replaced by the assertion below, which pins the reachable
   * consequence: the un-namespaced partition can only be reached by searching everything.
   */
  it('the un-namespaced partition cannot be selected on its own — only searched along with the rest', async () => {
    const path = tmpDb();
    const store = new SqliteStorage(path);
    await store.vectors!.upsert([{ id: 'legacy', text: 'PRE', embedding: [1, 0, 0] }]);
    await store.vectors!.upsert([{ id: 'a1', text: 'ACME', namespace: 'acme', embedding: [1, 0, 0] }]);

    // An explicit `undefined` is the same as omitting it: unrestricted, not "the legacy partition".
    const explicit = await store.vectors!.query(Q, 10, { namespace: undefined });
    expect(explicit.map((m) => m.id).sort(),
      '`namespace: undefined` started meaning "the un-namespaced partition" — the asymmetry moved, and '
      + '`WHERE namespace IS ?` is now load-bearing rather than defensive')
      .toEqual(['a1', 'legacy']);
  });

  it('filters before ranking, so the owner still gets the K it asked for', async () => {
    const store = new SqliteStorage(tmpDb());
    // The rival sits strictly closer to the query than every one of the owner's documents.
    await store.vectors!.upsert([
      ...[0.90, 0.80, 0.70, 0.60].map((x, i) => ({ id: `a${i}`, text: `acme-${i}`, namespace: 'acme', embedding: [x, Math.sqrt(1 - x * x), 0] })),
      ...[1, 0.99, 0.98, 0.97].map((x, i) => ({ id: `g${i}`, text: `globex-${i}`, namespace: 'globex', embedding: [x, Math.sqrt(1 - x * x), 0] })),
    ]);

    const mine = await store.vectors!.query(Q, 4, { namespace: 'acme' });
    expect(mine, 'the owner asked for 4 and got fewer — ranking happened before the namespace filter').toHaveLength(4);
    expect(mine.every((m) => m.namespace === 'acme'), 'a rival document answered a namespaced query').toBe(true);
  });

  it('survives a round trip through the file, not just the open handle', async () => {
    const path = tmpDb();
    const first = new SqliteStorage(path);
    await first.vectors!.upsert([{ id: 'a1', text: 'ACME', namespace: 'acme', embedding: [1, 0, 0] }]);
    first.close?.();

    const second = new SqliteStorage(path);
    const hits = await second.vectors!.query(Q, 10, { namespace: 'acme' });
    expect(hits.map((m) => m.namespace), 'the namespace was not persisted').toEqual(['acme']);
    expect(await second.vectors!.query(Q, 10, { namespace: 'globex' }), 'the partition did not survive reopening').toEqual([]);
  });
});
