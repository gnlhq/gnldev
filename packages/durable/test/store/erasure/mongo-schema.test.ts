// The erasure's MongoDB documents against the generated validators (no server): the receipt the last transaction
// upserts (`erasures`), and every field the erasure's pipelines set on another domain's collection, are checked
// against the `$jsonSchema` of `ddl/mongodb.js`, so a time that is not a Date or a field the validator lacks fails here.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { KeyRing } from '../../../src/store/keys.js';
import type { MongoEngine, MongoTx } from '../../../src/store/mongo-engine.js';
import { mongoErasure } from '../../../src/store/erasure/mongo.js';
import { ERASED_BLANK } from '../../../src/store/cancel/rules.js';

type Schema = { required?: string[]; properties?: Record<string, { bsonType?: string | string[] }> };
function validators(): Record<string, Schema> {
  const text = readFileSync(new URL('../../../src/store/ddl/mongodb.js', import.meta.url), 'utf8');
  const out: Record<string, Schema> = {};
  for (const m of text.matchAll(/^db\.createCollection\("gnl_(\w+)", \{ validator: \{ \$jsonSchema: (\{.*\}) \}, validationLevel/gm)) out[m[1]!] = JSON.parse(m[2]!);
  return out;
}
const typeOf = (v: unknown): string => {
  if (v === null) return 'null';
  if (v instanceof Date) return 'date';
  if (typeof v === 'string') return 'string';
  const b = (v as { _bsontype?: string })._bsontype;
  return b === 'Binary' ? 'binData' : b === 'Long' ? 'long' : typeof v;
};

describe('the erasure\'s documents against the MongoDB validators', () => {
  const schemas = validators();
  it('the receipt the last transaction upserts satisfies the `erasures` validator', async () => {
    const writes: Record<string, unknown>[] = [];
    const tx = {
      session: undefined, db: undefined, attempt: 1, locks: { note() {} },
      coll: (table: string) => ({
        findOneAndUpdate: async () => (table === 'subjects' ? { state: 'erasing', erasure_id: 'e1', erasing_since: new Date(), erased_by: null } : null),
        findOne: async () => null,
        deleteOne: async () => ({ deletedCount: 1 }),
        updateOne: async (_f: unknown, u: Array<{ $set: Record<string, unknown> }>) => {
          if (table === 'erasures') writes.push(Object.fromEntries(Object.entries(u[0]!.$set).map(([k, v]) => [k, v === '$$NOW' ? new Date() : v && typeof v === 'object' && '$literal' in v ? (v as { $literal: unknown }).$literal : v])));
          return { matchedCount: 1, upsertedCount: 1 };
        },
      }),
    } as unknown as MongoTx;
    const engine = { family: 'mongo', transaction: (fn: (q: MongoTx) => Promise<unknown>) => fn(tx), coll: () => ({}) } as unknown as MongoEngine;
    const out = await mongoErasure(engine, {} as KeyRing).finishErasure('org', 'ann', 'e1', { digest: Buffer.alloc(32, 1), keyId: 'k'.repeat(16), counts: '{}' });
    expect(out).toBe('finished');
    expect(writes).toHaveLength(1);
    const s = schemas.erasures!;
    const doc = writes[0]!;
    expect((s.required ?? []).filter((f) => !(f in doc))).toEqual([]);
    expect(Object.entries(doc).filter(([f, v]) => !([] as string[]).concat(s.properties?.[f]?.bsonType ?? []).includes(typeOf(v)))).toEqual([]);
  });

  it('every field the erasure sets on another domain\'s collection is in that collection\'s validator', () => {
    const set: Record<string, readonly string[]> = {
      call_claims: ['state', 'subject_id', ...Object.keys(ERASED_BLANK)],
      questions: ['answered_by', 'answerer_erased_at'],
      call_denials: ['denied_by', 'actor', 'answerer_erased_at'],
      question_twins: ['twin_subject_id', 'twin_label'],
      tool_call_late_reports: ['writer_subject_id', 'erased_at'],
      tool_calls: ['result', 'output_erased_at', 'source_subject_id'],
      run_events: ['payload'],
      audit_log: ['actor', 'acting_as', 'target_id', 'subject_id', 'reason', 'detail'],
      organizations: ['status', 'purged_at', 'label', 'registered_at'],
      jobs: ['status', 'finished_at', 'last_error', 'backoff_until', 'fence'],
      subjects: ['fence'],
    };
    const missing = Object.entries(set).flatMap(([c, fields]) => fields.filter((f) => !(f in (schemas[c]?.properties ?? {}))).map((f) => `${c}.${f}`));
    expect(missing).toEqual([]);
  });
});
