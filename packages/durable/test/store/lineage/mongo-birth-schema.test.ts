// The fork's birth documents on MongoDB against the generated validators (no server): the documents the birth's
// first-wins upserts compose are checked against the `$jsonSchema` of `ddl/mongodb.js` (required, bsonType, enum,
// minimum), so a value of the wrong type or outside an enum fails here and not only on a live replica set.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { mongoLineage } from '../../../src/store/lineage/mongo.js';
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
  if (b === 'Decimal128') return 'decimal';
  if (b === 'Binary') return 'binData';
  return Array.isArray(v) ? 'array' : 'object';
}

/** The problems of one document (what the update pipeline's `$set` leaves) against a collection's validator. */
function problems(schema: Schema, doc: Record<string, unknown>): string[] {
  const out: string[] = [];
  for (const f of schema.required ?? []) if (!(f in doc)) out.push(`${f}: required, missing`);
  for (const [f, v] of Object.entries(doc)) {
    const p = schema.properties?.[f];
    if (!p) continue;
    const t = typeOf(v);
    if (p.bsonType !== undefined && !([] as string[]).concat(p.bsonType).includes(t)) out.push(`${f}: ${t} is not ${JSON.stringify(p.bsonType)}`);
    if (p.enum && !p.enum.includes(v)) out.push(`${f}: ${JSON.stringify(v)} is not in the enum`);
    if (p.minimum !== undefined && typeof v === 'number' && v < p.minimum) out.push(`${f}: below the minimum`);
  }
  return out;
}

/** An engine that records the documents the upserts make; a read finds the table's source document, a locked read finds nothing. */
function recorder(sources: Record<string, Record<string, unknown>> = {}) {
  const writes: { table: string; doc: Record<string, unknown> }[] = [];
  const tx = {
    session: undefined, db: undefined, attempt: 1, locks: { note() {} },
    coll: (table: string) => ({
      findOne: async () => sources[table] ?? null,
      // An upsert that answers the document that was there (`mongoFirstWinsOr`); a fence read of an absent document answers nothing.
      findOneAndUpdate: async (_f: unknown, update: unknown, opts?: { upsert?: boolean }) => {
        if (!(Array.isArray(update) && opts?.upsert)) return null;
        if (sources[table]) return { lastErrorObject: { updatedExisting: true }, value: sources[table] };
        const doc = newDocumentOf(update)!;
        writes.push({ table, doc });
        return { lastErrorObject: { updatedExisting: false }, value: doc };
      },
      bulkWrite: async (ops: unknown[]) => { for (const doc of bulkDocumentsOf(ops)) writes.push({ table, doc }); return {}; },
      // The document a new key gets from the update pipeline (the first-wins one, or a `$set` one), worked out as a server does.
      updateOne: async (_f: unknown, pipeline: unknown) => { writes.push({ table, doc: newDocumentOf(pipeline)! }); return { upsertedCount: 1 }; },
    }),
  };
  const engine = { family: 'mongo', coll: () => ({}), transaction: async (fn: (t: typeof tx) => Promise<unknown>) => fn(tx) } as unknown as MongoEngine;
  return { engine, writes };
}

describe('the fork\'s birth documents against the MongoDB validators', () => {
  const schemas = validators();
  it('the validators are found in the generated file', () => {
    expect(Object.keys(schemas)).toEqual(expect.arrayContaining(['runs', 'run_details']));
  });
  it('the birth record and its details record satisfy their collections\' validators', async () => {
    const { engine, writes } = recorder();
    const e = mongoLineage(engine, {} as KeyRing).engine('org');
    await e.tx('birth', async (t) => {
      await t.insertBirth('fork-1', { kind: null, startedBy: 'fork', entityName: null, parentRunId: null, requestRootId: 'fork-1', familyRootId: 'fork-1', threadId: null, owner: user('ann', 'org'), forkedFrom: 'src', ownerRecorded: true });
      await t.insertBirthDetails('fork-1', Buffer.alloc(32, 7));
    });
    expect(writes.map((w) => w.table)).toEqual(['runs', 'run_details']);
    for (const w of writes) expect({ table: w.table, problems: problems(schemas[w.table]!, w.doc) }).toEqual({ table: w.table, problems: [] });
  });

  it('a copied step, call and request: the whole numbers the driver reads as plain numbers go back as Longs', async () => {
    const at = new Date();
    // As the driver reads them: a Long or Int32 is a plain JS number, a Date a Date, a Decimal128 and a Binary themselves.
    const sources = {
      steps: { org_id: 'org', owner_kind: 'run', owner_id: 'src', step_key: 'model:0', kind: 'model', state: 'succeeded', claim_started_at: at, req_hash: null, attempts: 1, fallback_step_key: null, seq: 3, payload: { n: 1 }, partial: false },
      tool_calls: {
        org_id: 'org', call_id: 'c1', run_id: 'src', request_root_id: 'src', call_address: 'src:t1', tool_call_id: 't1', tool_name: 'charge', dedupe: 'call', state: 'succeeded', claim_epoch: 2, attempt: 1,
        claim_ttl_ms: 30000, side_effect: true, delegation: false, declared_not_done_attempts: 1, started_at: at, window_pointed: false, seat_state: 'none', ord: 4,
      },
      run_details: { org_id: 'org', run_id: 'src', input: { m: 1 }, input_hash: null, input_hash_form: 'json', max_tokens: 100, max_tool_calls: 5, max_steps: 9, limits_version: 1, limits_source: 'birth', created_at: at },
    };
    const { engine, writes } = recorder(sources);
    const e = mongoLineage(engine, {} as KeyRing).engine('org');
    await e.tx('copy', async (t) => {
      await t.copyStep('src', 'model:0', 'fork-1', 0);
      await t.copyCall({ callId: 'c1', callAddress: 'src:t1' } as never, 'src', 'fork-1', 'fork-c1', 'fork-1', 1);
      await t.copyRequest('src', 'fork-1', { threadId: null, entityName: null, kind: null } as never);
    });
    const copies = writes.filter((w) => w.table !== 'runs'); // the run's own `$ifNull` update is not a whole document
    expect(copies.map((w) => w.table)).toEqual(['steps', 'tool_calls', 'run_details']);
    for (const w of copies) expect({ table: w.table, problems: problems(schemas[w.table]!, w.doc) }).toEqual({ table: w.table, problems: [] });
  });
});
