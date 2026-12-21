// Stores for the "is this store due?" tests: real SQLite files and real Postgres databases, an effect LEDGER outside the
// engine (a plain table with no unique constraint: every side effect is one INSERT, and the tests count rows), runs that
// ran and were swept the way 0.18 swept them (plain-id tombstone `<runId>:swept`), and the ways a store can lose or never
// have its meta: emptied, dropped, marker removed.
import { createRequire } from 'node:module';
import { copyFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpDir, removeNow } from './tmp.js';
import { stepCountIs } from 'ai';
import { toJournal, runDurable, withOrg, type Storage } from '../../src/index.js';
import { engineOf } from '../../src/store/port.js';
import type { SqlEngine } from '../../src/store/sql-dialect/dialect.js';
import { scopeOf } from '../../src/store-scope.js';
import { SqliteStorage } from '../../src/sqlite-storage.js';
import { PostgresStorage } from '../../src/postgres-storage.js';
import { legacy018 } from '../legacy-018.js';
import { createMockModel, countToolResults, toolCallResult, finalTextResult } from '../mock.js';

const here = __dirname;
const durableRequire = createRequire(join(here, '..', '..', 'package.json'));
export const PG_URL = process.env.GNL_PG_URL;

export type Kind = 'sqlite' | 'pg';
export interface Ledger { count(tag?: string): Promise<number>; close(): Promise<void>; tool(tag: () => string): Record<string, unknown> }
export interface DueStore {
  kind: Kind; url: string; ledger: Ledger;
  open(): Storage;
  release(): Promise<void>;
  drop(): Promise<void>;
  sql(text: string): Promise<void>;
  rows(text: string): Promise<Array<Record<string, unknown>>>;
}

let admin: any;
const pgAdmin = async () => { if (!admin) { admin = new (durableRequire('pg').Client)({ connectionString: PG_URL }); await admin.connect(); } return admin; };
export async function closeAdmin() { if (admin) { await admin.end().catch(() => undefined); admin = undefined; } }

export async function newDueStore(kind: Kind): Promise<DueStore> {
  const opened: Storage[] = [];
  const close = async () => { for (const s of opened.splice(0)) await (s as any).close?.().catch(() => undefined); };
  if (kind === 'sqlite') {
    const dir = tmpDir('due');
    const file = join(dir, 'store.db');
    const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite');
    const ledgerDb = new DatabaseSync(join(dir, 'ledger.db'));
    ledgerDb.exec('CREATE TABLE effects (id INTEGER PRIMARY KEY AUTOINCREMENT, tag TEXT NOT NULL)');
    const ledger: Ledger = {
      count: async (tag) => Number((tag ? ledgerDb.prepare('SELECT count(*) n FROM effects WHERE tag = ?').get(tag) : ledgerDb.prepare('SELECT count(*) n FROM effects').get()).n),
      close: async () => { try { ledgerDb.close(); } catch { /* closed */ } },
      tool: (tag) => ({ charge: { description: 'charge', sideEffect: true, recover: async () => ({ done: false as const }), execute: async () => { ledgerDb.prepare('INSERT INTO effects (tag) VALUES (?)').run(tag()); return { ok: 1 }; } } }),
    };
    return {
      kind, url: file, ledger,
      open: () => { const s = new SqliteStorage(file) as unknown as Storage; opened.push(s); return s; },
      release: close,
      drop: async () => { await close(); await ledger.close(); removeNow(dir); },
      sql: async (text) => { const db = new DatabaseSync(file); try { db.exec(text); } finally { db.close(); } },
      rows: async (text) => { const db = new DatabaseSync(file); try { return db.prepare(text).all(); } finally { db.close(); } },
    };
  }
  const a = await pgAdmin();
  const name = `k7a_due_${process.pid}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  await a.query(`CREATE DATABASE ${name}`);
  const u = new URL(PG_URL!); u.pathname = `/${name}`; const url = u.toString();
  const pool = new (durableRequire('pg').Pool)({ connectionString: url, max: 1 });
  pool.on('error', () => undefined);
  await pool.query('CREATE TABLE k7a_effects (id bigserial PRIMARY KEY, tag text NOT NULL)');
  const ledger: Ledger = {
    count: async (tag) => (tag ? (await pool.query('SELECT count(*)::int n FROM k7a_effects WHERE tag = $1', [tag])) : (await pool.query('SELECT count(*)::int n FROM k7a_effects'))).rows[0].n,
    close: async () => { await pool.end().catch(() => undefined); },
    tool: (tag) => ({ charge: { description: 'charge', sideEffect: true, recover: async () => ({ done: false as const }), execute: async () => { await pool.query('INSERT INTO k7a_effects (tag) VALUES ($1)', [tag()]); return { ok: 1 }; } } }),
  };
  const withClient = async <T>(fn: (c: any) => Promise<T>): Promise<T> => { const c = new (durableRequire('pg').Client)({ connectionString: url }); await c.connect(); try { return await fn(c); } finally { await c.end(); } };
  return {
    kind, url, ledger,
    open: () => { const s = new PostgresStorage({ connectionString: url }) as unknown as Storage; opened.push(s); return s; },
    release: close,
    drop: async () => { await close(); await ledger.close(); await a.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`).catch(() => undefined); },
    sql: async (text) => { await withClient((c) => c.query(text)); },
    rows: async (text) => withClient(async (c) => (await c.query(text)).rows),
  };
}

const model = () => createMockModel(async ({ prompt }: any) => countToolResults(prompt) === 0 ? toolCallResult('charge', 'c-0', {}) : finalTextResult('done'));
let currentTag = '';
/** One agent turn whose tool writes one ledger row tagged with the run id. */
export function birthOn(store: DueStore, storage: Storage, runId: string, extra: Record<string, unknown> = {}): Promise<unknown> {
  currentTag = runId;
  return runDurable({ journal: toJournal(storage.runs), runId, model: model(), tools: store.ledger.tool(() => currentTag), prompt: 'go', stopWhen: stepCountIs(4), ...extra } as never);
}

/**
 * The 0.18 world of `ids`, written by the real 0.18 package (`legacy-018.ts`) and then upgraded: every run runs to completion
 * (a ledger row each), the `swept` ones are then swept the way 0.18 swept (`sweepRuns` with tombstones: their records gone,
 * the plain-id tombstone `<runId>:swept` left), and `upgrade()` converts what 0.18 left into the store's rows. Pass
 * `upgrade: false` to leave the 0.18 database as 0.18 left it (opening it is refused until the upgrade).
 * (0.18's marker row `run_tombstones_current` is gone, CHANGELOG "A store of an earlier format is not served at all": no
 * helper here breaks it.)
 */
export async function seedRuns(store: DueStore, ids: { live: string[]; swept: string[] }, opts: { upgrade?: boolean } = {}): Promise<void> {
  const old = await legacy018();
  const storage018 = store.kind === 'sqlite'
    ? new old.SqliteStorage(store.url)
    : new ((await old.load('durable', 'postgres-storage.js')).PostgresStorage as new (o: object) => any)({ connectionString: store.url });
  try {
    const j = old.toJournal(storage018.runs);
    const born = async (id: string) => { currentTag = id; await old.durable.runDurable({ journal: j, runId: id, model: model(), tools: store.ledger.tool(() => currentTag), prompt: 'go', stopWhen: stepCountIs(4) }); };
    for (const id of ids.swept) await born(id);
    if (ids.swept.length) await old.durable.sweepRuns(j, { olderThanMs: 1, now: Date.now() + 3_600_000, tombstones: true });
    for (const id of ids.live) await born(id);
  } finally { await storage018.close(); }
  if (opts.upgrade === false) return;
  const s = store.open();
  try { await (s as any).upgrade(); } finally { await store.release(); }
}

/** A birth as a NEW process would try it (a new store object: nothing cached): how it ended, and how many ledger rows it added. */
export async function attempt(store: DueStore, runId: string): Promise<{ outcome: string; message: string; added: number }> {
  const before = await store.ledger.count(runId);
  const s = store.open();
  let outcome = 'ran'; let message = '';
  try { await birthOn(store, s, runId); } catch (e: any) { outcome = e?.name ?? 'error'; message = String(e?.message ?? e); }
  await store.release();
  return { outcome, message, added: (await store.ledger.count(runId)) - before };
}

export const kindsAvailable = (): Kind[] => (PG_URL ? ['sqlite', 'pg'] : ['sqlite']);
export { copyFileSync };

/** The store's `run_tombstones` rows of one organization partition (`''` is the root), counted on a storage opened and released here. */
export async function tombstoneRows(store: DueStore, orgId = ''): Promise<number> {
  const s = store.open();
  try { const sc = await scopeOf(toJournal(s.runs), 'tombstoneRows'); const e = engineOf(sc.store) as SqlEngine; const r = await e.query(`SELECT COUNT(*) AS n FROM ${e.dialect.table('run_tombstones')} WHERE org_id = $1`, [orgId]); return e.dialect.readInt(r.rows[0]!.n)!; } finally { await store.release(); }
}
/** The store's swept tombstone of `runId` in the root (or `orgId`'s) partition, or undefined. */
export async function tombstoneOf(store: DueStore, runId: string, orgId?: string): Promise<{ at: number } | undefined> {
  const s = store.open();
  try { const j: any = toJournal(s.runs); const { readRunTombstone } = await import('../../src/run-tombstone.js'); return await readRunTombstone(orgId ? withOrg(j, orgId) : j, runId); } finally { await store.release(); }
}
