// K-7b ruling B12 at the MCP door: `callTool` with the same idempotency key and DIFFERENT arguments returns the
// first call's answer (unchanged) and gives the K-7b warning (what / why / how to fix / example, no argument
// content) IN PLACE OF today's general line — exactly one warning, once per key per process (B2).
//
// Measured on the base (2cf7b992, `.impl/t-k7b2-probe-today.log`): the tool runs once, the first answer comes
// back, and each repeat prints
//   @gnldev/durable: divergence — 'charge' (inv-7:tool:mcp) produced different args on replay
// (with `identify`: `(run1_e92e…:tool:mcp)` — the derived id, not the caller's key). Two repeats, two lines.
//
// B14: the warning shows the key the caller sent (what the developer can change), not the derived run id — with
// and without `identify`. B18: only this door's line changes; a durable tool's replay divergence line inside an
// agent run stays (k7b2-agent-tool-divergence-line-stays). B19: no MySQL/Mongo rows.
// Postgres runs when GNL_PG_URL is set (a database of its own per test).
import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { InMemoryStorage, toJournal, type Storage } from '@gnldev/durable';
import { SqliteStorage } from '@gnldev/durable/sqlite';
import { PostgresStorage } from '@gnldev/durable/postgres';
import { createMcpServer } from '../src/server.js';
import { byToken, subject } from './principals.js';
import { captureWarnings, expectWarningFor, PLACES, type Captured } from '../../durable/test/k7b2/warnings.js';

const here = dirname(fileURLToPath(import.meta.url));
const fromDurable = createRequire(join(here, '..', '..', 'durable', 'package.json'));
const PG_URL = process.env.GNL_PG_URL;
const ends: Array<() => unknown> = [];
let w: Captured;
beforeEach(() => { w = captureWarnings(); });
afterEach(async () => { w.restore(); for (const end of ends.splice(0).reverse()) await end(); });

const STORES: Array<[string, () => Promise<Storage>]> = [
  ['in-memory', async () => new InMemoryStorage()],
  ['Sqlite', async () => new SqliteStorage(':memory:') as unknown as Storage],
];
if (PG_URL) STORES.push(['Postgres (real)', async () => {
  const pg = fromDurable('pg');
  const admin = new pg.Client({ connectionString: PG_URL });
  await admin.connect();
  const name = `k7b_m_${process.pid}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  await admin.query(`CREATE DATABASE ${name}`);
  const u = new URL(PG_URL); u.pathname = `/${name}`;
  const storage = new PostgresStorage({ connectionString: u.toString() }) as unknown as Storage;
  ends.push(async () => { await (storage as any).close?.().catch(() => {}); await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`); await admin.end(); });
  return storage;
}]);

const SECRET_1 = 'K7B-MCP-ARG-1-6620'; const SECRET_2 = 'K7B-MCP-ARG-2-6620'; const SECRET_3 = 'K7B-MCP-ARG-3-6620';
const unique = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const DIVERGENCE = /divergence — .* produced different args on replay/;

function server(s: Storage, identified: boolean) {
  const state = { runs: 0 };
  const srv = createMcpServer({
    journal: toJournal(s.runs), protectionsBanner: false,
    ...(identified ? { identify: byToken({ 'mehmet-token': subject('mehmet', 'acme') }) } : {}),
    tools: { charge: { description: 'c', execute: async (a: { note: string }) => { state.runs++; return { charged: a.note.slice(0, 13), n: state.runs }; } } },
  } as never);
  const call = (key: string, note: string) => srv.callTool({ name: 'charge', arguments: { note }, idempotencyKey: key, caller: identified ? { authInfo: { token: 'mehmet-token' } } : {} } as never);
  return { state, call };
}

describe.each(STORES)('K-7b B12: MCP, same idempotency key, different arguments — %s', (_name, make) => {
  for (const identified of [false, true]) {
    const label = identified ? 'with identify' : 'without identify';
    it(`${label}: the first call's answer, the tool runs once, ONE K-7b warning naming the key, and no divergence line beside it`, async () => {
      const s = await make(); const { state, call } = server(s, identified); const key = `inv-${unique()}`;
      const first = await call(key, SECRET_1);
      w.clear();
      const again = await call(key, SECRET_2);
      expect(again, 'UNCHANGED: the first call answers').toEqual(first);
      expect(state.runs, 'UNCHANGED: the tool does not run for the new arguments').toBe(1);
      const said = w.about(key);
      expect(said.length, `the different arguments were not given the K-7b warning (seen: ${JSON.stringify(w.all).slice(0, 400)})`).toBe(1);
      expectWarningFor(PLACES.mcp, said[0]!, key, [SECRET_1, SECRET_2], w.warned);
      expect(w.all.filter((m) => DIVERGENCE.test(m)), "B12: the K-7b warning REPLACES today's divergence line").toEqual([]);
      expect(said[0], 'B14: the caller\'s key, not the derived run id').not.toMatch(/run1_[0-9a-f]{16,}/);
    });

    it(`${label} ONCE PER KEY PER PROCESS: two more different calls add no warning`, async () => {
      const s = await make(); const { state, call } = server(s, identified); const key = `inv-once-${unique()}`;
      await call(key, SECRET_1);
      w.clear();
      await call(key, SECRET_2); await call(key, SECRET_3); await call(key, SECRET_2);
      expect(state.runs).toBe(1);
      expect(w.about(key).length, `one warning per key, not per call (seen: ${JSON.stringify(w.all).slice(0, 400)})`).toBe(1);
      expect(w.all.filter((m) => DIVERGENCE.test(m))).toEqual([]);
    });

    it(`${label} SIBLING: the same arguments again — the first answer, no warning of either kind`, async () => {
      const s = await make(); const { state, call } = server(s, identified); const key = `inv-same-${unique()}`;
      const first = await call(key, SECRET_1);
      w.clear();
      expect(await call(key, SECRET_1)).toEqual(first);
      expect(state.runs).toBe(1);
      expect(w.k7b()).toEqual([]);
      expect(w.all.filter((m) => DIVERGENCE.test(m))).toEqual([]);
    });
  }
});
