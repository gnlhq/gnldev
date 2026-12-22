// B1 (IN6, D:7533; CHANGELOG A12): `/ready` asks the store to answer (`ping`) through THE STRUCTURAL LINK, and no
// longer reads a key that is never written. A journal with no port (a wrapper, a hand-made one) keeps today's read
// (health-ready.test.ts covers that path).
import { describe, expect, it, vi } from 'vitest';
import { createRestApi } from '../src/index.js';
import { InMemoryStorage } from '@gnldev/durable';
import { SqliteStorage } from '@gnldev/durable/sqlite';
import { scopeOf } from '../../durable/src/store-scope.js';
import { engineOf } from '../../durable/src/store/port.js';

// ONE copy of durable: the store this file asks for its `ping` and the server that pings it share one store link, so the
// package and its `sqlite` entry are the source copy for the whole module graph of this file.
vi.mock('@gnldev/durable', async () => await import('../../durable/src/index.js'));
vi.mock('@gnldev/durable/sqlite', async () => await import('../../durable/src/sqlite-storage.js'));

const hit = (api: any, path: string) => api.fetch(new Request(`http://x${path}`));

/**
 * Counts the store's `ping` (the store object is frozen, so the count is taken on its connection: a SQL store's ping is the one
 * statement `SELECT 1 AS ok`, which nothing else on a store sends).
 */
async function counting(storage: any): Promise<{ pings: number }> {
  const seen = { pings: 0 };
  const e: any = engineOf((await scopeOf(storage.runs, 'ready-ping')).store);
  const query = e.query.bind(e);
  e.query = (text: string, args?: unknown[]) => { if (/^\s*SELECT 1 AS ok\s*$/.test(text)) seen.pings++; return query(text, args); };
  return seen;
}

describe('/ready calls the store\'s ping (B1)', () => {
  for (const [name, make] of [['SqliteStorage', () => new SqliteStorage(':memory:')], ['InMemoryStorage', () => new InMemoryStorage()]] as const) {
    it(`${name}: the store answers its ping`, async () => {
      const storage = make() as any;
      const seen = await counting(storage);
      const api = createRestApi({ storage, agents: {} } as any, { allowOpenAccess: true });
      expect((await hit(api, '/ready')).status).toBe(200);
      expect(seen.pings, '/ready asked the store to ping').toBe(1);
      await storage.close?.();
    });
  }

  it('a SqliteStorage on a file answers through its one store file, and /ready opens no side file', async () => {
    const { mkdtempSync, existsSync, rmSync } = await import('node:fs');
    const { join } = await import('node:path');
    const { tmpdir } = await import('node:os');
    const dir = mkdtempSync(join(tmpdir(), 'gnl-ready-'));
    try {
      const storage = new SqliteStorage(join(dir, 'app.db')) as any;
      const seen = await counting(storage);
      const api = createRestApi({ storage, agents: {} } as any, { allowOpenAccess: true });
      expect((await hit(api, '/ready')).status).toBe(200);
      expect(seen.pings, '/ready asked the store to ping').toBe(1);
      expect(existsSync(join(dir, 'app.db.gnl-store'))).toBe(false);
      await storage.close();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('a store whose ping fails is not ready (the probe is the ping)', async () => {
    const storage = new SqliteStorage(':memory:') as any;
    const seen = await counting(storage);
    const api = createRestApi({ storage, agents: {} } as any, { allowOpenAccess: true });
    expect((await hit(api, '/ready')).status, 'ready while the store is open').toBe(200);
    expect(seen.pings, '/ready asked the store to ping').toBe(1);
    // Closed: its port's store refuses `ping` (the readiness answer is cached for a second, so the probe is asked on a fresh api).
    await storage.close();
    const fresh = createRestApi({ storage, agents: {} } as any, { allowOpenAccess: true });
    expect((await hit(fresh, '/ready')).status).toBe(503);
  });
});
