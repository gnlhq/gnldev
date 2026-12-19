// The erasure domain's test fixture (plan A13): a store with every package's tables and the fault seams, a person
// seeded through the store's own writes in every table a person reaches, and THE DUMP: every row of every table read
// back whole, searched for a canary (the person's id, which every run, thread and record id below also carries).
import { createHash } from 'node:crypto';
import { Double } from 'mongodb';
import { engineOf, type Store } from '../../../src/store/port.js';
import type { SqlEngine } from '../../../src/store/sql-dialect/dialect.js';
import type { MongoEngine } from '../../../src/store/mongo-engine.js';
import { tablesOf } from '../../../src/store/scheduler/installed.js';
import type { OpenStoreOptions } from '../../../src/store/open.js';
import { user } from '../../../src/contract/identity.js';
import { faultSeams, type Fault, type StatementRecord } from '../faults.js';
import type { Target } from '../harness.js';

export { countRows, eachLeg } from '../owners/fixture.js';
export { setRunState } from '../admission/fixture.js';

export const O = 'org-e';
export const ALL = ['memory', 'queue', 'scheduler', 'events', 'cache', 'extension'] as const;

export interface ErasureStore {
  readonly store: Store;
  readonly statements: StatementRecord[];
  arm(f: Fault): void;
  of(op: string): StatementRecord[];
}

export async function openErasure(target: Target, extra: Partial<OpenStoreOptions> = {}): Promise<ErasureStore> {
  const f = faultSeams();
  const store = await target.open({ packages: [...ALL], ...extra, seams: { faults: f.seams } });
  return { store, statements: f.statements, arm: f.arm, of: (op) => f.statements.filter((s) => s.operation === op) };
}

const sql = (s: Store): SqlEngine | undefined => { const e = engineOf(s); return e.family === 'sql' ? e : undefined; };
const mongo = (s: Store): MongoEngine => engineOf(s) as MongoEngine;

/** A run of `who` admitted on `threadId` (the thread inserted by admission with `who` as its owner). */
export async function runOf(s: Store, orgId: string, runId: string, who: string, threadId?: string, extra: Record<string, unknown> = {}): Promise<number> {
  const a = await s.admission.admit({ orgId, runId, caller: user(who), kind: 'agent', startedBy: 'direct', entityName: 'helper', ...(threadId ? { threadId } : {}), ...extra } as never);
  return a.attemptEpoch;
}

/** A `suggstats` counter of the person and a developer's `user` counter, written straight (no A13 operation writes them). */
export async function seedCounters(s: Store, orgId: string, who: string): Promise<void> {
  const e = sql(s);
  const rows = [
    { namespace: 'suggstats', key: `lesson:res:${who}:s1`, subject: who },
    { namespace: 'user', key: 'visits', subject: null },
  ];
  for (const [n, r] of rows.entries()) {
    const kh = createHash('sha256').update(`${who}:${n}`).digest();
    const fh = Buffer.alloc(32, n + 7);
    if (!e) {
      await mongo(s).coll('counters').insertOne({ org_id: orgId, namespace: r.namespace, key_hash: kh, field_hash: fh, counter_key: r.key, field: 'n', subject_id: r.subject, value: new Double(1), updated_at: new Date() });
      continue;
    }
    const d = e.dialect;
    await e.query(`INSERT INTO ${d.table('counters')} (org_id, namespace, key_hash, field_hash, counter_key, field, subject_id, ${d.id('value')}, updated_at) VALUES ($1, $2, $3, $4, $5, 'n', $6, 1, ${d.storeNow})`,
      [orgId, r.namespace, d.bindBytes(kh), d.bindBytes(fh), r.key, r.subject]);
  }
}

/** The person `who` in every table this package's tests reach through the store's own writes. */
export async function seedPerson(s: Store, orgId: string, who: string): Promise<void> {
  const th = `${who}-thread`;
  const r1 = `${who}-run1`;
  const e1 = await runOf(s, orgId, r1, who, th);
  await s.messages.writeAhead({ orgId, runId: r1, attemptEpoch: e1, threadId: th, user: { batchKey: `mem-user-appended:${r1}`, messages: [{ role: 'user', content: `hello from ${who}`, text: `hello from ${who}` }] } });
  await runOf(s, orgId, `${r1}.child`, who, th, { startedBy: 'sub_agent', parentRunId: r1, requestRootId: r1, familyRootId: r1 });
  await runOf(s, orgId, `${who}-run2`, who);
  await s.system.putPersonRecord({ orgId, subjectId: who, namespace: 'lab:scenario', key: `agent:${who}`, value: { who } });
  await s.owners.putRecord({ orgId, namespace: 'notes', key: `${who}-note`, value: { who }, subjectId: who });
  await s.owners.putRecord({ orgId, namespace: 'notes', key: 'unlabelled', value: { n: 1 } });
  await s.memory.updateWorkingMemory({ orgId, scope: { kind: 'subject', id: who }, merge: () => ({ name: who }) });
  await s.memory.writeVector({ orgId, vectorId: `${who}-doc`, embedding: [1, 0], text: `doc of ${who}`, subjectId: who });
  await s.system.appendAudit({ orgId, actor: 'operator', action: 'user.update', targetKind: 'user', targetId: who, subjectId: who, reason: `asked by ${who}`, detail: { who } });
  await s.system.appendAudit({ orgId, actor: who, action: 'run.cancel', targetKind: 'run', targetId: r1, detail: { who } });
  await s.system.appendAudit({ orgId, actor: 'operator', actingAs: who, action: 'thread.rename', targetKind: 'thread', targetId: th });
  await seedCounters(s, orgId, who);
  await s.queue.enqueueJob({ orgId, ownerKey: who, ownerKind: 'user', jobId: `${who}-job`, kind: 'mail', payload: { who } });
  await s.scheduler.registerTrigger({ orgId, ownerKey: who, triggerId: `${who}-trigger`, definition: { ownerKind: 'user', workflowName: 'report', input: { who }, kind: 'every', everyMs: 60_000, maxAttempts: 3 }, firstRunAt: Date.now() + 3_600_000 } as never);
}

/** Every table's rows whose text holds `canary`, by table (THE DUMP: Buffers read as text too). */
export async function dumpHits(s: Store, canary: string): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  const show = (v: unknown): string => JSON.stringify(v, (_k, x) => {
    if (typeof x === 'bigint') return String(x);
    if (x && typeof x === 'object' && (x.type === 'Buffer' || x._bsontype === 'Binary' || x instanceof Uint8Array)) return Buffer.from(x.buffer ?? x.data ?? x).toString('latin1');
    return x;
  });
  for (const table of [...(await tablesOf(engineOf(s)))].sort()) {
    const e = sql(s);
    const rows: unknown[] = e ? (await e.query(`SELECT * FROM ${e.dialect.table(table)}`)).rows : await mongo(s).coll(table).find({}).toArray();
    const n = rows.filter((r) => show(r).includes(canary)).length;
    if (n) out[table] = n;
  }
  return out;
}
