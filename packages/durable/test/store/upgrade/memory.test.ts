// THE UPGRADE OF CONVERSATION AND MEMORY (plan A15, "A15d"; the owner's test policy: one test per record SHAPE): a 0.18
// store written through today's own SqliteStorage (its memory, vector and cache stores, and its journal), upgraded by
// the new module, read back through the new store's reads (`store.memory`, `store.system`) and compared with today's
// answers on the same store. Then a kill at every statement of each step this file covers resumes to the same rows.
// SQLite; the other engines run these on the servers. Plus the two A15c rulings (a bare "no", `deferred`).
import { describe, expect, it } from 'vitest';
import { stampFormat } from '../../../src/format.js';
import { deserialize } from '../../../src/serialize.js';
import type { SqliteStorage } from '../../../src/sqlite-storage.js';
import { legacy018 } from '../../legacy-018.js';
import { VECTOR_DOCUMENT_KEY, OBSERVATION_VECTOR_KEY } from '../../../src/storage.js';
import { OM_VECTOR_SOURCE } from '../../../src/memory.js';
import { upgradeFrom018 } from '../../../src/store/upgrade/upgrade.js';
import { basic018, appendLog018, semanticLogKey018 } from './fixtures/memory-log-0.18.js';
import { faultSeams } from '../faults.js';
import { checksumOf, cloneFile, DatabaseSync, openNew, sqliteOptions, write018 } from './fixture.js';

const msg = (role: string, text: string, ts: number) => ({ role, text, ts, message: { role, content: text, at: new Date(ts) } });
const E = [1, 0, 0];

/** The 0.18 world of conversation and memory, written through today's stores and journal. */
const world = async () => withEmptyNamespace(await write018(async (j, st) => {
  const m = st.memory as any;
  // t1: alice's thread (her owner record and her row), her run's two halves, bob's run's half (another person's: not
  // carried), an explicit-position import; observations with a duplicate number and a reflection; the counters; the taint.
  await j.put('r-a:input', stampFormat({ prompt: 'hi', resourceId: 'alice', threadId: 't1' }));
  await j.put('r-b:input', stampFormat({ prompt: 'x', resourceId: 'bob', threadId: 't1' }));
  await j.put('r-a:approval:c-old', false); // a bare boolean "no" (an approval row older than ApprovalRecord)
  await j.put('r-a:approval:c-new', { v: 1, decision: false, at: 5_000 }); // a record without `answeredAs`
  await j.put('thread:t1:owner', { at: 900, resourceId: 'alice' });
  await m.upsertThread({ id: 't1', resourceId: 'alice', title: 'Plans', metadata: { tag: 'a' }, createdAt: 1_000, updatedAt: 1_500 });
  await m.appendMessagesOnce('t1', [msg('user', 'hello', 1_100)], 'mem-user-appended:r-a');
  await m.appendMessagesOnce('t1', [msg('assistant', 'hi there', 1_200), msg('assistant', 'more', 1_201)], 'mem-appended:r-a');
  await m.appendMessagesOnce('t1', [msg('user', 'bobs words', 1_300)], 'mem-user-appended:r-b');
  await m.appendMessagesOnce('t1', [{ ...msg('user', 'imported', 1_400), seq: 10 }], 'import-key-1');
  await m.putObservations('t1', [
    { id: 'obs-0', text: 'first', createdAt: 2_000, sourceIds: ['0', '1'], level: 0, fromSeq: 0, toSeq: 1, threadId: 't1', condensed: true },
    { id: 'obs-0', text: 'dup', createdAt: 2_100, sourceIds: ['2'], level: 0, fromSeq: 2, toSeq: 2, threadId: 't1', condensed: true },
    { id: 'obs-r0', text: 'reflected', createdAt: 2_200, sourceIds: ['obs-0', 'obs-0'], level: 1, fromSeq: 0, toSeq: 2, threadId: 't1' },
  ]);
  await j.put('om:t1:observedSeq', 2);
  await j.put('om:t1:observeSeq', 1);
  await j.put('om:t1:reflectSeq', 0);
  // The observation vector today's builder wrote for `obs-0` (the deterministic id: the later duplicate's text).
  await st.vectors.upsert([{ id: 'om:t1:0:0', text: 'dup', embedding: E, metadata: { source: OM_VECTOR_SOURCE, threadId: 't1', level: 0, fromSeq: 2, toSeq: 2, [OBSERVATION_VECTOR_KEY]: 'obs-0' } } as never]);
  await j.put('thread:t1:taint', { at: 3_000, toolCallId: 'c-1', toolName: 'fetch', source: 'tool', reason: 'untrusted' });
  await j.put('thread:t1:taintProv', { hashes: ['h1', 'h2'] });
  // An organization's thread (its owner record is the organization's: U-5 (1)).
  await j.put('org:acme:thread:support:owner', { at: 900, resourceId: 'carol' });
  await m.upsertThread({ id: 'org:acme:support', resourceId: 'carol', createdAt: 1_000, updatedAt: 1_000 });
  await m.appendMessagesOnce('org:acme:support', [msg('user', 'acme hello', 1_100)], 'mem-user-appended:r-acme');
  // A root thread under an `org:` id with no record (U-5 (3), undecided), with its working memory.
  await m.upsertThread({ id: 'org:zeta:old', resourceId: 'dave', createdAt: 800, updatedAt: 800 });
  await m.appendMessages('org:zeta:old', [msg('user', 'zeta', 810)]);
  await m.setWorkingMemory('thread:org:zeta:old', { note: 'zeta wm' });
  // A thread only its messages name (no row, no record): anonymous; one with the seen mark.
  await m.appendMessages('loose', [msg('user', 'orphan', 700)]);
  await j.put('thread:seen1:seen', { at: 600, ownerKind: 'unknown', backfilled: true });
  await m.upsertThread({ id: 'seen1', resourceId: '', createdAt: 600, updatedAt: 650 });
  // Vectors: no namespace, the namespace '', an organization's (owned, shared), a document's.
  await st.vectors.upsert([{ id: 'v-none', text: 'none', embedding: E, metadata: { [VECTOR_DOCUMENT_KEY]: 'doc-a', source: 'rag' } } as never]);
  await st.vectors.upsert([{ id: 'org:acme:v-1', text: 'acme', embedding: E, namespace: 'org:acme', owner: 'carol', shared: true, __gnlVectorPartition: 'org:acme' } as never]).catch(async () => {
    // The root store refuses an `org:` namespace from a call without the organization's grant; the grant's symbol.
    const { VECTOR_PARTITION } = await import('../../../src/storage.js');
    await st.vectors.upsert([{ id: 'org:acme:v-1', text: 'acme', embedding: E, namespace: 'org:acme', owner: 'carol', shared: true, [VECTOR_PARTITION]: 'org:acme' } as never]);
  });
  // The journal-kept memories: BasicMemory's log and working memory, SemanticMemory's log (written by the frozen 0.18
  // `appendToJournalLog` fixture), and an organization's BasicMemory thread.
  await basic018(j).append('basic1', [{ role: 'user', content: 'basic hello' }, { role: 'assistant', content: 'basic reply' }], 'mem-appended:r-basic');
  await basic018(j).setWorkingMemory('basic1', 'basic wm');
  await appendLog018(j, semanticLogKey018('sem1'), [{ message: { role: 'user', content: 'sem hello' }, text: 'sem hello', embedding: [0.5, 0.5], metadata: { k: 1 } }]);
  await basic018((await legacy018()).withOrg(j, 'acme')).append('notes', [{ role: 'user', content: 'acme basic' }]);
  // The cache: the root's (no lifetime) and an organization's (a lifetime).
  await st.cache.set('k1', { a: 1 });
  await st.cache.set('org:acme:k2', [1, 2], { ttlMs: 3_600_000 });
}));

/** A vector under the namespace `''`: today's writer refuses it (`vectorWriteBatch`), an earlier version's row holds it. */
function withEmptyNamespace(path: string): string {
  const db = new DatabaseSync(path);
  try { db.prepare(`INSERT INTO gnl_vectors (id, text, embedding, metadata, namespace, owner, shared, created_at) VALUES ('v-empty', 'empty', '[0,1,0]', NULL, '', NULL, NULL, 500)`).run(); } finally { db.close(); }
  return path;
}

const detail = (report: Awaited<ReturnType<typeof upgradeFrom018>>, step: string) => report.steps.find((x) => x.step === step)!.detail as Record<string, any>;
function rows(path: string, sql: string, ...p: unknown[]): Array<Record<string, any>> {
  const db = new DatabaseSync(path);
  try { return db.prepare(sql).all(...(p as never[])) as never; } finally { db.close(); }
}
/** The 0.18 file read through the PUBLISHED 0.18 storage (today's storage refuses a 0.18 file until `upgrade()`). */
async function today<T>(path: string, f: (st: SqliteStorage) => Promise<T>): Promise<T> {
  const st = new (await legacy018()).SqliteStorage(path) as SqliteStorage;
  try { return await f(st); } finally { await st.close(); }
}

describe('the upgrade from 0.18: conversation and memory (SQLite)', () => {
  it('A THREAD WITH ITS OWNER RECORD: the record as getThread and threadOwnership read it, updated_at carried, the taint on the row', async () => {
    const path = await world();
    const was = await today(path, (st) => st.memory.getThread('t1'));
    await upgradeFrom018({ store: sqliteOptions(path) });
    const s = await openNew(path);
    const { deletedAt: _d, ...rec } = was as any;
    expect(await s.memory.getThread({ orgId: '', threadId: 't1' })).toEqual(rec);
    expect(await s.memory.threadOwnership({ orgId: '', threadId: 't1' })).toEqual({ exists: true, owner: 'alice' });
    const [t] = rows(path, `SELECT owner_kind, owner_subject_id, owner_backfilled, taint_at, taint_source, taint_tool_call_id, taint_tool_name, taint_reason, taint_prov, taint_prov_overflow FROM gnl_threads WHERE thread_id = 't1'`);
    expect(t).toEqual({ owner_kind: 'user', owner_subject_id: 'alice', owner_backfilled: 0, taint_at: 3_000, taint_source: 'tool', taint_tool_call_id: 'c-1', taint_tool_name: 'fetch', taint_reason: 'untrusted', taint_prov: '["h1","h2"]', taint_prov_overflow: 0 });
  });

  it('THE MESSAGES AND BATCHES: renumbered +1, another person\'s batch not carried, an import kept with no range, run_id from the batch', async () => {
    const path = await world();
    const was = await today(path, async (st) => (await st.memory.getMessages('t1', { limit: 100 })).items);
    const report = await upgradeFrom018({ store: sqliteOptions(path) });
    const s = await openNew(path);
    const page = await s.memory.getMessagesPage({ orgId: '', threadId: 't1', limit: 50 });
    // `content` is an opaque payload (PL132): today's superjson value read back through the payload codec (a Date inside stays a Date).
    const kept = was.filter((m: any) => m.text !== 'bobs words').map((m: any) => ({ seq: m.seq + 1, role: m.role, text: m.text, ts: m.ts, message: m.message }));
    expect(page.items.map((m) => ({ seq: m.seq, role: m.role, text: m.text, ts: m.ts, message: m.message })).reverse()).toEqual(kept);
    expect(rows(path, `SELECT seq, run_id FROM gnl_messages WHERE thread_id = 't1' ORDER BY seq`)).toEqual([{ seq: 1, run_id: 'r-a' }, { seq: 2, run_id: 'r-a' }, { seq: 3, run_id: 'r-a' }, { seq: 11, run_id: null }]);
    expect(rows(path, `SELECT kind, batch_key, seq_from, seq_to, finished_at IS NOT NULL AS fin, dest_owner_kind FROM gnl_message_batches WHERE thread_id = 't1' ORDER BY batch_key`)).toEqual([
      { kind: 'import', batch_key: 'import-key-1', seq_from: null, seq_to: null, fin: 1, dest_owner_kind: 'user' },
      { kind: 'turn', batch_key: 'mem-appended:r-a', seq_from: 2, seq_to: 3, fin: 0, dest_owner_kind: null },
      { kind: 'turn', batch_key: 'mem-user-appended:r-a', seq_from: 1, seq_to: 1, fin: 0, dest_owner_kind: null },
    ]);
    expect(rows(path, `SELECT next_seq FROM gnl_threads WHERE thread_id = 't1'`)[0]!.next_seq).toBe(12);
    expect(detail(report, 'legacy-threads')).toMatchObject({ droppedBatches: 1, droppedMessages: 1 });
  });

  it('THE OBSERVATIONS (U-7, MC5, MD2): pos from the array, a duplicate renumbered, a reflection\'s sources resolved, the counters lifted, the vector to the row whose text it holds', async () => {
    const path = await world();
    const was = await today(path, (st) => st.memory.getObservations('t1'));
    const report = await upgradeFrom018({ store: sqliteOptions(path) });
    const s = await openNew(path);
    const now = await s.memory.getObservations({ orgId: '', threadId: 't1' });
    expect(now.map((o) => o.text)).toEqual(was.map((o) => o.text));
    expect(now.map((o) => ({ id: o.id, sourceIds: o.sourceIds, fromSeq: o.fromSeq, toSeq: o.toSeq, condensed: o.condensed ?? false }))).toEqual([
      { id: 'obs-0', sourceIds: ['1', '2'], fromSeq: 1, toSeq: 2, condensed: true },
      { id: 'obs-1', sourceIds: ['3'], fromSeq: 3, toSeq: 3, condensed: true },
      // TA8: each `obs-0` names the latest row of that id before the reflection: the renumbered one.
      { id: 'obs-r0', sourceIds: ['obs-1', 'obs-1'], fromSeq: 1, toSeq: 3, condensed: false },
    ]);
    expect(await s.memory.omState({ orgId: '', threadId: 't1' })).toMatchObject({ observedSeq: 3, observeSeq: 2, reflectSeq: 1, nextPos: 3 });
    expect(rows(path, `SELECT level, seq, vector_state FROM gnl_observations WHERE thread_id = 't1' ORDER BY pos`)).toEqual([{ level: 0, seq: 0, vector_state: 'pending' }, { level: 0, seq: 1, vector_state: 'done' }, { level: 1, seq: 0, vector_state: 'pending' }]);
    const [v] = await s.memory.queryVectors({ orgId: '', embedding: E, threadId: 't1' });
    expect(v).toMatchObject({ id: 'om:t1:0:1', text: 'dup', metadata: { [OBSERVATION_VECTOR_KEY]: 'obs-1', threadId: 't1' } });
    expect(v!.owner).toBeUndefined();
    expect(detail(report, 'legacy-threads')).toMatchObject({ renumbered: 1, liftedCounters: 2, droppedVectors: [], clampedObserved: [] });
    expect(detail(report, 'legacy-vectors')).toMatchObject({ observationVectors: 1 });
  });

  it('U-5 AND THE OWNERS: an organization\'s thread its own, an undecided root thread as legacy-<id> (its working memory with it), a messages-only thread and a seen one anonymous', async () => {
    const path = await world();
    const report = await upgradeFrom018({ store: sqliteOptions(path) });
    const s = await openNew(path);
    expect(await s.memory.getThread({ orgId: 'acme', threadId: 'support' })).toMatchObject({ id: 'support', resourceId: 'carol' });
    expect((await s.memory.getMessagesPage({ orgId: 'acme', threadId: 'support' })).items.map((m) => m.text)).toEqual(['acme hello']);
    expect(await s.memory.getThread({ orgId: 'zeta', threadId: 'old' })).toBeUndefined();
    expect(await s.memory.getThread({ orgId: '', threadId: 'legacy-org:zeta:old' })).toMatchObject({ id: 'legacy-org:zeta:old', resourceId: 'dave' });
    expect(await s.memory.getWorkingMemory({ orgId: '', key: 'thread:legacy-org:zeta:old' })).toEqual({ note: 'zeta wm' });
    expect(await s.memory.threadOwnership({ orgId: '', threadId: 'loose' })).toEqual({ exists: true, staffClaimed: false });
    expect(await s.memory.threadOwnership({ orgId: '', threadId: 'seen1' })).toEqual({ exists: true, staffClaimed: false });
    expect(detail(report, 'legacy-threads')).toMatchObject({ legacyRenamed: ['org:zeta:old'], undecided: ['org:zeta:old'], threads: 8 });
  });

  it('THE VECTORS (PL95e) AND THE CACHE: no namespace and \'\' kept apart, an organization\'s namespace as org_id, the owner and the document; a cache entry\'s text as today reads it', async () => {
    const path = await world();
    const was = await today(path, async (st) => ({ k1: await st.cache.get('k1'), k2: await st.cache.get('org:acme:k2') }));
    await upgradeFrom018({ store: sqliteOptions(path) });
    const s = await openNew(path);
    expect(rows(path, `SELECT org_id, vector_id, namespace, subject_id, shared, doc, source FROM gnl_vectors WHERE thread_id IS NULL ORDER BY org_id, vector_id`)).toEqual([
      { org_id: '', vector_id: 'v-empty', namespace: '', subject_id: null, shared: 0, doc: null, source: null },
      { org_id: '', vector_id: 'v-none', namespace: null, subject_id: null, shared: 0, doc: 'doc-a', source: 'rag' },
      { org_id: 'acme', vector_id: 'v-1', namespace: null, subject_id: 'carol', shared: 1, doc: null, source: null },
    ]);
    expect((await s.memory.queryVectors({ orgId: 'acme', embedding: E, visibleTo: 'zoe' })).map((v) => v.id)).toEqual(['v-1']);
    expect(deserialize((await s.system.cacheGet({ orgId: '', key: 'k1' }))!)).toEqual(was.k1);
    expect(deserialize((await s.system.cacheGet({ orgId: 'acme', key: 'k2' }))!)).toEqual(was.k2);
  });

  it('A15c RULINGS: a bare "no" and a "no" without answeredAs are denials read as today\'s grantOf reads the absent field; legacy-runs defers none of the later steps\' records', async () => {
    const path = await world();
    const report = await upgradeFrom018({ store: sqliteOptions(path) });
    expect(rows(path, `SELECT call_address, denied_by, denied_as, at FROM gnl_call_denials ORDER BY call_address`)).toEqual([
      { call_address: 'r-a:tool:c-new', denied_by: null, denied_as: 'staff', at: 5_000 },
      { call_address: 'r-a:tool:c-old', denied_by: null, denied_as: 'staff', at: expect.any(Number) },
    ]);
    expect(detail(report, 'legacy-runs').deferred).toEqual({});
  });

  it('A CLOSED THREAD (two people\'s runs, MC1) and a stale observed position (MC5 (a)): staff-claimed, every person\'s batch dropped, an anonymous run\'s kept, the position clamped', async () => {
    const path = await write018(async (j, st) => {
      const m = st.memory as any;
      await j.put('r-x:input', stampFormat({ prompt: 'p', resourceId: 'xena', threadId: 'shared' }));
      await j.put('r-y:input', stampFormat({ prompt: 'p', resourceId: 'yuri', threadId: 'shared' }));
      await j.put('r-z:input', stampFormat({ prompt: 'p', threadId: 'shared' }));
      await m.upsertThread({ id: 'shared', resourceId: '', createdAt: 100, updatedAt: 100 });
      await m.appendMessagesOnce('shared', [msg('user', 'xena', 110)], 'mem-user-appended:r-x');
      await m.appendMessagesOnce('shared', [msg('user', 'yuri', 120)], 'mem-user-appended:r-y');
      await m.appendMessagesOnce('shared', [msg('user', 'anon', 130)], 'mem-user-appended:r-z');
      await j.put('om:shared:observedSeq', 40); // above every remaining message (a truncation's second write lost)
    });
    const report = await upgradeFrom018({ store: sqliteOptions(path) });
    const s = await openNew(path);
    expect(await s.memory.threadOwnership({ orgId: '', threadId: 'shared' })).toEqual({ exists: true, staffClaimed: true });
    expect(rows(path, `SELECT owner_kind, owner_underivable, next_seq, om_observed_seq FROM gnl_threads WHERE thread_id = 'shared'`)).toEqual([{ owner_kind: 'staff', owner_underivable: 1, next_seq: 4, om_observed_seq: 3 }]);
    expect((await s.memory.getMessagesPage({ orgId: '', threadId: 'shared' })).items.map((m) => m.text)).toEqual(['anon']);
    expect(detail(report, 'legacy-threads')).toMatchObject({ droppedBatches: 2, droppedMessages: 2, clampedObserved: ['shared'] });
  });

  it('U-5: a root thread under an `org:` id whose `legacy-<id>` another thread holds stops the step before it writes, naming the way out', async () => {
    const path = await write018(async (_j, st) => {
      const m = st.memory as any;
      await m.appendMessages('org:q:x', [msg('user', 'a', 1)]);
      await m.appendMessages('legacy-org:q:x', [msg('user', 'b', 2)]);
    });
    await expect(upgradeFrom018({ store: sqliteOptions(path) })).rejects.toThrow(/'org:q:x' is kept as 'legacy-org:q:x', which another thread already holds.*migrateReservedRootThreads/);
    expect(rows(path, `SELECT COUNT(*) AS n FROM gnl_threads`)[0]!.n).toBe(0);
  });

  it('THE JOURNAL-KEPT MEMORIES: BasicMemory\'s and SemanticMemory\'s logs as messages in log order, no batch; the working memory as the thread\'s row; an organization\'s by its key', async () => {
    const path = await world();
    const old = await legacy018();
    const was = await today(path, async (st) => ({ basic: await basic018(old.toJournal(st.runs)).getMessages('basic1'), wm: await basic018(old.toJournal(st.runs)).getWorkingMemory('basic1') }));
    await upgradeFrom018({ store: sqliteOptions(path) });
    const s = await openNew(path);
    const basic = (await s.memory.getMessagesPage({ orgId: '', threadId: 'basic1' })).items.reverse();
    expect(basic.map((m) => ({ seq: m.seq, role: m.role, message: m.message }))).toEqual(was.basic.map((m: any, k: number) => ({ seq: k + 1, role: m.role, message: m })));
    expect(rows(path, `SELECT COUNT(*) AS n FROM gnl_message_batches WHERE thread_id = 'basic1'`)[0]!.n).toBe(0);
    expect(await s.memory.getWorkingMemory({ orgId: '', key: 'thread:basic1' })).toBe(was.wm);
    const sem = (await s.memory.getMessagesPage({ orgId: '', threadId: 'sem1' })).items;
    expect(sem.map((m) => ({ text: m.text, embedding: m.embedding, message: m.message }))).toEqual([{ text: 'sem hello', embedding: [0.5, 0.5], message: { role: 'user', content: 'sem hello' } }]);
    expect((await s.memory.getMessagesPage({ orgId: 'acme', threadId: 'notes' })).items.map((m) => m.message)).toEqual([{ role: 'user', content: 'acme basic' }]);
    // A memory that cannot name owners: its history is nobody's (today staff's, closed).
    expect(await s.memory.threadOwnership({ orgId: '', threadId: 'basic1' })).toEqual({ exists: true, staffClaimed: true });
  });

  for (const step of ['legacy-threads', 'legacy-vectors', 'legacy-cache'] as const) {
    it(`a kill at every statement of ${step} resumes to the same rows`, async () => {
      const TABLES = ['threads', 'messages', 'message_batches', 'observations', 'vectors', 'cache', 'working_memory'];
      const strip = (c: Record<string, string>) => Object.fromEntries(Object.entries(c).map(([t, v]) => [t, v.replace(/\\"(dest_incarnation|incarnation)\\":\\"[0-9a-f-]+\\"/g, '').replace(/\\"rev\\":(?:\\")?\d+(?:\\")?/g, '')]));
      const source = await world();
      const clean = cloneFile(source);
      const f0 = faultSeams();
      await upgradeFrom018({ store: sqliteOptions(clean, { seams: { faults: f0.seams } }) });
      const want = strip(checksumOf(clean, TABLES));
      const n = f0.statements.filter((x) => x.operation === `upgrade.${step}`).length;
      expect(n).toBeGreaterThan(0);
      for (let k = 1; k <= n; k++) {
        const path = cloneFile(source);
        const f = faultSeams([{ operation: `upgrade.${step}`, statement: k, mode: { kind: 'throw' } }]);
        await expect(upgradeFrom018({ store: sqliteOptions(path, { seams: { faults: f.seams } }) })).rejects.toThrow();
        await upgradeFrom018({ store: sqliteOptions(path) });
        expect(strip(checksumOf(path, TABLES)), `kill at ${k}`).toEqual(want);
      }
    }, 600_000);
  }
});

// U-5 (owner ruling, B5-S4): an organization's journal-kept memory on an id that collides with a root thread placed as
// `legacy-org:<o>:<t>` is carried as the organization's own thread `<t>`; the root thread stays its own.
type Evidence = 'run' | 'none' | 'root-owner';
const orgCollision = (evidence: Evidence) => write018(async (j, st) => {
  const m = st.memory as any;
  // The root table's thread `org:acme:col` (the id the organization's `col` collides with) and its message.
  await m.upsertThread({ id: 'org:acme:col', resourceId: evidence === 'none' ? '' : 'dave', createdAt: 800, updatedAt: 800 });
  await m.appendMessages('org:acme:col', [msg('user', 'root words', 810)]);
  if (evidence === 'root-owner') await j.put('thread:org:acme:col:owner', { at: 700, resourceId: 'dave' });
  if (evidence !== 'none') await j.put('org:acme:r-o:input', stampFormat({ prompt: 'hi', resourceId: 'olga', orgId: 'acme', threadId: 'col' }));
  // The organization's journal-kept memory of `col`: BasicMemory's log and working memory, SemanticMemory's log (frozen 0.18 writers).
  const acme = (await legacy018()).withOrg(j, 'acme');
  await basic018(acme).append('col', [{ role: 'user', content: 'olga basic' }]);
  await basic018(acme).setWorkingMemory('col', 'olga wm');
  await appendLog018(acme, semanticLogKey018('col'), [{ message: { role: 'user', content: 'olga sem' }, text: 'olga sem', embedding: [0.5, 0.5], metadata: {} }]);
  await j.put('zz-app-note', { note: 'kept' }); // a key no step carries: the journal table stays, to be read
});
/** The journal table's keys about the organization's `col` memory ({found} says the table is there to be read: a key no step carries keeps it). */
const journalLeft = (path: string): { found: boolean; keys: string[] } => {
  const t = rows(path, `SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE '%run_journal'`)[0]?.name as string | undefined;
  if (!t) return { found: false, keys: [] };
  return { found: true, keys: rows(path, `SELECT key FROM "${t}"`).map((r) => r.key).filter((k: string) => /^org:acme:(mem|sem):col:/.test(k)) };
};

describe('the upgrade from 0.18: an organization\'s journal-kept memory on an id a root thread placed as legacy-org:<o>:<t> collides with (SQLite)', () => {
  it('both threads exist, each with its own owner, messages and working memory; the journal keeps nothing of the memory', async () => {
    const path = await orgCollision('run');
    const report = await upgradeFrom018({ store: sqliteOptions(path) });
    const s = await openNew(path);
    // (1) the organization's `col` is olga's, the root's thread is dave's, as `legacy-org:acme:col`.
    expect(await s.memory.threadOwnership({ orgId: 'acme', threadId: 'col' })).toEqual({ exists: true, owner: 'olga' });
    expect(await s.memory.threadOwnership({ orgId: '', threadId: 'legacy-org:acme:col' })).toEqual({ exists: true, owner: 'dave' });
    // (2) the organization's messages are exactly the journal logs in order, no run, no batch; the root's message is not there.
    const own = (await s.memory.getMessagesPage({ orgId: 'acme', threadId: 'col' })).items.reverse();
    expect(own.map((m) => (m.message as { content: string }).content)).toEqual(['olga basic', 'olga sem']);
    expect(rows(path, `SELECT run_id FROM gnl_messages WHERE org_id = 'acme' AND thread_id = 'col' ORDER BY seq`)).toEqual([{ run_id: null }, { run_id: null }]);
    expect(rows(path, `SELECT COUNT(*) AS n FROM gnl_message_batches WHERE org_id = 'acme' AND thread_id = 'col'`)[0]!.n).toBe(0);
    // (3) the legacy thread has the root table's messages and only those.
    expect((await s.memory.getMessagesPage({ orgId: '', threadId: 'legacy-org:acme:col' })).items.map((m) => m.text)).toEqual(['root words']);
    // (4) the organization's working memory.
    expect(await s.memory.getWorkingMemory({ orgId: 'acme', key: 'thread:col' })).toBe('olga wm');
    // (5) nothing of the memory is left in the journal table.
    expect(journalLeft(path)).toEqual({ found: true, keys: [] });
    // (7) both threads are counted; nothing is reported as not carried.
    expect(detail(report, 'legacy-threads')).toMatchObject({ threads: 2 });
    expect(detail(report, 'legacy-threads')).not.toHaveProperty('journalNotCarried');
  });

  it('erasing olga from the organization takes its `col` messages and working memory, and leaves the legacy thread and its message', async () => {
    const path = await orgCollision('run');
    await upgradeFrom018({ store: sqliteOptions(path) });
    const s = await openNew(path);
    // The rows exist before the erasure (so "nothing left" below is a deletion, not an empty read).
    expect((await s.memory.getMessagesPage({ orgId: 'acme', threadId: 'col' })).items.map((m) => (m.message as { content: string }).content).reverse()).toEqual(['olga basic', 'olga sem']);
    expect(await s.memory.getWorkingMemory({ orgId: 'acme', key: 'thread:col' })).toBe('olga wm');
    await s.erasure.eraseSubject({ orgId: 'acme', subjectId: 'olga' });
    expect((await s.memory.getMessagesPage({ orgId: 'acme', threadId: 'col' })).items).toEqual([]);
    expect(await s.memory.getWorkingMemory({ orgId: 'acme', key: 'thread:col' })).toBeUndefined();
    expect((await s.memory.getMessagesPage({ orgId: '', threadId: 'legacy-org:acme:col' })).items.map((m) => m.text)).toEqual(['root words']);
    expect(await s.memory.getThread({ orgId: '', threadId: 'legacy-org:acme:col' })).toBeDefined();
    // An erasure leaves the erased person's id in no table (every gnl_ table of the file is scanned; the other persons' ids are the control).
    const hits = (needle: string) => {
      const db = new DatabaseSync(path);
      try {
        const tables = (db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'gnl_%'`).all() as Array<{ name: string }>).map((t) => t.name);
        return tables.flatMap((t) => (db.prepare(`SELECT * FROM "${t}"`).all() as Array<Record<string, unknown>>)
          .filter((r) => Object.values(r).some((v) => (typeof v === 'string' ? v : v instanceof Uint8Array ? Buffer.from(v).toString('utf8') : '').includes(needle))).map(() => t));
      } finally { db.close(); }
    };
    expect(hits('dave'), 'the other person is still held (the scan finds ids)').not.toEqual([]);
    expect(hits('olga'), 'no table holds the erased person').toEqual([]);
  });

  it('with no owner evidence on either side both threads are staff-claimed and closed, claimable by no first caller', async () => {
    const path = await orgCollision('none');
    await upgradeFrom018({ store: sqliteOptions(path) });
    const s = await openNew(path);
    expect(await s.memory.threadOwnership({ orgId: 'acme', threadId: 'col' })).toEqual({ exists: true, staffClaimed: true });
    expect(await s.memory.threadOwnership({ orgId: '', threadId: 'legacy-org:acme:col' })).toEqual({ exists: true, staffClaimed: true });
    expect(rows(path, `SELECT org_id, owner_kind FROM gnl_threads WHERE thread_id IN ('col', 'legacy-org:acme:col') ORDER BY org_id`)).toEqual([{ org_id: '', owner_kind: 'staff' }, { org_id: 'acme', owner_kind: 'staff' }]);
  });

  it('with the root record thread:org:acme:col:owner present the root verdict stands: no root record dropped, the owner goes to the legacy thread', async () => {
    const path = await orgCollision('root-owner');
    const report = await upgradeFrom018({ store: sqliteOptions(path) });
    const s = await openNew(path);
    expect(detail(report, 'legacy-threads').droppedRootRecords).toEqual([]);
    expect(await s.memory.threadOwnership({ orgId: '', threadId: 'legacy-org:acme:col' })).toEqual({ exists: true, owner: 'dave' });
    expect(await s.memory.threadOwnership({ orgId: 'acme', threadId: 'col' })).toEqual({ exists: true, owner: 'olga' });
  });

  it('a kill at every statement of legacy-threads resumes to the same rows', async () => {
    const TABLES = ['threads', 'messages', 'message_batches', 'working_memory'];
    const strip = (c: Record<string, string>) => Object.fromEntries(Object.entries(c).map(([t, v]) => [t, v.replace(/\\"(dest_incarnation|incarnation)\\":\\"[0-9a-f-]+\\"/g, '').replace(/\\"rev\\":(?:\\")?\d+(?:\\")?/g, '')]));
    const source = await orgCollision('run');
    const clean = cloneFile(source);
    const f0 = faultSeams();
    await upgradeFrom018({ store: sqliteOptions(clean, { seams: { faults: f0.seams } }) });
    const want = strip(checksumOf(clean, TABLES));
    const n = f0.statements.filter((x) => x.operation === 'upgrade.legacy-threads').length;
    expect(n).toBeGreaterThan(0);
    for (let k = 1; k <= n; k++) {
      const path = cloneFile(source);
      const f = faultSeams([{ operation: 'upgrade.legacy-threads', statement: k, mode: { kind: 'throw' } }]);
      await expect(upgradeFrom018({ store: sqliteOptions(path, { seams: { faults: f.seams } }) })).rejects.toThrow();
      await upgradeFrom018({ store: sqliteOptions(path) });
      expect(strip(checksumOf(path, TABLES)), `kill at ${k}`).toEqual(want);
    }
  }, 600_000);
});
