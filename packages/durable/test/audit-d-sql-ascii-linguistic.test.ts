// Audit D (red): a SQL_ASCII Postgres whose collation is linguistic (a superuser may create one:
// `CREATE DATABASE … ENCODING 'SQL_ASCII' LC_COLLATE 'en_US.utf8'`). The boot probe that decides whether
// prefix ranges need COLLATE "C" uses U&'\FFFF', which a non-UTF8 database rejects; the error is read as
// "byte ordered", so every range scan runs under en_US and matches almost nothing: `'org:a:x' < 'org:a;'` is false there.
// The store keeps no key-value port any more; the same scans are an organization's runs (listed and paged through its
// view, and kept apart from the root's) and the deletion of a run (`purgeRun`). Runs are seeded through the store.
import { describe, it, expect, afterAll } from 'vitest';
import { PostgresStorage } from '../src/postgres-storage.js';
import { createRequire } from 'node:module';
import { toJournal, withOrg, withRootScope, purgeRun } from '../src/index.js';
import { seedModelStep, modelRecord } from './store-seed.js';

const URL0 = process.env.GNL_PG_URL;
const NAME = `ad_ascii_en_${process.pid}`;
const require = createRequire(import.meta.url);

async function admin(sql: string) {
  const pg = require('pg');
  const c = new pg.Client({ connectionString: URL0 });
  await c.connect();
  try { await c.query(sql); } finally { await c.end(); }
}

describe.skipIf(!URL0)('prefix ranges on a SQL_ASCII database with a linguistic collation', () => {
  let s: PostgresStorage | undefined;
  afterAll(async () => { await (s as any)?._pool?.end?.(); await admin(`DROP DATABASE IF EXISTS ${NAME} WITH (FORCE)`); });

  it('listKeys, readRange and deletePrefix see every key under the prefix', async () => {
    await admin(`DROP DATABASE IF EXISTS ${NAME} WITH (FORCE)`);
    await admin(`CREATE DATABASE ${NAME} ENCODING 'SQL_ASCII' LC_COLLATE 'en_US.utf8' LC_CTYPE 'en_US.utf8' TEMPLATE template0`);
    const u = new URL(URL0!); u.pathname = `/${NAME}`;
    s = new PostgresStorage({ connectionString: u.toString() });
    await s.init();
    const j = toJournal(s) as any;
    const acme = withOrg(j, 'acme');
    for (const id of ['r1', 'r2', 'r3']) await seedModelStep(acme, id, modelRecord(10));
    await seedModelStep(j, 'r1', modelRecord(10)); // the root's own run of the same id
    const listed = (await acme.listRuns!()).map((r: { runId: string }) => r.runId).sort();
    const root = (await withRootScope(j).listRuns!()).map((r: { runId: string }) => r.runId);
    const entries = (await acme.readRun('r1')).length;
    expect({ listed, root, entries: entries > 0 }).toEqual({ listed: ['r1', 'r2', 'r3'], root: ['r1'], entries: true });
    for (const id of ['r1', 'r2', 'r3']) await purgeRun(acme as any, id);
    expect({ left: (await acme.listRuns!()).length, rootKept: (await j.listRuns()).map((r: { runId: string }) => r.runId) }).toEqual({ left: 0, rootKept: ['r1'] });
  });
});
