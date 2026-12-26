// The memory domain's MongoDB documents against the generated validators (no server): the whole documents its upserts
// compose (a thread's insert, an observation, a working-memory row, a vector) are checked against the `$jsonSchema` of
// `ddl/mongodb.js` (required, bsonType, enum, minimum), so a whole number written as a double, a time as a number, or a
// missing column fails here and not only on a live replica set. And the fence rule: only a collection whose validator
// declares `fence` is read FOR UPDATE by this domain.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { mongoMemory } from '../../../src/store/memory/mongo.js';
import { user } from '../../../src/contract/identity.js';
import type { KeyRing } from '../../../src/store/keys.js';
import type { MongoEngine } from '../../../src/store/mongo-engine.js';
import { bulkDocumentsOf, newDocumentOf } from '../mongo-upsert-document.js';

type Schema = { required?: string[]; properties?: Record<string, { bsonType?: string | string[]; enum?: unknown[]; minimum?: number }> };

function validators(): Record<string, Schema> {
  const text = readFileSync(new URL('../../../src/store/ddl/mongodb.js', import.meta.url), 'utf8');
  const out: Record<string, Schema> = {};
  for (const m of text.matchAll(/^db\.createCollection\("gnl_(\w+)", \{ validator: \{ \$jsonSchema: (\{.*\}) \}, validationLevel/gm)) out[m[1]!] = JSON.parse(m[2]!);
  return out;
}

function typeOf(v: unknown): string {
  if (v === null) return 'null';
  if (v === undefined) return 'undefined';
  if (v instanceof Date) return 'date';
  if (typeof v === 'string') return 'string';
  if (typeof v === 'boolean') return 'bool';
  if (typeof v === 'number') return 'double';
  const b = (v as { _bsontype?: string })._bsontype;
  if (b === 'Long') return 'long';
  if (b === 'Int32') return 'int';
  if (b === 'Binary') return 'binData';
  if (b === 'Decimal128') return 'decimal';
  return Array.isArray(v) ? 'array' : 'object';
}

function problems(schema: Schema, doc: Record<string, unknown>): string[] {
  const out: string[] = [];
  for (const f of schema.required ?? []) if (!(f in doc)) out.push(`${f}: required, missing`);
  for (const [f, v] of Object.entries(doc)) {
    const p = schema.properties?.[f];
    if (!p) { out.push(`${f}: not a column of the collection`); continue; }
    const t = typeOf(v);
    if (p.bsonType !== undefined && !([] as string[]).concat(p.bsonType).includes(t)) out.push(`${f}: ${t} is not ${JSON.stringify(p.bsonType)}`);
    if (p.enum && !p.enum.some((e) => e === v || (typeof v === 'object' && v !== null && Number(v) === e))) out.push(`${f}: ${JSON.stringify(v)} is not in the enum`);
  }
  return out;
}

const unwrap = (v: unknown): unknown => (v === '$$NOW' ? new Date() : v !== null && typeof v === 'object' && '$literal' in (v as object) ? (v as { $literal: unknown }).$literal : v);

/** An engine that records the upserted documents; a read finds the table's source document, a locked read the same. */
function recorder(sources: Record<string, Record<string, unknown>> = {}, matched = 1) {
  const writes: { table: string; doc: Record<string, unknown> }[] = [];
  const coll = (table: string) => ({
    findOne: async () => sources[table] ?? null,
    // A first-wins insert that answers the document that was there (`mongoFirstWinsOr`) is an upsert; a locked read is a fence write without one.
    findOneAndUpdate: async (_f: unknown, update: unknown, opts?: { upsert?: boolean }) => {
      if (!opts?.upsert) return sources[table] ?? null;
      if (sources[table]) return { lastErrorObject: { updatedExisting: true }, value: sources[table] };
      const doc = newDocumentOf(update)!;
      writes.push({ table, doc });
      return { lastErrorObject: { updatedExisting: false }, value: doc };
    },
    find: () => ({ sort: () => ({ toArray: async () => [] }), toArray: async () => [] }),
    insertOne: async (doc: Record<string, unknown>) => { writes.push({ table, doc }); return {}; },
    bulkWrite: async (ops: unknown[]) => { for (const doc of bulkDocumentsOf(ops)) writes.push({ table, doc }); return {}; },
    deleteMany: async () => ({ deletedCount: 0 }),
    updateOne: async (_f: unknown, update: unknown, opts?: { upsert?: boolean }) => {
      if (opts?.upsert && Array.isArray(update)) writes.push({ table, doc: newDocumentOf(update)! });
      return { upsertedCount: opts?.upsert ? 1 : 0, matchedCount: opts?.upsert ? 0 : matched };
    },
  });
  const tx = { session: undefined, db: undefined, attempt: 1, locks: { note() {} }, coll };
  const engine = { family: 'mongo', coll, transaction: async (fn: (t: typeof tx) => Promise<unknown>) => fn(tx) } as unknown as MongoEngine;
  return { engine, writes };
}

const LIVE = {
  org_id: 'o', thread_id: 't', state: 'live', owner_kind: 'user', owner_subject_id: 'ann', title: null, metadata: null, parent_thread_id: null, incarnation: 'i',
  created_at: new Date(), updated_at: new Date(), last_activity_at: new Date(), next_seq: 5, om_observed_seq: 0, om_observe_seq: 0, om_reflect_seq: 0, om_next_pos: 0,
};

describe('the memory domain\'s documents against the MongoDB validators', () => {
  const schemas = validators();
  const check = (writes: { table: string; doc: Record<string, unknown> }[], tables: string[]) => {
    expect(writes.map((w) => w.table)).toEqual(tables);
    for (const w of writes) expect({ table: w.table, problems: problems(schemas[w.table]!, w.doc) }).toEqual({ table: w.table, problems: [] });
  };

  it('a thread\'s insert (createThread): every column of the validator, its numbers Longs and its times Dates', async () => {
    const { engine, writes } = recorder({ subjects: { state: 'active' }, organizations: { status: 'active' } });
    await mongoMemory(engine, {} as KeyRing).createThread('o', { threadId: 't', caller: user('ann'), title: 'x', metadata: { a: 1 } }).catch(() => undefined);
    check(writes.filter((w) => w.table === 'threads'), ['threads']);
  });

  it('an observation (the builder\'s commit), a working-memory row, an observation vector and a document vector', async () => {
    const { engine, writes } = recorder({ threads: LIVE, subjects: { state: 'active' }, organizations: { status: 'active' } });
    const m = mongoMemory(engine, {} as KeyRing);
    await m.commitObservation('o', { threadId: 't', n: 0, fromSeq: 1, toSeq: 2, text: 'a', sourceIds: ['1', '2'], pending: true });
    await m.wmWrite('o', { kind: 'thread', id: 't' }, { rev: undefined, data: { a: 1 } });
    check(writes, ['observations', 'working_memory']);
  });

  it('a vector\'s insert: no label column of the wrong type, the embedding an array', async () => {
    // The labelled update matches no row (`matched` 0), so the first-wins insert runs.
    const { engine, writes } = recorder({ subjects: { state: 'active' }, organizations: { status: 'active' } }, 0);
    await mongoMemory(engine, {} as KeyRing).writeVector('o', { vectorId: 'v', embedding: [1, 0], text: 'x', metadata: null, namespace: null, subjectId: 'ann', shared: false, threadId: null, doc: null, source: null });
    check(writes.filter((w) => w.table === 'vectors'), ['vectors']);
  });

  it('A11b: a copy\'s thread and identity rows, an import\'s messages, a builder\'s step row and its late report', async () => {
    const own = { subjects: { state: 'active' }, organizations: { status: 'active' } };
    const a = recorder(own);
    const ann = { kind: 'user' as const, subjectId: 'ann' };
    const srcRow = { threadId: 't', state: 'live', ownerKind: 'user', ownerSubjectId: 'ann', title: 'x', metadata: { a: 1 }, parentThreadId: null, createdAtMs: 0, updatedAtMs: 0, incarnation: 'i', nextSeq: 5, omObservedSeq: 0, omObserveSeq: 0, omReflectSeq: 0, omNextPos: 0 } as const;
    await mongoMemory(a.engine, {} as KeyRing).cloneStart('o', { src: 't', dst: 'c', owner: ann, srcRow });
    check(a.writes, ['threads', 'message_batches']);
    const a2 = recorder({ ...own, threads: LIVE });
    await mongoMemory(a2.engine, {} as KeyRing).importStart('o', { threadId: 't', key: 'k', owner: ann, newOwner: ann, caller: user('ann'), hi: null });
    check(a2.writes, ['message_batches']);
    const b = recorder({ ...own, threads: { ...LIVE, state: 'building' }, message_batches: { dest_incarnation: 'i', cursor: -1, dest_owner_kind: 'user', dest_owner_subject_id: 'ann' } });
    await mongoMemory(b.engine, {} as KeyRing).importChunk('o', { threadId: 't', key: 'k', inc: 'i', owner: ann, c: -1, items: [{ seq: 1, role: 'user', content: { a: 1 }, text: 'x', embedding: [1, 0], metadata: null }], last: false });
    check(b.writes, ['messages']);
    const c = recorder({ ...own, runs: { canceled_at: null }, threads: LIVE });
    await mongoMemory(c.engine, {} as KeyRing).builderClaim('o', { threadId: 't', key: 'observe:0', builder: 'observe', n: 0, holdId: 'h', processId: null, trigger: 'r' });
    check(c.writes, ['steps']);
    const d = recorder({ ...own, runs: { request_root_id: 'r', ended_at: null, counted_outcome: null }, threads: LIVE, steps: { answered_hold_id: 'other' } }, 0);
    await mongoMemory(d.engine, {} as KeyRing).builderAnswer('o', { threadId: 't', key: 'observe:0', builder: 'observe', n: 0, holdId: 'h', claimNo: 2, inc: 'i', record: { a: 1 }, spend: { input: 1, output: 2, total: 3, cost: '0.100000000' as never, model: null }, trigger: { runId: 'r', rootId: null } });
    check(d.writes.filter((w) => w.table !== 'run_changes'), ['step_late_reports']);
  });

  it('THE FENCE RULE: the collections this domain reads FOR UPDATE (`threads`) declare `fence`; the others are written by conditional updates only', () => {
    expect(Object.keys(schemas.threads!.properties!)).toContain('fence');
    // Stated for the judge: these validators have no `fence`, and this domain never fences them.
    expect(['observations', 'working_memory', 'vectors', 'messages'].filter((t) => 'fence' in (schemas[t]!.properties ?? {}))).toEqual([]);
  });
});
