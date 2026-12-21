// The dist-copy variant of store-seed.ts's `seedRun` and `upgraded018`: for tests that also load @gnldev/memory, whose
// own `@gnldev/durable` is the package's dist, so the store and the storages must come from that one copy (a second copy
// would refuse the port). Everything comes from `../dist`; the aging helpers of the src variant are not needed here.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll } from 'vitest';
import { admitIn, STAFF } from '../dist/run-identity.js';
import { scopeOf } from '../dist/store-scope.js';
import { SqliteStorage } from '../dist/sqlite-storage.js';
import { toJournal } from '../dist/storage.js';
import { legacy018 } from './legacy-018.js';
import { upgradeFrom018 } from '../dist/store/upgrade/upgrade.js';
import type { OpenStoreOptions } from '../dist/store/open.js';

const TEST_KEY = 'test-key-0123456789abcdef-0123456789';
const dirs: string[] = [];
afterAll(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const tempPath = (): string => { const dir = mkdtempSync(join(tmpdir(), 'gnl-upgrade018-')); dirs.push(dir); return join(dir, 'store.db'); };
const sqliteOptions = (path: string): OpenStoreOptions => ({ kind: 'sqlite', path, hmacKey: TEST_KEY, warn: () => undefined }) as OpenStoreOptions;

const epochs = new WeakMap<object, Map<string, number>>();

/** A model step's record with the usage a provider reports (the shape `usageAndCostFromModelValue` reads). */
export const modelRecord = (tokens: number | { input: number; output: number }, extra: Record<string, unknown> = {}) => {
  const input = typeof tokens === 'number' ? tokens / 2 : tokens.input;
  const output = typeof tokens === 'number' ? tokens / 2 : tokens.output;
  return { content: [{ type: 'text', text: 'x' }], finishReason: 'stop', usage: { inputTokens: input, outputTokens: output, totalTokens: input + output }, ...extra };
};

/** Admits `runId` (once per scope: a later call answers the same attempt epoch) and returns the run's attempt epoch. */
export async function seedRun(journal: object, runId: string, who: { caller?: Parameters<typeof admitIn>[1]['caller']; threadId?: string; mint?: boolean; entityName?: string; parentRunId?: string; details?: Parameters<typeof admitIn>[1]['details'] } = {}): Promise<number> {
  const s = await scopeOf(journal, 'seedRun');
  const known = epochs.get(s) ?? new Map<string, number>();
  epochs.set(s, known);
  let epoch = known.get(runId);
  if (epoch === undefined) {
    epoch = (await admitIn(journal, { runId, caller: who.caller ?? STAFF, kind: 'agent', newRun: true, ...(who.mint ? { mint: runId } : {}), ...(who.threadId !== undefined ? { threadId: who.threadId } : {}), ...(who.entityName !== undefined ? { entityName: who.entityName } : {}), ...(who.parentRunId !== undefined ? { parentRunId: who.parentRunId } : {}), ...(who.details ? { details: who.details } : {}) })).attemptEpoch;
    known.set(runId, epoch);
  }
  return epoch;
}

/**
 * A 0.18 store written by `write` (today's own journal, as test/store/upgrade does), UPGRADED once, and then a storage class
 * of today over that file (the engine reads only the store, so a test of what 0.18 data means to it runs over this):
 * `journal` is its root journal (`withOrg(journal, '<org>')` for an organization). The storage closes after the file's tests.
 * The 0.18 world is written by the published 0.18.0 (`legacy-018.ts`) into the file and upgraded in that same file.
 */
export async function upgraded018(write: (j: any, storage: SqliteStorage) => Promise<void>): Promise<{ storage: SqliteStorage; journal: any }> {
  const path = tempPath();
  const legacy = await legacy018();
  const old = new legacy.SqliteStorage(path);
  try {
    await write(legacy.toJournal(old.runs) as never, old as never);
  } finally {
    await old.close();
  }
  await upgradeFrom018({ store: sqliteOptions(path) });
  // The upgrade's key is the store's claim key: the storage class's process must hold it.
  const had = process.env.GNL_HMAC_KEY;
  process.env.GNL_HMAC_KEY = TEST_KEY;
  afterAll(async () => { if (had === undefined) delete process.env.GNL_HMAC_KEY; else process.env.GNL_HMAC_KEY = had; });
  const storage = new SqliteStorage(path);
  storages.push(storage);
  return { storage, journal: toJournal(storage) };
}
const storages: SqliteStorage[] = [];
afterAll(async () => { for (const s of storages.splice(0)) await s.close().catch(() => undefined); });

