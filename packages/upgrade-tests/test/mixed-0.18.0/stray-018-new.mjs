// ONE process of the current build, for stray-018.test.ts (its store/upgrade module is reached by its path: the package does
// not export it). env STORE sqlite|pg|mysql|mongo, URL, DB (MongoDB), ACTION:
//   kill   `gnl upgrade` SIGKILLed once RENAMES (1..9) of the nine 0.18 tables are renamed and committed: MySQL, MariaDB and
//          MongoDB commit each rename, Postgres and SQLite the nine together (RENAMES must be 9 there)
//   cache  opens the store, says { up: true }, and on { go: true } makes its first cache use of KEY: { got, bad: [errors] }
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

const env = process.env;
const dist = dirname(createRequire(import.meta.url).resolve('@gnldev/durable'));
const load = (file) => import(pathToFileURL(join(dist, file)).href);

if (env.ACTION === 'kill') {
  const { upgradeFrom018 } = await load('store/upgrade/upgrade.js');
  const at = Number(env.RENAMES);
  let renames = 0;
  const reached = () => { if (renames >= at) process.kill(process.pid, 'SIGKILL'); };
  const isRename = (sql) => /^\s*(?:RENAME TABLE|ALTER TABLE \S+ RENAME TO)\b/i.test(sql);
  const engine = (e) => {
    if (e.family === 'mongo') {
      // Proxies: the driver's objects keep their own `this`.
      const db = new Proxy(e.db, { get: (t, p) => {
        if (p !== 'collection') { const v = Reflect.get(t, p, t); return typeof v === 'function' ? v.bind(t) : v; }
        return (...a) => new Proxy(t.collection(...a), { get: (c, q) => {
          const v = Reflect.get(c, q, c);
          if (q !== 'rename') return typeof v === 'function' ? v.bind(c) : v;
          return async (...r) => { const out = await c.rename(...r); renames++; reached(); return out; };
        } });
      } });
      return { ...e, db };
    }
    // After the schema session, never inside it: the renames are then committed on every engine.
    return { ...e, schemaSession: async (fn) => {
      const out = await e.schemaSession((q) => fn(async (sql, p) => { const r = await q(sql, p); if (isRename(sql)) renames++; return r; }));
      reached();
      return out;
    } };
  };
  const store = { ...(env.STORE === 'sqlite' ? { kind: 'sqlite', path: env.URL } : env.STORE === 'pg' ? { kind: 'postgres', connectionString: env.URL }
    : env.STORE === 'mysql' ? { kind: 'mysql', connectionString: env.URL } : { kind: 'mongodb', connectionString: env.URL, database: env.DB }), warn: () => undefined };
  await upgradeFrom018({ store: { ...store, seams: { faults: { engine, domain: (_, ops) => ops } } } });
  console.log(`the upgrade ended: ${renames} renames seen, never ${at}`);
  process.exit(3);
} else {
  const storage = env.STORE === 'sqlite' ? new (await load('sqlite-storage.js')).SqliteStorage(env.URL) : env.STORE === 'pg' ? new (await load('postgres-storage.js')).PostgresStorage({ connectionString: env.URL })
    : env.STORE === 'mysql' ? new (await load('mysql-storage.js')).MysqlStorage({ connectionString: env.URL }) : new (await load('mongo-storage.js')).MongoStorage({ connectionString: env.URL, database: env.DB });
  console.warn = () => {};
  const bad = [];
  try { await storage.runs.readRun('none'); } catch (e) { bad.push(`open: ${e.name}: ${e.message}`); }
  process.send({ up: true });
  await new Promise((r) => { process.once('message', r); });
  let got;
  try { await storage.cache.set(env.KEY, env.KEY); got = await storage.cache.get(env.KEY); } catch (e) { bad.push(`${e.name}: ${e.message}`); }
  await storage.close();
  process.send({ got, bad }, () => { process.disconnect(); process.exit(0); });
}
