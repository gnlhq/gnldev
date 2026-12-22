// Test-side helpers for the "approval AND outcome question" scenarios (ruling R20): one turn of the run
// through each entry (a process of its own, exact pid), what the store lists (pendingWork read like
// `gnl pending`), the person's two answers, the effects by tool, and the invariant every scenario ends each
// turn with: when the engine refuses with OutcomeUnknownError, pendingWork lists that call to answer.
import { expect } from 'vitest';
import { join, dirname } from 'node:path';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { helperPool } from '../../../../test/support/pg-admin.js';
import { PostgresStorage } from '../../src/postgres-storage.js';
import { restore018Upgraded, type Legacy018Tables } from '../legacy-018-pg.js';
import { declareInDoubtDone, declareInDoubtNotDone, type PendingWork } from '../../src/index.js';
import { freshDb, runProcess, observe, TERMINAL, sleep, type Db, type Exit, type Entry } from '../outcome-unknown/harness.js';
import { CREATE_SIB_TABLES, SIB_EFFECTS, type SibCfg } from './outcome-unknown-sibling-scenario.js';

export { freshDb, observe, TERMINAL, sleep, type Db, type Exit, type Entry };
export const PG_BASE = process.env.GNL_PG_URL;

const here = dirname(fileURLToPath(import.meta.url));
const WORKER = join(here, 'outcome-unknown-sibling-worker.ts');
let turnSeq = 0;

export interface TurnOpts { runId: string; entry: Entry; cfg: SibCfg; start?: boolean; approvals?: Record<string, boolean> }

/** One turn of the run through `entry`, in a process of its own. Asserts the invariant after a refusal. */
export async function turn(db: Db, o: TurnOpts, opts: { skipInvariant?: boolean } = {}): Promise<Exit> {
  const result = join(db.dir, `sib-turn-${turnSeq++}.json`);
  const t = await runProcess(WORKER, { db: db.url, runId: o.runId, entry: o.entry, start: o.start === true, approvals: o.approvals, cfg: o.cfg, result }, result);
  if (!opts.skipInvariant) await expectRefusalIsListed(db, o.runId, t);
  return t;
}

export interface Effects { pay: number; ship: number }
/** How many times each body ran (rows of the effects table, which has no unique constraint). */
export async function effects(db: Db): Promise<Effects> {
  const pool = helperPool(db.url);
  try {
    for (const sql of CREATE_SIB_TABLES) await pool.query(sql);
    const rows = (await pool.query(`SELECT tool, count(*)::int AS n FROM ${SIB_EFFECTS} GROUP BY tool`)).rows as Array<{ tool: string; n: number }>;
    const n = (tool: string) => rows.find((r) => r.tool === tool)?.n ?? 0;
    return { pay: n('pay'), ship: n('ship') };
  } finally { await pool.end(); }
}

/** pendingWork of the store, as `gnl pending` reads it, narrowed to the run. */
export async function listed(db: Db, runId: string) {
  const seen = await observe(db, runId);
  const p: PendingWork = seen.pending;
  return {
    status: seen.status,
    blocking: p.blocking,
    inDoubt: p.inDoubt.filter((c) => c.runId === runId),
    awaiting: p.awaitingApproval.filter((a) => a.runId === runId),
    raw: p,
  };
}
export type Listed = Awaited<ReturnType<typeof listed>>;
export const describeListed = (l: Listed) => `status=${l.status} blocking=${l.blocking} inDoubt=${JSON.stringify(l.inDoubt.map((c) => [c.toolName, c.toolCallId, c.status]))} awaitingApproval=${JSON.stringify(l.awaiting.map((a) => [a.toolName, a.toolCallId]))}`;

/** The `ship` call the run waits on (an approval question), as pendingWork names it. */
export function shipCall(l: Listed): string {
  const id = l.awaiting.find((a) => a.toolName === 'ship' || a.toolCallId?.startsWith('call-ship'))?.toolCallId;
  if (!id) throw new Error(`setup: no 'ship' approval question is listed: ${describeListed(l)}`);
  return id;
}

/** Both questions are listed, the run is not over, and `blocking` is true (R20). */
export function expectBothListed(l: Listed, what = ''): void {
  expect(l.inDoubt.some((c) => c.toolCallId?.startsWith('call-pay')), `${what}pendingWork().inDoubt must list the call 'pay' whose outcome is unknown; ${describeListed(l)}`).toBe(true);
  expect(l.awaiting.some((a) => a.toolCallId?.startsWith('call-ship')), `${what}pendingWork().awaitingApproval must list the call 'ship'; ${describeListed(l)}`).toBe(true);
  expect(l.blocking, `${what}blocking must be true while an outcome question is open; ${describeListed(l)}`).toBe(true);
  expect(TERMINAL.has(String(l.status)), `${what}the run must not be over; ${describeListed(l)}`).toBe(false);
}

/**
 * THE INVARIANT (R20): no run is in a state where the engine refuses with `OutcomeUnknownError` while
 * `pendingWork` lists nothing to answer. After a turn whose result is that error, the call it names
 * (detail.toolCallId, else detail.key) is in `pendingWork().inDoubt`. A soft assertion: the test fails
 * at its end, and the assertions after the refusal (effect counts, what is listed) still report.
 */
export async function expectRefusalIsListed(db: Db, runId: string, t: Exit): Promise<void> {
  if (t.result?.ok !== false || t.result?.name !== 'OutcomeUnknownError') return;
  const named: { toolCallId?: string; key?: string } = t.result.detail ?? {};
  const l = await listed(db, runId);
  const hit = l.inDoubt.some((c) => (named.toolCallId ? c.toolCallId === named.toolCallId : named.key ? c.key === named.key : true));
  expect.soft(hit, `the engine refused with OutcomeUnknownError (${JSON.stringify(named)}) but pendingWork().inDoubt does not name that call — there is nothing for the person to answer; ${describeListed(l)}`).toBe(true);
}

/** The person's answer to the question the store lists for `pay`. */
export async function answer(db: Db, runId: string, how: 'ran' | 'did-not-run'): Promise<boolean> {
  const l = await listed(db, runId);
  const call = l.inDoubt.find((c) => c.toolCallId?.startsWith('call-pay'));
  expect(call, `the person has nothing to answer: ${describeListed(l)}`).toBeDefined();
  const storage = new PostgresStorage({ connectionString: db.url });
  (storage as any).pool?.on?.('error', () => {});
  try {
    return how === 'ran'
      ? await declareInDoubtDone(storage.runs as any, call!, { by: 'tester' })
      : await declareInDoubtNotDone(storage.runs as any, call!, { by: 'tester' });
  } finally { await storage.close?.().catch(() => {}); }
}

/** Waits (bounded) until `pay`'s body has landed `n` effects. */
export async function waitForPay(db: Db, n: number, ms = 25_000): Promise<number> {
  const end = Date.now() + ms;
  let c = (await effects(db)).pay;
  while (c < n && Date.now() < end) { await sleep(150); c = (await effects(db)).pay; }
  return c;
}

/** Restores a journal captured on 0.18.0 (fixtures/outcome-unknown-sibling-journal-018-*.json) into a fresh database. */
export async function restore018(db: Db, file: string): Promise<string> {
  const fixture = JSON.parse(readFileSync(join(here, '..', file), 'utf8')) as { runId: string; effects: Array<{ tool: string; n: number }>; tables: Record<string, unknown[]> };
  // The real 0.18 PostgresStorage makes the 0.18 tables, the captured rows go in, then today's `upgrade()` serves them.
  await restore018Upgraded(db.url, { tables: fixture.tables as Legacy018Tables });
  const pool = helperPool(db.url);
  try {
    for (const sql of CREATE_SIB_TABLES) await pool.query(sql);
    for (const e of fixture.effects) for (let i = 0; i < e.n; i++) await pool.query(`INSERT INTO ${SIB_EFFECTS} (tool, pid) VALUES ($1, 0)`, [e.tool]);
  } finally { await pool.end(); }
  return fixture.runId;
}
