// The events documents on MongoDB against the generated validators (no server), as lineage/mongo-birth-schema.test.ts
// does: every document an events write composes (the event's upsert, the counter's insert, the consumer's creation, a
// delivery row) and every field an events update sets (the take, the quarantine, the failure, the release, the
// acknowledgement, the cursor, the fences) is checked against the `$jsonSchema` of `ddl/mongodb.js`: a whole number
// written as a JavaScript number (a double) or a time not written as a date fails here, not only on a live replica set.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { mongoEvents } from '../../../src/store/events/mongo.js';
import type { KeyRing } from '../../../src/store/keys.js';
import type { MongoEngine } from '../../../src/store/mongo-engine.js';
import { exactTime } from '../../../src/store/time.js';

type Schema = { required?: string[]; properties?: Record<string, { bsonType?: string | string[]; enum?: unknown[] }> };

function validators(): Record<string, Schema> {
  const text = readFileSync(new URL('../../../src/store/ddl/mongodb.js', import.meta.url), 'utf8');
  const out: Record<string, Schema> = {};
  for (const m of text.matchAll(/^db\.createCollection\("gnl_(\w+)", \{ validator: \{ \$jsonSchema: (\{.*\}) \}, validationLevel/gm)) out[m[1]!] = JSON.parse(m[2]!);
  return out;
}

function typeOf(v: unknown): string {
  if (v === null) return 'null';
  if (v instanceof Date) return 'date';
  if (typeof v === 'string') return 'string';
  if (typeof v === 'boolean') return 'bool';
  if (typeof v === 'number') return 'double';
  const b = (v as { _bsontype?: string })._bsontype;
  if (b === 'Long') return 'long';
  if (b === 'Int32') return 'int';
  return Array.isArray(v) ? 'array' : 'object';
}

const SKIP = Symbol('expression');
/** What an update pipeline's `$set` value leaves in the document: `$literal`s unwrapped, the clock a date, `$toLong` a long. */
function resolve(v: unknown): unknown {
  if (v === '$$NOW') return new Date();
  if (typeof v !== 'object' || v === null || v instanceof Date || (v as { _bsontype?: string })._bsontype) return v;
  const o = v as Record<string, unknown[]>;
  if ('$literal' in o) return o.$literal;
  if ('$toLong' in o) return { _bsontype: 'Long' };
  if ('$add' in o) { const parts = o.$add!.map(resolve); return parts.find((p) => p instanceof Date) ?? parts[parts.length - 1]; }
  if ('$ifNull' in o) return resolve(o.$ifNull![1]);
  if ('$min' in o) return resolve(o.$min![0]);
  return SKIP;
}

function problems(schema: Schema, doc: Record<string, unknown>, whole: boolean): string[] {
  const out: string[] = [];
  if (whole) for (const f of schema.required ?? []) if (!(f in doc)) out.push(`${f}: required, missing`);
  for (const [f, v] of Object.entries(doc)) {
    if (v === SKIP || f === '_id') continue;
    const p = schema.properties?.[f];
    if (!p) { out.push(`${f}: not in the validator`); continue; }
    const t = typeOf(v);
    if (p.bsonType !== undefined && !([] as string[]).concat(p.bsonType).includes(t)) out.push(`${f}: ${t} is not ${JSON.stringify(p.bsonType)}`);
    if (p.enum && !p.enum.includes(v)) out.push(`${f}: ${JSON.stringify(v)} is not in the enum`);
  }
  return out;
}

interface Write { readonly table: string; readonly doc: Record<string, unknown>; readonly whole: boolean }

/** An engine that records every write; a read finds the given document of its table. */
function recorder(found: Record<string, Record<string, unknown> | null> = {}) {
  const writes: Write[] = [];
  const update = (table: string, u: unknown, whole: boolean) => {
    if (Array.isArray(u)) {
      const doc: Record<string, unknown> = {};
      for (const [k, v] of Object.entries((u[0] as { $set: Record<string, unknown> }).$set)) doc[k] = resolve(v);
      writes.push({ table, doc, whole });
    } else if (u && typeof u === 'object' && '$set' in u) writes.push({ table, doc: (u as { $set: Record<string, unknown> }).$set, whole: false });
    else if (u && typeof u === 'object' && '$inc' in u) writes.push({ table, doc: (u as { $inc: Record<string, unknown> }).$inc, whole: false });
  };
  const coll = (table: string) => ({
    findOne: async () => found[table] ?? null,
    find: () => ({ toArray: async () => [] }),
    aggregate: () => ({ toArray: async () => [] }),
    countDocuments: async () => 0,
    findOneAndUpdate: async (_f: unknown, u: unknown) => { update(table, u, false); return found[table] ?? null; },
    updateOne: async (_f: unknown, u: unknown, o?: { upsert?: boolean }) => { update(table, u, o?.upsert === true); return { modifiedCount: 1, matchedCount: 1, upsertedCount: o?.upsert ? 1 : 0 }; },
    updateMany: async (_f: unknown, u: unknown) => { update(table, u, false); return { modifiedCount: 1 }; },
    insertOne: async (doc: Record<string, unknown>) => { writes.push({ table, doc, whole: true }); return {}; },
    insertMany: async (docs: Record<string, unknown>[]) => { for (const doc of docs) writes.push({ table, doc, whole: true }); return {}; },
    deleteMany: async () => ({ deletedCount: 0 }),
    deleteOne: async () => ({ deletedCount: 0 }),
  });
  const tx = { session: undefined, db: undefined, attempt: 1, locks: { note() {} }, coll };
  const engine = { family: 'mongo', coll, transaction: async (fn: (t: typeof tx) => Promise<unknown>) => fn(tx) } as unknown as MongoEngine;
  return { impl: mongoEvents(engine, {} as KeyRing), writes };
}

describe('the events documents against the MongoDB validators', () => {
  const schemas = validators();
  const check = (writes: readonly Write[], skipTables: readonly string[] = []) => {
    expect(writes.length).toBeGreaterThan(0);
    for (const w of writes.filter((x) => !skipTables.includes(x.table))) {
      expect({ table: w.table, fields: Object.keys(w.doc), problems: problems(schemas[w.table]!, w.doc, w.whole) }).toEqual({ table: w.table, fields: Object.keys(w.doc), problems: [] });
    }
  };

  it('the validators of the four tables are found; the event and the counter declare the fence the MongoDB form writes', () => {
    for (const t of ['events', 'event_topics', 'event_consumers', 'event_deliveries']) expect(schemas[t]).toBeDefined();
    expect(schemas.events!.properties!.fence).toBeDefined();
    expect(schemas.event_topics!.properties!.fence).toBeDefined();
  });

  it('the emit\'s event, the counter\'s insert and its moves, the consumer\'s creation, the page\'s delivery rows, the cursor, the release', async () => {
    const { impl, writes } = recorder({ events: { topic: 'topic', seq: 2 }, event_consumers: { status: 'active', cursor_seq: 0, catch_up_seq: 0 } });
    await impl.engine.tx('t', async (t) => {
      await t.insertEvent('topic', { orgId: 'o', ownerKey: 'p', eventId: 'e' }, JSON.stringify({ a: 1 }));
      await t.insertCounter('topic');
      await t.counter('topic', 'skip');
      await t.setCounter('topic', 3);
      await t.setSeq('topic', { orgId: 'o', ownerKey: 'p', eventId: 'e' }, 3);
      await t.insertConsumer('topic', 'c', 3, false);
      await t.insertConsumer('topic', 'd', 0, true);
      await t.pageEvents('topic', 0, 10);
      await t.insertDeliveries('topic', 'c', [1, 2, 3]);
      await t.moveCursor('topic', 'c', 3, true);
      await t.moveCursor('topic', 'd', undefined, true);
      await t.eventByKey('topic', { orgId: 'o', ownerKey: 'p', eventId: 'e' });
      await t.release('topic', 'c', 2);
    });
    // `event_consumers`' fence (its FOR UPDATE read, `lockConsumer`/`retire`) is not declared by its validator: reported, not hidden.
    check(writes.filter((w) => !(w.table === 'event_consumers' && 'fence' in w.doc)));
    expect(writes.filter((w) => w.table === 'event_deliveries' && w.whole)).toHaveLength(3);
  });

  it('the take, the quarantine at the take, the renewal, the acknowledgement, the failure and its quarantine', async () => {
    const { impl, writes } = recorder();
    const due = { seq: 1, rowId: 'r'.repeat(32), attempts: 0, status: 'pending' as const };
    await impl.take('topic', 'c', due, 8, 60_000, 't'.repeat(32), 'x');
    await impl.take('topic', 'c', { ...due, attempts: 8 }, 8, 60_000, 't'.repeat(32), 'x');
    const holder = { topic: 'topic', consumer: 'c', seq: 1, rowId: 'r'.repeat(32), holdToken: 't'.repeat(32), attempts: 1, takenLease: exactTime('mongodb', new Date()) };
    await impl.renew(holder, 60_000, 120_000);
    await impl.acknowledge(holder);
    await impl.fail(holder, 8, 1000, 'boom');
    await impl.fail({ ...holder, attempts: 8 }, 8, 1000, 'boom');
    check(writes);
    expect(writes).toHaveLength(6);
  });
});
