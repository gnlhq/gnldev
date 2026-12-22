// A 0.9.0 process on a store this version wrote. The contract (CHANGELOG, "An earlier version writing after the upgrade is
// not supported": the upgrade requires every older process stopped; "0.18 tolerated a 0.10 process writing beside it")
// is that such a process cannot write into the store silently: it is refused or fails loudly before it writes, the
// store's rows are as they were, and this version still reads everything it wrote. The 0.9.0 side runs in a child process
// (run-0.9.0.mjs) with the code from GNL_090_ROOT — a built checkout of the 0.9.0 tag, or `node generate/load-0.9.0.mjs
// <dir>` (the published packages, ~8 s). Skipped when GNL_090_ROOT is not set.
//
// No longer here (ended by the CHANGELOG line above, which replaced 0.18's "Known limits" of a rolling deploy): a 0.9.0
// producer, worker or consumer sharing the queue and the events with this version (a re-scan, not a lost or repeated
// record), and what 0.9.0 read from a journal written now. Each of those actions is below, as a refused one.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { BasicMemory, toJournal } from '@gnldev/durable';
import { SqliteStorage } from '@gnldev/durable/sqlite';
import { createConsumer, emit } from '@gnldev/events';
import { createWorker, enqueue } from '@gnldev/queue';
import { SemanticMemory } from '@gnldev/rag';
import * as w from '@gnldev/workflow';
import * as S from '../../generate/shapes.mjs';
import { rawQuery, schemaOf } from '../support.js';

const ROOT_090 = process.env.GNL_090_ROOT;
const HELPER = fileURLToPath(new URL('./run-0.9.0.mjs', import.meta.url));

/** One action by a 0.9.0 process on `file`: its exit status and its one JSON line, if it printed one. */
function as090(action: string, file: string, arg = ''): { status: number | null; out?: { ok: boolean; value?: unknown; error?: string }; stderr: string } {
  const r = spawnSync(process.execPath, ['--no-warnings', HELPER, action, file, arg], { encoding: 'utf8', env: { ...process.env, GNL_090_ROOT: ROOT_090 } });
  const line = r.stdout.trim().split('\n').at(-1);
  return { status: r.status, ...(line ? { out: JSON.parse(line) } : {}), stderr: r.stderr };
}
/** Refused or failed loudly: a non-zero exit, or an answer that is an error. */
const loud = (r: ReturnType<typeof as090>) => r.status !== 0 || r.out?.ok === false;

const dirs: string[] = [];
const stores: SqliteStorage[] = [];
afterEach(async () => {
  for (const s of stores.splice(0)) await s.close().catch(() => undefined);
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
/** A file this version created and wrote, and that open. */
function fresh() {
  const dir = mkdtempSync(join(tmpdir(), 'gnl-rolling-'));
  dirs.push(dir);
  const file = join(dir, 'shared.db');
  const storage = new SqliteStorage(file);
  stores.push(storage);
  return { file, storage };
}
/** Every row of every table the file holds, by table (the store's rows: what a refused older process must leave as they were). */
function rowsOf(file: string): Record<string, string[]> {
  const tables = rawQuery<{ name: string }>(file, "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").map((t) => t.name);
  const enc = (r: unknown) => JSON.stringify(r, (_k, v) => (typeof v === 'bigint' ? String(v) : v instanceof Uint8Array ? Buffer.from(v).toString('hex') : v));
  return Object.fromEntries(tables.map((t) => [t, rawQuery(file, `SELECT * FROM "${t}"`).map(enc).sort()]));
}
const plainWorker = (storage: SqliteStorage, ran: string[]) =>
  createWorker(storage, { plain: async (p: { n: string }) => { ran.push(p.n); } }, { maxAttempts: 2, heartbeat: false });
const consumer = (storage: SqliteStorage, seen: string[]) =>
  createConsumer(storage.work, S.EVENTS.topic, async (p: { n: string }) => { seen.push(p.n); }, { name: S.EVENTS.consumer });
const many = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => `${prefix}${i}`);

/** A store this version wrote: jobs (half run), events (delivered), a BasicMemory and a SemanticMemory thread, a crashed workflow. */
async function written() {
  const { file, storage } = fresh();
  for (const n of many('new', 6)) await enqueue(storage.work, 'plain', { n }, { id: n });
  const ran: string[] = [];
  await plainWorker(storage, ran).drain();
  for (const n of many('new', 4)) await enqueue(storage.work, 'plain', { n: `later-${n}` }, { id: `later-${n}` });
  const seen: string[] = [];
  for (const n of many('evt', 5)) await emit(storage.work, S.EVENTS.topic, { n }, { id: n });
  await consumer(storage, seen).poll();
  const bm = new BasicMemory(toJournal(storage.runs));
  await bm.append('t', [{ role: 'user', content: 'now 1' }, { role: 'assistant', content: 'now 2' }]);
  const sm = new SemanticMemory({ journal: toJournal(storage.runs), embed: S.fixtureEmbed });
  await sm.append('ts', [{ role: 'user', content: 'now s' }]);
  const calls: string[] = [];
  await expect(S.voidThenUseWorkflow(w, calls, { crash: true }).run(1, { runId: 'vu', journal: toJournal(storage.runs) })).rejects.toThrow(/crashed/);
  expect(ran.sort()).toEqual(many('new', 6).sort());
  expect(seen.sort()).toEqual(many('evt', 5).sort());
  expect((await bm.getMessages('t')).length).toBe(2);
  expect((await sm.getMessages('ts')).length).toBe(1);
  return { file, storage };
}

const ACTIONS: Array<[string, string]> = [
  ['enqueue', '3'], ['emit', '3'], ['drain', ''], ['poll', ''], ['basicRead', 't'], ['basicRun', 't'], ['semanticRun', 'ts'], ['voidThenUse', 'vu'],
];

describe.skipIf(!ROOT_090)('a 0.9.0 process on a store written now (CHANGELOG: "An earlier version writing after the upgrade is not supported")', () => {
  it.each(ACTIONS)('0.9.0 %s: refused or fails loudly, no row of the store changes, and this version still reads all of it', async (action, arg) => {
    const { file, storage } = await written();
    await storage.close();
    const before = rowsOf(file);
    expect(Object.values(before).flat().length, 'the store holds rows').toBeGreaterThan(0);
    const r = as090(action, file, arg);
    expect(loud(r), `the 0.9.0 ${action} answered ${JSON.stringify(r.out)} (exit ${r.status})`).toBe(true);
    const after = rowsOf(file);
    for (const [table, rows] of Object.entries(before)) expect(after[table], `rows of ${table}`).toEqual(rows);
    // Every table 0.9.0 left with rows is one this version had (a table of its own it created is checked by the case below).
    expect(Object.entries(after).filter(([t, rows]) => !(t in before) && rows.length > 0).map(([t]) => t)).toEqual([]);
    // This version, in a new process, still reads what it wrote and runs what is left, once.
    const again = new SqliteStorage(file);
    stores.push(again);
    const ran: string[] = [];
    await plainWorker(again, ran).drain();
    expect(ran.sort()).toEqual(many('new', 4).map((n) => `later-${n}`).sort());
    const seen: string[] = [];
    await consumer(again, seen).poll();
    expect(seen).toEqual([]);
    expect((await new BasicMemory(toJournal(again.runs)).getMessages('t')).map((m: any) => m.content)).toEqual(['now 1', 'now 2']);
    expect((await new SemanticMemory({ journal: toJournal(again.runs), embed: S.fixtureEmbed }).getMessages('ts')).map((m: any) => m.content)).toEqual(['now s']);
  });

  // CHANGELOG ("An earlier version writing after the upgrade is not supported"): "An older process run after the upgrade
  // fails, and may first leave empty tables of its own (0.9.0: `gnl_meta`, `gnl_run_journal` and its index
  // `gnl_run_journal_run`); drop them." This version cannot stop a 0.9.0 process creating them; what holds: the 0.9.0
  // process fails, it creates nothing but those (empty) objects, no row of the store changes, and this version still opens
  // the store and serves it.
  it('a 0.9.0 process fails, leaves at most its own empty tables (the CHANGELOG names them), changes no row, and this version still opens the store', async () => {
    const { file, storage } = await written();
    await storage.close();
    const before = schemaOf(file);
    const rowsBefore = rowsOf(file);
    expect(Object.values(rowsBefore).flat().length, 'the store holds rows').toBeGreaterThan(0);
    const r = as090('enqueue', file, '1');
    expect(loud(r)).toBe(true);
    const added = schemaOf(file).filter((x) => !before.includes(x));
    const named = /^(table gnl_meta |table gnl_run_journal |index gnl_run_journal_run |index sqlite_autoindex_gnl_meta_1 |index sqlite_autoindex_gnl_run_journal_1 )/;
    expect(added.filter((x) => !named.test(x)), 'objects the 0.9.0 process created beyond the ones the CHANGELOG names').toEqual([]);
    const rowsAfter = rowsOf(file);
    for (const [table, rows] of Object.entries(rowsBefore)) expect(rowsAfter[table], `rows of ${table}`).toEqual(rows);
    for (const t of ['gnl_meta', 'gnl_run_journal']) if (t in rowsAfter && !(t in rowsBefore)) expect(rowsAfter[t], `${t} is empty`).toEqual([]);
    // This version, in a new process, opens the store and serves it: what it wrote is read, what is left runs once.
    const again = new SqliteStorage(file);
    stores.push(again);
    expect((await new BasicMemory(toJournal(again.runs)).getMessages('t')).map((m: any) => m.content)).toEqual(['now 1', 'now 2']);
    const ran: string[] = [];
    await plainWorker(again, ran).drain();
    expect(ran.sort()).toEqual(many('new', 4).map((n) => `later-${n}`).sort());
  });
});
