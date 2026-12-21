// The astral prefix bound, against a REAL Postgres in a REAL collation.
//
// A range `key >= prefix AND key < prefixEnd(prefix)` is a prefix range only under BYTE ordering, and managed
// Postgres is `en_US.utf8`, where an ordering by collation rules can place a key outside its own prefix range:
// the scan then returns fewer rows than exist with no error. The store's range scans (`prefixEnd`: an extension
// record's `keyPrefix`, the facts' prefix) must hold in the server's collation, so they are read here on the real
// server. (0.18's `listKeys` / `deletePrefix` and their three-table sweep went with the key-value port.)
//
// prefix-astral.test.ts pins the bound and the scan on every configured leg; this file adds what only a real
// server has: the collation the environment claims, and the scan under it.
// Skipped unless GNL_PG_URL is set, like integration-real.test.ts. CI runs it in both collations.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { PostgresStorage } from '../src/postgres-storage.js';
import { scopeOf } from '../src/store-scope.js';

const URL = process.env.GNL_PG_URL;
const d = URL ? describe : describe.skip;

/** A key whose org segment ends in an ASTRAL character — a surrogate pair in UTF-16, four bytes in UTF-8. */
const ASTRAL = 'org:acme\u{1F600}:run-1:model:0';

d('prefix ranges on a real Postgres', () => {
  let storage: PostgresStorage;
  let collation: string;

  beforeAll(async () => {
    storage = new PostgresStorage({ connectionString: URL! });
    // The container may still be starting; init is idempotent (same pattern as integration-real).
    for (let i = 0; ; i++) {
      try { await storage.init(); break; } catch (e) { if (i > 30) throw e; await new Promise((r) => setTimeout(r, 500)); }
    }
    const r = await storage.pool.query("SELECT datcollate FROM pg_database WHERE datname = current_database()");
    collation = (r.rows[0] as { datcollate?: string })?.datcollate ?? '(unknown)';
  });

  // Every key this file writes carries a unique `org:<something><timestamp>` prefix, so runs do not
  // collide with each other or with anything else already in the database.
  afterAll(async () => { await storage?.close(); });

  it('runs against the collation the environment claims', () => {
    // The whole point is the collation, so a leg that silently ran under the wrong one would prove
    // nothing while looking green. CI sets GNL_PG_EXPECT_COLLATION per matrix leg.
    const expected = process.env.GNL_PG_EXPECT_COLLATION;
    if (expected) expect(collation, 'POSTGRES_INITDB_ARGS did not take effect').toContain(expected);
    else expect(collation.length).toBeGreaterThan(0);
  });

  const owners = async () => (await scopeOf(storage.runs, 'prefix-astral-postgres')).store.owners;
  const listed = async (org: string, keyPrefix: string) =>
    (await (await owners()).listRecords({ orgId: org, namespace: 'astral', keyPrefix })).map((r) => r.key).sort();

  it('a record range returns a key whose prefix segment ends in an astral character', async () => {
    const org = `acme${Date.now().toString(36)}`;
    const o = await owners();
    await o.putRecord({ orgId: org, namespace: 'astral', key: 'org:acme:plain:model:0', value: { a: 1 } });
    await o.putRecord({ orgId: org, namespace: 'astral', key: ASTRAL, value: { a: 2 } });

    expect(await listed(org, 'org:acme'), 'the astral key sorted outside its own prefix range').toContain(ASTRAL);
  });

  it('stops at the prefix boundary — a neighbour is not listed', async () => {
    // The failure an over-wide bound produces while fixing the under-wide one.
    const org = `b${Date.now().toString(36)}`;
    const o = await owners();
    await o.putRecord({ orgId: org, namespace: 'astral', key: 'pre:mine:model:0', value: { a: 1 } });
    await o.putRecord({ orgId: org, namespace: 'astral', key: 'preX:theirs:model:0', value: { a: 2 } });

    expect(await listed(org, 'pre:')).toEqual(['pre:mine:model:0']);
  });

  it('a prefix that is itself astral lists what follows it, and not its astral neighbour', async () => {
    const org = `c${Date.now().toString(36)}`;
    const o = await owners();
    await o.putRecord({ orgId: org, namespace: 'astral', key: 'x\u{1F600}:a', value: { a: 1 } });
    await o.putRecord({ orgId: org, namespace: 'astral', key: 'x\u{1F601}:b', value: { a: 2 } });

    expect(await listed(org, 'x\u{1F600}')).toEqual(['x\u{1F600}:a']);
  });
});
