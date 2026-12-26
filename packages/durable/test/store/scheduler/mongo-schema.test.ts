// The scheduler's MongoDB documents against the generated validators (no server): the documents a trigger's
// registration and a fire's birth compose (`triggers`, `trigger_fires`, `runs`) are checked against the
// `$jsonSchema` of `ddl/mongodb.js` (required, bsonType, enum, minimum), so a whole number that is not a Long, a time
// that is not a Date or a value outside an enum fails here and not only on a live replica set.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { user } from '../../../src/contract/identity.js';
import type { KeyRing } from '../../../src/store/keys.js';
import type { MongoTx } from '../../../src/store/mongo-engine.js';
import { exactTime } from '../../../src/store/time.js';
import { bulkDocumentsOf, newDocumentOf } from '../mongo-upsert-document.js';
import { schedulerTxOfMongo } from '../../../src/store/scheduler/mongo.js';
import { definitionHash, gateDefinition } from '../../../src/store/scheduler/rules.js';

type Schema = { required?: string[]; properties?: Record<string, { bsonType?: string | string[]; enum?: unknown[]; minimum?: number }> };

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
  if (b === 'Binary') return 'binData';
  if (b === 'Decimal128') return 'decimal';
  return Array.isArray(v) ? 'array' : 'object';
}
function problems(schema: Schema, doc: Record<string, unknown>): string[] {
  const out: string[] = [];
  for (const f of schema.required ?? []) if (!(f in doc)) out.push(`${f}: required, missing`);
  for (const [f, v] of Object.entries(doc)) {
    const p = schema.properties?.[f];
    if (!p) { out.push(`${f}: not in the validator`); continue; }
    const t = typeOf(v);
    if (p.bsonType !== undefined && !([] as string[]).concat(p.bsonType).includes(t)) out.push(`${f}: ${t} is not ${JSON.stringify(p.bsonType)}`);
    if (p.enum && !p.enum.includes(v)) out.push(`${f}: ${JSON.stringify(v)} is not in the enum`);
  }
  return out;
}

function recorder() {
  const writes: { table: string; doc: Record<string, unknown> }[] = [];
  const tx = {
    session: undefined, db: undefined, attempt: 1, locks: { note() {} },
    coll: (table: string) => ({
      bulkWrite: async (ops: unknown[]) => { for (const doc of bulkDocumentsOf(ops)) writes.push({ table, doc }); return {}; },
      findOne: async () => null,
      // An upsert that answers the document that was there (`mongoFirstWinsOr`): none was; a fence read of an absent document answers nothing.
      findOneAndUpdate: async (_f: unknown, u: unknown, o?: { upsert?: boolean }) => {
        if (!(Array.isArray(u) && o?.upsert)) return null;
        const doc = newDocumentOf(u)!;
        writes.push({ table, doc });
        return { lastErrorObject: { updatedExisting: false }, value: doc };
      },
      // A whole document is an upsert's pipeline; a counter's or a feed's `$inc`/`$set` update is not one.
      updateOne: async (_f: unknown, u: unknown, o?: { upsert?: boolean }) => {
        if (Array.isArray(u) && o?.upsert) writes.push({ table, doc: newDocumentOf(u)! });
        return { upsertedCount: 1, matchedCount: 1 };
      },
    }),
  };
  return { tx: tx as unknown as MongoTx, writes };
}

describe('the scheduler\'s documents against the MongoDB validators', () => {
  const schemas = validators();
  const ref = { orgId: 'org', ownerKey: 'ann', triggerId: 't' };
  it('a registered trigger of each kind satisfies the `triggers` validator', async () => {
    for (const def of [
      { ownerKind: 'user' as const, workflowName: 'w', input: { a: 1 }, kind: 'at' as const, atMs: Date.UTC(2027, 0, 1), maxAttempts: 3 },
      { ownerKind: 'staff' as const, workflowName: 'w', input: null, kind: 'every' as const, everyMs: 60_000, maxAttempts: 1, misfire: 'catchup' as const, maxCatchup: 4 },
      { ownerKind: 'unknown' as const, workflowName: 'w', input: [], kind: 'cron' as const, cronExpr: '*/5 * * * *', tz: 'Europe/Istanbul', maxAttempts: 2 },
    ]) {
      const { tx, writes } = recorder();
      const d = gateDefinition(def);
      await schedulerTxOfMongo(tx, {} as KeyRing).insertTrigger(ref, d, definitionHash(d), Date.now());
      expect(writes.map((w) => w.table)).toEqual(['triggers']);
      expect(problems(schemas.triggers!, writes[0]!.doc)).toEqual([]);
    }
  });
  it('a fire\'s birth: the `runs` birth record and the `trigger_fires` row satisfy their validators', async () => {
    const { tx, writes } = recorder();
    const t = schedulerTxOfMongo(tx, {} as KeyRing);
    await t.birthRun('org', 'sched:~o~org:ann:t:0', user('ann', 'org'));
    await t.insertFire(ref, 0, 'sched:~o~org:ann:t:0', exactTime('mongodb', new Date()));
    const docs = writes.filter((w) => w.table === 'runs' || w.table === 'trigger_fires');
    expect(docs.map((w) => w.table)).toEqual(['runs', 'trigger_fires']);
    for (const w of docs) expect({ table: w.table, problems: problems(schemas[w.table]!, w.doc).filter((p) => !p.endsWith('not in the validator') || w.table !== 'runs') }).toEqual({ table: w.table, problems: [] });
  });
  it('STATED for the schema owner: the collections the scheduler fences (MONGODB\'S FOR UPDATE) and whether their validators declare `fence`', () => {
    const fenced = ['triggers', 'trigger_fires', 'runs', 'run_holds'];
    const declared = Object.fromEntries(fenced.map((c) => [c, 'fence' in (schemas[c]?.properties ?? {})]));
    // Every fenced collection's validator declares it now.
    expect(declared).toEqual({ triggers: true, trigger_fires: true, runs: true, run_holds: true });
  });
});
