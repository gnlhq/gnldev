// A Postgres store's FIRST call, made before anything booted it, answers as a booted store does.
//
// The boot settles what some statements are built from: the collation key ranges need (`COLLATE "C"`
// on a linguistic database) and whether the relation guards hold. A statement built before the boot was
// built without it, and on an en_US.utf8 database — the default of nearly every managed Postgres — a
// prefix range without `COLLATE "C"` matches nothing: no error, an empty answer. So a process's first
// lookup by prefix answered "none": an erasure that came first in a fresh process erased the run and
// the owner record but not the person's thread (measured: 1 in ~10 runs of the background-tool D4
// scenario, where the erasing process had just started). Each case below is one fresh store whose
// first call is the one named.
//
// On today's store the journal's key members (`listKeys`, `readRange`, `listOwnerRecords`, `deletePrefix` over a key range) are gone
// (CHANGELOG: "`get`, `put`, `putIfAbsent`, `listKeys`, `putIfMatch`, `deletePrefix`, `applyBatch` ... removed"), so their cases are the
// prefix lookups that remain: a run listing, a count and a change listing by run-id prefix, the work store's id-prefix delete, and an erasure as the first call of a process (which reads the person's runs, threads and owner rows by prefix).
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { PostgresStorage } from '../src/postgres-storage.js';
import { eraseSubject } from '../src/erase.js';
import { user } from '../src/contract.js';
import { seedRun } from './store-seed.js';
import { createRequire } from 'node:module';

const URL0 = process.env.GNL_PG_URL;
const NAME = `pgfirst_${process.pid}_${Date.now().toString(36)}`;
const require = createRequire(import.meta.url);

async function admin(sql: string) {
  const pg = require('pg');
  const c = new pg.Client({ connectionString: URL0 });
  await c.connect();
  try { await c.query(sql); } finally { await c.end(); }
}

const msg = (threadId: string, seq: number, text: string) =>
  ({ threadId, seq, role: 'user' as const, text, ts: seq, message: { role: 'user', content: text } });

describe.skipIf(!URL0)('a Postgres store just started: its first call answers as a booted one', () => {
  let url = '';
  let writer: PostgresStorage;
  const opened: PostgresStorage[] = [];
  /** A store over the same database that nothing has booted: no init, no call yet. */
  const fresh = () => { const s = new PostgresStorage({ connectionString: url }); opened.push(s); return s; };

  beforeAll(async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    // A linguistic collation, whatever the server's default: this is the database the bug lives on.
    await admin(`CREATE DATABASE ${NAME} ENCODING 'UTF8' LC_COLLATE 'en_US.utf8' LC_CTYPE 'en_US.utf8' TEMPLATE template0`);
    const u = new URL(URL0!); u.pathname = `/${NAME}`; url = u.toString();
    writer = new PostgresStorage({ connectionString: url });
    await writer.init();
    for (const id of ['pfx-r1', 'pfx-r2', 'other-r3']) await seedRun(writer.runs, id, { caller: user('alice') });
    // The person's thread, owned by her: created with her as owner, two messages on it.
    await writer.memory!.upsertThread({ id: 'T1', resourceId: 'alice', createdAt: 1, updatedAt: 1 } as never);
    await writer.memory!.appendMessages('T1', [msg('T1', 1, 'hello'), msg('T1', 2, 'again')]);
    await writer.work!.append('nspfx:a', { x: 1 }, 'jobpfx-1');
    await writer.work!.append('nspfx:b', { x: 2 }, 'jobpfx-2');
  });
  afterAll(async () => {
    for (const s of [...opened, writer]) await s?.close().catch(() => {});
    await admin(`DROP DATABASE IF EXISTS ${NAME} WITH (FORCE)`);
  });

  it('the booted writer sees what it wrote (the baseline every case compares with)', async () => {
    const j = writer.runs as any;
    expect(await j.countRuns({ runIdPrefix: 'pfx-' })).toBe(2);
    expect((await j.listRuns({ runIdPrefix: 'pfx-', limit: 10 })).items.map((r: { runId: string }) => r.runId).sort()).toEqual(['pfx-r1', 'pfx-r2']);
    expect((await writer.memory!.getThread('T1'))?.resourceId).toBe('alice');
    expect((await writer.memory!.getMessages('T1')).items.length).toBe(2);
  });

  it('countRuns by id prefix', async () => {
    expect(await (fresh().runs as any).countRuns({ runIdPrefix: 'pfx-' })).toBe(2);
  });

  it('listRuns by id prefix', async () => {
    const page = await (fresh().runs as any).listRuns({ runIdPrefix: 'pfx-', limit: 10 });
    expect(page.items.map((r: { runId: string }) => r.runId).sort()).toEqual(['pfx-r1', 'pfx-r2']);
  });

  it('listRunsChangedSince by id prefix', async () => {
    const page = await (fresh().runs as any).listRunsChangedSince(undefined, { runIdPrefix: 'pfx-' });
    expect(page.items.map((r: { runId: string }) => r.runId).sort()).toEqual(['pfx-r1', 'pfx-r2']);
  });

  it('the work store: deleteIdPrefix', async () => {
    expect(await fresh().work!.deleteIdPrefix!('jobpfx-1')).toBe(1);
  });

  it('eraseSubject as the first thing a process does: the person\'s thread goes', async () => {
    expect((await writer.memory!.getMessages('T1')).items.length, 'the thread has messages before the erasure').toBe(2);
    await eraseSubject(fresh(), 'alice');
    expect((await writer.memory!.getMessages('T1')).items).toEqual([]);
    expect(await writer.memory!.getThread('T1'), 'the person\'s thread (her owner record) is gone').toBeUndefined();
    expect((await (writer.runs as any).listRuns({ runIdPrefix: 'pfx-', limit: 10 })).items, 'her runs are gone').toEqual([]);
  });
});
