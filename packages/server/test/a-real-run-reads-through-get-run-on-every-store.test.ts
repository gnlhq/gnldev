// S6.4 — `GET /runs/:id` reads a REAL run: one the engine wrote through a store behind the REST door (`POST
// /agents/a/run`, then `POST /agents/a/resume` answering one question NO), not hand-seeded journal keys. On every store
// the repo reaches: in-memory, SQLite, and Postgres / MySQL / MariaDB / MongoDB when GNL_PG_URL / GNL_MYSQL_URL /
// GNL_MARIADB_URL / GNL_MONGO_URL are set.
//
// The run: one model step that asks three calls — `lookup` (runs, succeeded), `refund` (asked, still suspended) and
// `wire` (asked, answered NO: denied). The route shows the step and the three calls in their states to the
// organization that owns the run, and answers the same 404 to another organization (it names nothing of the run).
import { describe, it, expect, afterAll } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { InMemoryStorage } from '@gnldev/durable';
import { SqliteStorage } from '@gnldev/durable/sqlite';
import { PostgresStorage } from '@gnldev/durable/postgres';
import { MysqlStorage } from '@gnldev/durable/mysql';
import { MongoStorage } from '@gnldev/durable/mongo';
import { type AuthProvider, type Principal } from '@gnldev/auth';
import { createRestApi } from '../src/index.js';
import { call } from './call.js';
import { realRunAgent } from '../../durable/test/a-real-run.js';
import { MYSQL_SERVERS, MONGO_URL, freshDatabase, freshMongoDatabase, freshPostgresDatabase } from '../../durable/test/real-backends-dist.js';

const PG_URL = process.env.GNL_PG_URL;
const cleanups: Array<() => void> = [];
afterAll(() => { for (const c of cleanups.splice(0)) { try { c(); } catch { /* best effort */ } } });

const PRINCIPALS: Record<string, Principal> = {
  'a-adm': { kind: 'operator', id: 'a-adm', roles: ['admin'], orgId: 'acme' },
  'b-adm': { kind: 'operator', id: 'b-adm', roles: ['admin'], orgId: 'beta' },
};
const licensed: AuthProvider = {
  authenticate: (req) => PRINCIPALS[req.headers.get('authorization')?.replace('Bearer ', '') ?? ''] ?? null,
  authorize: (p) => (p ? { allow: true } : { allow: false, status: 401, reason: 'unauthenticated' }),
  capabilities: () => ({ multiOrganization: true }),
};
const H = (t: string) => ({ authorization: `Bearer ${t}`, 'content-type': 'application/json' });
const post = (api: any, path: string, token: string, body: unknown) => call(api, path, { method: 'POST', headers: H(token), body: JSON.stringify(body) });

const legs: Array<[string, () => Promise<any>]> = [
  ['in-memory', async () => new InMemoryStorage()],
  ['sqlite', async () => { const dir = mkdtempSync(join(tmpdir(), 'gnl-s64-get-')); cleanups.push(() => rmSync(dir, { recursive: true, force: true })); return new SqliteStorage(join(dir, 'gnl.db')); }],
  ...(PG_URL ? [['postgres', async () => new PostgresStorage({ connectionString: await freshPostgresDatabase(PG_URL) })] as [string, () => Promise<any>]] : []),
  ...MYSQL_SERVERS.map(({ name, url }): [string, () => Promise<any>] => [name, async () => new MysqlStorage({ connectionString: await freshDatabase(url) })]),
  ...(MONGO_URL ? [['mongodb', async () => new MongoStorage({ connectionString: freshMongoDatabase() })] as [string, () => Promise<any>]] : []),
];

const T = { timeout: 120_000 };

for (const [leg, open] of legs) {
  describe(`GET /runs/:id on a real run written by the engine — ${leg}`, () => {
    it('shows the model step and the three calls with their states to the owning organization; another organization reads 404', T, async () => {
      const storage = await open();
      try {
        const api: any = createRestApi({ storage, memory: false, agents: { a: realRunAgent() } } as never, { auth: licensed, org: {}, protectionsBanner: false } as never);
        const first = await (await post(api, '/agents/a/run', 'a-adm', { runId: 'r-real', prompt: 'go' })).json();
        const wire = (first.interrupts ?? []).find((i: any) => i.toolName === 'wire');
        expect(wire, `setup: wire is asked: ${JSON.stringify(first)}`).toBeTruthy();
        const second = await (await post(api, '/agents/a/resume', 'a-adm', { runId: 'r-real', approvals: { [wire.toolCallId]: false } })).json();
        expect(second.interrupts?.map((i: any) => i.toolName), `setup: only refund stays asked: ${JSON.stringify(second)}`).toEqual(['refund']);

        const res = await call(api, '/runs/r-real', { headers: H('a-adm') });
        expect(res.status).toBe(200);
        const entries: any[] = await res.json();
        const models = entries.filter((e) => e.kind === 'model');
        expect(models.map((e) => e.key)).toEqual(['r-real:model:0']);
        const tools = new Map(entries.filter((e) => e.kind === 'tool').map((e) => [e.value.toolName, e.value]));
        expect([...tools.keys()].sort()).toEqual(['lookup', 'refund', 'wire']);
        expect(tools.get('lookup')).toMatchObject({ status: 'succeeded', output: { found: 5 } });
        expect(tools.get('refund')).toMatchObject({ status: 'suspended' });
        expect(tools.get('refund').output.__gnl_suspend).toMatchObject({ toolName: 'refund', needs: 'confirm' });
        expect(tools.get('wire')).toMatchObject({ status: 'denied', output: { __denied: true } });
        // Today's reading: an organization's view shows the run under its own id (the organization is the scope, not a prefix of the id).
        expect(entries.every((e) => e.runId === 'r-real' && e.key.startsWith('r-real:'))).toBe(true);

        const other = await call(api, '/runs/r-real', { headers: H('b-adm') });
        expect(other.status, 'another organization reads the same 404 as a run that does not exist').toBe(404);
        const body = await other.text();
        expect(body).not.toContain('refund');
        expect(body).not.toContain('lookup');
        const nothing = await call(api, '/runs/no-such-run', { headers: H('b-adm') });
        expect(nothing.status).toBe(404);
        expect(body).toBe(await nothing.text());
      } finally { await storage.close?.(); }
    });
  });
}
