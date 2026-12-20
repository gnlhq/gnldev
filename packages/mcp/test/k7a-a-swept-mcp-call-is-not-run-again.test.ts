// K-7a, ruling T2 at the MCP door: `createMcpServer` `callTool` with an idempotency key names a unit of work
// (the engine derives the run id from the tool and the key). When retention swept that run, the same call again
// must be refused with `RunSweptError` — not run the tool a second time — with and without `identify`.
//
// The door does not call `runDurable`; it gives birth to its run through `durableTool`, so a rule that lives at
// the agent door alone misses it. (Measured on the 0.18 line plus K-7a round 1: effects 1 -> 2 on every store.)
//
// PROPOSED SURFACE: none new. `RunSweptError` (name; code `run_swept`), `sweepRuns({ olderThanMs, now })`.
// Postgres runs when GNL_PG_URL is set (a database of its own per test).
import { describe, it, expect, afterEach, vi } from 'vitest';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { InMemoryStorage, sweepRuns, toJournal, type Storage } from '@gnldev/durable';
import { SqliteStorage } from '@gnldev/durable/sqlite';
import { PostgresStorage } from '@gnldev/durable/postgres';
import { createMcpServer, type McpServerOptions } from '../src/server.js';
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
  const name = `k7a_m_${process.pid}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  await admin.query(`CREATE DATABASE ${name}`);
  const u = new URL(PG_URL); u.pathname = `/${name}`;
  const storage = new PostgresStorage({ connectionString: u.toString() }) as unknown as Storage;
  ends.push(async () => { await (storage as any).close?.().catch(() => {}); await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`); await admin.end(); });
  return storage;
}]);

const HOUR = 3_600_000;
const who: McpServerOptions['identify'] = byToken({ 'mehmet-token': subject('mehmet', 'acme') });
const outcomeOf = (p: Promise<unknown>): Promise<string> => p.then(() => 'ran', (e: { name?: string }) => e?.name ?? 'error');

describe.each(STORES)('an MCP call with a swept work key is refused — %s', (_name, make) => {
  for (const identified of [false, true]) {
    it(`${identified ? 'with' : 'without'} identify: the same idempotency key after the sweep is refused with RunSweptError and the tool does not run again`, async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const s = await make(); const journal = toJournal(s.runs);
      let runs = 0;
      const srv = createMcpServer({
        journal, protectionsBanner: false, ...(identified ? { identify: who } : {}),
        tools: { charge: { description: 'c', execute: async () => { runs++; return { ok: runs }; } } },
      } as never);
      const callTool = () => srv.callTool({ name: 'charge', arguments: { a: 1 }, idempotencyKey: 'inv-7', caller: identified ? { authInfo: { token: 'mehmet-token' } } : {} } as never);
      await callTool();
      await callTool(); // within retention: the recorded answer, no second run
      expect(runs).toBe(1);
      const swept = await sweepRuns(journal as never, { olderThanMs: HOUR, now: Date.now() + 24 * HOUR } as never);
      expect(swept.purged.length, 'the call\'s run was swept').toBeGreaterThan(0);
      const outcome = await outcomeOf(callTool());
      expect(runs, 'the swept work ran again: tool executions after the repeat').toBe(1);
      expect(outcome, 'the repeat of a swept work key').toBe('RunSweptError');
    });
  }

  it('SIBLING: a different idempotency key after the sweep is new work and runs', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const s = await make(); const journal = toJournal(s.runs);
    let runs = 0;
    const srv = createMcpServer({ journal, protectionsBanner: false, tools: { charge: { description: 'c', execute: async () => { runs++; return { ok: runs }; } } } } as never);
    await srv.callTool({ name: 'charge', arguments: {}, idempotencyKey: 'inv-1', caller: {} } as never);
    await sweepRuns(journal as never, { olderThanMs: HOUR, now: Date.now() + 24 * HOUR } as never);
    await srv.callTool({ name: 'charge', arguments: {}, idempotencyKey: 'inv-2', caller: {} } as never);
    expect(runs).toBe(2);
  });
});
