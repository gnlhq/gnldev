// THE STEP `legacy-suggestions` (B5-S4). A 0.18 store kept suggestions, lessons, a run's lessons freeze and its learning
// memo as journal keys; the upgrade carries them to the store's rows, on every engine that can hold a 0.18 world:
//  1. a suggestion (with its decision claim, evidence, taint, vector), a lesson (personal and organization's), a
//     freeze (of a run, and of one never born) and a memo are the same facts on the store;
//  2. a record the store cannot hold is not carried, is listed under `dropped`, and is deleted with the moved ones;
//  3. a second run of the step changes nothing;
//  4. after `legacy-journal-delete` no `sugg:` / `lesson:` / freeze / memo key remains in the journal.
import { describe, expect, it, afterAll } from 'vitest';
import { stampFormat } from '../../../src/format.js';
import { legacy018 } from '../../legacy-018.js';
import { openStore, type OpenStoreOptions } from '../../../src/store/open.js';
import { engineOf, type Store } from '../../../src/store/port.js';
import type { MongoEngine } from '../../../src/store/mongo-engine.js';
import { tablesOf } from '../../../src/store/scheduler/installed.js';
import { legacyTableExists, readLegacyPage } from '../../../src/store/upgrade/legacy.js';
import { moveLegacySuggestions } from '../../../src/store/upgrade/suggestions.js';
import { STORE_UPGRADE_STEPS } from '../../../src/store/upgrade/names.js';
import { upgradeFrom018 } from '../../../src/store/upgrade/upgrade.js';
import { personalLessonKey, orgLessonKey } from '../../../src/store/system/rules.js';
import { LEGS, legIt, TEST_KEY, type Leg } from '../harness.js';

const T = 180_000;
const VEC = Buffer.from(new Float32Array([1, 0, 0.5]).buffer).toString('base64');
const DAY = 86_400_000;

/** The 0.18 suggestion/lesson keys the world holds, and the ones the store cannot hold (listed as dropped). */
const DROPPED = ['sugg:sg-bad', 'sugg:sg-bad:decision', 'sugg:sg-gone:decision', 'lesson:res:nocolon', 'lesson:res:ayse:sg-v2', 'r-ghost:sugg:gen', 'r-b:cfg:lessons'];

async function write018(j: { put(k: string, v: unknown): Promise<void> }): Promise<void> {
  await j.put('r-a:input', stampFormat({ prompt: 'p', resourceId: 'ayse', threadId: 't1', at: 1_000 }));
  await j.put('r-b:input', stampFormat({ prompt: 'p', resourceId: 'bob', at: 1_100 }));
  // sg-1: still `pending` in its record, decided by its claim (0.18's decide repaired the flip on its next call).
  await j.put('sugg:sg-1', {
    v: 1, id: 'sg-1', type: 'memory-lesson', scope: 'personal', resourceId: 'ayse', status: 'pending', rule: 'ayse rule', mechanism: 'because',
    evidence: [
      { runId: 'r-a', resourceId: 'ayse', threadId: 't1', at: 2_000 },
      { runId: 'r-b', resourceId: 'ayse', at: 2_000 + DAY, tainted: true },
      { runId: 'r-a', resourceId: 'ayse', at: 3_000 }, // the same run again: one row per run, the first kept
    ],
    at: 2_000,
  });
  await j.put('sugg:sg-1:decision', { approve: true, by: 'op', at: 5_000 });
  await j.put('sugg:sg-2', {
    v: 1, id: 'sg-2', type: 'memory-lesson', scope: 'personal', resourceId: 'bob', status: 'rejected', rule: 'bob rule', mechanism: 'because', vecB64: VEC, embedModelId: 'emb-1',
    evidence: [{ runId: 'r-b', resourceId: 'bob', at: 2_100 }], at: 2_100, decidedAt: 6_000, decidedBy: 'op2',
  });
  await j.put('sugg:sg-org', {
    v: 1, id: 'sg-org', type: 'memory-lesson', scope: 'org', status: 'approved', rule: 'org rule', mechanism: 'because',
    evidence: [{ runId: 'sg-1', sourceSuggestionId: 'sg-1', resourceId: 'ayse', at: 7_000 }], at: 7_000, decidedAt: 8_000, decidedBy: 'admin',
  });
  await j.put('lesson:res:ayse:sg-1', { v: 1, id: 'sg-1', rule: 'ayse rule', mechanism: 'because', fromSuggestion: 'sg-1', scope: 'personal', resourceId: 'ayse', at: 5_000, effectiveEvidence: 2 });
  await j.put('lesson:org:sg-org', { v: 1, id: 'sg-org', rule: 'org rule', mechanism: 'because', fromSuggestion: 'sg-org', scope: 'org', at: 8_000, effectiveEvidence: 1 });
  await j.put('r-a:cfg:lessons', { ids: ['lesson:res:ayse:sg-1', 'lesson:org:sg-org'], text: 'BLOCK' });
  await j.put('r-orphan:cfg:lessons', { ids: [], text: '' }); // a freeze whose run was never born
  await j.put('r-a:sugg:gen', { suggId: 'sg-1', merged: true });
  await j.put('r-b:sugg:gen', { suggId: null, pending: true });
  // What the store cannot hold.
  await j.put('sugg:sg-bad', { v: 1, id: 'sg-bad', scope: 'weird', status: 'pending', rule: 'x', mechanism: 'y', evidence: [], at: 1 });
  await j.put('sugg:sg-bad:decision', { approve: true, at: 2 });
  await j.put('sugg:sg-gone:decision', { approve: false, by: 'who', at: 3 }); // a claim whose suggestion is gone
  await j.put('lesson:res:nocolon', { v: 1, id: 'x', rule: 'r', mechanism: 'm', at: 1 });
  await j.put('lesson:res:ayse:sg-v2', { v: 2, id: 'sg-v2', rule: 'r', mechanism: 'm', at: 1 });
  await j.put('r-ghost:sugg:gen', { suggId: 'sg-1', merged: false }); // a memo whose run is not in the store
  await j.put('r-b:cfg:lessons', { ids: 'not-a-list', text: 4 }); // no 0.18 frozen block
}

/** The PUBLISHED 0.18 storage class of the engine over the database `o` names; today's classes make only the new store. */
async function storageOn(old: Awaited<ReturnType<typeof legacy018>>, o: OpenStoreOptions): Promise<any> {
  let s: any;
  switch (o.kind) {
    case 'sqlite': s = new old.SqliteStorage(o.path); break;
    case 'postgres': s = new ((await old.load('durable', 'postgres-storage.js')).PostgresStorage)({ connectionString: o.connectionString }); break;
    case 'mysql':
    case 'mariadb': s = new ((await old.load('durable', 'mysql-storage.js')).MysqlStorage)({ connectionString: o.connectionString }); break;
    case 'mongodb': s = new ((await old.load('durable', 'mongo-storage.js')).MongoStorage)({ connectionString: o.connectionString, ...(o.database ? { database: o.database } : {}) }); break;
  }
  await s.init?.();
  return s;
}

const keep: Array<() => void> = [];
afterAll(() => { for (const k of keep.splice(0)) k(); });

async function seed(leg: Leg): Promise<OpenStoreOptions> {
  const o = { ...(await leg.fresh()).options, hmacKey: TEST_KEY, warn: () => undefined } as OpenStoreOptions;
  const old = await legacy018();
  const w = await storageOn(old, o);
  try {
    await write018(old.toJournal(w.runs) as never);
  } finally { await w.close?.(); }
  const had = process.env.GNL_HMAC_KEY;
  process.env.GNL_HMAC_KEY = TEST_KEY;
  keep.push(() => { if (had === undefined) delete process.env.GNL_HMAC_KEY; else process.env.GNL_HMAC_KEY = had; });
  return o;
}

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

const show = (v: unknown): string => JSON.stringify(v, (_k, x) => {
  if (typeof x === 'bigint') return String(x);
  if (x && typeof x === 'object' && (x.type === 'Buffer' || x._bsontype === 'Binary' || x instanceof Uint8Array)) return Buffer.from(x.buffer ?? x.data ?? x).toString('hex');
  return x;
});
const TABLES = ['suggestions', 'suggestion_evidence', 'person_records', 'ext_records', 'run_details', 'runs'];

/** Every row of the tables the step writes, as text, sorted, nothing left out (a second run must change none of it). */
async function dump(s: Store): Promise<Record<string, string[]>> {
  const e = engineOf(s);
  const present = new Set(await tablesOf(e as never));
  const out: Record<string, string[]> = {};
  for (const table of TABLES) {
    if (!present.has(table)) continue;
    const rows: Array<Record<string, unknown>> = e.family === 'sql'
      ? (await e.query(`SELECT * FROM ${e.dialect.table(table)}`, [])).rows as never
      : (await (e as MongoEngine).coll(table).find({}).toArray()).map(({ _id, ...r }: any) => r);
    out[table] = rows.map((r) => show(r)).sort();
  }
  return out;
}

const detailOf = (report: { steps: ReadonlyArray<{ step: string; detail?: Record<string, unknown> }> }) => report.steps.find((x) => x.step === 'legacy-suggestions')!.detail as Record<string, any>;
const UPTO = STORE_UPGRADE_STEPS.slice(0, STORE_UPGRADE_STEPS.indexOf('legacy-suggestions') + 1);

describe('the step legacy-suggestions carries suggestions, lessons, freezes and memos onto the store', () => {
  for (const leg of LEGS.filter((l) => !l.memory)) {
    legIt(leg, 'the store reads the suggestions, lessons, freezes and memos the journal held; what it cannot hold is dropped and listed', async () => {
      const options = await seed(leg);
      const report = await upgradeFrom018({ store: options });
      expect(detailOf(report)).toMatchObject({ suggestions: 3, evidence: 4, lessons: 2, freezes: 2, memos: 2, existed: 0 });
      expect([...detailOf(report).dropped].sort()).toEqual([...DROPPED].sort());
      const s = await openStore(options);
      try {
        const sys = s.system;
        const at = { orgId: '' };
        // sg-1: pending in its record, approved by its claim; evidence one row per run, the tainted one kept tainted.
        const sg1 = await sys.getSuggestion({ ...at, suggId: 'sg-1' });
        expect(sg1).toMatchObject({ id: 'sg-1', scope: 'personal', resourceId: 'ayse', status: 'approved', decidedBy: 'op', decidedAt: 5_000, rule: 'ayse rule', mechanism: 'because', at: 2_000 });
        expect(sg1!.evidence.map((e) => [e.runId, e.tainted === true, e.at])).toEqual([['r-a', false, 2_000], ['r-b', true, 2_000 + DAY]]);
        // sg-2: rejected in its record, its decision and its vector kept.
        const sg2 = await sys.getSuggestion({ ...at, suggId: 'sg-2' });
        expect(sg2).toMatchObject({ status: 'rejected', decidedBy: 'op2', decidedAt: 6_000, resourceId: 'bob', embedModelId: 'emb-1', vecB64: VEC });
        // The organization's: its evidence names the source suggestion, not a run.
        const org = await sys.getSuggestion({ ...at, suggId: 'sg-org' });
        expect(org).toMatchObject({ scope: 'org', status: 'approved', decidedBy: 'admin' });
        expect(org!.evidence).toMatchObject([{ sourceSuggestionId: 'sg-1', resourceId: 'ayse' }]);
        expect(await sys.getSuggestion({ ...at, suggId: 'sg-bad' })).toBeUndefined();
        // Lessons: the person's and the organization's, whole.
        const lessons = await sys.lessons({ ...at, subjectId: 'ayse' });
        expect(lessons.map((l) => l.key).sort()).toEqual([personalLessonKey('ayse', 'sg-1'), orgLessonKey('sg-org')].sort());
        expect(lessons.find((l) => l.key === personalLessonKey('ayse', 'sg-1'))).toMatchObject({ rule: 'ayse rule', fromSuggestion: 'sg-1', effectiveEvidence: 2 });
        expect(await sys.lessons({ ...at, subjectId: 'bob' }).then((l) => l.map((x) => x.key))).toEqual([orgLessonKey('sg-org')]);
        // The freeze: a run's, and the orphan's (a freeze whose run was never born); the unreadable block is not carried.
        expect(await sys.readFrozenLessons({ ...at, runId: 'r-a' })).toEqual({ ids: ['lesson:res:ayse:sg-1', 'lesson:org:sg-org'], text: 'BLOCK' });
        expect(await sys.readFrozenLessons({ ...at, runId: 'r-orphan' })).toEqual({ ids: [], text: '' });
        expect(await sys.readFrozenLessons({ ...at, runId: 'r-b' })).toBeUndefined();
        // The memo.
        expect(await sys.readMemo({ ...at, runId: 'r-a' })).toEqual({ state: 'found', suggId: 'sg-1', merged: true });
        expect(await sys.readMemo({ ...at, runId: 'r-b' })).toEqual({ state: 'pending' });
      } finally { await s.close(); }
    }, undefined, T);

    legIt(leg, 'a second run of the step changes nothing', async () => {
      const options = await seed(leg);
      await upgradeFrom018({ store: options, only: [...UPTO] });
      const s = await openStore(options);
      try {
        const before = await dump(s);
        expect(before.suggestions!.length).toBe(3);
        const again = await moveLegacySuggestions(engineOf(s));
        expect(again).toMatchObject({ suggestions: 0, evidence: 0, lessons: 0, freezes: 0, memos: 0 });
        expect(again.existed).toBeGreaterThan(0);
        expect(await dump(s)).toEqual(before);
      } finally { await s.close(); }
      // The whole upgrade after the step's own: the rows are the same.
      const kept = await dumpAfter(options);
      await upgradeFrom018({ store: options });
      expect(await dumpAfter(options)).toEqual(kept);
    }, undefined, T);

    legIt(leg, 'after legacy-journal-delete no sugg:, lesson:, freeze or memo key remains in the journal', async () => {
      const options = await seed(leg);
      // The keys were there before the upgrade (an empty list after it must not be a world that never held them).
      const old = await legacy018();
      const w = await storageOn(old, options);
      let held: string[];
      try { held = (await old.toJournal(w.runs).listKeys('')) as string[]; } finally { await w.close?.(); }
      expect(held.filter((k) => /^(sugg|lesson):/.test(k) || /:cfg:lessons$/.test(k) || /:sugg:gen$/.test(k)).length).toBeGreaterThan(0);
      await upgradeFrom018({ store: options });
      const left = await journalKeys(options);
      const mine = left.filter((k) => /^(sugg|lesson):/.test(k) || /:cfg:lessons$/.test(k) || /:sugg:gen$/.test(k));
      expect(mine).toEqual([]);
    }, undefined, T);
  }
});

async function dumpAfter(options: OpenStoreOptions) {
  const s = await openStore(options);
  try { return await dump(s); } finally { await s.close(); }
}
