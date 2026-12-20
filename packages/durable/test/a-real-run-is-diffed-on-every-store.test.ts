// S6.4 — `diffRuns` reads a REAL run: one the engine wrote through a store (model steps, a succeeded call, a suspended
// call and a denied call), not hand-seeded journal keys. On every store this repo reaches: in-memory, SQLite, and
// Postgres / MySQL / MariaDB / MongoDB when GNL_PG_URL / GNL_MYSQL_URL / GNL_MARIADB_URL / GNL_MONGO_URL are set.
//
//   1. a run diffed with itself has no difference;
//   2. two real runs of the same agent that differ in one call's result differ at that call and nowhere else;
//   3. the decision points it aligns are the run's four: the model step and the three calls, with their states.
import { describe, it, expect, afterAll } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { InMemoryStorage, createGnl, toJournal } from '../src/index.js';
import { SqliteStorage } from '../src/sqlite-storage.js';
import { PostgresStorage } from '../src/postgres-storage.js';
import { diffRuns, buildDecisionSequence } from '../src/regression.js';
import { MYSQL_SERVERS, MONGO_URL, freshDatabase, freshMongoDatabase, freshPostgresDatabase } from './real-backends.js';
import { MysqlStorage } from '../src/mysql-storage.js';
import { MongoStorage } from '../src/mongo-storage.js';
import { writeRealRun } from './a-real-run.js';

const PG_URL = process.env.GNL_PG_URL;
const cleanups: Array<() => void> = [];
afterAll(() => { for (const c of cleanups.splice(0)) { try { c(); } catch { /* best effort */ } } });

const legs: Array<[string, () => Promise<any>]> = [
  ['in-memory', async () => new InMemoryStorage()],
  ['sqlite', async () => { const dir = mkdtempSync(join(tmpdir(), 'gnl-s64-diff-')); cleanups.push(() => rmSync(dir, { recursive: true, force: true })); return new SqliteStorage(join(dir, 'gnl.db')); }],
  ...(PG_URL ? [['postgres', async () => new PostgresStorage({ connectionString: await freshPostgresDatabase(PG_URL) })] as [string, () => Promise<any>]] : []),
  ...MYSQL_SERVERS.map(({ name, url }): [string, () => Promise<any>] => [name, async () => new MysqlStorage({ connectionString: await freshDatabase(url) })]),
  ...(MONGO_URL ? [['mongodb', async () => new MongoStorage({ connectionString: freshMongoDatabase() })] as [string, () => Promise<any>]] : []),
];

const T = { timeout: 120_000 };

for (const [leg, open] of legs) {
  describe(`diffRuns on a real run written by the engine — ${leg}`, () => {
    it('the run it reads has the model step and the three calls, each in its own state', T, async () => {
      const storage = await open();
      try {
        const last: any = await writeRealRun(createGnl as any, storage, 'base');
        expect(last.interrupts?.map((i: any) => i.toolName), 'setup: refund is still asked').toEqual(['refund']);
        const entries = await toJournal(storage.runs).readRun('base');
        const points = buildDecisionSequence(entries);
        expect(points.map((p) => [p.kind, p.toolName])).toEqual([['model', undefined], ['tool', 'lookup'], ['tool', 'refund'], ['tool', 'wire']]);
        const status = (name: string) => (points.find((p) => p.toolName === name)?.value as any)?.status;
        expect(status('lookup')).toBe('succeeded');
        expect(status('refund')).toBe('suspended');
        expect(status('wire')).toBe('denied');
        expect((points.find((p) => p.toolName === 'lookup')?.value as any).output).toEqual({ found: 5 });
      } finally { await storage.close?.(); }
    });

    it('a run diffed with itself has no difference', T, async () => {
      const storage = await open();
      try {
        await writeRealRun(createGnl as any, storage, 'base');
        const diff = await diffRuns(toJournal(storage.runs), 'base', 'base');
        expect(diff.divergentAt).toBeUndefined();
        expect(diff.summary).toEqual({ same: 4, changed: 0, missing: 0, added: 0 });
        expect(diff.steps.map((s) => [s.kind, s.status])).toEqual([['model', 'same'], ['tool', 'same'], ['tool', 'same'], ['tool', 'same']]);
      } finally { await storage.close?.(); }
    });

    it('two real runs of one agent that differ in one call differ at that call and nowhere else', T, async () => {
      const storage = await open();
      try {
        await writeRealRun(createGnl as any, storage, 'base');
        await writeRealRun(createGnl as any, storage, 'other', { okOffset: 100 });
        const diff = await diffRuns(toJournal(storage.runs), 'base', 'other');
        // Today's reading: a suspended call's recorded output carries the call id the run minted (`call-refund.gnl-<random>`),
        // and two independent runs mint different ones, so the suspended call reads `changed` between them. That id is the
        // ONLY thing that differs there (checked below); the succeeded call differs in its result, the model step and the
        // denied call are the same.
        expect(diff.steps.map((s) => [s.kind, s.detail?.toolName ?? null, s.status])).toEqual([
          ['model', null, 'same'], ['tool', 'lookup', 'changed'], ['tool', 'refund', 'changed'], ['tool', null, 'same'],
        ]);
        expect(diff.summary).toEqual({ same: 2, changed: 2, missing: 0, added: 0 });
        expect(diff.divergentAt, 'the first difference is the succeeded call (after the model step)').toBe(1);
        expect(diff.steps[1]!.detail).toMatchObject({ toolName: 'lookup', statusA: 'succeeded', statusB: 'succeeded', outputA: { found: 5 }, outputB: { found: 105 } });
        const unminted = (o: unknown) => JSON.stringify(o).replace(/\.gnl-[a-z0-9]+/g, '');
        const refund = diff.steps[2]!.detail!;
        expect([refund.statusA, refund.statusB]).toEqual(['suspended', 'suspended']);
        expect(unminted(refund.outputA)).toBe(unminted(refund.outputB));
      } finally { await storage.close?.(); }
    });
  });
}
