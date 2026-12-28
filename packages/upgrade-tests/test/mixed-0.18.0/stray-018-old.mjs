// ONE process of the published 0.18.0 (GNL_018_ROOT, generate/load-0.18.0.mjs) that boots on a store and stays, for
// stray-018.test.ts: a child, so the two versions never share a module cache, and a process that booted before the upgrade
// is one. env STORE sqlite|pg|mysql|mongo, URL, DB (MongoDB), as run-0.18.0-r3.mjs takes them; the parent speaks by IPC.
//   sends  { up: true } once its boot ended, or { refused: <error> } when the boot failed (the process then ends)
//   takes  { cache: <key> } · { memory: <scope> } · { run: <id> } → { ok: true } | { error }   ·   { end: true }
import { loader018 } from '../../generate/load-0.18.0.mjs';

const env = process.env;
const { load, require } = loader018(env.GNL_018_ROOT);
console.warn = () => {};
// A refusal must be the store's: an install without the server's driver would "refuse" every database.
const driver = { sqlite: undefined, pg: 'pg', mysql: 'mysql2', mongo: 'mongodb' }[env.STORE];
if (driver) {
  try { require.resolve(driver); } catch {
    process.send({ missingDriver: `${env.GNL_018_ROOT} holds no ${driver}: make it with \`node packages/upgrade-tests/generate/load-0.18.0.mjs <dir>\` (it installs pg, mysql2 and mongodb beside 0.18.0)` });
    process.disconnect(); process.exit(1);
  }
}
const lib = await load('durable', { sqlite: 'sqlite-storage.js', pg: 'postgres-storage.js', mysql: 'mysql-storage.js', mongo: 'mongo-storage.js' }[env.STORE]);
const text = (e) => `${e?.name}: ${e?.message}`;
let storage;
try {
  storage = env.STORE === 'sqlite' ? new lib.SqliteStorage(env.URL) : env.STORE === 'pg' ? new lib.PostgresStorage({ connectionString: env.URL })
    : env.STORE === 'mysql' ? new lib.MysqlStorage({ connectionString: env.URL }) : new lib.MongoStorage({ connectionString: env.URL, database: env.DB });
  await storage.init();
} catch (e) {
  process.send({ refused: text(e) });
  await storage?.close?.().catch?.(() => undefined);
  process.disconnect(); process.exit(1);
}
process.send({ up: true });
process.on('message', async (m) => {
  try {
    if (m.cache !== undefined) await storage.cache.set(m.cache, { of: m.cache, text: 'ş𝄞  ' });
    else if (m.memory !== undefined) await storage.memory.setWorkingMemory(m.memory, `of ${m.memory} ş𝄞  `);
    else if (m.run !== undefined) await storage.runs.put(`${m.run}:model:0`, { text: 'p' });
    else if (m.end) { await storage.close(); process.send({ ok: true }); process.disconnect(); process.exit(0); }
    process.send({ ok: true });
  } catch (e) { process.send({ error: text(e) }); }
});
process.on('disconnect', () => process.exit(0));
