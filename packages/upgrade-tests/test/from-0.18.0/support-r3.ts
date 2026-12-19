// K-7a R3 tests: the committed 0.18.0 fixtures (fixtures/0.18.0, written by generate/0.18.0-r3.mjs) opened with the current code.
// SQLite always; Postgres with GNL_INTEGRATION=1 and GNL_PG_URL (as the other real-backend files here); MySQL with GNL_MYSQL_URL,
// MongoDB with GNL_MONGO_URL (a replica set), for the fixtures that exist on those backends (`r3-world`).
import { afterAll } from 'vitest';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stepCountIs } from 'ai';
import * as d from '@gnldev/durable';
import { SqliteStorage } from '@gnldev/durable/sqlite';
import { PostgresStorage } from '@gnldev/durable/postgres';
import { stores, fixtureFile } from '../../generate/k7a-r3-stores.mjs';
import * as R from '../../generate/k7a-r3.mjs';

export { d, R };
export const stop = stepCountIs(4);
export const FIXTURES_018 = fileURLToPath(new URL('../../fixtures/0.18.0/', import.meta.url));
const fromDurable = createRequire(createRequire(import.meta.url).resolve('@gnldev/durable'));
export const PG_URL = process.env.GNL_INTEGRATION === '1' ? process.env.GNL_PG_URL : undefined;
export const MYSQL_URL = process.env.GNL_MYSQL_URL;
export const MONGO_URL = process.env.GNL_MONGO_URL;

export type Kind = 'sqlite' | 'pg' | 'mysql' | 'mongo';
export const BACKEND: Record<Kind, string> = { sqlite: 'sqlite', pg: 'postgres', mysql: 'mysql', mongo: 'mongo' };
/** The kinds this run can open; `all` adds MySQL and MongoDB (only `r3-world` exists there). */
export const kinds = (all = false): Kind[] => ['sqlite', ...(PG_URL ? ['pg' as const] : []), ...(all && MYSQL_URL ? ['mysql' as const] : []), ...(all && MONGO_URL ? ['mongo' as const] : [])];
export const notesOf = (kind: Kind): any => JSON.parse(readFileSync(join(FIXTURES_018, `notes-r3-${BACKEND[kind]}.json`), 'utf8')).notes;

export interface Store { kind: Kind; db?: string; env: { STORE: string; URL: string; DB?: string }; drop(): Promise<void> }
export const st = stores({ req: fromDurable, pgUrl: PG_URL, mysqlUrl: MYSQL_URL, mongoUrl: MONGO_URL, prefix: 'k7a_r3u' });
const opened: any[] = [];
const byStorage = new WeakMap<object, Store>();
/** Closes every storage this file opened, then drops every store. */
export async function closeAll(): Promise<void> { for (const s of opened.splice(0)) await Promise.resolve().then(() => s.close?.()).catch(() => undefined); }
afterAll(async () => { await closeAll(); await st.dropAll(); }, 120_000);

/** A store holding a committed fixture (`r3-world`, `r3-half`, `r3-sched`, `r3-cost`) as 0.18.0 left it. */
export const restore = (kind: Kind, name: string): Promise<Store> => st.restore(kind, join(FIXTURES_018, fixtureFile(kind, name)));

/** The current code's storage on a store (a new process's view). */
export async function open(s: Store): Promise<any> {
  let x: any;
  if (s.kind === 'sqlite') x = new SqliteStorage(s.env.URL);
  else if (s.kind === 'pg') x = new PostgresStorage({ connectionString: s.env.URL });
  else if (s.kind === 'mysql') x = new (await import('@gnldev/durable/mysql')).MysqlStorage({ connectionString: s.env.URL });
  else x = new (await import('@gnldev/durable/mongo')).MongoStorage({ connectionString: s.env.URL, database: s.env.DB! });
  opened.push(x);
  byStorage.set(x, s);
  return x;
}
export const rootOf = (s: any): any => d.toJournal(s.runs);

/** The steps up to and including `legacy-tombstones` (the tombstone conversion alone: a step needs the steps before it done). */
export const TOMBSTONE_STEPS = ['legacy-rename', 'legacy-debt-notes', 'legacy-counters', 'legacy-tombstones'] as const;

/**
 * Every row of 0.18's run journal (key → JSON of the value, read from the raw table: today's storage has no key reads), and
 * the tombstone pointer 0.18 kept in `gnl_meta`. Read on a raw connection of the store's own URL. After the upgrade 0.18's
 * tables are gone (renamed, then dropped): the rows are empty and the marker is undefined.
 */
export async function dump(s: any): Promise<{ rows: Record<string, string>; marker: string | undefined }> {
  const store = byStorage.get(s);
  if (!store) throw new Error('dump: the storage was not opened by this file\'s `open`');
  const rows: Record<string, string> = {};
  let marker: string | undefined;
  const valueOf = (text: string): string => JSON.stringify((JSON.parse(text) as { json?: unknown }).json);
  const present = (e: unknown): boolean => !/no such table|does not exist|doesn't exist|ns not found/i.test(String((e as Error)?.message ?? e));
  if (store.kind === 'sqlite') {
    const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
    const db = new DatabaseSync(store.env.URL);
    try {
      for (const r of db.prepare('SELECT key, value FROM gnl_run_journal ORDER BY key').all() as Array<{ key: string; value: string }>) rows[r.key] = valueOf(r.value);
      marker = (db.prepare("SELECT v FROM gnl_meta WHERE k = 'run_tombstones_current'").get() as { v: string } | undefined)?.v;
    } catch (e) { if (present(e)) throw e; } finally { db.close(); }
  } else if (store.kind === 'pg') {
    const c = new (fromDurable('pg').Client)({ connectionString: store.env.URL }); await c.connect();
    try {
      for (const r of (await c.query('SELECT key, value FROM gnl_run_journal ORDER BY key')).rows) rows[r.key] = valueOf(r.value);
      marker = (await c.query("SELECT v FROM gnl_meta WHERE k = 'run_tombstones_current'")).rows[0]?.v;
    } catch (e) { if (present(e)) throw e; } finally { await c.end(); }
  } else if (store.kind === 'mysql') {
    const c = await fromDurable('mysql2/promise').createConnection(store.env.URL);
    try {
      for (const r of (await c.query('SELECT `key` AS k, value FROM gnl_run_journal ORDER BY `key`'))[0] as Array<{ k: string; value: string }>) rows[r.k] = valueOf(String(r.value));
      marker = ((await c.query("SELECT v FROM gnl_meta WHERE k = 'run_tombstones_current'"))[0] as Array<{ v: string }>)[0]?.v;
    } catch (e) { if (present(e)) throw e; } finally { await c.end(); }
  } else {
    const c = new (fromDurable('mongodb').MongoClient)(store.env.URL);
    try {
      const db = c.db(store.env.DB!);
      for (const r of await db.collection('gnl_run_journal').find({}).sort({ _id: 1 }).toArray()) rows[String(r._id)] = valueOf(String(r.value));
      marker = (await db.collection('gnl_meta').findOne({ _id: 'run_tombstones_current' as never }))?.v;
    } finally { await c.close(); }
  }
  return { rows, marker };
}
/** `gnl upgrade` (`storage.upgrade()`), or the tombstone conversion alone by its steps (`--only`, with the steps it needs before it). */
export const upgrade = (s: any, only = false): Promise<any> => s.upgrade(only ? { only: [...TOMBSTONE_STEPS] } : undefined);

export type Answer = { outcome: string; effects: number; exactKey?: boolean };
/**
 * R-C8: what the current code must answer for an id, given what 0.18 answered. 0.18 ran it → the same answer (ran / asked, the same
 * side effects); 0.18 refused it and the key `<id>:swept` existed (a tombstone) → RunSweptError, no side effect; 0.18 refused it
 * otherwise → the error 0.18 gave, no side effect. Returns the mismatches, as text.
 */
export function mismatches(v018: Record<string, Answer>, now: Record<string, Answer>, which: 'ran' | 'tombstone' | 'other'): string[] {
  const ran = (o: string) => o === 'ran' || o === 'asked';
  return Object.entries(v018)
    .filter(([, a]) => (which === 'ran' ? ran(a.outcome) : which === 'tombstone' ? !ran(a.outcome) && a.exactKey : !ran(a.outcome) && !a.exactKey))
    .filter(([t, a]) => {
      const x = now[t]!;
      if (which === 'ran') return x.outcome !== a.outcome || x.effects !== a.effects;
      if (which === 'tombstone') return x.outcome !== 'RunSweptError' || x.effects !== 0;
      return x.outcome !== a.outcome || x.effects !== 0;
    })
    .map(([t, a]) => `${t}: 0.18 ${a.outcome}+${a.effects}${a.exactKey ? ' (tombstone)' : ''}, now ${now[t]!.outcome}+${now[t]!.effects}`);
}
