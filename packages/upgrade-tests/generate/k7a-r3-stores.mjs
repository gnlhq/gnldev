// K-7a R3: real stores for the generator (0.18.0-r3.mjs) and the tests (test/from-0.18.0, test/mixed-0.18.0) — a fresh one,
// one loaded from a committed fixture, a copy. `req` resolves the drivers (`pg`, `mysql2/promise`, `mongodb`): the 0.18.0
// install's for the generator, @gnldev/durable's for the tests. Every store made here is dropped by `dropAll()`.
//   kind      sqlite | pg | mysql | mongo   (what run-0.18.0-r3.mjs takes as STORE)
//   fixtures  sqlite `<name>.db` (checkpointed, no WAL) · pg `postgres-<name>.sql` (pg_dump --inserts, owner-free)
//             mysql `mysql-<name>.sql` (mysqldump, no database named) · mongo `mongo-<name>.ejson` (canonical Extended JSON:
//             per collection a line with its index specs, then its documents sorted by _id)
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const fixtureFile = (kind, name) => ({ sqlite: `${name}.db`, pg: `postgres-${name}.sql`, mysql: `mysql-${name}.sql`, mongo: `mongo-${name}.ejson` })[kind];

export function stores({ req, pgUrl, mysqlUrl, mongoUrl, prefix = 'k7a_r3' }) {
  const made = [];
  let seq = 0;
  const name = () => `${prefix}_${process.pid}_${Date.now().toString(36)}_${(seq++).toString(36)}`;
  const withDb = (base, db) => { const u = new URL(base); u.pathname = `/${db}`; return u.toString(); };
  let admin;
  const pgAdmin = async () => {
    if (!admin) { admin = new (req('pg').Client)({ connectionString: pgUrl }); admin.on('error', () => undefined); await admin.connect(); }
    return admin;
  };

  async function fresh(kind) {
    let store;
    if (kind === 'sqlite') {
      const dir = mkdtempSync(join(tmpdir(), `${prefix}-`));
      store = { kind, env: { STORE: kind, URL: join(dir, 's.db') }, drop: async () => rmSync(dir, { recursive: true, force: true }) };
    } else if (kind === 'pg') {
      const db = name(); const a = await pgAdmin();
      await a.query(`CREATE DATABASE ${db}`);
      store = { kind, db, env: { STORE: kind, URL: withDb(pgUrl, db) }, drop: async () => { await a.query(`DROP DATABASE IF EXISTS ${db} WITH (FORCE)`); } };
    } else if (kind === 'mysql') {
      const db = name(); const my = req('mysql2/promise');
      const c = await my.createConnection(mysqlUrl); try { await c.query(`CREATE DATABASE ${db}`); } finally { await c.end(); }
      store = { kind, db, env: { STORE: kind, URL: withDb(mysqlUrl, db) }, drop: async () => { const x = await my.createConnection(mysqlUrl); try { await x.query(`DROP DATABASE IF EXISTS ${db}`); } finally { await x.end(); } } };
    } else {
      const db = name(); const { MongoClient } = req('mongodb');
      store = { kind, db, env: { STORE: kind, URL: mongoUrl, DB: db }, drop: async () => { const x = new MongoClient(mongoUrl); try { await x.connect(); await x.db(db).dropDatabase(); } finally { await x.close(); } } };
    }
    made.push(store);
    return store;
  }

  /** A fresh store holding a committed fixture. */
  async function restore(kind, path) {
    const s = await fresh(kind);
    if (kind === 'sqlite') copyFileSync(path, s.env.URL);
    else if (kind === 'pg') {
      const c = new (req('pg').Client)({ connectionString: s.env.URL }); await c.connect();
      try { await c.query(readFileSync(path, 'utf8')); } finally { await c.end(); }
    } else if (kind === 'mysql') {
      const c = await req('mysql2/promise').createConnection({ uri: s.env.URL, multipleStatements: true });
      try { await c.query(readFileSync(path, 'utf8')); } finally { await c.end(); }
    } else {
      const { MongoClient, BSON } = req('mongodb');
      const c = new MongoClient(mongoUrl);
      try {
        await c.connect();
        const d = c.db(s.db);
        let coll; const docs = new Map();
        for (const line of readFileSync(path, 'utf8').split('\n').filter(Boolean)) {
          const x = BSON.EJSON.parse(line, { relaxed: false });
          if (typeof x.collection === 'string' && Array.isArray(x.indexes)) {
            coll = x.collection; await d.createCollection(coll);
            const specs = x.indexes.filter((i) => i.name !== '_id_');
            if (specs.length) await d.collection(coll).createIndexes(specs);
            docs.set(coll, []);
          } else docs.get(coll).push(x);
        }
        for (const [n, list] of docs) if (list.length) await d.collection(n).insertMany(list, { ordered: true });
      } finally { await c.close(); }
    }
    return s;
  }

  /** A byte copy (SQLite file copy; Postgres `CREATE DATABASE … TEMPLATE`, so nothing may be connected to `from`). */
  async function copy(from) {
    if (from.kind === 'sqlite') { const s = await fresh('sqlite'); copyFileSync(from.env.URL, s.env.URL); return s; }
    if (from.kind !== 'pg') throw new Error(`copy: ${from.kind} is restored from its fixture, not copied`);
    const db = name(); const a = await pgAdmin();
    await a.query(`CREATE DATABASE ${db} TEMPLATE ${from.db}`);
    const s = { kind: 'pg', db, env: { STORE: 'pg', URL: withDb(pgUrl, db) }, drop: async () => { await a.query(`DROP DATABASE IF EXISTS ${db} WITH (FORCE)`); } };
    made.push(s);
    return s;
  }

  async function dropAll() {
    for (const s of made.splice(0).reverse()) await s.drop().catch(() => undefined);
    if (admin) { await admin.end().catch(() => undefined); admin = undefined; }
  }
  return { fresh, restore, copy, dropAll };
}
