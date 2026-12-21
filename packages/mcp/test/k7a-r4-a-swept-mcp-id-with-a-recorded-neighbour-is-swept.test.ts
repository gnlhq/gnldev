// K-7a round R4, R-D3 (k7a-kararlar.md "Round R4"; finding 4 of k7a-dogrulama-4.md, mutation M7), the MCP door: with `identify` the
// door enters through `admitRun` on the id the engine derived from the tool and the idempotency key. When that id is swept and a
// neighbour `X:m1` of it is recorded, the answer is `RunSweptError` (the tombstone is asked FIRST), never `RunOwnerMismatchError`,
// and the tool does not run again. Real SQLite always, real Postgres when GNL_PG_URL is set.
// Same file-name stem as packages/durable/test/k7a-r4-a-swept-workflow-id-with-a-recorded-neighbour-is-swept.test.ts.
import { describe, it, expect, afterEach, vi } from 'vitest';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { InMemoryStorage, sweepRuns, readRunTombstone, toJournal, type Storage } from '@gnldev/durable';
import { SqliteStorage } from '@gnldev/durable/sqlite';
import { PostgresStorage } from '@gnldev/durable/postgres';
import { createMcpServer } from '../src/server.js';
import { legacy018 } from '../../durable/test/legacy-018.js';
import { write018 } from '../../durable/test/store/upgrade/fixture.js';
import { TEST_KEY } from '../../durable/test/store/harness.js';
import { byToken, subject } from './principals.js';

const here = dirname(fileURLToPath(import.meta.url));
const fromDurable = createRequire(join(here, '..', '..', 'durable', 'package.json'));
const PG_URL = process.env.GNL_PG_URL;
const ends: Array<() => unknown> = [];
afterEach(async () => { vi.restoreAllMocks(); for (const end of ends.splice(0).reverse()) await end(); });

const STORES: Array<[string, () => Promise<Storage>]> = [
  ['in-memory', async () => new InMemoryStorage()],
  ['Sqlite', async () => new SqliteStorage(':memory:') as unknown as Storage],
];
if (PG_URL) STORES.push(['Postgres (real)', async () => {
  const pg = fromDurable('pg');
  const admin = new pg.Client({ connectionString: PG_URL });
  await admin.connect();
  const name = `k7a_r4m_${process.pid}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  await admin.query(`CREATE DATABASE ${name}`);
  const u = new URL(PG_URL); u.pathname = `/${name}`;
  const storage = new PostgresStorage({ connectionString: u.toString() }) as unknown as Storage;
  ends.push(async () => { await (storage as any).close?.().catch(() => {}); await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`); await admin.end(); });
  return storage;
}]);

const HOUR = 3_600_000;
const who = byToken({ 'mehmet-token': subject('mehmet') });
const outcomeOf = (p: Promise<unknown>): Promise<string> => p.then(() => 'ran', (e: { name?: string }) => e?.name ?? 'error');

describe.each(STORES)('R-D3: a swept MCP work id is refused as swept — %s', (_name, make) => {
  it('X swept: the same idempotency key answers RunSweptError (not RunOwnerMismatchError); the tool does not run', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const s = await make(); const journal = toJournal(s.runs);
    let runs = 0;
    const srv = createMcpServer({ journal, protectionsBanner: false, identify: who, tools: { charge: { description: 'c', execute: async () => { runs++; return { ok: runs }; } } } } as never);
    const callTool = () => srv.callTool({ name: 'charge', arguments: { a: 1 }, idempotencyKey: 'inv-r4', caller: { authInfo: { token: 'mehmet-token' } } } as never);
    await callTool();
    expect(runs).toBe(1);
    const swept = await sweepRuns(journal as never, { olderThanMs: HOUR, now: Date.now() + 24 * HOUR } as never);
    expect(swept.purged.length, "the call's run was swept").toBe(1);
    const id = swept.purged[0]!;
    // The neighbour `X:m1` of the 0.18 case is not a state of today's store: a derived id's neighbour is refused by the id grammar
    // and a 0.18 journal key cannot be written. What is left of the promise: a swept id answers as swept and writes nothing.
    const everything = async () => JSON.stringify({ entries: await (journal as any).readRun(id), runs: await (journal as any).listRuns() });
    const before = await everything();
    const outcome = await outcomeOf(callTool());
    expect(outcome, 'a swept id with a recorded neighbour must be refused as swept').toBe('RunSweptError');
    expect(runs, 'the tool ran again').toBe(1);
    expect(await everything(), 'the refused call wrote nothing').toBe(before);
  });
});

// The neighbour `X:m1` of the 0.18 case: a chat turn of a derived id that today's store cannot write (the id grammar refuses it), so the
// world is written by the real 0.18 package: X is run and swept by 0.18 (its tombstone), `X:m1` is recorded after it as a 0.18 process that
// kept running did; today's store then upgrades the file and the same idempotency key is called again.
describe('R-D3: a swept MCP work id whose 0.18 neighbour `X:m1` is recorded is refused as swept — Sqlite (a real 0.18 file, upgraded)', () => {
  it('X swept, `X:m1` recorded by 0.18: the same idempotency key answers RunSweptError (not RunOwnerMismatchError); the tool does not run', { timeout: 120_000 }, async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const was = process.env.GNL_HMAC_KEY;
    process.env.GNL_HMAC_KEY = TEST_KEY;
    ends.push(() => { if (was === undefined) delete process.env.GNL_HMAC_KEY; else process.env.GNL_HMAC_KEY = was; });
    let runs = 0;
    const tools = { charge: { description: 'c', execute: async () => { runs++; return { ok: runs }; } } };
    const callOn = (journal: any) => createMcpServer({ journal, protectionsBanner: false, identify: who, tools } as never)
      .callTool({ name: 'charge', arguments: { a: 1 }, idempotencyKey: 'inv-r4', caller: { authInfo: { token: 'mehmet-token' } } } as never);

    // Which id the door derives for this caller and key: learned on a scratch store (same key, same owner), swept there to read it.
    const scratch = new SqliteStorage(':memory:') as unknown as Storage; ends.push(() => (scratch as any).close?.());
    await callOn(toJournal(scratch.runs));
    const id = (await sweepRuns(toJournal(scratch.runs) as never, { olderThanMs: HOUR, now: Date.now() + 24 * HOUR } as never)).purged[0]!;
    expect(id, 'the derived id is a run id of the door').toBeTruthy();
    runs = 0;

    // 0.18's own world: the id's run (a mehmet's call, by 0.18's runDurable) and its neighbour `X:m1` (a turn of another caller, by 0.18's journal).
    const old = await legacy018();
    const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
    const model: any = { specificationVersion: 'v2', provider: 'p', modelId: 'm', supportedUrls: {}, doStream: async () => { throw new Error('no stream'); },
      doGenerate: async () => ({ content: [{ type: 'text', text: 'done' }], finishReason: 'stop', usage, warnings: [] }) };
    const path = await write018(async (j) => {
      await old.durable.runDurable({ journal: j, runId: id, model, prompt: 'x', caller: old.durable.user('mehmet') });
      // 0.18 sweeps X (its own sweep leaves its tombstone), then records the neighbour after it, as a 0.18 process that kept running did:
      // 0.18's package refuses to BIRTH `run1_…:m1` now (id grammar), its journal still records one.
      const swept = await old.durable.sweepRuns(j, { olderThanMs: HOUR, now: Date.now() + 24 * HOUR, tombstones: true });
      expect(swept.purged, 'setup: 0.18 swept X').toEqual([id]);
      await j.put(`${id}:m1:input`, { _v: 1, at: Date.now(), prompt: 'x', owner: { kind: 'user', id: 'ayse' } });
      await j.put(`${id}:m1:model:0`, { _v: 1, text: 'x' });
    });
    const storage = new SqliteStorage(path); ends.push(() => (storage as any).close());
    await expect(storage.memory.getThread('refused-before-the-upgrade')).rejects.toThrow(/upgrade/i);
    await storage.upgrade();
    const journal = toJournal(storage.runs as never) as any;

    expect((await journal.listRuns()).map((r: any) => r.runId ?? r.id ?? r), 'setup: the neighbour is recorded and X is gone').toEqual([`${id}:m1`]);
    expect(await readRunTombstone(journal as never, id), 'setup: 0.18\'s tombstone of X was carried').toBeDefined();
    const outcome0 = await callOn(journal).then(() => 'ran', (e: { name?: string }) => e?.name ?? 'error');
    expect(outcome0, 'a swept id with a recorded 0.18 neighbour must be refused as swept').toBe('RunSweptError');
    expect(runs, 'the tool ran').toBe(0);
  });
});
