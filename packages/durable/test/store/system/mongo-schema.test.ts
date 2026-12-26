// The system domain's documents on MongoDB against the generated validators (no server), as
// lineage/mongo-birth-schema.test.ts: the documents the domain's writes compose (an upsert pipeline's `$set`, an
// update's `$set` over its filter, a counter's `$inc`/`$setOnInsert`/`$currentDate`) are checked against the
// `$jsonSchema` of `ddl/mongodb.js` (required, bsonType, enum), so a whole number written as a double, a time not a Date
// or a value outside an enum fails here and not only on a live replica set.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { mongoSystem } from '../../../src/store/system/mongo.js';
import type { KeyRing } from '../../../src/store/keys.js';
import type { MongoEngine } from '../../../src/store/mongo-engine.js';
import type { AuditRow } from '../../../src/store/system/ops.js';
import { bulkDocumentsOf, newDocumentOf } from '../mongo-upsert-document.js';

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
  if (typeof v === 'number') return Number.isInteger(v) ? 'int' : 'double';
  const b = (v as { _bsontype?: string })._bsontype;
  if (b === 'Long') return 'long';
  if (b === 'Int32') return 'int';
  if (b === 'Double') return 'double';
  if (b === 'Binary') return 'binData';
  return Array.isArray(v) ? 'array' : 'object';
}

function problems(schema: Schema, doc: Record<string, unknown>, whole: boolean): string[] {
  const out: string[] = [];
  if (whole) for (const f of schema.required ?? []) if (!(f in doc)) out.push(`${f}: required, missing`);
  for (const [f, v] of Object.entries(doc)) {
    const p = schema.properties?.[f];
    if (!p) { if (f !== 'fence') out.push(`${f}: not in the validator`); continue; }
    const t = typeOf(v);
    if (p.bsonType !== undefined && !([] as string[]).concat(p.bsonType).includes(t)) out.push(`${f}: ${t} is not ${JSON.stringify(p.bsonType)}`);
    // The server compares an enum's numbers by value across numeric types (a Long 64 is the enum's 64).
    const num = (x: unknown) => (x && typeof x === 'object' && '_bsontype' in x ? Number((x as { toString(): string }).toString()) : x);
    if (p.enum && !p.enum.some((e) => e === v || (typeof e === 'number' && num(v) === e))) out.push(`${f}: ${JSON.stringify(v)} is not in the enum`);
  }
  return out;
}

/** A pipeline stage's value as the server leaves it: `$literal` unwrapped, `$$NOW` a Date, `$add: ['$$NOW', n]` a Date. */
function resolve(v: unknown): unknown {
  if (v === '$$NOW') return new Date();
  if (v && typeof v === 'object' && '$literal' in v) return (v as { $literal: unknown }).$literal;
  if (v && typeof v === 'object' && '$add' in v) return new Date();
  return v;
}
/** The equality fields of a filter (a plain object or `$and` of clauses). */
function equalities(f: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const take = (o: Record<string, unknown>) => { for (const [k, v] of Object.entries(o)) if (!k.startsWith('$') && !(v && typeof v === 'object' && !(v instanceof Date) && !('_bsontype' in v) && Object.keys(v).some((x) => x.startsWith('$')))) out[k] = v; };
  if (Array.isArray(f.$and)) for (const c of f.$and as Record<string, unknown>[]) take(c); else take(f);
  return out;
}

function recorder() {
  const writes: { table: string; doc: Record<string, unknown>; whole: boolean }[] = [];
  const coll = (table: string) => ({
    bulkWrite: async (ops: unknown[]) => { for (const doc of bulkDocumentsOf(ops)) writes.push({ table, doc, whole: true }); return {}; },
    findOne: async () => null,
    find: () => ({ sort: () => ({ toArray: async () => [] }), toArray: async () => [] }),
    distinct: async () => [],
    countDocuments: async () => 0,
    findOneAndUpdate: async (filter: Record<string, unknown>, u: Record<string, Record<string, unknown>>, o: { upsert?: boolean }) => {
      if (Array.isArray(u) && o?.upsert) { const made = newDocumentOf(u)!; writes.push({ table, doc: made, whole: true }); return { lastErrorObject: { updatedExisting: false }, value: made }; } // a first-wins insert that answers the document that was there
      if (!o?.upsert) return null; // a fence read of an absent document
      const doc = { ...equalities(filter), ...(u.$setOnInsert ?? {}), ...(u.$inc ?? {}), ...Object.fromEntries(Object.keys(u.$currentDate ?? {}).map((k) => [k, new Date()])) };
      writes.push({ table, doc, whole: true });
      return { ...doc, value: Number((u.$inc as { value: { valueOf(): number } }).value.valueOf()) };
    },
    updateOne: async (filter: Record<string, unknown>, u: unknown, o?: { upsert?: boolean }) => {
      const set = Array.isArray(u) ? newDocumentOf(u)! : (u as { $set: Record<string, unknown> }).$set;
      writes.push({ table, doc: o?.upsert ? { ...equalities(filter), ...set } : set, whole: !!o?.upsert });
      return { upsertedCount: o?.upsert ? 1 : 0, modifiedCount: 1, matchedCount: 1 };
    },
  });
  const tx = { session: undefined, db: undefined, attempt: 1, locks: { note() {} }, coll };
  const engine = { family: 'mongo', coll, transaction: async (fn: (t: typeof tx) => Promise<unknown>) => fn(tx) } as unknown as MongoEngine;
  return { engine, writes };
}

describe('the system domain\'s documents against the MongoDB validators', () => {
  const schemas = validators();
  it('every document the domain writes satisfies its collection\'s validator', async () => {
    const { engine, writes } = recorder();
    const impl = mongoSystem(engine, {} as KeyRing);
    const line: AuditRow = { auditId: 'a'.repeat(32), actor: 'ops', action: 'mcp.repin', targetKind: 'mcp_tool', targetId: 's:t', reason: null, actingAs: null, subjectId: 'ann', detail: '{}' };
    await impl.appendAudit('o', line, [], (r) => r);
    await impl.addCounters('o', 'user', 'k', [{ field: 'n', delta: 1 }, { field: 'm', delta: 0.5 }], null);
    await impl.addCounters('o', 'suggstats', 'lesson:res:ann:s1', [{ field: 'injected', delta: 1 }], 'ann');
    await impl.pin('o', 's', 't', Buffer.alloc(32, 1));
    await impl.suggInsert('o', { suggId: 's1', scope: 'personal', ownerSubjectId: 'ann', rule: 'r', mechanism: 'm', vector: Buffer.alloc(8), embedModelId: null },
      { evidenceId: 'e1', runId: 'r1', sourceSuggestionId: null, subjectId: 'ann', threadId: null, tainted: false });
    await impl.cacheSet('o', 'k', 'v', 1000);
    await impl.cacheSet('o', 'k2', 'v', null);
    await impl.personPut('o', { subjectId: 'ann', namespace: 'lab:scenario', key: 'bot:1', value: '{}' });
    await impl.writeFrozen('o', 'r1', JSON.stringify({ ids: [], text: '' }));
    await impl.memoWrite('o', 'r1', { state: 'found', suggId: 's1', merged: false });
    await impl.memoWrite('o', 'r1', { state: 'none' });
    expect(new Set(writes.map((w) => w.table))).toEqual(new Set(['audit_log', 'counters', 'mcp_pins', 'suggestions', 'suggestion_evidence', 'cache', 'person_records', 'run_details', 'runs', 'run_changes']));
    for (const w of writes) expect({ table: w.table, problems: problems(schemas[w.table]!, w.doc, w.whole) }).toEqual({ table: w.table, problems: [] });
  });
});
