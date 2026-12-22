// S-2 at the queue worker, who refused decides (CHANGELOG: "A fire, job, delivery or launch refused by another database that is
// not upgraded is an ordinary failed attempt; only the worker's own store releases it"). Real SQLite stores whose recorded format
// (`schema_version`) is lowered, so they refuse with the store's own StoreFormatError:
//   - a SECOND store refuses while the worker's own store serves: an ordinary failed attempt (counted, dead-lettered at
//     `maxAttempts`);
//   - the worker's OWN store refuses (its format lowered at runtime): the job is released: no attempt is spent, it is not failed
//     or dead-lettered, and once the format is back the job runs exactly once.
// Real stores: SQLite files (the Postgres cell is for the server).
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { runDurable, toJournal, user } from '@gnldev/durable';
import { SqliteStorage } from '@gnldev/durable/sqlite';
import { createMockModel, finalTextResult } from '../../durable/test/mock.js';
import { tmpDir, removeNow } from '../../durable/test/k7a/tmp.js';
import { enqueue, createWorker, getJob } from '../src/index.js';

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
beforeEach(() => { vi.spyOn(console, 'warn').mockImplementation(() => {}); vi.spyOn(console, 'error').mockImplementation(() => {}); });
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) removeNow(d); });
const MAX_ATTEMPTS = 3;
/** The store's recorded format (`schema_version`), set to `to`; returns what it was. */
function setFormat(file: string, to: number | undefined): number {
  const db = new DatabaseSync(file);
  try {
    const was = Number((db.prepare(`SELECT value_number AS v FROM gnl_store_facts WHERE fact_key = 'schema_version'`).get() as { v: number }).v);
    db.prepare(`UPDATE gnl_store_facts SET value_number = ? WHERE fact_key = 'schema_version'`).run(to ?? was);
    return was;
  } finally { db.close(); }
}

const seedStore = async (file: string) => {
  const seed = new SqliteStorage(file);
  await runDurable({ journal: toJournal(seed.runs), runId: 'seed', model: createMockModel(async () => finalTextResult('ok')), prompt: 'go', caller: user('ayse') } as never);
  await seed.close();
};

describe('S-2: who refused decides at the queue worker — SQLite (real files)', () => {
  it('a SECOND store that is not upgraded while the own store serves: an ordinary failed attempt — attempts counted, dead-lettered at maxAttempts', { timeout: 60_000 }, async () => {
    const dir = tmpDir('s2second'); dirs.push(dir);
    const ownFile = join(dir, 'own.db'); const secondFile = join(dir, 'second.db');
    const opened: any[] = [];
    const open = (f: string) => { const s = new SqliteStorage(f); opened.push(s); return s; };
    await seedStore(secondFile);
    const was = setFormat(secondFile, 0);
    expect(was, 'setup: the second store recorded its format').toBeGreaterThan(0);

    const ownStorage = open(ownFile);
    await enqueue(ownStorage.work!, 'work', {}, { id: 'j1' });
    let starts = 0; let effects = 0;
    const reported: string[] = [];
    const worker = createWorker(ownStorage, {
      work: async () => {
        starts++;
        await runDurable({ journal: toJournal(open(secondFile).runs), runId: 'j1-run', model: createMockModel(async () => { effects++; return finalTextResult('done'); }), prompt: 'go', caller: user('ayse') } as never);
      },
    } as any, { maxAttempts: MAX_ATTEMPTS, retryDelayMs: 0, onError: (e: any) => { reported.push(String(e?.name)); } } as any);

    for (let i = 0; i < MAX_ATTEMPTS * 3; i++) await worker.runOnce().catch(() => undefined);
    const job: any = await getJob(ownStorage.work!, 'j1');
    expect(starts, 'the handler ran once per attempt').toBe(MAX_ATTEMPTS);
    expect(reported.length, 'the refusal was reported').toBeGreaterThan(0);
    expect(reported.every((n) => n === 'StoreFormatError'), `reported by the store's own refusal: ${reported.join()}`).toBe(true);
    expect(job?.attempts, 'the refusal of ANOTHER store spent no attempt').toBe(MAX_ATTEMPTS);
    expect(job?.status, 'the job was not dead-lettered at its ceiling').toBe('failed');
    expect(effects, 'the run did not start on the refusing store').toBe(0);
    for (const s of opened.splice(0)) await s.close?.().catch(() => undefined);
  });

  it('the OWN store refuses (its format lowered at runtime): released — no attempt spent, not failed, reported; it runs exactly once after the format is back', { timeout: 60_000 }, async () => {
    const dir = tmpDir('s2own'); dirs.push(dir);
    const ownFile = join(dir, 'own.db'); const secondFile = join(dir, 'second.db');
    const opened: any[] = [];
    const open = (f: string) => { const s = new SqliteStorage(f); opened.push(s); return s; };
    await seedStore(secondFile);
    let effects = 0; let starts = 0;
    const handler = async () => {
      starts++;
      await runDurable({ journal: toJournal(open(secondFile).runs), runId: 'j1-run', model: createMockModel(async () => { effects++; return finalTextResult('done'); }), prompt: 'go', caller: user('ayse') } as never);
    };
    const first = open(ownFile);
    await enqueue(first.work!, 'work', {}, { id: 'j1' });
    await first.close();
    // The format is read when a store instance first serves, so the worker's own store is a new instance opened after the change.
    const was = setFormat(ownFile, 0);
    expect(was, 'setup: the own store recorded its format').toBeGreaterThan(0);
    const ownStorage = open(ownFile);
    const reported: string[] = [];
    const worker = createWorker(ownStorage, { work: handler } as any, { maxAttempts: MAX_ATTEMPTS, retryDelayMs: 0, onError: (e: any) => { reported.push(String(e?.name)); } } as any);
    for (let i = 0; i < MAX_ATTEMPTS * 3; i++) await worker.runOnce().catch(() => undefined);
    setFormat(ownFile, was);
    expect(effects, 'nothing ran while the own store refused').toBe(0);
    for (const s of opened.splice(0)) await s.close?.().catch(() => undefined);
    const again = open(ownFile);
    const waiting: any = await getJob(again.work!, 'j1');
    expect(waiting?.attempts, 'a refusal by the own store spent an attempt').toBe(0);
    expect(waiting?.status, 'the refusal failed or dead-lettered the job').toBe('pending');
    expect(reported.every((n) => n === 'StoreFormatError'), `reported by the store's own refusal: ${reported.join()}`).toBe(true);

    const worker2 = createWorker(again, { work: handler } as any, { maxAttempts: MAX_ATTEMPTS, retryDelayMs: 0 } as any);
    for (let i = 0; i < 3; i++) await worker2.runOnce().catch(() => undefined);
    expect(effects, 'after the format is back the job ran exactly once').toBe(1);
    expect((await getJob(again.work!, 'j1'))?.status).toBe('done');
    for (const s of opened.splice(0)) await s.close?.().catch(() => undefined);
  });
});
