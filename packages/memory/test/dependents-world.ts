// One world with everything a run, a thread and a person can own — built the same way on every store —
// and a dump of what is in a store, so two paths that should delete the same things can be compared.
//
// Shared by dependents-model.test.ts (the promises) and the C+ step C probe that measured the copies
// against each other before the model existed (H5).
//
// THE WORLD, in the root scope and again, with the same ids, in organization `acme`:
//   person ayse, thread t-a:
//     r-a1   a turn that calls a sub-agent           → child run agent:r-a1:c-agent_w (on t-a too)
//     r-a2   a turn suspended on an approval (`confirm`)
//     r-a4   a turn whose tool uses the thread idempotency window → xthr:t-a:…
//     r-a1f  a fork of r-a1;  r-a1n  its rollover (both on t-a)
//     messages, thread working memory, observations, an observation vector, om:/mem:/sem: journal state
//   person ayse, no thread: r-a3 (with its own sub-agent child)
//   ayse's person-keyed records (her lesson row, xid:res:), her working memory, her document, her owned job
//   person bob, thread t-b: r-b1, his document and job — what an erasure of ayse must not touch
//   root only: a platform meta key and an ordinary one (what adoptIntoOrg must and must not move)
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { z } from 'zod';
import {
  InMemoryStorage, createGnl, user, withOrgStorage, toJournal, forkRun, rolloverRun, gnlTool, ownedPrefix,
  workingMemoryScope, VECTOR_ALL_PARTITIONS, type Storage,
} from '@gnldev/durable';
import { SqliteStorage } from '@gnldev/durable/sqlite';
import { PostgresStorage } from '@gnldev/durable/postgres';
import { memoryPreset } from '../src/index.js';
import { registerOrganizationOnStore } from '@gnldev/durable';
import { convOf, lessonsOnStore, putLessonOnStore } from './store-rows.js';

(globalThis as { AI_SDK_LOG_WARNINGS?: boolean }).AI_SDK_LOG_WARNINGS = false;
const usage = { inputTokens: { total: 1, text: 1 }, outputTokens: { total: 1, text: 1, reasoning: undefined }, totalTokens: 2 };
const stop = { unified: 'stop', raw: 'stop' };
const calls = { unified: 'tool-calls', raw: 'tool-calls' };

/** Calls the tool its last user message names (once — after a tool answer it says 'ok'). */
const mainModel: any = {
  specificationVersion: 'v4', provider: 'mock', modelId: 'main', supportedUrls: {},
  doGenerate: async ({ prompt }: any) => {
    const ms: any[] = prompt ?? [];
    let lu = -1;
    ms.forEach((m, i) => { if (m.role === 'user') lu = i; });
    const answered = ms.slice(lu + 1).some((m) => m.role === 'tool');
    const u = JSON.stringify(lu >= 0 ? ms[lu] : '');
    const call = (toolName: string, input: unknown) => ({ content: [{ type: 'tool-call', toolCallId: `c-${toolName}`, toolName, input: JSON.stringify(input) }], finishReason: calls, usage, warnings: [] });
    if (!answered && u.includes('SUB')) return call('agent_w', { task: 'w0' });
    if (!answered && u.includes('PAY')) return call('pay', { amount: 5 });
    if (!answered && u.includes('NOTE')) return call('note', { text: 'n1' });
    if (!answered && u.includes('CHARGE')) return call('charge', { amount: 7 });
    return { content: [{ type: 'text', text: 'ok' }], finishReason: stop, usage, warnings: [] };
  },
};
const wModel: any = {
  specificationVersion: 'v4', provider: 'mock', modelId: 'w', supportedUrls: {},
  doGenerate: async () => ({ content: [{ type: 'text', text: 'child done' }], finishReason: stop, usage, warnings: [] }),
};
const observer: any = {
  specificationVersion: 'v4', provider: 'mock', modelId: 'obs', supportedUrls: {},
  doGenerate: async () => ({ content: [{ type: 'text', text: 'OBS' }], finishReason: stop, usage, warnings: [] }),
};
const embed = async (t: string[]) => t.map(() => [1, 0, 0]);
/** How many times `charge` really ran — the exactly-once probe. */
export const effects = { charge: 0 };
const pay = gnlTool({ description: 'pay', inputSchema: z.object({ amount: z.number() }), execute: async () => ({ paid: true }) } as any, { sideEffect: true, confirm: true });
const note = gnlTool({ description: 'note', inputSchema: z.object({ text: z.string() }), execute: async () => ({ noted: true }) } as any, { sideEffect: true, idempotencyWindow: 'thread' } as any);
const charge = gnlTool({ description: 'charge', inputSchema: z.object({ amount: z.number() }), execute: async () => { effects.charge++; return { charged: true }; } } as any, { sideEffect: true, idempotencyWindow: 'cross-run' } as any);

/** The memory and engine of one scope, built the way an application builds them. */
export function scopeOf(storage: Storage, org?: string) {
  const view = org ? withOrgStorage(storage, org) : storage;
  const memory: any = memoryPreset(view as any, 'chat', { observationalMemory: { observerModel: observer, omVectors: { store: view.vectors!, embed } } as any });
  const gnl = createGnl({ storage: view, memory, agents: { main: { model: mainModel, agents: ['w'], tools: { pay, note, charge } }, w: { model: wModel } } } as any);
  return { view, memory, gnl, journal: toJournal(view.runs) };
}

/** The world in one scope (root, or an organization's view). Same ids in both. */
export async function world(storage: Storage, org?: string): Promise<void> {
  if (org) await registerOrganizationOnStore(toJournal(storage.runs), org);
  else { await storage.meta!.set('__eeuser__:u1', 'platform'); await storage.meta!.set('app-setting', 'data'); }
  const { view, memory, gnl, journal: J } = scopeOf(storage, org);
  const ayse = user('ayse', org);
  await gnl.run('main', { runId: 'r-a1', prompt: 'SUB please', threadId: 't-a', caller: ayse });
  await gnl.run('main', { runId: 'r-a2', prompt: 'PAY please', threadId: 't-a', caller: ayse }); // suspends: an approval
  await gnl.run('main', { runId: 'r-a4', prompt: 'NOTE please', threadId: 't-a', caller: ayse }); // xthr: record
  await forkRun(J as any, 'r-a1', 1, 'r-a1f');
  await rolloverRun(J as any, 'r-a1', { newRunId: 'r-a1n' } as any);
  await gnl.run('main', { runId: 'r-a3', prompt: 'SUB no thread', caller: ayse }); // thread-less, with a child
  await gnl.run('main', { runId: 'r-b1', prompt: 'hi', threadId: 't-b', caller: user('bob', org) });
  // Memory-side state of t-a, written through the store (the rows AgentMemory keeps): thread working memory, a person's
  // working memory, one observation committed over [1, 2] (it moves the thread's observed position with it).
  const c = await convOf(view);
  await c.memory.setWorkingMemory({ ...c.at, key: workingMemoryScope.thread('t-a'), data: { wm: 'AYSE-THREAD-WM' } });
  await c.memory.setWorkingMemory({ ...c.at, key: workingMemoryScope.resource('ayse'), data: { wm: 'AYSE-RES-WM' } });
  await c.memory.commitObservation({ ...c.at, threadId: 't-a', n: 0, fromSeq: 1, toSeq: 2, text: 'AYSE-OBS', sourceSeqs: [1, 2] });
  await memory.indexObservationVector('t-a', 0, 1, { id: 'obs-0', text: 'AYSE-OBS-VEC', fromSeq: 1, toSeq: 2, threadId: 't-a' });
  // Person-keyed families.
  await putLessonOnStore(view, 'ayse', 'L1', { text: 'AYSE-LESSON' }); // her lesson: a `person_records` row of the store
  // Documents and owned work.
  await view.vectors!.upsert([{ id: 'doc-a', text: 'AYSE-DOC', embedding: [1, 0, 0], owner: 'ayse' }, { id: 'doc-b', text: 'BOB-DOC', embedding: [1, 0, 0], owner: 'bob' }]);
  await storage.work!.append('jobs', { job: 'AYSE-JOB' }, `${ownedPrefix({ resourceId: 'ayse', ...(org ? { orgId: org } : {}) })}j1`);
  await storage.work!.append('jobs', { job: 'BOB-JOB' }, `${ownedPrefix({ resourceId: 'bob', ...(org ? { orgId: org } : {}) })}j1`);
}

/** Root and acme, the same ids in both. */
export async function bothWorlds(storage: Storage): Promise<void> {
  await world(storage);
  await world(storage, 'acme');
}

export interface Backend { name: string; storage: Storage }
const THREADS = ['t-a', 't-b', 'org:acme:t-a', 'org:acme:t-b', 'org:acme2:t-a', 'org:acme2:t-b'];
const PEOPLE = ['ayse', 'bob', 'org:acme:ayse', 'org:acme:bob', 'org:acme2:ayse', 'org:acme2:bob'];
const scoped = (k: string, f: (rest: string) => string) => { const m = /^(org:[^:]+:)(.*)$/.exec(k); return m ? `${m[1]}${f(m[2]!)}` : f(k); };

/**
 * What is in the store, as identities — keys, ids, row presence; no values, no timestamps — through
 * the ports, then every table's rows (the same format on every store), then what each organization
 * reads through its own view. Sorted, so two dumps compare as arrays.
 */
export async function dump(b: Backend): Promise<string[]> {
  const s = b.storage;
  const J: any = toJournal(s.runs);
  const out: string[] = [];
  let cursor: string | undefined;
  do {
    const p = await J.listRunsPaged({ limit: 500, ...(cursor ? { cursor } : {}) });
    // `entries`: what readRun hands back for it — the time-travel, cost and child-discovery reads.
    for (const r of p.items) out.push(`run ${r.runId} ${r.status} thread=${r.threadId ?? '-'} person=${r.resourceId ?? '-'} entries=${(await J.readRun(r.runId)).length}`);
    cursor = p.nextCursor;
  } while (cursor);
  // The conversation rows are the STORE's, read per scope (the root's, and each organization's view); named from the
  // root's vantage (`org:acme:t-a`), as the legacy memory port named them.
  for (const [org, p] of [['', ''], ['acme', 'org:acme:'], ['acme2', 'org:acme2:']] as const) {
    const c = await convOf(org ? withOrgStorage(s, org) : s);
    for (const t of ['t-a', 't-b']) {
      if (await c.memory.getThread({ ...c.at, threadId: t })) out.push(`thread ${p}${t}`);
      // Presence, not count: the stores' message counts differ for the same world.
      if ((await c.messages.readMessages({ ...c.at, threadId: t })).length) out.push(`messages ${p}${t}`);
      if ((await c.memory.getObservations({ ...c.at, threadId: t })).length) out.push(`observations ${p}${t}`);
      if ((await c.memory.getWorkingMemory({ ...c.at, key: workingMemoryScope.thread(t) })) !== undefined) out.push(`wm ${p}${workingMemoryScope.thread(t)}`);
    }
    for (const person of ['ayse', 'bob']) {
      if ((await c.memory.getWorkingMemory({ ...c.at, key: workingMemoryScope.resource(person) })) !== undefined) out.push(`wm ${p}${workingMemoryScope.resource(person)}`);
    }
    for (const l of await lessonsOnStore(org ? withOrgStorage(s, org) : s)) out.push(`lesson ${p}${l}`);
    if (org) {
      for (const t of await c.memory.listAllThreads({ ...c.at })) out.push(`view ${org} lists thread ${t.id}`);
      for (const t of ['t-a', 't-b']) if ((await c.messages.readMessages({ ...c.at, threadId: t })).length) out.push(`view ${org} reads messages ${t}`);
    }
  }
  for (const v of await s.vectors!.query([1, 0, 0], 1000, { [VECTOR_ALL_PARTITIONS]: true } as any)) out.push(`vec ${v.id} ${v.text}`);
  for (const ns of ['jobs', 'org:acme:jobs', 'org:acme2:jobs']) for (const r of (await s.work!.list(ns, { limit: 1000 })).items) out.push(`work ${ns} ${r.id}`);
  out.push(...(await storeRows(s)));
  return [...new Set(out)].sort();
}

/**
 * Every row of every store table, in one format for all stores: the row's IDENTITY columns only (ids, keys, kinds, states, sequence
 * numbers; no values, times, digests or the per-store random ids), `row <table> col=val …`, null columns left out. The tables that
 * hold aggregates or per-store secrets (counters, usage, tombstones, store facts) are not identities; P10 reads the counters itself.
 */
const SKIP_TABLES = /^gnl_(meta|store_facts|org_usage|daily_stats|org_run_counts|request_totals|run_tombstones|organizations|subjects|work_record_seq)$/;
const IDENTITY_COL = /^(org_id|id|[a-z_]+_id|[a-z_]*_key|kind|namespace|ns|seq|status|state|scope_kind|role|level|n|tool_name|agent|owner_kind|[a-z]+_kind|question_no|day)$/;
const NOT_IDENTITY = /^(answered_hold_id|key_id|erasure_id|erased_by|tool_call_id|question_id|call_id|holder_[a-z_]+|[a-z_]*hash[a-z_]*|vector_state|owner_backfilled|owner_underivable|owner_assigned|parent_call_id|batch_key|record_key_hash)$/;
export async function storeRows(storage: Storage): Promise<string[]> {
  const { scopeOf: scopeOfStore } = await import('../../durable/dist/store-scope.js');
  const { engineOf } = await import('../../durable/dist/store/port.js');
  const sc: any = await scopeOfStore(toJournal(storage.runs), 'test');
  const e: any = engineOf(sc.store);
  let tables: string[];
  try { tables = (await e.query("SELECT name FROM sqlite_master WHERE type='table'", [])).rows.map((r: any) => String(r.name)); }
  catch { tables = (await e.query('SELECT table_name AS name FROM information_schema.tables WHERE table_schema = current_schema()', [])).rows.map((r: any) => String(r.name)); }
  const out: string[] = [];
  for (const t of tables.filter((n) => n.startsWith('gnl_') && !SKIP_TABLES.test(n)).sort()) {
    for (const r of (await e.query(`SELECT * FROM ${t}`, [])).rows as Array<Record<string, unknown>>) {
      const cols = Object.keys(r).filter((c) => IDENTITY_COL.test(c) && !NOT_IDENTITY.test(c) && !(c === 'seq' && t === 'gnl_work_records') && r[c] !== null && r[c] !== undefined);
      out.push(`row ${t} ${cols.map((c) => `${c}=${typeof r[c] === 'bigint' ? String(r[c]) : r[c]}`).join(' ')}`);
    }
  }
  return out;
}

/** A dump compared across stores: every store is SQL now, so the rows are the same everywhere. */
export const portable = (d: string[]): string[] => d;

const ends: Array<() => Promise<void> | void> = [];
/** Drops every database and file the backends made. Call from `afterAll`. */
export async function closeBackends(): Promise<void> {
  for (const e of ends.splice(0).reverse()) await e();
  if (pgAdmin) { await pgAdmin.end(); pgAdmin = undefined; }
}

let pgAdmin: pg.Client | undefined;
let seq = 0;
export const PG_URL = process.env.GNL_PG_URL;
export const KINDS = ['InMemory', 'Sqlite', ...(PG_URL ? ['Postgres'] : [])] as const;

export async function makeBackend(kind: string): Promise<Backend> {
  if (kind === 'InMemory') {
    const s = new InMemoryStorage();
    return { name: kind, storage: s };
  }
  if (kind === 'Sqlite') {
    const dir = mkdtempSync(join(tmpdir(), 'gnl-dependents-'));
    const s = new SqliteStorage(join(dir, 'w.db'));
    ends.push(async () => { await s.close?.(); rmSync(dir, { recursive: true, force: true }); });
    return { name: kind, storage: s as unknown as Storage };
  }
  // Real Postgres: a database of its own (cpc_ prefix), dropped by closeBackends.
  if (!pgAdmin) { pgAdmin = new pg.Client({ connectionString: PG_URL }); await pgAdmin.connect(); }
  const dbName = `cpc_dep_${process.pid}_${Date.now().toString(36)}_${seq++}`;
  await pgAdmin.query(`CREATE DATABASE ${dbName}`);
  const u = new URL(PG_URL!); u.pathname = `/${dbName}`;
  const pool = new pg.Pool({ connectionString: u.toString(), max: 4 });
  pool.on('error', () => {});
  const s = new PostgresStorage({ pool });
  await s.init();
  ends.push(async () => { await s.close?.().catch(() => {}); await pgAdmin?.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`); });
  return { name: kind, storage: s as unknown as Storage };
}
