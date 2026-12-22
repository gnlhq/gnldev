// `gnl upgrade` — lists before it runs, runs only what it is told, and writes nothing on a list.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
// The store, the 0.18 world and the command all run on ONE copy of the package (the source): two copies do not share a store's port.
import * as durable from '../../durable/src/index.js';
import { SqliteStorage } from '../../durable/src/sqlite-storage.js';
import { write018 } from '../../durable/test/store/upgrade/fixture.js';
import { legacy018 } from '../../durable/test/legacy-018.js';
import { mkModel, finalText } from './helpers.js';
import { TEST_KEY } from '../../durable/test/store/harness.js';

const loadConfig = vi.fn();
vi.mock('../src/config.js', () => ({ loadConfig: (...a: unknown[]) => loadConfig(...a) }));
vi.mock('../src/runtime.js', async (orig) => ({ ...(await orig<object>()), loadDurable: async () => durable }));

const { upgradeCommand } = await import('../src/commands/upgrade.js');

/**
 * A store as 0.18 left it: a database written by the published 0.18.0's own classes, with a thread and a finished run on it
 * (0.18's own `runDurable` wrote it), opened by today's SqliteStorage. Its first read is refused until the upgrade has run.
 */
async function oldStore() {
  const old = await legacy018();
  const path = await write018(async (j) => {
    await old.durable.runDurable({ runId: 'r1', journal: j, prompt: 'p', threadId: 't1', resourceId: 'ayse', model: mkModel(async () => finalText('ok')) });
  });
  const had = process.env.GNL_HMAC_KEY;
  process.env.GNL_HMAC_KEY = TEST_KEY;
  const storage = new SqliteStorage(path);
  closers.push(async () => { await storage.close().catch(() => undefined); if (had === undefined) delete process.env.GNL_HMAC_KEY; else process.env.GNL_HMAC_KEY = had; });
  /** The file read again by a new storage (the command closes the one it is given). */
  const reopen = () => { const s = new SqliteStorage(path); closers.push(async () => { await s.close().catch(() => undefined); }); return s; };
  /** Whether the store still refuses its first read: it holds 0.18's tables and has not been upgraded. */
  const refused = async () => reopen().memory.getThread('probe').then(() => false, () => true);
  return { storage, refused, reopen };
}

const closers: Array<() => Promise<void>> = [];
let logged: string[] = [];
beforeEach(() => {
  logged = [];
  vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => { logged.push(a.join(' ')); });
});
afterEach(async () => { vi.restoreAllMocks(); loadConfig.mockReset(); for (const c of closers.splice(0)) await c(); });

const run = async (argv: string[], storage: unknown) => {
  loadConfig.mockResolvedValue({ storage });
  await upgradeCommand.run({ argv });
};

describe('gnl upgrade', () => {
  it('--list shows the pending step and what it does, and writes nothing', async () => {
    const { storage, refused } = await oldStore();
    expect(await refused(), 'precondition: the 0.18 store is refused until it is upgraded').toBe(true);
    await run(['--list'], storage);
    const out = logged.join('\n');
    expect(out).toMatch(/pending/);
    expect(out).toMatch(/legacy-threads/);
    expect(out).toMatch(/Nothing was written/);
    expect(await refused(), 'a list upgraded nothing: the store is still refused').toBe(true);
  });

  it('with no flag runs every pending step; run again, there is nothing left', async () => {
    const { storage, refused, reopen } = await oldStore();
    await run([], storage);
    expect(logged.join('\n')).toMatch(/ran[\s\S]*legacy-threads/);
    expect(await refused(), 'the upgrade ran: the store is served').toBe(false);
    expect((await reopen().runs.listRuns()).items.map((r: any) => [r.runId, r.threadId, r.resourceId])).toEqual([['r1', 't1', 'ayse']]);
    logged = [];
    await run(['--list'], reopen());
    expect(logged.join('\n')).toMatch(/done[\s\S]*legacy-threads/);
  });

  it('--only names a step this store does not have: refused, naming the ones it has', async () => {
    const { storage } = await oldStore();
    await expect(run(['--only', 'schema'], storage)).rejects.toThrow(/not a step of this store\. Its steps: legacy-rename/);
  });

  it('a store with no upgrade steps says so', async () => {
    await run([], { name: 'custom' });
    expect(logged.join('\n')).toMatch(/custom: this store has no upgrade steps/);
  });
});
