// The upgrade's conversation-and-memory documents on MongoDB against the generated validators (no server), as the
// domains' own mongo-schema tests do: every document `legacy-threads`, `legacy-vectors` and `legacy-cache` compose
// (the thread, a turn and an import batch, a message, an observation of each level, an observation vector, a vector,
// a cache entry), in the form the MongoDB path writes it (`mongoCells`: whole numbers as BSON Long, times as dates),
// is checked against the `$jsonSchema` of `ddl/mongodb.js`.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { mongoTime } from '../../../src/store/mongo-engine.js';
import type { Engine } from '../../../src/store/port.js';
import { isExactTime, STORE_NOW } from '../../../src/store/time.js';
import { planJob } from '../../../src/store/upgrade/jobs.js';
import { definitionOf, planTrigger } from '../../../src/store/upgrade/triggers.js';
import { planDelivery } from '../../../src/store/upgrade/events.js';
import { mongoCells, type PlannedRow } from '../../../src/store/upgrade/calls.js';
import { carriedTime } from '../../../src/store/upgrade/carry.js';
import { planThread, type ThreadInput } from '../../../src/store/upgrade/threads.js';
import { planCacheEntry, planVector } from '../../../src/store/upgrade/vectors-cache.js';
import { serialize } from '../../../src/serialize.js';
import { metricsDocs, planMetricsKey } from '../../../src/store/upgrade/metrics.js';
import { organizationValues, planOrganization } from '../../../src/store/upgrade/orgs.js';
import { planAuditLine, planStaffUser } from '../../../src/store/upgrade/staff.js';
import { mongoLong, mongoMoney } from '../../../src/store/mongo-engine.js';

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
  // MongoDB's `required` is presence; a null in a typed field is caught by its `bsonType` below (an untyped one, `payload: {}`, takes it).
  for (const f of schema.required ?? []) if (!(f in doc)) out.push(`${f}: required, missing`);
  for (const [f, v] of Object.entries(doc)) {
    const p = schema.properties?.[f];
    if (!p) { out.push(`${f}: not in the validator`); continue; }
    const t = typeOf(v);
    if (p.bsonType !== undefined && !([] as string[]).concat(p.bsonType).includes(t)) out.push(`${f}: ${t} is not ${JSON.stringify(p.bsonType)}`);
    const n = t === 'long' ? Number((v as { toNumber(): number }).toNumber()) : v;
    if (p.enum && !p.enum.includes(n)) out.push(`${f}: ${JSON.stringify(n)} is not in the enum`);
    if (p.minimum !== undefined && typeof n === 'number' && n < p.minimum) out.push(`${f}: ${n} is below ${p.minimum}`);
  }
  return out;
}

const engine = { family: 'mongo' } as unknown as Engine;
/** A planned row as the MongoDB path writes it: `mongoCells`, then `mongoValue`'s time to a date. */
const doc = (r: PlannedRow): Record<string, unknown> => Object.fromEntries(Object.entries({ ...mongoCells(engine, r.key), ...mongoCells(engine, r.values) }).map(([k, v]) => [k, isExactTime(v) ? mongoTime(v) : v === STORE_NOW ? new Date() : v]));

describe('the upgrade\'s conversation-and-memory documents against the MongoDB validators', () => {
  const schemas = validators();
  const t = (ms: number) => carriedTime(engine, ms);
  const input: ThreadInput = {
    place: { physical: 't1', orgId: '', threadId: 't1', scopeId: 't1', verdict: 'plain' },
    row: { resourceId: 'alice', title: 'T', parentThreadId: null, metadata: { a: 1 }, createdAt: 1_000, updatedAt: 1_500 },
    ownerRec: { at: 1, resourceId: 'alice' }, seen: false, recordsMarked: false, runsOnThread: [],
    messages: [{ seq: 0, role: 'user', text: 'hi', embedding: [1, 2], metadata: { m: 1 }, ts: 1_100, message: { role: 'user', content: 'hi' } }],
    batches: [{ batchKey: 'mem-user-appended:r-1', from: 0, to: 1, ts: 1_100 }, { batchKey: 'imp', from: 0, to: 0, ts: 1_200 }, { batchKey: 'mem-appended:r-1', from: 1, to: 1, ts: 1_300 }],
    batchRuns: new Map(),
    observations: [
      { id: 'obs-0', text: 'o', createdAt: 2_000, sourceIds: ['0'], level: 0, fromSeq: 0, toSeq: 0 },
      { id: 'obs-r0', text: 'r', createdAt: 2_100, sourceIds: ['obs-0'], level: 1 },
    ],
    om: { observedSeq: 0, observeSeq: 1, reflectSeq: 1 },
    vectors: new Map([['om:t1:0:0', { id: 'om:t1:0:0', text: 'o', embedding: '[1,0]', metadata: serialize({ source: 'observational-memory', threadId: 't1' }), namespace: null, owner: null, shared: null, created_at: 2_000 }]]),
    taint: { at: 3_000, toolCallId: 'c', toolName: 'x', source: 'tool' }, taintProv: { hashes: ['h'], overflow: true }, nowMs: 9_000,
    journalMessages: [{ message: { role: 'user', content: 'j' }, text: 'j', embedding: [1], metadata: null, ts: 1_400 }], journalKept: true, journalWorking: 'wm text',
  };
  const plan = planThread(input, t, (l, n) => `om:t1:${l}:${n}`);
  const all: PlannedRow[] = [plan.thread, plan.working!, ...plan.batches('inc-1'), ...plan.messages, ...plan.observations, ...plan.vectors,
    planVector({ id: 'org:acme:v', text: 'v', embedding: '[1]', metadata: serialize({ __gnlDoc: 'd' }), namespace: 'org:acme', owner: 'carol', shared: 1, created_at: 5 }, t)!,
    planVector({ id: 'v2', text: 'v', embedding: '[1]', metadata: null, namespace: '', owner: null, shared: null, created_at: 5 }, t)!,
    planCacheEntry({ key: 'org:acme:k', value: '{"json":1}', expires_at: 10 }, t), planCacheEntry({ key: 'k', value: '{"json":1}', expires_at: null }, t),
    // A15e: the thread's embedding memo, the queue, the scheduler and the events.
    ...planThread({ ...input, vecMemos: [{ rest: 'proc:vec:0:0', text: '{"json":{"v":[[1]]}}', createdAt: 5 }] }, t, (l, n) => `om:t1:${l}:${n}`).steps,
    planJob(engine, { id: '~o~acme:alice:j1', record: { type: 'mail', payload: { a: 1 }, resourceId: 'alice', orgId: 'acme', fp: '0123456789abcdef', runAt: 9_000 }, ts: 5, tryRec: { attempts: 1, notBefore: 7_000 } }, 1, 6_000, t).row,
    planJob(engine, { id: 'sys', record: { type: 'ping' }, ts: 5, fail: { error: 'x', inDoubt: true } }, 2, 6_000, t).row,
    { table: 'job_lanes', key: { org_id: ['text', 'acme'] }, values: { next_seq: ['int', 3], next_due_at: ['time', null] } },
    planTrigger(engine, { orgId: '', ownerKey: '', triggerId: 'tick', d: definitionOf({ name: 'tick', kind: 'cron', value: '* * * * *', maxAttempts: 3, misfire: 'skip', tz: 'UTC' }), status: 'pending', finishedAt: ['time', null],
      nextRunAt: 100, slot: 60, resumeAt: 120, bornNext: 'continue', entryEpoch: 0, attempts: 0, fireCount: 2, busy: { at: 50, deferrals: 2 }, fail: { error: 'e', at: 40 }, createdAt: 1 }, t),
    planTrigger(engine, { orgId: 'acme', ownerKey: 'alice', triggerId: 'once', d: definitionOf({ name: 'once', kind: 'at', value: 5_000, maxAttempts: 1, resourceId: 'alice', input: { k: 1 } }), status: 'done', finishedAt: ['time', STORE_NOW],
      nextRunAt: 0, slot: null, resumeAt: null, bornNext: null, entryEpoch: null, attempts: 0, fireCount: 1, createdAt: 1 }, t),
    { table: 'trigger_fires', key: { org_id: ['text', ''], owner_key: ['text', ''], trigger_id: ['text', 'tick'], fire_no: ['int', 0] }, values: { run_id: ['text', 'sched:tick:0'], scheduled_for: ['time', t(60)], created_at: ['time', t(61)] } },
    { table: 'events', key: { topic: ['text', 'orders'], org_id: ['text', ''], owner_key: ['text', ''], event_id: ['text', 'e1'] }, values: { seq: ['int', 1], payload: ['json', { n: 1 }], created_at: ['time', t(5)] } },
    { table: 'event_topics', key: { topic: ['text', 'orders'] }, values: { last_seq: ['int', 1] } },
    { table: 'event_consumers', key: { topic: ['text', 'orders'], consumer: ['text', 'mailer'] }, values: { cursor_seq: ['int', 1], status: ['text', 'active'], last_polled_at: ['time', STORE_NOW], retired_at: ['time', null], catch_up_seq: ['int', 0], caught_up_at: ['time', STORE_NOW] } },
    planDelivery('orders', 'mailer', 1, { ack: true }, t)!, planDelivery('orders', 'mailer', 2, { dead: { error: 'e', attempts: 3, at: 9, releasedAt: 10, releases: 1 } }, t)!,
    planDelivery('orders', 'audit', 1, { att: { n: 2, firstAt: 3, nextAt: 4 } }, t)!, planDelivery('orders', 'audit', 2, { dead: { error: 'e', attempts: 3, at: 9 } }, t)!];

  // A15f: the staff rows (planned rows, as the other steps'), and the documents the metrics, organizations and budget
  // steps compose themselves.
  all.push(...planStaffUser(engine, { record: { id: 'usr_1', email: 'A@x.io', name: 'A', roles: ['r1', 'r2'], permissions: ['p'], kind: 'operator', createdAt: 1, expiresAt: 9, revoked: true }, usedAt: 5 }),
    ...planStaffUser(engine, { record: { id: 'ann@x.io', roles: [], createdAt: 1 }, usedAt: null }),
    planAuditLine('k-w-0', { writer: 'w', seq: 0, ts: 7, path: '/p', method: 'GET', action: 'read', allowed: true, status: 200, mac: 'ab' })!,
    planAuditLine('k-w-1', { writer: 'w', seq: 1, ts: 8, principalId: 'u', kind: 'subject', orgId: 'acme', path: '/p', method: 'DELETE', action: 'delete', permission: 'x', allowed: false, reason: 'r', detail: 'd' })!,
    { table: 'staff_tokens', key: { token_hash: ['bytes', Buffer.alloc(32, 1)] }, values: { user_id: ['text', 'usr_1'] } },
    { table: 'staff_seats', key: { slot: ['int', 0] }, values: { user_id: ['text', 'usr_1'] } },
    { table: 'licence', key: { name: ['text', 'seats'] }, values: { seats: ['int', 3] } });
  const own: Array<[string, Record<string, unknown>]> = [];
  const mplan = planMetricsKey([{ shard: 3, fields: { runs: 2, costUsdMicros: 1500, costUsd: 0.25, tokens: 10, modelSteps: 2, toolCalls: 1, durMs: 900, durLt1s: 2, 'score:q:sumMilli': 800, 'score:q:count': 1, 'score:q:gte75': 1 } }]);
  const mdocs = metricsDocs({ orgId: 'acme', logical: '__metrics__:agent:a_b:d:2026-01-02', agent: 'a_b', day: '2026-01-02', shard: 3 }, mplan);
  for (const x of [...mdocs.stats.map((d) => ['daily_stats', d] as const), ...mdocs.scores.map((d) => ['daily_scores', d] as const)]) own.push([x[0], { ...x[1].key, ...x[1].values }]);
  own.push(['org_usage', { org_id: 'acme', runs: mongoLong('runs', 2), input_tokens: mongoLong('input_tokens', 1), output_tokens: mongoLong('output_tokens', 1), total_tokens: mongoLong('total_tokens', 2), cost_usd: mongoMoney('0.000000100' as never) }]);
  for (const p of [planOrganization('acme', { label: 'A', createdAt: 5 }, undefined), planOrganization('gone', undefined, { at: 6 }), planOrganization('back', { createdAt: 7 }, { at: 6 })]) {
    const v = organizationValues(engine, p);
    own.push(['organizations', { org_id: p.orgId, ...Object.fromEntries(Object.entries(v).map(([k, x]) => [k, isExactTime(x) ? mongoTime(x) : x === STORE_NOW ? new Date() : x])) }]);
  }
  own.push(['org_settings', { org_id: 'acme', budget_usd_limit: mongoMoney('1.234567891' as never), budget_token_limit: mongoLong('budget_token_limit', 1000n) }], ['org_settings', { org_id: 'back', budget_usd_limit: null, budget_token_limit: null }]);
  for (const [table, d] of own) {
    it(`${table} ${JSON.stringify(d.org_id ?? '')} (A15f's own document) satisfies its validator`, () => {
      expect(schemas[table], table).toBeDefined();
      expect(problems(schemas[table]!, d)).toEqual([]);
    });
  }

  it('composes every kind of row the steps write', () => {
    expect(new Set(all.map((r) => r.table))).toEqual(new Set(['threads', 'working_memory', 'message_batches', 'messages', 'observations', 'vectors', 'cache', 'steps',
      'jobs', 'job_lanes', 'triggers', 'trigger_fires', 'events', 'event_topics', 'event_consumers', 'event_deliveries',
      'staff_users', 'staff_user_roles', 'staff_user_permissions', 'staff_audit', 'staff_tokens', 'staff_seats', 'licence']));
    expect(new Set(own.map((x) => x[0]))).toEqual(new Set(['daily_stats', 'daily_scores', 'org_usage', 'organizations', 'org_settings']));
    expect(plan.batches('inc-1').map((b) => b.key.kind![1])).toEqual(['turn', 'import', 'turn']);
    expect(plan.vectors).toHaveLength(1);
  });
  for (const r of all) {
    it(`${r.table} ${JSON.stringify(Object.values(r.key).map((c) => c[1]))} satisfies its validator`, () => {
      const schema = schemas[r.table];
      expect(schema, r.table).toBeDefined();
      expect(problems(schema!, doc(r))).toEqual([]);
    });
  }
});
