// ONE ERASURE, EVERY STORE. `eraseSubject` reaches a person's queued jobs and events through
// `WorkStore.deleteIdPrefix` (an owned record carries its owner in its id, `ownedName`). Measured on
// adr2/integration (889d8b24): only the in-memory store had it, so on SQLite, Postgres and Redis the
// erasure threw — a deployment on a real store could not erase a person at all.
//
// The same world goes to every store, and every store must give the SAME answer, the one written
// here (a drift test, not only a per-store test):
//  - a person with runs, threads, documents, queued jobs, triggers and events is fully erased;
//  - erasing `bob` leaves `bob:evil`, `bob%`, `bob_x` and another organization's `bob` intact;
//  - an id holding SQL LIKE or glob metacharacters (`%`, `_`, `*`, `?`, `[`, `\`) is a literal
//    prefix: its neighbour that a wildcard would match survives.
//
// Stores: durable InMemory, SQLite; with GNL_MYSQL_URL / GNL_MARIADB_URL a MySQL /
// MariaDB server, with GNL_MONGO_URL a MongoDB replica set (real-backends.ts). With GNL_PG_URL also a real Postgres (the
// real-backend gate, `pnpm check:real`, sets it).
import { describe, it, expect, afterAll, beforeAll, vi } from 'vitest';
import pg from 'pg';
// B13: the events package reads the store link of what it is given, so the storages must come from the same copy of
// `@gnldev/durable` it imports (the package), not from this package's `src` (a second copy has its own resolver).
import {
  InMemoryStorage, BasicMemory, createGnl, scopeConfigToOrg, eraseSubject, toJournal, withOrgStorage, workingMemoryScope,
  type Storage, type Journal, inMemoryLiveness,
} from '@gnldev/durable';
import { SqliteStorage } from '@gnldev/durable/sqlite';
import { eventsRowsOf } from '@gnldev/durable/events-store';
import { PostgresStorage } from '@gnldev/durable/postgres';
import { indexDocuments } from '../../rag/src/index.js';
import { enqueue, createWorker, jobEraser } from '../../queue/src/index.js';
import { listAllJobs as listJobs } from '../../queue/test/fixtures/k5-list-all.js';
import { emit, createConsumer, eventEraser } from '../../events/src/index.js';
import { scheduleWorkflow, pollScheduler, listTriggers, triggerEraser } from '../../scheduler/src/index.js';
import { workflow, step } from '../../workflow/src/index.js';
import { AgentMemory } from '../../memory/src/index.js';
import { createMockModel, finalTextResult } from './mock.js';
import { mysqlStores, mongoStores } from './real-backends-dist.js';
import { storeRows, mongoDocsOf } from './store-rows-dist.js';

const PG_URL = process.env.GNL_PG_URL;

// The quarantine notices of the dead-lettering consumer are expected, one per person per store.
beforeAll(() => { vi.spyOn(console, 'warn').mockImplementation(() => {}); vi.spyOn(console, 'error').mockImplementation(() => {}); });

const ends: Array<() => Promise<void>> = [];
afterAll(async () => { for (const e of ends.reverse()) await e(); });

/** A store under test. Its rows, raw, are read by `storeRows` (every table, work records included). */
type Backend = { storage: Storage };

let seq = 0;
const BACKENDS: Array<[string, () => Promise<Backend>]> = [
  ['InMemory', async () => {
    const storage = new InMemoryStorage();
    return {
      storage,
    };
  }],
  ['SQLite', async () => {
    const storage = new SqliteStorage(':memory:'); // an in-memory database is one process: its own liveness is in-memory
    return {
      storage,
    };
  }],
];
if (PG_URL) {
  BACKENDS.push(['Postgres (real)', async () => {
    const schema = `erasecontract_${process.pid}_${Date.now().toString(36)}_${seq++}`;
    const admin = new pg.Pool({ connectionString: PG_URL, max: 1 });
    const pool = new pg.Pool({ connectionString: PG_URL, max: 4, options: `-c search_path=${schema}` });
    // An idle connection the server drops (another suite on the same database may terminate every
    // backend) must reject the next query, not end the process as an unhandled 'error' event.
    for (const p of [admin, pool]) p.on('error', () => {});
    await admin.query(`CREATE SCHEMA ${schema}`);
    ends.push(async () => { await pool.end(); await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.end(); });
    return pgBackend(pool);
  }]);
}

// One process reaches these stores (the server is reached by this test alone): this process's in-memory identity is the
// truth, given to each store.
for (const [name, make] of mysqlStores(' (real)', { liveness: inMemoryLiveness() })) {
  BACKENDS.push([name, async () => {
    const storage = await make();
    ends.push(() => storage.close());
    return {
      storage,
    };
  }]);
}

for (const [name, make] of mongoStores(' (real)', { liveness: inMemoryLiveness() })) {
  BACKENDS.push([name, async () => {
    const storage = await make();
    ends.push(() => storage.close());
    return {
      storage,
    };
  }]);
}

async function pgBackend(pool: pg.Pool): Promise<Backend> {
  const storage = new PostgresStorage({ pool, liveness: inMemoryLiveness() });
  return {
    storage,
  };
}

type Person = { who: string; orgId?: string };
const tagOf = (p: Person) => `${p.who}@${p.orgId ?? '-'}`;
/** The kinds of record a person leaves, each carrying the person's tag in its text. */
const KINDS = ['JOB', 'JOBRUN', 'FAIL', 'EVT', 'DEAD', 'WF', 'DOC', 'THREAD'] as const;

const model = () => createMockModel(async () => finalTextResult('ok'));

async function world(b: Backend, people: Person[]) {
  const { storage } = b;
  const root = toJournal(storage.runs);
  const work = storage.work!;
  const wf = workflow<{ who: string }>().then(step('s', async (i) => ({ text: `WF|${i.who}|` })));
  const config = {
    storage,
    workflows: { weekly: wf },
    agents: { a: { model: model() } },
    memoryFactory: (s: Storage | Journal) => new BasicMemory(('runs' in s ? toJournal(s.runs) : s) as Journal),
  };
  const gnlFor = (org: string) => createGnl(scopeConfigToOrg(config as never, org).config);
  for (const [i, p] of people.entries()) {
    const tag = tagOf(p);
    const owner = { resourceId: p.who, ...(p.orgId ? { orgId: p.orgId } : {}) };
    // A document of theirs, in their organization's partition.
    const vectors = (p.orgId ? withOrgStorage(storage, p.orgId) : storage).vectors!;
    await indexDocuments(vectors, async () => [1, 0], [{ id: `d${i}`, text: `DOC|${tag}|`, owner: p.who }]);
    // A conversation thread of theirs.
    const gnl = p.orgId ? gnlFor(p.orgId) : createGnl(config as never);
    await gnl.run('a', { runId: `chat-${i}`, prompt: `THREAD|${tag}|`, threadId: `th-${i}`, resourceId: p.who });
    await enqueue(work, 'weekly', { note: `${tag}|`, record: `JOB|${tag}|` }, owner);
    await emit(work, 'audit', { note: `${tag}|` }, owner);
    await scheduleWorkflow(root, { id: 'weekly', name: 'weekly', input: { who: tag }, at: 0, ...owner }, 0);
  }
  // Each job runs as its owner (a job run) and fails once with an error naming them (a `qfail`).
  await createWorker(storage, {
    weekly: async (p, ctx) => { const n = (p as { note: string }).note; await ctx.run({ model: model(), prompt: `JOBRUN|${n}` }); throw new Error(`FAIL|${n}`); },
  }, { maxAttempts: 1 }).drain();
  // One consumer dead-letters every event (a record holding the error text), one acks.
  await createConsumer(work, 'audit', (p) => { throw new Error(`DEAD|${(p as { note: string }).note}`); }, { name: 'bad', maxAttempts: 1 }).poll();
  await createConsumer(work, 'audit', () => {}, { name: 'ok' }).poll();
  await pollScheduler(root, createGnl(config as never), 1, { runnerForOrg: gnlFor });
  return { root, work };
}

/** Everything the store holds, as text: every table of it (every organization), jobs, events, documents, triggers, raw work records. */
async function dump(b: Backend, people: Person[]): Promise<string> {
  const { storage } = b;
  const root = toJournal(storage.runs);
  const jobs = (await listJobs(storage.work!)).map((j) => JSON.stringify(j));
  const events: string[] = [];
  await createConsumer(storage.work!, 'audit', (p) => { events.push(`EVT|${(p as { note: string }).note}`); }, { name: `probe-${seq++}` }).poll();
  const docs: string[] = [];
  for (const org of new Set(people.map((p) => p.orgId))) {
    const v = (org ? withOrgStorage(storage, org) : storage).vectors!;
    docs.push(...(await v.query([1, 0], 100)).map((m) => m.text));
  }
  // The conversation rows (a thread's messages, a job run's prompt) are the store's, not the journal's: read them through
  // the memory of each partition, as the store holds them.
  const conversation: string[] = [];
  for (const org of new Set(people.map((p) => p.orgId))) {
    try {
      const reader = new AgentMemory({ storage: org ? withOrgStorage(storage, org) : storage, recentN: 1000 });
      for (const t of await reader.listAllThreads()) conversation.push(`${t.id}|${t.resourceId}|${t.title ?? ''}`, JSON.stringify(await reader.getMessages(t.id)));
    } catch (e) { if (!/does not support the 'memory' store/.test(String((e as Error).message))) throw e; } // a store with no memory capability keeps no conversation to read
  }
  const triggers = (await listTriggers(root)).map((t) => `${t.id}:${JSON.stringify(t.input)}`);
  // B13: the events' own rows now live in the store's events tables (the old work-log keys are no longer written): the
  // events and the dead-letter error text are read from there, as the raw work records were.
  const eventRows = (await eventsOf(storage)).map((r) => `evt|${r.topic}|${r.event_id}|${r.payload}`);
  const deadRows = (await deadDeliveriesOf(storage)).map((r) => `evtdead|${r.consumer}|${r.seq}|${r.dead_error}`);
  // Every table of the store itself, as the storage holds it: a job run's frozen input is on `run_details`, a thread's messages on `messages`, and so on.
  const tables = await storeRows(storage);
  return [...jobs, ...events, ...conversation, ...docs, ...triggers, ...eventRows, ...deadRows, ...tables].join('\n');
}

/** The events' rows, SQL or MongoDB: the store's own `events` table / collection (the Mongo read goes through the engine, as `storeRows` does). */
const asText = (v: unknown): unknown => (v !== null && typeof v === 'object' && !Buffer.isBuffer(v) ? JSON.stringify(v) : Buffer.isBuffer(v) ? v.toString('utf8') : v);
async function eventsOf(storage: Storage): Promise<Array<Record<string, any>>> {
  const docs = await mongoDocsOf(storage, 'events');
  if (!docs) return eventsRowsOf(storage.work, 'SELECT topic, event_id, payload FROM @events');
  return docs.map((d) => ({ topic: d.topic, event_id: d.event_id, payload: asText(d.payload) }));
}
async function deadDeliveriesOf(storage: Storage): Promise<Array<Record<string, any>>> {
  const docs = await mongoDocsOf(storage, 'event_deliveries');
  if (!docs) return eventsRowsOf(storage.work, 'SELECT consumer, seq, dead_error FROM @event_deliveries WHERE dead_error IS NOT NULL');
  return docs.filter((d) => d.dead_error !== null && d.dead_error !== undefined).map((d) => ({ consumer: d.consumer, seq: Number(d.seq), dead_error: d.dead_error }));
}

/** Which kinds of record survive, per person — the comparable answer. */
function survivors(text: string, people: Person[]): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const p of people) {
    const tag = tagOf(p);
    // Stored as JSON too, where a `\\` in the id is written doubled.
    out[tag] = KINDS.filter((k) => text.includes(`${k}|${tag}|`) || text.includes(JSON.stringify(`${k}|${tag}|`).slice(1, -1)));
  }
  return out;
}

const erasers = (storage: Storage, root: ReturnType<typeof toJournal>) => [jobEraser(storage), triggerEraser(root), eventEraser(storage.work!)];

async function erase(b: Backend, root: ReturnType<typeof toJournal>, p: Person) {
  return eraseSubject(b.storage, p.who, { ...(p.orgId ? { orgId: p.orgId } : {}), erasers: erasers(b.storage, root) });
}

// ── Scenario 1: bob in acme, and every id that begins like his ────────────────────────────────────
const BOB = { who: 'bob', orgId: 'acme' };
const NEIGHBOURS: Person[] = [
  { who: 'bob:evil', orgId: 'acme' }, { who: 'bob%', orgId: 'acme' }, { who: 'bob_x', orgId: 'acme' },
  { who: 'bob', orgId: 'globex' }, { who: 'bob' }, { who: 'ayse', orgId: 'acme' },
];
// ── Scenario 2: ids holding LIKE / glob metacharacters, each next to the id its wildcard would match ─
// (the `%` of an id is written `%25` in the stored name, so `pz25q` is what `p%25q` as LIKE matches).
const LITERAL_TARGETS: Person[] = ['p%q', 'p_q', 'p*q', 'p?q', 'p[ab]q', 'p\\q', 'p%_*[x'].map((who) => ({ who, orgId: 'acme' }));
const LITERAL_NEIGHBOURS: Person[] = ['pz25q', 'pzq', 'pzzq', 'paq', 'pq', 'p%25_*[x', 'pX25Y*[x', 'p%Z*[x'].map((who) => ({ who, orgId: 'acme' }));
// ── Scenario 3: the organization-less bob, next to the bobs of two organizations (E1b) ──────────────
const LONE_BOB: Person = { who: 'bob' };
const LONE_NEIGHBOURS: Person[] = [{ who: 'bob', orgId: 'acme' }, { who: 'bob', orgId: 'globex' }, { who: 'bob:evil' }, { who: 'ayse' }];

const EVERYTHING = [...KINDS];
const results: Record<string, Record<string, unknown>> = {};

describe.each(BACKENDS)('eraseSubject on %s', (name, make) => {
  it('bob in acme: everything of his is gone; bob:evil, bob%, bob_x, globex\'s bob and the organization-less bob stay whole', async () => {
    const b = await make();
    const people = [BOB, ...NEIGHBOURS];
    const { root } = await world(b, people);
    const before = survivors(await dump(b, people), people);
    for (const p of people) expect(before[tagOf(p)], `seeded ${tagOf(p)}`).toEqual(EVERYTHING);

    const report = await erase(b, root, BOB);
    expect(report.workRecords, 'owned log records found by id prefix').toBeGreaterThan(0);

    const text = await dump(b, people);
    const after = survivors(text, people);
    expect(after[tagOf(BOB)]).toEqual([]);
    // No key, id or payload left that names him — in the journal, the work log, the markers.
    expect(text.split('\n').filter((l) => l.includes('~o~acme:bob:') || l.includes('bob@acme|'))).toEqual([]);
    for (const p of NEIGHBOURS) expect(after[tagOf(p)], tagOf(p)).toEqual(EVERYTHING);
    (results[name] ??= {}).neighbours = { after, report };
  });

  it('the organization-less bob: everything of his is gone; acme\'s bob, globex\'s bob, bob:evil and ayse stay whole', async () => {
    const b = await make();
    const people = [LONE_BOB, ...LONE_NEIGHBOURS];
    const { root } = await world(b, people);
    const before = survivors(await dump(b, people), people);
    for (const p of people) expect(before[tagOf(p)], `seeded ${tagOf(p)}`).toEqual(EVERYTHING);

    await erase(b, root, LONE_BOB);

    const after = survivors(await dump(b, people), people);
    expect(after[tagOf(LONE_BOB)]).toEqual([]);
    for (const p of LONE_NEIGHBOURS) expect(after[tagOf(p)], tagOf(p)).toEqual(EVERYTHING);
    (results[name] ??= {}).lone = after;
  });

  // Its own ceiling: seeding sixteen people through every door is slow on a loaded machine (a contention timeout
  // is a false red; same reasoning as the root vitest.config's testTimeout).
  it('an id with LIKE or glob metacharacters is a literal prefix: each target goes, each lookalike stays', { timeout: 120_000 }, async () => {
    const b = await make();
    const people = [...LITERAL_TARGETS, ...LITERAL_NEIGHBOURS];
    const { root } = await world(b, people);
    const before = survivors(await dump(b, people), people);
    for (const p of people) expect(before[tagOf(p)], `seeded ${tagOf(p)}`).toEqual(EVERYTHING);

    for (const p of LITERAL_TARGETS) await erase(b, root, p);

    const after = survivors(await dump(b, people), people);
    for (const p of LITERAL_TARGETS) expect(after[tagOf(p)], `erased ${tagOf(p)}`).toEqual([]);
    for (const p of LITERAL_NEIGHBOURS) expect(after[tagOf(p)], `lookalike ${tagOf(p)}`).toEqual(EVERYTHING);
    (results[name] ??= {}).literal = after;
  });

  it('deleteIdPrefix itself: every namespace, only ids that start with the prefix, and the count', async () => {
    const { storage } = await make();
    const work = storage.work!;
    expect(typeof work.deleteIdPrefix).toBe('function');
    // `pre:~o~acme:bob:1` CONTAINS the prefix after a colon: a store that matched "ends in" or "contains"
    // rather than "starts with" would take it.
    const ids = ['~o~acme:bob:1', '~o~acme:bob:2', '~o~acme:bob:evil:1', '~o~acme:bob%25:1', 'x~o~acme:bob:1', 'pre:~o~acme:bob:1', 'sys-1'];
    // The root's records and the organization's own rows (a handle's organization is its partition, not a `org:<id>:` prefix of
    // the namespace): one `deleteIdPrefix` of a handle takes that handle's partition and no other.
    const acme = withOrgStorage(storage, 'acme').work!;
    const handles: Array<[string, typeof work, string[]]> = [['root', work, ['qjob', 'evt:audit']], ['acme', acme, ['qjob']]];
    for (const [, h, nss] of handles) for (const ns of nss) for (const id of ids) await h.append(ns, { id }, id);
    const idsOf = async (h: typeof work, ns: string) => (await h.list(ns, { limit: 100 })).items.map((r) => r.id).sort();
    for (const [who, h, nss] of handles) for (const ns of nss) expect(await idsOf(h, ns), `${who} ${ns} seeded`).toEqual([...ids].sort());
    const n = await work.deleteIdPrefix!('~o~acme:bob:');
    const nAcme = await acme.deleteIdPrefix!('~o~acme:bob:');
    const left: Record<string, string[]> = {};
    for (const [who, h, nss] of handles) for (const ns of nss) left[`${who}:${ns}`] = await idsOf(h, ns);
    const expected = ['sys-1', 'x~o~acme:bob:1', 'pre:~o~acme:bob:1', '~o~acme:bob%25:1'].sort();
    expect({ n, nAcme, left }).toEqual({ n: 6, nAcme: 3, left: { 'root:qjob': expected, 'root:evt:audit': expected, 'acme:qjob': expected } });
    // A prefix that matches nothing deletes nothing.
    expect(await work.deleteIdPrefix!('~o~acme:nobody:')).toBe(0);
    (results[name] ??= {}).primitive = { n, nAcme, left };
  });
}, 120_000);

// ── Scenario 4: what AgentMemory keeps (M-1/M-2 of the 0.7.0 release panel) ──────────────────────
// The person's threads and messages, their own working memory (`workingMemoryScope.resource`), a
// thread's working memory, and observational memory's journal records (the observer's summary). Asked
// with nothing but the storage: no store is listed, so none can be forgotten. Measured before: the
// person's working memory survived every erasure, and without `memory` so did every thread.
//
// And observational memory's vectors (`OMVEC`), written with no owner and so outside every erasure.
// (0.6.0's working memory under `res:<id>` / the bare thread id is no longer writable: the store refuses those keys.)
const MEM_KINDS = ['MEMTHREAD', 'WMRES', 'WMTHR', 'OM', 'OMVEC'] as const;
const MEM_TARGETS: Person[] = [{ who: 'ayse' }, { who: 'bob', orgId: 'acme' }];
const MEM_NEIGHBOURS: Person[] = [{ who: 'ayse', orgId: 'acme' }, { who: 'ayse:x' }, { who: 'bob' }, { who: 'bob', orgId: 'globex' }, { who: 'bob%' , orgId: 'acme' }];
const memThread = (i: number) => `mt-${i}`;

/** The store, initialised, with the memory port AgentMemory keeps its rows through. */
async function withMemoryPort(b: Backend): Promise<Backend> {
  await b.storage.init?.();
  expect(b.storage.capabilities.memory, 'the store has a memory port').not.toBe('none');
  return b;
}

async function memoryWorld(b: Backend, people: Person[]) {
  for (const [i, p] of people.entries()) {
    const tag = tagOf(p);
    const view = p.orgId ? withOrgStorage(b.storage, p.orgId) : b.storage;
    const observer = createMockModel(async () => finalTextResult(`OM|${tag}|`));
    const omVectors = { store: view.vectors!, embed: async (texts: string[]) => texts.map(() => [1, 0]) };
    const mem = new AgentMemory({ storage: view, workingMemory: { scope: 'resource' }, observationalMemory: { enabled: true, observerModel: observer, observation: { messageThreshold: 3 }, omVectors } });
    const t = memThread(i);
    await mem.createThread({ id: t, resourceId: p.who });
    for (let n = 0; n < 4; n++) await mem.append(t, [{ role: 'user', content: `MEMTHREAD|${tag}| ${n}` }]);
    await mem.compact(t);
    await mem.applyWorkingMemoryUpdate(t, { v: `WMRES|${tag}|` }, p.who);
    await new AgentMemory({ storage: view, workingMemory: { scope: 'thread' } }).applyWorkingMemoryUpdate(t, { v: `WMTHR|${tag}|` });
  }
}

/** Every person's threads, messages and working memory, as text. */
async function memoryDump(b: Backend, people: Person[]): Promise<string> {
  const out: string[] = [];
  for (const [i, p] of people.entries()) {
    const m = (p.orgId ? withOrgStorage(b.storage, p.orgId) : b.storage).memory!;
    out.push(JSON.stringify((await m.getMessages(memThread(i), { limit: 100 })).items.map((r) => r.message)));
    out.push(JSON.stringify(await m.getObservations(memThread(i))));
    out.push(JSON.stringify(await m.getWorkingMemory(workingMemoryScope.resource(p.who)) ?? null));
    out.push(JSON.stringify(await m.getWorkingMemory(workingMemoryScope.thread(memThread(i))) ?? null));
  }
  // Every table of the store (threads, messages, working memory, observations …): what AgentMemory kept, read raw. The vectors
  // table is read below as the observation vectors, which are told apart from the observations by their kind.
  out.push(...(await storeRows(b.storage, ['vectors', 'gnl_vectors'])));
  // Observation vectors, from every partition: the observer's `OM|…|` text, read back as `OMVEC|…|`.
  for (const org of new Set(people.map((p) => p.orgId))) {
    const v = (org ? withOrgStorage(b.storage, org) : b.storage).vectors!;
    for (const m of await v.query([1, 0], 1000)) out.push(m.text.replace(/^OM\|/, 'OMVEC|'));
  }
  return out.join('\n');
}

function memSurvivors(text: string, people: Person[]): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const p of people) {
    const tag = tagOf(p);
    out[tag] = MEM_KINDS.filter((k) => text.includes(`${k}|${tag}|`) || text.includes(JSON.stringify(`${k}|${tag}|`).slice(1, -1)));
  }
  return out;
}

describe.each(BACKENDS)('eraseSubject(storage) and AgentMemory on %s', (name, make) => {
  it('the person\'s threads, messages, working memory and observations go; namesakes and lookalikes keep theirs', async () => {
    const b = await withMemoryPort(await make());
    const people = [...MEM_TARGETS, ...MEM_NEIGHBOURS];
    await memoryWorld(b, people);
    const before = memSurvivors(await memoryDump(b, people), people);
    for (const p of people) expect(before[tagOf(p)], `seeded ${tagOf(p)}`).toEqual([...MEM_KINDS]);

    const root = toJournal(b.storage.runs);
    const reports = [];
    for (const p of MEM_TARGETS) reports.push(await erase(b, root, p));

    const after = memSurvivors(await memoryDump(b, people), people);
    for (const p of MEM_TARGETS) expect(after[tagOf(p)], `erased ${tagOf(p)}`).toEqual([]);
    for (const p of MEM_NEIGHBOURS) expect(after[tagOf(p)], `kept ${tagOf(p)}`).toEqual([...MEM_KINDS]);
    // Working memory: the person's own and the thread's.
    for (const r of reports) expect({ threads: r.memoryThreads, wm: r.workingMemory, unreached: r.unreachedThreads }).toEqual({ threads: 1, wm: 1, unreached: [] });
    (results[name] ??= {}).memory = after;
  });
});

describe('drift: every store gives the in-memory store\'s answer', () => {
  it('the same scenarios, the same survivors, on every store', () => {
    const names = BACKENDS.map(([n]) => n);
    const ran = names.filter((n) => results[n]?.neighbours && results[n]?.literal && results[n]?.lone && results[n]?.primitive && results[n]?.memory);
    expect(ran, 'every store completed every scenario').toEqual(names);
    const strip = (r: Record<string, unknown>) => ({ ...r, neighbours: (r.neighbours as { after: unknown }).after });
    const reference = strip(results.InMemory!);
    for (const n of names) expect(strip(results[n]!), n).toEqual(reference);
  });
});
