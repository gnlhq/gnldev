// What erasure reaches besides `storage.memory`'s current keys (0.7.0 release panels, final round).
//
// Measured on f9dd23ad, before this file:
//  - Ş1: `createGnl({ storage, memory: memoryPreset(otherStorage) })` — `eraseSubject(storage, 'u-ayse')`
//    deleted nothing from `otherStorage` and reported `memoryThreads: 1`; her thread and her working
//    memory `{"iban":"TR55-AYSE"}` stayed.
//  - Ş2: working memory 0.6.0 wrote (`res:<id>`, a thread's bare id) survived erasure and thread
//    deletion, and 0.7 no longer reads it.
//  - Ş3: observational-memory vectors were written with no owner and no namespace, so the erasure,
//    which deletes documents by owner, left "AYSE-OBSERVATION: diabetic, IBAN TR55".
import { describe, it, expect } from 'vitest';
import {
  InMemoryStorage, createGnl, user, eraseSubject, withOrgStorage, scopeConfigToOrg, workingMemoryScope, toJournal, staff,
  type Storage, type VectorStore,
} from '@gnldev/durable';
import { SqliteStorage } from '@gnldev/durable/sqlite';
import { VECTOR_ALL_PARTITIONS } from '@gnldev/durable';
import { AgentMemory, memoryPreset } from '../src/index.js';
import { threadIdsOnStore, threadOnStore, subjectWmOnStore, threadWmOnStore, dumpStoreTables, seedObsOnStore, obsOnStore } from './store-rows.js';
import { write018 } from '../../durable/test/store/upgrade/fixture.js';
import { legacy018 } from '../../durable/test/legacy-018.js';

(globalThis as { AI_SDK_LOG_WARNINGS?: boolean }).AI_SDK_LOG_WARNINGS = false;
const usage = { inputTokens: { total: 1, text: 1 }, outputTokens: { total: 1, text: 1, reasoning: undefined }, totalTokens: 2 };
const stop = { unified: 'stop', raw: 'stop' };
/** Calls `updateWorkingMemory` with `memory`, then answers. */
const writer = (memory: Record<string, unknown>): any => ({
  specificationVersion: 'v4', provider: 'mock', modelId: 'w', supportedUrls: {},
  doGenerate: async ({ prompt }: any) => ((prompt ?? []).some((m: any) => m.role === 'tool')
    ? { content: [{ type: 'text', text: 'saved' }], finishReason: stop, usage, warnings: [] }
    : { content: [{ type: 'tool-call', toolCallId: 'w1', toolName: 'updateWorkingMemory', input: JSON.stringify({ memory }) }], finishReason: { unified: 'tool-calls', raw: 'tool-calls' }, usage, warnings: [] }),
});
/** Answers with its own system prompt, so a test sees what memory put there. */
const echoSys: any = {
  specificationVersion: 'v4', provider: 'mock', modelId: 'e', supportedUrls: {},
  doGenerate: async ({ prompt }: any) => ({
    content: [{ type: 'text', text: `SYS=${(prompt ?? []).filter((m: any) => m.role === 'system').map((m: any) => String(m.content)).join('|')}` }],
    finishReason: stop, usage, warnings: [],
  }),
};
/** An observer whose summary names the person it observed. */
const observer = (tag: string): any => ({
  specificationVersion: 'v2', provider: 'mock', modelId: 'obs', supportedUrls: {},
  doGenerate: async () => ({ content: [{ type: 'text', text: `OBS|${tag}|` }], finishReason: 'stop', usage: {}, warnings: [] }),
  doStream: async () => { throw new Error('no'); },
});
const embed = async (t: string[]) => t.map(() => [1, 0, 0]);
const wmOpts = { workingMemory: { scope: 'resource' as const } };

// ── Ş1 ───────────────────────────────────────────────────────────────────────────────────────────
describe('Ş1: a memory kept in another storage than the one erased', () => {
  async function world(memoryStorage: Storage, storage: Storage) {
    const memory = memoryPreset(memoryStorage as any, 'chat', wmOpts);
    const gnl = createGnl({ storage, memory, agents: { w: { model: writer({ iban: 'TR55-AYSE' }), maxSteps: 3 } } } as any);
    await gnl.run('w', { runId: 'ay1', prompt: 'r', threadId: 'ayse-thread', caller: user('u-ayse') });
    await gnl.run('w', { runId: 'bo1', prompt: 'r', threadId: 'bob-thread', caller: user('u-bob') });
  }
  const threadsOf = (s: Storage) => threadIdsOnStore(s); // read from the store, where AgentMemory keeps the rows

  it('on storage.memory: the thread and working memory go, and the report counts them', async () => {
    const storage = new InMemoryStorage();
    await world(storage, storage);
    const report = await eraseSubject(storage, 'u-ayse');
    expect(await threadsOf(storage)).toEqual(['bob-thread']);
    expect(await subjectWmOnStore(storage, 'u-ayse')).toBeUndefined();
    expect(await subjectWmOnStore(storage, 'u-bob')).toEqual({ iban: 'TR55-AYSE' });
    expect({ threads: report.memoryThreads, wm: report.workingMemory, unreached: report.unreachedThreads }).toEqual({ threads: 1, wm: 1, unreached: [] });
  });

  it('elsewhere, not named: nothing is claimed — 0 threads, 0 working memory — and her thread there is left', async () => {
    const storage = new InMemoryStorage();
    const other = new InMemoryStorage();
    await world(other, storage);
    const report = await eraseSubject(storage, 'u-ayse');
    // CHANGELOG: `unreachedThreads` lists only the threads the erasure could not delete — her `threads` row on `storage` (the run's admission
    // wrote it) is deleted, so the thread is reached even though its messages are kept in `other`, which is not named. The report does not
    // count it either (`memoryThreads` counts a thread only where its messages or working memory are).
    expect({ threads: report.memoryThreads, wm: report.workingMemory, unreached: report.unreachedThreads }).toEqual({ threads: 0, wm: 0, unreached: [] });
    // Her messages and thread are still in `other`, which the erasure was not told about.
    expect(await threadsOf(other)).toEqual(['ayse-thread', 'bob-thread']);
  });

  it('elsewhere, named as `memory`: her thread, working memory and observational journal go there; bob stays', async () => {
    const storage = new InMemoryStorage();
    const other = new InMemoryStorage();
    await world(other, storage);
    // Her observations (the observational journal 0.18 kept in `om:` keys is the store's observation rows now).
    const obs = (id: string, thread: string) => ({ id, text: `OBS-${thread}`, createdAt: 1, sourceIds: ['1'], level: 0, fromSeq: 1, toSeq: 1, threadId: thread });
    await seedObsOnStore(other, 'ayse-thread', [obs('obs-0', 'ayse-thread')]);
    await seedObsOnStore(other, 'bob-thread', [obs('obs-0', 'bob-thread')]);
    expect((await obsOnStore(other, 'ayse-thread')).length, 'her observations are on the store before the erasure').toBe(1);
    const report = await eraseSubject(storage, 'u-ayse', { memory: other });
    expect(await threadsOf(other)).toEqual(['bob-thread']);
    expect(await subjectWmOnStore(other, 'u-ayse')).toBeUndefined();
    expect(await subjectWmOnStore(other, 'u-bob')).toEqual({ iban: 'TR55-AYSE' });
    expect(await obsOnStore(other, 'ayse-thread')).toEqual([]);
    expect((await obsOnStore(other, 'bob-thread')).length).toBe(1);
    expect({ threads: report.memoryThreads, wm: report.workingMemory, unreached: report.unreachedThreads }).toEqual({ threads: 1, wm: 1, unreached: [] });
  });

  it('`memory` naming `storage` itself counts once', async () => {
    const storage = new InMemoryStorage();
    await world(storage, storage);
    const report = await eraseSubject(storage, 'u-ayse', { memory: storage });
    expect({ threads: report.memoryThreads, wm: report.workingMemory }).toEqual({ threads: 1, wm: 1 });
  });

  it('an organization member, memory elsewhere: acme\'s Ayse goes from it, globex\'s Ayse stays', async () => {
    const storage = new InMemoryStorage();
    const other = new InMemoryStorage();
    for (const org of ['acme', 'globex']) {
      const cfg = scopeConfigToOrg({ storage, memoryFactory: () => memoryPreset(withOrgStorage(other, org) as any, 'chat', wmOpts), agents: { w: { model: writer({ iban: `IBAN-${org}` }), maxSteps: 3 } } } as any, org);
      await createGnl(cfg.config).run('w', { runId: `r-${org}`, prompt: 'r', threadId: 't', caller: user('u-ayse', org) });
    }
    const report = await eraseSubject(storage, 'u-ayse', { orgId: 'acme', memory: other });
    const acme = withOrgStorage(other, 'acme');
    const globex = withOrgStorage(other, 'globex');
    expect(await threadOnStore(acme, 't')).toBeUndefined();
    expect(await subjectWmOnStore(acme, 'u-ayse')).toBeUndefined();
    expect(await threadOnStore(globex, 't')).toBeDefined();
    expect(await subjectWmOnStore(globex, 'u-ayse')).toEqual({ iban: 'IBAN-globex' });
    expect({ threads: report.memoryThreads, wm: report.workingMemory, unreached: report.unreachedThreads }).toEqual({ threads: 1, wm: 1, unreached: [] });
  });

  it('refuses an organization\'s view, or a storage with no memory store, as `memory` — before deleting anything', async () => {
    const storage = new InMemoryStorage();
    await world(storage, storage);
    await expect(eraseSubject(storage, 'u-ayse', { memory: withOrgStorage(new InMemoryStorage(), 'acme') })).rejects.toThrow(/organization 'acme''s storage/);
    await expect(eraseSubject(storage, 'u-ayse', { memory: { runs: storage.runs } as unknown as Storage })).rejects.toThrow(/needs a memory store/);
    expect(await threadsOf(storage)).toEqual(['ayse-thread', 'bob-thread']);
  });
});

// ── Ş2 ───────────────────────────────────────────────────────────────────────────────────────────
/**
 * The 0.18 world written by the real 0.18 package (`write018`), then opened by THIS copy of durable (the one every import of this file
 * uses: a test takes durable from one module copy) — refused until `upgrade()` — and upgraded. The same steps as the upgrade tests'
 * `served018`, which opens the file with durable's own `src`.
 */
async function served018Here(write: Parameters<typeof write018>[0]) {
  const path = await write018(write);
  const was = process.env.GNL_HMAC_KEY;
  process.env.GNL_HMAC_KEY = 'test-key-0123456789abcdef-0123456789';
  const storage = new SqliteStorage(path);
  let refusal: unknown;
  try { await storage.memory.getThread('refused-before-the-upgrade'); } catch (e) { refusal = e; }
  expect(refusal, 'a 0.18 database is refused until the upgrade').toBeDefined();
  await storage.upgrade();
  return { storage, close: async () => { await storage.close(); if (was === undefined) delete process.env.GNL_HMAC_KEY; else process.env.GNL_HMAC_KEY = was; } };
}
/**
 * A store holding working memory where 0.6.0's AgentMemory wrote it (`res:<id>` for a person, a thread's bare id), as 0.18 keeps
 * it: written by the real 0.18 package and then upgraded (today's store refuses those keys). `legacy-working-memory` moves them
 * (CHANGELOG 'Removed: migrateWorkingMemoryKeys' — the upgrade does the same move and carries what it leaves labelled with its
 * person or thread, so her erasure still reaches it).
 */
async function served06(orgs: string[], rows: Array<{ org?: string; who: string; thread: string; tag: string }>) {
  const old = await legacy018();
  return served018Here(async (_j, st) => {
    for (const org of orgs) {
      const view = org ? old.durable.withOrgStorage(st, org) : st;
      for (const r of rows.filter((x) => (x.org ?? '') === org)) {
        await view.memory.upsertThread({ id: r.thread, resourceId: r.who, createdAt: 1, updatedAt: 1 });
        await view.memory.setWorkingMemory(`res:${r.who}`, { v: `LEGRES|${r.tag}|` });
        await view.memory.setWorkingMemory(r.thread, { v: `LEGTHR|${r.tag}|` });
      }
    }
  });
}
/** Every row of the store that still names `text`. */
const rowsNaming = async (storage: unknown, text: string) => (await dumpStoreTables(storage)).filter(([, r]) => r.includes(text)).map(([t]) => t);

describe('Ş2: working memory 0.6.0 wrote (a 0.18 store, upgraded)', () => {
  // The 0.18 world is a SQLite file: there is no earlier-format InMemory store, so this part has the one SQLite cell.
  it('SQLite: eraseSubject deletes the person\'s res:<id> and her thread\'s bare-id key; bob\'s stay', async () => {
    const w = await served06([''], [{ who: 'u-ayse', thread: 'ayse-thread', tag: 'ayse' }, { who: 'u-bob', thread: 'bob-thread', tag: 'bob' }]);
    try {
      expect((await rowsNaming(w.storage, 'LEGRES|ayse|')).length, 'her 0.6 working memory is in the store before the erasure').toBeGreaterThan(0);
      expect((await rowsNaming(w.storage, 'LEGTHR|ayse|')).length).toBeGreaterThan(0);
      const report = await eraseSubject(w.storage, 'u-ayse');
      expect(await rowsNaming(w.storage, 'LEGRES|ayse|')).toEqual([]);
      expect(await rowsNaming(w.storage, 'LEGTHR|ayse|')).toEqual([]);
      expect((await rowsNaming(w.storage, 'LEGRES|bob|')).length).toBeGreaterThan(0);
      expect((await rowsNaming(w.storage, 'LEGTHR|bob|')).length).toBeGreaterThan(0);
      expect(await threadOnStore(w.storage, 'ayse-thread')).toBeUndefined();
      expect({ threads: report.memoryThreads }).toEqual({ threads: 1 });
    } finally { await w.close(); }
  }, 120_000);

  it('SQLite: in an organization, its res:<id> and <thread> keys go; globex\'s same ids stay', async () => {
    const w = await served06(['acme', 'globex'], [{ org: 'acme', who: 'u-ayse', thread: 't', tag: 'acme' }, { org: 'globex', who: 'u-ayse', thread: 't', tag: 'globex' }]);
    try {
      expect((await rowsNaming(w.storage, 'LEGRES|acme|')).length).toBeGreaterThan(0);
      await eraseSubject(w.storage, 'u-ayse', { orgId: 'acme' });
      expect(await rowsNaming(w.storage, 'LEGRES|acme|')).toEqual([]);
      expect(await rowsNaming(w.storage, 'LEGTHR|acme|')).toEqual([]);
      expect((await rowsNaming(w.storage, 'LEGRES|globex|')).length).toBeGreaterThan(0);
      expect((await rowsNaming(w.storage, 'LEGTHR|globex|')).length).toBeGreaterThan(0);
    } finally { await w.close(); }
  }, 120_000);

  it('SQLite: deleting a thread takes its bare-id key — and never a person\'s, whatever the thread is called', async () => {
    const old = await legacy018();
    const w = await served018Here(async (_j, st) => {
      const m = (st as any).memory;
      for (const t of ['plain', 'res:u-ayse', 'resource:u-ayse']) await m.upsertThread({ id: t, resourceId: 'u-bob', createdAt: 1, updatedAt: 1 });
      await m.setWorkingMemory('plain', { v: 'LEGTHR|plain|' });
      await m.setWorkingMemory('res:u-ayse', { v: 'LEGRES|ayse|' });
      await m.setWorkingMemory(old.durable.workingMemoryScope.resource('u-ayse'), { v: 'RES|ayse|' });
    });
    try {
      const mem = new AgentMemory({ storage: w.storage as unknown as Storage });
      expect((await rowsNaming(w.storage, 'LEGTHR|plain|')).length, 'the thread\'s bare-id key is in the store before the delete').toBeGreaterThan(0);
      for (const t of ['plain', 'res:u-ayse', 'resource:u-ayse']) {
        await mem.deleteThread(t);
      }
      expect(await rowsNaming(w.storage, 'LEGTHR|plain|')).toEqual([]);
      expect((await rowsNaming(w.storage, 'LEGRES|ayse|')).length, 'her legacy person key is not a thread\'s').toBeGreaterThan(0);
      expect(await subjectWmOnStore(w.storage, 'u-ayse')).toEqual({ v: 'RES|ayse|' });
    } finally { await w.close(); }
  }, 120_000);

  // `migrateWorkingMemoryKeys` is removed: the 0.18 upgrade moves 0.6's working-memory keys into the store (U-4, covered in
  // packages/durable/test/store/upgrade/memory.test.ts). The erasure fact Ş2 stands on, re-stated on the store: once a
  // person's working memory is in the store (however it got there), her erasure takes it, in an organization only that
  // organization's, and a thread's deletion takes the thread's own.
  it('a person\'s and her thread\'s working memory in the store go with her erasure — bob\'s, and the same ids in another organization, stay', async () => {
    const storage = new SqliteStorage(':memory:');
    for (const org of ['acme', 'globex']) {
      const mem = new AgentMemory({ storage: withOrgStorage(storage, org), workingMemory: { scope: 'resource' } });
      for (const [who, thread] of [['u-ayse', 't-ayse'], ['u-bob', 't-bob']] as const) {
        await mem.createThread({ id: thread, resourceId: who });
        await mem.applyWorkingMemoryUpdate(thread, { name: `${who}@${org}` }, who);
      }
    }
    const acme = withOrgStorage(storage, 'acme');
    const globex = withOrgStorage(storage, 'globex');
    expect(await subjectWmOnStore(acme, 'u-ayse')).toBeDefined(); // it is on the store before the erasure
    const report = await eraseSubject(storage, 'u-ayse', { orgId: 'acme' });
    expect(await subjectWmOnStore(acme, 'u-ayse')).toBeUndefined();
    expect(await threadOnStore(acme, 't-ayse')).toBeUndefined();
    expect(await subjectWmOnStore(acme, 'u-bob')).toBeDefined();
    expect(await subjectWmOnStore(globex, 'u-ayse')).toBeDefined();
    expect(await threadOnStore(globex, 't-ayse')).toBeDefined();
    expect(report.workingMemory).toBeGreaterThanOrEqual(1);
  });
});

// ── Ş3 ───────────────────────────────────────────────────────────────────────────────────────────
type Who = { who: string; orgId?: string; thread: string };
const tagOf = (p: Who) => `${p.who}@${p.orgId ?? '-'}`;

/** One observed thread for a person, through AgentMemory, with omVectors on `vectorsFor(view)`. */
async function observed(storage: Storage, p: Who, vectorsFor: (view: Storage) => VectorStore) {
  const view = p.orgId ? withOrgStorage(storage, p.orgId) : storage;
  const mem = new AgentMemory({ storage: view, observationalMemory: { enabled: true, observerModel: observer(tagOf(p)), observation: { messageThreshold: 2 }, omVectors: { store: vectorsFor(view), embed } } });
  await mem.createThread({ id: p.thread, resourceId: p.who });
  for (let n = 0; n < 4; n++) await mem.append(p.thread, [{ role: 'user', content: `msg ${n}` }]);
  await mem.compact(p.thread);
  return mem;
}
/** Every stored vector text, across the root and both organizations: the root store with the all-partitions grant reads every organization (CHANGELOG: the grant is the root scope's; an org view passing it is refused). */
async function vectorTexts(storage: Storage): Promise<string[]> {
  const out = new Set<string>();
  for (const m of await storage.vectors!.query([1, 0, 0], 100, { [VECTOR_ALL_PARTITIONS]: true })) out.add(m.text);
  return [...out].sort();
}

describe('Ş3: observational-memory vectors belong to the thread\'s owner', () => {
  const AYSE: Who = { who: 'u-ayse', thread: 'ta' };
  const ACME_AYSE: Who = { who: 'u-ayse', orgId: 'acme', thread: 'ta' };
  const people: Who[] = [AYSE, ACME_AYSE, { who: 'u-ayse', orgId: 'globex', thread: 'ta' }, { who: 'u-bob', thread: 'tb' }, { who: 'u-bob', orgId: 'acme', thread: 'tb' }];
  const all = people.map((p) => `OBS|${tagOf(p)}|`);

  for (const [how, vectorsFor] of [
    ['the storage\'s own vector store (an organization\'s view in an organization)', (view: Storage) => view.vectors!],
    ['the ROOT vector store handed to an organization\'s memory', (_view: Storage, root?: Storage) => root!.vectors!],
  ] as const) {
    it(`labelled with owner (and namespace): ${how}`, async () => {
      const storage = new InMemoryStorage();
      for (const p of people) await observed(storage, p, (view) => (vectorsFor as (v: Storage, r?: Storage) => VectorStore)(view, storage));
      await storage.vectors!.upsert([{ id: 'shared-doc', text: 'SHARED|doc|', embedding: [1, 0, 0], shared: true }]);
      await withOrgStorage(storage, 'acme').vectors!.upsert([{ id: 'shared-doc', text: 'SHARED|acme|', embedding: [1, 0, 0], shared: true }]);
      expect(await vectorTexts(storage)).toEqual([...all, 'SHARED|acme|', 'SHARED|doc|'].sort());
      // Bob's own view shows his observations and the shared shelf, never Ayse's.
      expect((await storage.vectors!.query([1, 0, 0], 100, { ...{ visibleTo: 'u-bob' }, [VECTOR_ALL_PARTITIONS]: true })).map((m) => m.text).sort())
        .toEqual(['OBS|u-bob@-|', 'OBS|u-bob@acme|', 'SHARED|acme|', 'SHARED|doc|']);

      // The organization-less Ayse: hers go, acme's and globex's Ayse are other people.
      await eraseSubject(storage, 'u-ayse');
      expect(await vectorTexts(storage)).toEqual(all.filter((t) => t !== `OBS|${tagOf(AYSE)}|`).concat(['SHARED|acme|', 'SHARED|doc|']).sort());
      // acme's Ayse: hers go, globex's Ayse and acme's bob stay.
      await eraseSubject(storage, 'u-ayse', { orgId: 'acme' });
      expect(await vectorTexts(storage)).toEqual(all.filter((t) => t !== `OBS|${tagOf(AYSE)}|` && t !== `OBS|${tagOf(ACME_AYSE)}|`).concat(['SHARED|acme|', 'SHARED|doc|']).sort());
    });
  }

  it('the recall of an organization\'s memory over the root store answers from its own namespace', async () => {
    const storage = new InMemoryStorage();
    const acme = await observed(storage, ACME_AYSE, () => storage.vectors!);
    await observed(storage, { who: 'u-ayse', orgId: 'globex', thread: 'ta' }, () => storage.vectors!);
    expect((await acme.recallObservationsSemantic('ta', 'anything', { topK: 10 })).map((o) => o.text)).toEqual([`OBS|${tagOf(ACME_AYSE)}|`]);
  });

  it('a staff thread\'s observations carry no owner: no end user\'s query reaches them, no person\'s erasure takes them', async () => {
    const storage = new InMemoryStorage();
    const mem = new AgentMemory({ storage, observationalMemory: { enabled: true, observerModel: observer('staff'), observation: { messageThreshold: 2 }, omVectors: { store: storage.vectors!, embed } } });
    const gnl = createGnl({ storage, memory: mem, agents: { a: { model: echoSys } } } as any);
    for (const n of [1, 2]) await gnl.run('a', { runId: `s${n}`, prompt: `staff ${n}`, threadId: 'ts', caller: staff() });
    await mem.compact('ts');
    const [doc] = await storage.vectors!.query([1, 0, 0], 10);
    expect({ text: doc?.text, owner: doc?.owner }).toEqual({ text: 'OBS|staff|', owner: undefined });
    expect(await storage.vectors!.query([1, 0, 0], 10, { visibleTo: 'u-ayse' })).toEqual([]);
    await eraseSubject(storage, 'u-ayse');
    expect(await vectorTexts(storage)).toEqual(['OBS|staff|']);
  });

  it('refuses another organization\'s vector store', () => {
    const storage = new InMemoryStorage();
    expect(() => new AgentMemory({
      storage: withOrgStorage(storage, 'acme'),
      observationalMemory: { enabled: true, observerModel: observer('x'), omVectors: { store: withOrgStorage(storage, 'globex').vectors!, embed } },
    })).toThrow(/organization 'globex''s vector store, but this memory is organization 'acme''s/);
  });

  it('through the engine (the panel probe): the observation of Ayse\'s run goes with her, bob\'s stays', async () => {
    const storage = new InMemoryStorage();
    const memory: any = memoryPreset(storage as any, 'chat', { observationalMemory: { observerModel: echoSys, omVectors: { store: storage.vectors as any, embed } } as any });
    const gnl = createGnl({ storage, memory, agents: { a: { model: echoSys } } } as any);
    await gnl.run('a', { runId: 'ay1', prompt: 'hi', threadId: 'ayse-thread', caller: user('u-ayse') });
    await gnl.run('a', { runId: 'bo1', prompt: 'hi', threadId: 'bob-thread', caller: user('u-bob') });
    await memory.indexObservationVector('ayse-thread', 0, 1, { id: 'o1', text: 'AYSE-OBSERVATION: diabetic, IBAN TR55', fromSeq: 0, toSeq: 1, threadId: 'ayse-thread' });
    await memory.indexObservationVector('bob-thread', 0, 1, { id: 'o1', text: 'BOB-OBSERVATION', fromSeq: 0, toSeq: 1, threadId: 'bob-thread' });
    await eraseSubject(storage, 'u-ayse');
    expect(await vectorTexts(storage)).toEqual(['BOB-OBSERVATION']);
  });
});
