// THE RUN'S TEST DATABASES, COUNTED AT ITS END (vitest.config.ts `globalSetup`). Every database a test file makes
// through packages/durable/test/real-backends.ts (the MySQL, MariaDB, MongoDB and Postgres legs, the store harness
// among them) is named `gnl_t_<run>_<file>_<n>`, and this setup gives the run its `<run>` tag. Each file drops its
// own databases and checks they are gone when it ends; a file whose worker died never ran that hook. So at the
// end of the run this lists every configured server's databases with the run's prefix: any that is left is
// dropped here, and the run FAILS, naming how many and which, because a test leaked a database (the leak that
// filled a MongoDB server until it was killed for its memory). A server it cannot reach is reported, not hidden.
// Without any GNL_* server variable it does nothing.
import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import type { GlobalSetupContext } from 'vitest/node';

const durableRequire = createRequire(new URL('../packages/durable/package.json', import.meta.url));

type Server = { engine: 'mysql' | 'mongodb' | 'postgres'; url: string };
function servers(): Server[] {
  const e = process.env;
  return [
    ...(e.GNL_MYSQL_URL ? [{ engine: 'mysql' as const, url: e.GNL_MYSQL_URL }] : []),
    ...(e.GNL_MARIADB_URL ? [{ engine: 'mysql' as const, url: e.GNL_MARIADB_URL }] : []),
    ...(e.GNL_MONGO_URL ? [{ engine: 'mongodb' as const, url: e.GNL_MONGO_URL }] : []),
    ...(e.GNL_PG_URL ? [{ engine: 'postgres' as const, url: e.GNL_PG_URL }] : []),
  ];
}

/** The databases on `s` whose name starts with `prefix`, each dropped; their names returned. */
async function dropLeft(s: Server, prefix: string): Promise<string[]> {
  if (s.engine === 'mysql') {
    const mysql = durableRequire('mysql2/promise') as { createConnection(uri: string): Promise<any> };
    const a = await mysql.createConnection(s.url);
    try {
      const [rows] = await a.query('SELECT SCHEMA_NAME AS n FROM information_schema.SCHEMATA');
      const left = (rows as Array<{ n: string }>).map((r) => r.n).filter((n) => n.startsWith(prefix));
      for (const db of left) await a.query(`DROP DATABASE IF EXISTS \`${db}\``);
      return left;
    } finally { await a.end(); }
  }
  if (s.engine === 'mongodb') {
    const { MongoClient } = durableRequire('mongodb') as { MongoClient: new (url: string) => any };
    const c = new MongoClient(s.url);
    try {
      const list = await c.db('admin').command({ listDatabases: 1, nameOnly: true });
      const left = (list.databases as Array<{ name: string }>).map((d) => d.name).filter((n) => n.startsWith(prefix));
      for (const db of left) await c.db(db).dropDatabase();
      return left;
    } finally { await c.close(); }
  }
  const { Client } = durableRequire('pg') as { Client: new (c: { connectionString: string }) => any };
  const c = new Client({ connectionString: s.url });
  await c.connect();
  try {
    const r = await c.query('SELECT datname AS n FROM pg_database');
    const left = (r.rows as Array<{ n: string }>).map((x) => x.n).filter((n) => n.startsWith(prefix));
    for (const db of left) await c.query(`DROP DATABASE IF EXISTS "${db}" WITH (FORCE)`);
    return left;
  } finally { await c.end(); }
}

export default function setup({ provide }: GlobalSetupContext): () => Promise<void> {
  const tag = randomBytes(5).toString('hex');
  provide('gnlTestRunTag' as never, tag as never);
  const prefix = `gnl_t_${tag}_`;
  return async () => {
    const problems: string[] = [];
    for (const s of servers()) {
      try {
        const left = await dropLeft(s, prefix);
        if (left.length) problems.push(`${s.engine}: ${left.length} test database(s) were left by the run (dropped now): ${left.slice(0, 10).join(', ')}`);
      } catch (e) {
        problems.push(`${s.engine}: the run's test databases could not be listed (${String(e)})`);
      }
    }
    if (problems.length) throw new Error(`test databases left at the end of the run:\n${problems.join('\n')}`);
  };
}
