// Test helper: a memory's conversation rows (messages, working memory, threads, observations) READ FROM THE STORE, the
// way AgentMemory keeps them since B12a. `given` is the storage's journal (`storage.runs`) or the storage itself.
import { conversationStoreOf, workingMemoryScope } from '@gnldev/durable';

const journalOf = (given: any): unknown => given?.runs ?? given;

export async function convOf(given: unknown) {
  return conversationStoreOf(journalOf(given), 'test');
}

/** A thread's working memory as the store holds it (the thread's, not a person's). */
export async function threadWmOnStore(given: unknown, threadId: string): Promise<unknown> {
  const c = await convOf(given);
  return c.memory.getWorkingMemory({ ...c.at, key: workingMemoryScope.thread(threadId) });
}

/** A person's working memory as the store holds it. */
export async function subjectWmOnStore(given: unknown, subjectId: string): Promise<unknown> {
  const c = await convOf(given);
  return c.memory.getWorkingMemory({ ...c.at, key: workingMemoryScope.resource(subjectId) });
}

/** The thread's rows of `messages`, in order, as the store reads them. */
export async function messagesOnStore(given: unknown, threadId: string): Promise<any[]> {
  const c = await convOf(given);
  return (await c.messages.readMessages({ ...c.at, threadId })) as any[];
}

/** The thread's record (`threads` row), or undefined when there is none. */
export async function threadOnStore(given: unknown, threadId: string): Promise<any | undefined> {
  const c = await convOf(given);
  return c.memory.getThread({ ...c.at, threadId });
}

/** The thread's observations as the store holds them (the rows `threadId` names). */
export async function obsOnStore(given: unknown, threadId: string): Promise<any[]> {
  const c = await convOf(given);
  return c.memory.getObservations({ ...c.at, threadId }) as Promise<any[]>;
}

/**
 * Seed observations on the store (the thread is born first when it has no record: an unowned thread, as a bare `append`
 * makes one). Seeds the rows only — the thread's counters stay where they are.
 */
export async function seedObsOnStore(given: unknown, threadId: string, observations: any[]): Promise<void> {
  const c = await convOf(given);
  if (!(await c.memory.getThread({ ...c.at, threadId }))) await c.memory.createThread({ ...c.at, threadId, caller: { kind: 'unknown' } } as never);
  await c.memory.putObservations({ ...c.at, threadId, observations });
}

/** One database's every table, row by row: `[table#n, the row as JSON]` (bigints and blobs written as text). */
const asJson = (row: unknown): string => JSON.stringify(row, (_k, v) => (typeof v === 'bigint' ? String(v) : v instanceof Uint8Array ? Buffer.from(v).toString('latin1') : v));

/** Every row of every table of the store a storage (or its journal) is kept in, as `[table#n, JSON]`. SQL engines only. */
export async function dumpStoreTables(given: unknown): Promise<Array<[string, string]>> {
  const { scopeOf } = await import('../../durable/dist/store-scope.js');
  const { engineOf } = await import('../../durable/dist/store/port.js');
  const s: any = await scopeOf(journalOf(given), 'test');
  const e: any = engineOf(s.store);
  if (e.family !== 'sql') throw new Error(`dumpStoreTables reads SQL stores; this one is ${e.family}`);
  // The catalog of the engine's own dialect: SQLite's `sqlite_master` does not exist on Postgres (nor MySQL/MariaDB).
  const dialect = e.dialect?.name;
  const catalog = dialect === 'sqlite' ? "SELECT name FROM sqlite_master WHERE type='table'"
    : dialect === 'mysql' || dialect === 'mariadb' ? 'SELECT table_name AS name FROM information_schema.tables WHERE table_schema = DATABASE()'
    : 'SELECT table_name AS name FROM information_schema.tables WHERE table_schema = current_schema()';
  const tables: string[] = (await e.query(catalog, [])).rows.map((r: any) => String(r.name ?? r.NAME));
  const quote = (t: string) => (dialect === 'mysql' || dialect === 'mariadb' ? `\`${t}\`` : `"${t}"`);
  const out: Array<[string, string]> = [];
  for (const t of tables) {
    const rows: any[] = (await e.query(`SELECT * FROM ${quote(t)}`, [])).rows;
    rows.forEach((row, i) => out.push([`${t}#${i}`, asJson(row)]));
  }
  return out;
}

/** The same dump for one SQLite database FILE (the engine's file and the `.gnl-store` file beside it are two of them). */
export async function dumpSqliteFile(path: string): Promise<Array<[string, string]>> {
  const { createRequire } = await import('node:module');
  const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite');
  const db = new DatabaseSync(path);
  try {
    const out: Array<[string, string]> = [];
    for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>) {
      (db.prepare(`SELECT * FROM "${name}"`).all() as unknown[]).forEach((row, i) => out.push([`${name}#${i}`, asJson(row)]));
    }
    return out;
  } finally { db.close(); }
}

/**
 * A run's frozen request as the store holds it: the `:memctx` provenance (`run_details.memory_layout`) and the frozen
 * `:input` (`messages`, `system`) — what the journal keys `<run>:memctx` and `<run>:input` used to hold.
 */
export async function frozenOnStore(given: unknown, runId: string): Promise<{ rec: any; inp: any }> {
  const { frozenRequestOf } = await import('../../durable/dist/run-identity.js');
  const f: any = await frozenRequestOf(journalOf(given) as object, runId);
  return { rec: f?.memoryLayout, inp: f?.input };
}

/** A run's counters and its request's totals as the store's rows hold them (SQL stores): `runs` and `request_totals`. */
export async function runSpendOnStore(given: unknown, runId: string): Promise<{ modelSteps: number; inputTokens: number; outputTokens: number; totalTokens: number; requestTotalTokens: number }> {
  const { scopeOf } = await import('../../durable/dist/store-scope.js');
  const { engineOf } = await import('../../durable/dist/store/port.js');
  const s: any = await scopeOf(journalOf(given), 'test');
  const e: any = engineOf(s.store);
  const d = e.dialect;
  const org = s.at.orgId ?? '';
  const run = (await e.query(`SELECT model_steps, input_tokens, output_tokens, total_tokens, request_root_id FROM ${d.table('runs')} WHERE org_id = $1 AND run_id = $2`, [org, runId])).rows[0];
  if (!run) throw new Error(`no run row for ${runId}`);
  const tot = (await e.query(`SELECT total_tokens FROM ${d.table('request_totals')} WHERE org_id = $1 AND request_root_id = $2`, [org, run.request_root_id])).rows[0];
  return {
    modelSteps: Number(run.model_steps), inputTokens: Number(run.input_tokens), outputTokens: Number(run.output_tokens), totalTokens: Number(run.total_tokens),
    requestTotalTokens: Number(tot?.total_tokens ?? 0),
  };
}

/** The organization's run count in the store's usage row (`org_usage.runs`), the figure a run purge subtracts from. SQL stores. */
export async function usageRunsOnStore(given: unknown): Promise<number | undefined> {
  const { scopeOf } = await import('../../durable/dist/store-scope.js');
  const { engineOf } = await import('../../durable/dist/store/port.js');
  const s: any = await scopeOf(journalOf(given), 'test');
  const e: any = engineOf(s.store);
  const r = (await e.query(`SELECT runs FROM ${e.dialect.table('org_usage')} WHERE org_id = $1`, [s.at.orgId ?? ''])).rows[0];
  return r === undefined ? undefined : Number(r.runs);
}

/** The cross-run idempotency-window rows (`call_claims`, kind `idem`) of a tool: scope, tool and key, no times or holders. SQL stores. */
export async function crossRunClaimsOnStore(given: unknown, toolName: string): Promise<string[]> {
  const { scopeOf } = await import('../../durable/dist/store-scope.js');
  const { engineOf } = await import('../../durable/dist/store/port.js');
  const s: any = await scopeOf(journalOf(given), 'test');
  const e: any = engineOf(s.store);
  const d = e.dialect;
  const rows: any[] = (await e.query(`SELECT scope_kind, scope_id, tool_name, state FROM ${d.table('call_claims')} WHERE org_id = $1 AND kind = 'idem' AND scope_kind = 'org' AND tool_name = $2`, [s.at.orgId ?? '', toolName])).rows;
  return rows.map((r) => `${r.scope_kind}:${r.scope_id}:${r.tool_name}:${r.state}`).sort();
}

/** The organization's `org_usage` row and its `daily_stats` rows, whole, as JSON text (SQL stores): what a run purge must leave alone (B21). */
export async function usageAndDailyStatsOnStore(given: unknown): Promise<{ usage: string; dailyStats: string }> {
  const { scopeOf } = await import('../../durable/dist/store-scope.js');
  const { engineOf } = await import('../../durable/dist/store/port.js');
  const s: any = await scopeOf(journalOf(given), 'test');
  const e: any = engineOf(s.store);
  const org = s.at.orgId ?? '';
  const usage: any[] = (await e.query(`SELECT * FROM ${e.dialect.table('org_usage')} WHERE org_id = $1`, [org])).rows;
  const stats: any[] = (await e.query(`SELECT * FROM ${e.dialect.table('daily_stats')} WHERE org_id = $1 ORDER BY 1, 2, 3`, [org])).rows;
  return { usage: asJson(usage), dailyStats: asJson(stats) };
}

/** The ids of every thread the store holds for the storage (or org view) given, sorted. */
export async function threadIdsOnStore(given: unknown): Promise<string[]> {
  const c = await convOf(given);
  return (await c.memory.listAllThreads({ ...c.at })).map((t: any) => t.id as string).sort();
}

/**
 * The store's system operations over a storage, a journal or an organization's view (a person's lesson is the store's
 * `person_records` row of namespace `lesson`). Through the BUILT durable package, the one `@gnldev/durable` loads.
 */
export async function systemOf(given: unknown) {
  const { scopeOf } = await import('../../durable/dist/store-scope.js');
  const s = await scopeOf(journalOf(given), 'test');
  return { sys: s.store.system, at: s.at };
}

/** A person's lesson as the store holds it (seeded with the given record). */
export async function putLessonOnStore(given: unknown, subjectId: string, key: string, value: unknown): Promise<void> {
  const { sys, at } = await systemOf(given);
  await sys.putPersonRecord({ ...at, subjectId, namespace: 'lesson', key, value });
}

/** The lesson rows the store holds in the given scope, as `<subject>:<key>`. */
export async function lessonsOnStore(given: unknown): Promise<string[]> {
  const { sys, at } = await systemOf(given);
  return (await sys.listPersonRecords({ ...at, namespace: 'lesson' })).map((r: { subjectId: string; key: string }) => `${r.subjectId}:${r.key}`);
}

/**
 * Makes the store's own `cancel.purgeRun` (one run's deletion, in a transaction of its own) fail, as a process dying
 * between two runs of a tree would leave it: the call numbered `at` (from 0, counted while `counting()` says so) throws
 * BEFORE it is sent, so the runs purged by earlier calls are gone with their tombstones and this one and the rest are whole.
 * `calls()` is how many it saw. Returns the undo.
 */
export async function failPurgeRunAt(given: unknown, at: number, counting: () => boolean): Promise<{ undo: () => void; calls: () => number }> {
  const { scopeOf } = await import('../../durable/dist/store-scope.js');
  const s: any = await scopeOf(journalOf(given), 'test');
  const cancel = s.store.cancel;
  const real = cancel.purgeRun;
  let n = 0;
  cancel.purgeRun = async (...a: unknown[]) => {
    if (counting()) {
      const k = n++;
      if (k === at) throw new Error(`killed at store call ${k} (cancel.purgeRun)`);
    }
    return real.apply(cancel, a);
  };
  return { undo: () => { cancel.purgeRun = real; }, calls: () => n };
}

/** How many `cancel.purgeRun` calls `f` makes on the store (one per run of the deleted tree). */
export async function countPurgeRunCalls(given: unknown, f: () => Promise<unknown>): Promise<number> {
  const k = await failPurgeRunAt(given, -1, () => true);
  try { await f(); return k.calls(); } finally { k.undo(); }
}
