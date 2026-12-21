// The upgrade's 0.18 fixtures: a real old-layout store written through TODAY'S OWN STORE CODE (the 0.18 storage
// classes of this workspace and their journal), on a SQLite file in a temporary directory, then handed to the new
// module; and a copy of a committed `upgrade-tests` fixture. Removed at the end of the file.
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll } from 'vitest';
import { SqliteStorage } from '../../../src/sqlite-storage.js';
import { toJournal } from '../../../src/storage.js';
import { isVersionedRecord, type Journal } from '../../../src/journal.js';
import { recordOwner } from '../../../src/run-identity.js';
import { STAFF } from '../../../src/contract/identity.js';
import type { Caller } from '../../../src/identity-types.js';
import { isBookkeepingRest } from '../../../src/run-id-grammar.js';
import { openStore, type OpenStoreOptions } from '../../../src/store/open.js';
import { upgradeFrom018 } from '../../../src/store/upgrade/upgrade.js';
import type { Store } from '../../../src/store/port.js';
import { TEST_KEY } from '../harness.js';
import { legacy018 } from '../../legacy-018.js';

// Through require: vite resolves a static `node:sqlite` import as a file called `sqlite`.
export const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');

const dirs: string[] = [];
const stores: Store[] = [];
afterAll(async () => {
  for (const s of stores.splice(0)) await s.close().catch(() => undefined);
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

export function tempPath(name = 'store.db'): string {
  const dir = mkdtempSync(join(tmpdir(), 'gnl-upgrade018-'));
  dirs.push(dir);
  return join(dir, name);
}

/** The new store's options on a SQLite file. */
export const sqliteOptions = (path: string, extra: Partial<OpenStoreOptions> = {}): OpenStoreOptions =>
  ({ kind: 'sqlite', path, hmacKey: TEST_KEY, warn: () => undefined, ...extra }) as OpenStoreOptions;

/** The new store opened on the file after the upgrade (closed at the end of the file). */
export async function openNew(path: string, extra: Partial<OpenStoreOptions> = {}): Promise<Store> {
  const s = await openStore(sqliteOptions(path, extra));
  stores.push(s);
  return s;
}

/**
 * A 0.18 store on a fresh file, written by `write` through the PUBLISHED 0.18.0's SqliteStorage and its root journal
 * (`legacy-018.ts`: today's SqliteStorage makes only the new store, and has no key-value journal to write a 0.18 world with).
 */
export async function write018(write: (j: Journal & Record<string, any>, storage: SqliteStorage) => Promise<void>): Promise<string> {
  const path = tempPath();
  const old = await legacy018();
  const storage = new old.SqliteStorage(path);
  try {
    await write(old.toJournal(storage.runs) as never, storage as never);
  } finally {
    await storage.close();
  }
  return path;
}

/**
 * A 0.18 database made by the real 0.18 package (`write018`), then opened by today's SqliteStorage: its first read is REFUSED
 * (`refusal` holds the error: StoreUpgradeRequiredError, "until `gnl upgrade`"), then `storage.upgrade()` runs and the storage
 * serves the upgraded rows in that same file. Returns the storage (for `createGnl`), its root journal (the engine runs on it),
 * the refusal and its `close`, which the caller awaits.
 */
export async function served018(write: (j: Journal & Record<string, any>, storage: SqliteStorage) => Promise<void>): Promise<{ storage: SqliteStorage; journal: Journal & Record<string, any>; refusal: unknown; close(): Promise<void> }> {
  const path = await write018(write);
  const was = process.env.GNL_HMAC_KEY;
  process.env.GNL_HMAC_KEY = TEST_KEY;
  const storage = new SqliteStorage(path);
  let refusal: unknown;
  try { await storage.memory.getThread('refused-before-the-upgrade'); } catch (e) { refusal = e; }
  await storage.upgrade();
  return {
    storage,
    journal: toJournal(storage.runs as never) as never,
    refusal,
    close: async () => { await storage.close(); if (was === undefined) delete process.env.GNL_HMAC_KEY; else process.env.GNL_HMAC_KEY = was; },
  };
}

export const FIXTURES = fileURLToPath(new URL('../../../../upgrade-tests/fixtures/', import.meta.url));

/** A copy of a committed fixture (`0.18.0/r3-world.db`), never the fixture itself. */
export function copyFixture(rel: string): string {
  const path = tempPath(rel.replace(/\//g, '-'));
  copyFileSync(join(FIXTURES, rel), path);
  return path;
}

/** A copy of a store file written in this test (the same 0.18 world, its times included, for each run). */
export function cloneFile(path: string): string {
  const out = tempPath();
  copyFileSync(path, out);
  return out;
}

/** The file's schema objects (`type name tbl_name`), for the rename's checks. */
export function objectsOf(path: string): Array<{ type: string; name: string; tbl_name: string }> {
  const db = new DatabaseSync(path);
  try {
    return db.prepare(`SELECT type, name, tbl_name FROM sqlite_master WHERE type IN ('table', 'index') ORDER BY name`).all() as never;
  } finally { db.close(); }
}

/**
 * 0.18's `runOwnerOf` on a 0.18 journal, kept here as the ORACLE the upgrade is compared with (B3 moved the engine's
 * reading to the store's rows, which an un-upgraded 0.18 file has none of): the `:input` record names the owner
 * (`recordOwner`), rows with no record are a record-less run staff's and `other`, no rows at all is `missing`.
 */
export async function legacyRunOwnerOf(j: Journal & Record<string, any>, runId: string): Promise<
  { state: 'missing' } | { state: 'owned'; owner: Caller; kind: string; recorded: boolean; record?: Record<string, unknown> }> {
  const kindOf = (rec: Record<string, unknown>) => (typeof rec.workflow === 'string' ? 'workflow' : typeof rec.network === 'string' ? 'network'
    : typeof rec.batch === 'string' ? 'batch' : rec.prompt !== undefined || rec.messages !== undefined ? 'agent' : 'other');
  const rec = await j.get(`${runId}:input`) as Record<string, unknown> | undefined;
  const owner = recordOwner(rec);
  if (owner) return { state: 'owned', owner, kind: kindOf(rec!), recorded: isVersionedRecord(rec), record: rec! };
  const prefix = `${runId}:`;
  if ((await j.get(`wfrun:${runId}`)) !== undefined || (await j.listKeys(prefix, { limit: 16 })).some((k: string) => !isBookkeepingRest(k.slice(prefix.length)))) {
    return { state: 'owned', owner: STAFF, kind: 'other', recorded: false };
  }
  return { state: 'missing' };
}

/** Every row of every new-schema table, as JSON text per table, for the resume checksums. */
export function checksumOf(path: string, tables: readonly string[]): Record<string, string> {
  const db = new DatabaseSync(path);
  try {
    const out: Record<string, string> = {};
    for (const t of tables) {
      // Read as BigInt (a 62-bit `rev` is past a double's exact range); written back as a number where it is exact.
      const st = db.prepare(`SELECT * FROM "gnl_${t}"`);
      st.setReadBigInts(true);
      const rows = st.all() as Array<Record<string, unknown>>;
      const plain = (v: unknown) => (typeof v === 'bigint' ? (v >= BigInt(Number.MIN_SAFE_INTEGER) && v <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(v) : String(v)) : v instanceof Uint8Array ? Buffer.from(v).toString('hex') : v);
      out[t] = JSON.stringify(rows.map((r) => JSON.stringify(r, (_k, v) => plain(v))).sort());
    }
    return out;
  } finally { db.close(); }
}
