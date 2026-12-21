// AN UPGRADE LEAVES ONE COPY (owner ruling of 8 Dec 2026). After `gnl upgrade`:
//  1. every 0.18 journal row the upgrade moved to the store is gone from the journal, and the store reads the same
//     facts as the 0.18 journal did (status, owner, thread, a call's outcome, a window, a question);
//  2. a row the upgrade did not move (a family it does not carry, a key no run owns) stays in the journal;
//  3. an upgrade that stops after copying and before deleting, run again, leaves exactly one store copy (the rows
//     of an uninterrupted upgrade, no duplicate) and no moved journal row;
//  4. a person erased after the upgrade leaves nothing in any table, the 0.18 journal's included.
// Every store that can hold a 0.18 world (the file SQLite and, with their URLs set, Postgres, MySQL, MariaDB, MongoDB).
// Cell 3 does not name the upgrade's own crash step: it finds each statement of the upgrade that deletes from the
// 0.18 journal and fails the upgrade there (before the statement, and after it with its answer lost).
import { describe, expect, it, afterAll } from 'vitest';
import { SqliteStorage } from '../src/sqlite-storage.js';
import { PostgresStorage } from '../src/postgres-storage.js';
import { MysqlStorage } from '../src/mysql-storage.js';
import { MongoStorage } from '../src/mongo-storage.js';
import type { Storage } from '../src/contract/storage.js';
import { eraseSubject } from '../src/erase.js';
import { threadOwnerKey } from '../src/thread-owner.js';
import { openStore, type OpenStoreOptions } from '../src/store/open.js';
import { engineOf, type Store } from '../src/store/port.js';
import type { MongoEngine } from '../src/store/mongo-engine.js';
import { tablesOf } from '../src/store/scheduler/installed.js';
import { legacyTableExists, readLegacyPage } from '../src/store/upgrade/legacy.js';
import { upgradeFrom018 } from '../src/store/upgrade/upgrade.js';
import { faultSeams } from './store/faults.js';
import { legacy018 } from './legacy-018.js';
import { LEGS, legIt, TEST_KEY, type Leg } from './store/harness.js';

const usage = (i: number, o: number) => ({ usage: { inputTokens: i, outputTokens: o, totalTokens: i + o }, response: { modelId: 'gpt-4o-mini' } });
const H = 'aaaaaaaaaaaaaaaa';
const XREQ = `xreq:r-a:args-ship-${H}`;

/** The journal keys of the 0.18 world the upgrade moves, and the ones it does not carry. */
const MOVED = [
  'r-a:input', 'r-a:model:0', 'r-a:tool:c-ok', 'r-a:tool:c-mir', 'r-a:proc:__gnl_window_claim:c-mir', XREQ,
  'r-q:input', 'r-q:model:0', 'r-q:tool:c-ask', 'r-q:approval:c-ask',
  'r-plain:input', 'r-plain:model:0', threadOwnerKey('t1'),
];
const MODEL_STEPS: Record<string, unknown> = { 'r-a': {}, 'r-q': {}, 'r-plain': {} };
const UNMOVED = ['r-a:zz-future-family:1', 'zz-app-note'];

/** The 0.18 world, written by `j` (the published 0.18.0's storage class and journal). Its person's secret is `ALICE`. */
async function write018(j: { put(k: string, v: unknown): Promise<void> }, stampFormat: (v: Record<string, unknown>) => unknown, withUnmoved: boolean): Promise<void> {
  await j.put('r-a:input', stampFormat({ prompt: 'p', resourceId: 'alice', threadId: 't1', at: 1_000 }));
  await j.put('r-a:model:0', { ...usage(1, 1), content: [{ type: 'text', text: 'ALICE said something' }] });
  await j.put('r-a:tool:c-ok', { status: 'succeeded', output: 42, argsHash: 'b'.repeat(16), toolName: 'pay', resolvedToolCallIds: ['c-ok'], attempts: 1 });
  await j.put('r-a:tool:c-mir', { status: 'succeeded', output: 7, toolName: 'ship', mirrorOf: XREQ, ranBy: { runId: 'r-a', toolCallId: 'c-mir' }, resolvedToolCallIds: ['c-mir'] });
  await j.put('r-a:proc:__gnl_window_claim:c-mir', { claim: XREQ });
  await j.put(XREQ, { status: 'succeeded', output: 7, argsHash: H, toolName: 'ship', ranBy: { runId: 'r-a', toolCallId: 'c-mir' }, resolvedToolCallIds: ['c-mir'] });
  await j.put('r-q:input', stampFormat({ prompt: 'p', resourceId: 'alice', threadId: 't1', at: 1_100 }));
  await j.put('r-q:model:0', { ...usage(4, 4), content: [{ type: 'text', text: 'ALICE asked' }] });
  await j.put('r-q:tool:c-ask', { status: 'suspended', toolName: 'pay', output: { __gnl_suspend: { toolCallId: 'c-ask', toolName: 'pay', args: { a: 1 }, reason: 'approve', kind: 'approve', needs: 'approve' } } });
  await j.put('r-q:approval:c-ask', { v: 1, decision: true, at: 2_000, actor: 'ops-actor', answeredBy: 'operator:ops', answeredAs: 'staff', grants: 'approve', requestHash: 'abcd' });
  await j.put('r-plain:input', stampFormat({ prompt: 'p', resourceId: 'bob', at: 1_200 }));
  await j.put('r-plain:model:0', { ...usage(2, 2), content: [{ type: 'text', text: 'BOB said something' }] });
  await j.put(threadOwnerKey('t1'), { at: 1, resourceId: 'alice' });
  // What no step carries: a run's family nothing reads, and a key no run owns. (Their presence keeps the renamed
  // 0.18 tables, so the erasure cell is seeded without them: it asks about the journal's rows alone.)
  if (!withUnmoved) return;
  await j.put('r-a:zz-future-family:1', { note: 'kept' });
  await j.put('zz-app-note', { note: 'kept' });
}

function storageOf(o: OpenStoreOptions, path = (o as { path?: string }).path): Storage {
  switch (o.kind) {
    case 'sqlite': return new SqliteStorage(path!);
    case 'postgres': return new PostgresStorage({ connectionString: o.connectionString });
    case 'mysql':
    case 'mariadb': return new MysqlStorage({ connectionString: o.connectionString });
    case 'mongodb': return new MongoStorage({ connectionString: o.connectionString, ...(o.database ? { database: o.database } : {}) });
  }
}

/** The storage class of the PUBLISHED 0.18.0 for the leg's engine (today's classes make only the new store). */
async function oldStorageOf(o: OpenStoreOptions): Promise<any> {
  const old = await legacy018();
  switch (o.kind) {
    case 'sqlite': return new old.SqliteStorage(o.path);
    case 'postgres': return new (await old.load('durable', 'postgres-storage.js')).PostgresStorage({ connectionString: o.connectionString });
    case 'mysql':
    case 'mariadb': return new (await old.load('durable', 'mysql-storage.js')).MysqlStorage({ connectionString: o.connectionString });
    case 'mongodb': return new (await old.load('durable', 'mongo-storage.js')).MongoStorage({ connectionString: o.connectionString, ...(o.database ? { database: o.database } : {}) });
  }
}

interface World {
  /** The options the upgrade is given: the leg's own database, where the 0.18 world is written and upgraded. */
  readonly options: OpenStoreOptions;
  /** A storage class of today over the (upgraded) store. */
  storage(): Storage;
  /** What today's journal read for each run BEFORE the upgrade. */
  readonly was: Record<string, Array<{ key: string; kind: string; value: unknown }>>;
}

const keep: Array<() => void> = [];
afterAll(() => { for (const k of keep.splice(0)) k(); });

async function seed(leg: Leg, withUnmoved = true): Promise<World> {
  const o = { ...(await leg.fresh()).options, hmacKey: TEST_KEY, warn: () => undefined } as OpenStoreOptions;
  // The 0.18 world is written by the published 0.18.0 into the leg's own database and upgraded there (a storage class keeps its
  // store in its database: no side file or side database).
  const options = o;
  const old = await oldStorageOf(options);
  const oldDurable = (await legacy018()).durable;
  const was: World['was'] = {};
  try {
    await old.init?.();
    const j = (await legacy018()).toJournal(old.runs) as any;
    await write018(j, oldDurable.stampFormat, withUnmoved);
    // A run's model steps are the store's only reading now (`withStoreEntries` drops the journal's), so what the 0.18
    // journal said of them is what was written: each run's `model:0`, first, as today's order puts a step's model first.
    for (const r of ['r-a', 'r-q', 'r-plain']) {
      const tools = (await j.readRun(r)).filter((e: any) => e.kind !== 'model');
      was[r] = [{ key: `${r}:model:0`, kind: 'model', value: MODEL_STEPS[r] }, ...tools];
    }
  } finally { await old.close?.(); }
  const had = process.env.GNL_HMAC_KEY;
  process.env.GNL_HMAC_KEY = TEST_KEY;
  keep.push(() => { if (had === undefined) delete process.env.GNL_HMAC_KEY; else process.env.GNL_HMAC_KEY = had; });
  return { options, was, storage: () => storageOf(o) };
}

/** The keys left in the 0.18 journal table (none if the table is gone), read on the raw connection. */
async function journalKeys(options: OpenStoreOptions): Promise<string[]> {
  const s = await openStore(options);
  try {
    const e = engineOf(s);
    if (!(await legacyTableExists(e, 'run_journal'))) return [];
    const out: string[] = [];
    let after: readonly unknown[] | undefined;
    do {
      const page = await readLegacyPage(e, 'run_journal', after, 500);
      out.push(...page.rows.map((r) => String(r.key)));
      after = page.next;
    } while (after);
    return out.sort();
  } finally { await s.close(); }
}

// The text is CANONICAL: a plain object's keys are written in sorted order, at every depth. A MongoDB document's field
// order carries no meaning (the same row written by two paths lists its fields differently); the VALUES are compared.
const show = (v: unknown): string => JSON.stringify(v, (_k, x) => {
  if (typeof x === 'bigint') return String(x);
  if (x && typeof x === 'object' && (x.type === 'Buffer' || x._bsontype === 'Binary' || x instanceof Uint8Array)) return Buffer.from(x.buffer ?? x.data ?? x).toString('hex');
  if (x && typeof x === 'object' && !Array.isArray(x) && Object.getPrototypeOf(x) === Object.prototype) return Object.fromEntries(Object.keys(x).sort().map((k) => [k, x[k]]));
  return x;
});
// Wall-clock: two separately seeded worlds differ in every time they stamped (created_at, admitted_at, asked_at,
// claim_started_at, an `at` inside a record) and in the revision counter; everything else must be equal.
// (`incarnation` is a random id; `schema_migrations` is the upgrade's own bookkeeping, attempts and last error: an interrupted
// run differs there by design, so it is not a fact the store holds.)
const VOLATILE = (k: string) => k === 'rev' || k === 'at' || k === 'incarnation' || k.endsWith('_at');
const CLOCK_IN_TEXT = /\\*"(?:at|[a-zA-Z_]*_at|rev)\\*":\s*(?:\\*")?\d+(?:\\*")?/g;

/** Every row of every table of the store (the 0.18 journal and the erasure's own tables aside), as text, sorted. */
async function dump(options: OpenStoreOptions, only?: readonly string[]): Promise<Record<string, string[]>> {
  const s: Store = await openStore(options);
  try {
    const e = engineOf(s);
    const out: Record<string, string[]> = {};
    for (const table of [...(await tablesOf(e as never))].sort()) {
      if (table === 'run_journal' || table === 'schema_migrations' || (only && !only.includes(table))) continue;
      const rows: Array<Record<string, any>> = e.family === 'sql'
        ? (await e.query(`SELECT * FROM ${e.dialect.table(table)}`, [])).rows as never
        : (await (e as MongoEngine).coll(table).find({}).toArray()).map(({ _id, ...r }: any) => r);
      out[table] = rows.map((r) => show(Object.fromEntries(Object.entries(r).filter(([k]) => !VOLATILE(k)))).replace(CLOCK_IN_TEXT, '')).sort();
    }
    return out;
  } finally { await s.close(); }
}

/** Every row of every table (the 0.18 journal INCLUDED) carrying `tag` as text: what an erasure leaves. */
async function carrying(options: OpenStoreOptions, tags: readonly RegExp[]): Promise<string[]> {
  const s: Store = await openStore(options);
  try {
    const e = engineOf(s);
    const left: string[] = [];
    // Tables the erasure itself writes (receipts, marks, the anonymised audit, tombstones) are not what is left of a person.
    const own = new Set(['erasures', 'subjects', 'audit_log', 'run_tombstones', 'batch_tombstones', 'organizations']);
    const names = new Set(await tablesOf(e as never));
    names.add('run_journal');
    for (const table of [...names].sort()) {
      if (own.has(table)) continue;
      if (table === 'run_journal' && !(await legacyTableExists(e, 'run_journal'))) continue;
      const rows: Array<Record<string, any>> = e.family === 'sql'
        ? (await e.query(`SELECT * FROM ${e.dialect.table(table)}`, [])).rows as never
        : (await (e as MongoEngine).coll(table).find({}).toArray());
      for (const r of rows) { const t = `${table}|${show(r)}`; if (tags.some((x) => x.test(t))) left.push(t); }
    }
    return left;
  } finally { await s.close(); }
}

describe('an upgrade leaves one copy of a 0.18 row: the store\'s', () => {
  for (const leg of LEGS.filter((l) => !l.memory)) {
    legIt(leg, 'every moved journal row is gone after the upgrade, and the store reads the facts the journal did', async () => {
      const w = await seed(leg);
      await upgradeFrom018({ store: w.options });
      const left = await journalKeys(w.options);
      for (const k of MOVED) expect(left, `moved key ${k} is still in the journal`).not.toContain(k);
      const s = await openStore(w.options);
      try {
        // Status, owner, thread: the run's frozen record on the store.
        for (const run of ['r-a', 'r-q']) {
          const owner = await s.admission.runOwnerOf({ orgId: '', runId: run });
          expect(owner.state, run).toBe('owned');
          expect((owner as { record: Record<string, unknown> }).record, run).toMatchObject({ resourceId: 'alice', threadId: 't1' });
        }
        // Each run's entries, in order, and a call's outcome, as the journal read them.
        for (const run of ['r-a', 'r-q', 'r-plain']) {
          const now = await s.steps.readRun({ orgId: '', runId: run });
          expect(now.map((e) => [e.key, e.kind]), run).toEqual(w.was[run]!.map((e) => [e.key, e.kind]));
          for (const [n, e] of w.was[run]!.entries()) {
            if (e.kind !== 'tool') continue; // a model step's key and kind are asked above; its value is the store's own shape
            const { mirrorOf: _m, _v, ...fields } = e.value as Record<string, unknown>;
            expect(now[n]!.value, e.key).toMatchObject(fields);
          }
        }
        expect(await s.toolCalls.readWindow({ orgId: '', key: { scopeKind: 'request', scopeId: 'r-a', toolName: 'ship', digest: H } })).toMatchObject({ state: 'succeeded', result: 7 });
        expect(await s.toolCalls.readQuestions({ orgId: '', runId: 'r-q', callAddress: 'r-q:tool:c-ask' })).toMatchObject([{ questionId: 'c-ask', kind: 'approve', status: 'answered', decision: true }]);
      } finally { await s.close(); }
    }, undefined, 180_000);

    legIt(leg, 'a row the upgrade did not move stays in the journal', async () => {
      const w = await seed(leg);
      await upgradeFrom018({ store: w.options });
      const left = await journalKeys(w.options);
      for (const k of UNMOVED) expect(left, `unmoved key ${k} must stay`).toContain(k);
    }, undefined, 180_000);

    legIt(leg, 'an upgrade that stops after copying and before deleting, run again, leaves one store copy and no moved journal row', async () => {
      const w = await seed(leg);
      // The uninterrupted upgrade, on its own copy of the world, is the answer.
      const clean = await seed(leg);
      const f0 = faultSeams();
      await upgradeFrom018({ store: { ...clean.options, seams: { faults: f0.seams } } as OpenStoreOptions });
      const want = await dump(clean.options);
      // The statements of the upgrade that delete from the 0.18 journal (none: nothing deletes, the cell is red).
      const deletes = f0.statements.filter((x) => /delete/i.test(x.text) && x.text.includes('run_journal'));
      expect(deletes.length, 'the upgrade has no statement that deletes a moved row from the journal').toBeGreaterThan(0);
      let tried = 0;
      for (const d of deletes) {
        for (const kind of ['throw', 'throw-after'] as const) {
          const again = tried++ === 0 ? w : await seed(leg);
          const f = faultSeams([{ operation: d.operation, statement: d.n, mode: { kind } }]);
          await expect(upgradeFrom018({ store: { ...again.options, seams: { faults: f.seams } } as OpenStoreOptions }), `${kind} at ${d.operation}#${d.n}`).rejects.toThrow();
          await upgradeFrom018({ store: again.options });
          expect(await dump(again.options), `${kind} at ${d.operation}#${d.n}: one copy, the facts of an uninterrupted upgrade`).toEqual(want);
          const left = await journalKeys(again.options);
          for (const k of MOVED) expect(left, `${kind} at ${d.operation}#${d.n}: moved key ${k}`).not.toContain(k);
          for (const k of UNMOVED) expect(left, `${kind} at ${d.operation}#${d.n}: unmoved key ${k}`).toContain(k);
        }
      }
    }, undefined, 600_000);

    legIt(leg, 'a person erased after the upgrade leaves nothing in any table, the 0.18 journal\'s included', async () => {
      const w = await seed(leg, false);
      await upgradeFrom018({ store: w.options });
      const person = [/ALICE/, /"(?:subject_id|owner_subject_id|resource_id|resourceId)":"alice"/, /"alice"/];
      const bob = [/BOB said/];
      const bobBefore = (await carrying(w.options, bob)).length;
      expect(bobBefore, 'the other person is in the store').toBeGreaterThan(0);
      const storage = w.storage();
      try { await eraseSubject(storage, 'alice'); } finally { await storage.close?.(); }
      expect(await carrying(w.options, person)).toEqual([]);
      // Nothing of anyone else: bob's rows are all still there.
      expect((await carrying(w.options, bob)).length).toBe(bobBefore);
    }, undefined, 180_000);
  }
});
