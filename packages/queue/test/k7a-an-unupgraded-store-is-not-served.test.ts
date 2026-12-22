// K-7a, ruling U2 at the queue door: on a 0.18 database (here one holding a 0.18 swept-run tombstone, a plain-id
// `<runId>:swept` key, written by the real 0.18 package), a queue job's run is not born: the worker refuses with the
// `gnl upgrade` instruction, the handler never starts and its side effect does not run. Once the upgrade has run the
// same job is served. CHANGELOG: 'A store of an earlier format is not served at all' (the `run-tombstones` step and its
// marker row are gone).
//
// PROPOSED SURFACE: none new. The refusal is an error whose message names `gnl upgrade` (the pattern of the
// run-status refusal), surfacing from `enqueue`, `runOnce` or the worker's `onError`.
// Real stores: SQLite file always, Postgres when GNL_PG_URL is set (a database of its own, closed after).
import { describe, it, expect, afterAll } from 'vitest';
import { tmpDir, removeNow } from '../../durable/test/k7a/tmp.js';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { legacy018 } from '../../durable/test/legacy-018.js';
import { write018Postgres } from '../../durable/test/legacy-018-pg.js';
import type { Storage } from '@gnldev/durable';
import { SqliteStorage } from '@gnldev/durable/sqlite';
import { PostgresStorage } from '@gnldev/durable/postgres';
import { enqueue, createWorker } from '../src/index.js';

const here = dirname(fileURLToPath(import.meta.url));
const fromDurable = createRequire(join(here, '..', '..', 'durable', 'package.json'));
const PG_URL = process.env.GNL_PG_URL;
let adminClient: any;
afterAll(async () => { await adminClient?.end().catch(() => undefined); });

interface Place { kind: string; url: string; open(): Storage; release(): Promise<void>; drop(): Promise<void> }
const places: Array<[string, () => Promise<Place>]> = [
  ['Sqlite (real file)', async () => {
    const dir = tmpDir('q'); const file = join(dir, 'q.db');
    const opened: any[] = [];
    const release = async () => { for (const s of opened.splice(0)) await (s as any).close?.().catch(() => undefined); };
    return { kind: 'sqlite', url: file, open: () => { const s = new SqliteStorage(file) as unknown as Storage; opened.push(s); return s; }, release, drop: async () => { await release(); removeNow(dir); } };
  }],
];
if (PG_URL) places.push(['Postgres (real)', async () => {
  const pg = fromDurable('pg');
  if (!adminClient) { adminClient = new pg.Client({ connectionString: PG_URL }); await adminClient.connect(); }
  const name = `k7a_qg_${process.pid}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  await adminClient.query(`CREATE DATABASE ${name}`);
  const u = new URL(PG_URL); u.pathname = `/${name}`;
  const opened: any[] = [];
  const release = async () => { for (const s of opened.splice(0)) await (s as any).close?.().catch(() => undefined); };
  return {
    kind: 'pg', url: u.toString(), release,
    open: () => { const s = new PostgresStorage({ connectionString: u.toString() }) as unknown as Storage; opened.push(s); return s; },
    drop: async () => { await release(); await adminClient.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`).catch(() => undefined); },
  };
}]);

const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
const model: any = {
  specificationVersion: 'v2', provider: 'probe', modelId: 'm', supportedUrls: {},
  doGenerate: async ({ prompt }: any) => {
    const toolMsgs = (prompt ?? []).filter((m: any) => m.role === 'tool').length;
    if (toolMsgs === 0) return { content: [{ type: 'tool-call', toolCallId: 'c1', toolName: 'charge', input: '{}' }], finishReason: 'tool-calls', usage, warnings: [] };
    return { content: [{ type: 'text', text: 'done' }], finishReason: 'stop', usage, warnings: [] };
  },
  doStream: async () => { throw new Error('no stream'); },
};

describe.each(places)('a queue job on a 0.18 database (its upgrade is due) — %s', (_n, mk) => {
  it('the job\'s run is refused with the `gnl upgrade` instruction; the handler never starts; after the upgrade the job is served', async () => {
    const place = await mk();
    try {
      // The store as 0.18 left it: one swept run, its tombstone keyed by the plain id, written by the real 0.18 package.
      const writeOld = async (storage: any, old: Awaited<ReturnType<typeof legacy018>>) => { await old.toJournal(storage.runs).put('old-run:swept', { at: Date.now() - 1000 }); };
      if (place.kind === 'sqlite') { const old = await legacy018(); const s018 = new old.SqliteStorage(place.url); try { await writeOld(s018, old); } finally { await s018.close(); } }
      else await write018Postgres(place.url, { write: writeOld });
      const storage = place.open();
      let handlerRuns = 0; let effects = 0;
      const errors: string[] = [];
      const worker = createWorker(storage, {
        pay: async (_p: unknown, ctx: any) => { handlerRuns++; await ctx.run({ model, tools: { charge: { execute: async () => ({ ok: ++effects }) } } as any, prompt: 'pay' }); },
      } as any, { maxAttempts: 1, retryDelayMs: 0, onError: (e: any) => errors.push(String(e?.message ?? e)) } as any);
      try { await enqueue(storage.work!, 'pay', {}, { id: 'pay:gate' }); } catch (e: any) { errors.push(String(e?.message ?? e)); }
      try { await worker.runOnce(); } catch (e: any) { errors.push(String(e?.message ?? e)); }
      expect(handlerRuns, 'the handler started on a store that is not served').toBe(0);
      expect(effects, 'the job ran its side effect on a store that is not served').toBe(0);
      expect(errors.join(' | '), 'the refusal tells the caller what to run').toMatch(/gnl upgrade/);
      // After the upgrade: served.
      await (place.open() as any).upgrade();
      const served = place.open();
      let ran = 0;
      const worker2 = createWorker(served, { pay: async (_p: unknown, ctx: any) => { ran++; await ctx.run({ model, tools: { charge: { execute: async () => ({ ok: 1 }) } } as any, prompt: 'pay' }); } } as any, { maxAttempts: 1, retryDelayMs: 0 } as any);
      await enqueue(served.work!, 'pay', {}, { id: 'pay:after' });
      await worker2.runOnce();
      expect(ran, 'after the upgrade the job runs').toBe(1);
    } finally { await place.drop(); }
  });
});
