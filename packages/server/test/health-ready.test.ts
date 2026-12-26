// There was no health endpoint at all, which every deployment target asks for first.
//
// The two properties that matter here are easy to get wrong in opposite directions:
//
//   - Behind auth, a health check is useless: orchestrators probe before they have a credential, and
//     usually will never have one. So these must be reachable with no token even when the rest of the
//     API is locked down.
//   - Being world-readable, they must say almost nothing. A Postgres failure message carries the host,
//     database and user; returning it here would publish the connection topology to anyone who can
//     reach the port.
//
// And liveness must not depend on storage. If a dead database made /health fail, an orchestrator would
// kill and restart a perfectly good process — which reconnects nobody's database and drops whatever
// in-flight work the process still had.
import { describe, it, expect, vi } from 'vitest';

// ONE copy of durable: the storage made here and the door under test share one store link.
vi.mock('@gnldev/durable', async () => await import('../../durable/src/index.js'));
import { createRestApi } from '../src/index.js';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { InMemoryStorage, toJournal, readBudget } from '@gnldev/durable';
import { SqliteStorage } from '../../durable/src/sqlite-storage.js';
import { PostgresStorage } from '../../durable/src/postgres-storage.js';
import { roleAuth } from '@gnldev/auth';

const hit = (api: any, path: string, headers?: Record<string, string>) =>
  api.fetch(new Request(`http://x${path}`, headers ? { headers } : undefined));

/**
 * A Postgres pool that cannot reach its server: every connection and every query fails with `error`, or never answers
 * (`hang`). The store behind it is the real one — the probe meets the failure where a deployment meets it, on opening and
 * pinging the store — so the door reaches it through the same link it uses in a deployment.
 */
function deadPool(how: 'fail' | 'hang') {
  const answer = (): Promise<never> =>
    how === 'hang'
      ? new Promise(() => { /* never settles */ })
      // The message deliberately looks like a real pg failure, credentials and all.
      : Promise.reject(new Error('connect ECONNREFUSED 10.0.0.7:5432 user=gnl_prod password=hunter2'));
  return { query: answer, connect: answer, end: async () => {}, on: () => undefined, listenerCount: () => 1, options: {} } as never;
}
const hangingStorage = () => new PostgresStorage({ pool: deadPool('hang') });
const throwingStorage = () => new PostgresStorage({ pool: deadPool('fail') });

/**
 * A working storage (a real SQLite file, opened before the test starts) and a counter of the readiness probes it
 * answers: the store's `ping` is the one statement `SELECT 1 AS ok`, counted on this storage's own database.
 */
const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
const pings = new Map<string, number>();
const realPrepare = DatabaseSync.prototype.prepare;
vi.spyOn(DatabaseSync.prototype, 'prepare').mockImplementation(function (this: DatabaseSync, sql: string, ...rest: unknown[]) {
  if (sql === 'SELECT 1 AS ok') { const at = String(this.location()); pings.set(at, (pings.get(at) ?? 0) + 1); }
  return (realPrepare as (...a: unknown[]) => never).call(this, sql, ...rest);
} as never);
async function countingStorage() {
  const path = join(mkdtempSync(join(tmpdir(), 'health-ready-')), 'gnl.db');
  const storage = new SqliteStorage(path);
  await readBudget(toJournal(storage)); // opens the store now, in real time
  const counter = { get gets() { return pings.get(path) ?? 0; } };
  return { storage, counter };
}

describe('liveness and readiness', () => {
  it('answers both without a credential, on an API that otherwise requires one', async () => {
    const api = createRestApi(
      { journal: new InMemoryStorage().runs, agents: {} } as any,
      { auth: roleAuth({ admin: { token: 'secret-admin-token' } }) },
    );

    // The guarded surface really is closed…
    expect((await hit(api, '/agents')).status).toBe(401);
    // …and the probes are still answerable.
    expect((await hit(api, '/health')).status).toBe(200);
    expect((await hit(api, '/ready')).status).toBe(200);
  });

  it('reports ready when storage answers', async () => {
    const api = createRestApi({ journal: new InMemoryStorage().runs, agents: {} } as any, { allowOpenAccess: true });
    const body = await (await hit(api, '/ready')).json() as any;
    expect(body.status).toBe('ready');
  });

  it('reports 503 when storage is unreachable — and leaks nothing about it', async () => {
    const api = createRestApi({ storage: throwingStorage(), agents: {} } as any, { allowOpenAccess: true });
    const res = await hit(api, '/ready');
    const text = await res.text();

    expect(res.status).toBe(503);
    // The endpoint is world-readable; the connection string must not travel through it.
    expect(text).not.toContain('5432');
    expect(text).not.toContain('hunter2');
    expect(text).not.toContain('ECONNREFUSED');
    expect(text).toContain('unreachable');
  });

  it('answers 503 rather than hanging when storage hangs', async () => {
    const api = createRestApi({ storage: hangingStorage(), agents: {} } as any, { allowOpenAccess: true });
    const started = Date.now();
    const res = await hit(api, '/ready');
    // An unreachable database usually hangs rather than refusing. A probe that never answers is read
    // as a timeout by some orchestrators and as success by others; answer either way.
    expect(res.status).toBe(503);
    // wall-clock bound: a probe must answer while the storage hangs; an orchestrator gives up on one that does not.
    expect(Date.now() - started).toBeLessThan(10_000);
  }, 20_000);

  it('stays alive when storage is dead — liveness must not depend on it', async () => {
    const api = createRestApi({ storage: throwingStorage(), agents: {} } as any, { allowOpenAccess: true });
    const res = await hit(api, '/health');
    // Restarting this process would not reconnect the database; it would only discard its in-flight work.
    expect(res.status).toBe(200);
    expect((await res.json() as any).status).toBe('ok');
  });

  it('collapses a burst of probes into one read, and still answers every one of them', async () => {
    // /ready is unauthenticated, so anyone who can reach the port sets the rate. Against a real database
    // each request would be a real query — and when storage hangs, a parked connection for 2s each.
    // 200ms, not 20ms: the read's duration IS the coalescing window, and the assertion below allows
    // only one slip past it. At 20ms a 20ms hiccup between the first probe reaching the journal and
    // the last one doing so opens a third window and turns this red with the coalescing working
    // perfectly. 200ms is ten times the plausible spread and still ten times under readyBudgetMs
    // (2000), so the probe still answers `ready` and nothing about the assertion changes.
    //
    // Measured, so nobody reads this as a fix for a failure that was seen: the 20ms form did not
    // flake — twelve runs under 64 busy processes at load ~55 were green. This widens a margin; it
    // does not close a reproduced gap.
    const { storage, counter } = await countingStorage();
    const api = createRestApi({ storage, agents: {} } as any, { allowOpenAccess: true });

    const responses = await Promise.all(Array.from({ length: 20 }, () => hit(api, '/ready')));

    expect(counter.gets, 'the probe never reached the store, so the count proves nothing').toBeGreaterThanOrEqual(1);
    expect(counter.gets).toBeLessThanOrEqual(2);
    // Cheaper must not mean vaguer: all 20 callers get the full, correct answer.
    expect(responses).toHaveLength(20);
    for (const res of responses) {
      expect(res.status).toBe(200);
      expect((await res.json() as any).status).toBe('ready');
    }
  });

  it('reuses a settled answer for a second, then probes again', async () => {
    // The window is read off Date.now, so fake timers can move it without the test waiting in real life.
    vi.useFakeTimers();
    try {
      const { storage, counter } = await countingStorage();
      const api = createRestApi({ storage, agents: {} } as any, { allowOpenAccess: true });

      expect((await hit(api, '/ready')).status).toBe(200);
      expect((await hit(api, '/ready')).status).toBe(200);
      expect(counter.gets, 'the second request inside the window should be served from cache').toBe(1);

      vi.advanceTimersByTime(1_100);
      // Past the window the answer is stale — storage may have died since — so it is measured again.
      expect((await hit(api, '/ready')).status).toBe(200);
      expect(counter.gets).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('warns once for an outage, not once per probe', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const api = createRestApi({ storage: throwingStorage(), agents: {} } as any, { allowOpenAccess: true });
      for (let i = 0; i < 25; i++) expect((await hit(api, '/ready')).status).toBe(503);

      const readiness = warn.mock.calls.filter((c) => String(c[0]).includes('readiness probe failed'));
      // Otherwise an unauthenticated caller writes the operator's log for them, and the first useful line
      // scrolls away under its own repetitions.
      expect(readiness).toHaveLength(1);
      expect(String(readiness[0][0])).toContain('repeats suppressed for 30s');
    } finally {
      warn.mockRestore();
    }
  });

  it('keeps readiness state per API instance — two apps must not answer for each other', async () => {
    // Module-level state would make the second app's answer depend on the first app's journal.
    const a = await countingStorage();
    const b = await countingStorage();
    const apiA = createRestApi({ storage: a.storage, agents: {} } as any, { allowOpenAccess: true });
    const apiB = createRestApi({ storage: b.storage, agents: {} } as any, { allowOpenAccess: true });

    expect((await hit(apiA, '/ready')).status).toBe(200);
    expect((await hit(apiA, '/ready')).status).toBe(200);
    expect(a.counter.gets).toBe(1);
    expect(b.counter.gets, 'A being ready says nothing about B storage').toBe(0);

    expect((await hit(apiB, '/ready')).status).toBe(200);
    expect(b.counter.gets).toBe(1);
    expect(a.counter.gets).toBe(1);
  });

  it('says nothing about what the deployment contains', async () => {
    const api = createRestApi({
      journal: new InMemoryStorage().runs,
      agents: { 'billing-reconciler': { model: {} as any } },
    } as any, { allowOpenAccess: true });
    for (const path of ['/health', '/ready']) {
      const text = await (await hit(api, path)).text();
      expect(text, `${path} named an agent`).not.toContain('billing-reconciler');
    }
  });
});
