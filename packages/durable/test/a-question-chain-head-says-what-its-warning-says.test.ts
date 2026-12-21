// K-12 K12-39 D2 (after k12-dogrulama-6.md): THE HEAD OF A RE-ASK CHAIN SAYS WHAT ITS WARNING SAYS.
//
// The shape: one twin A, B's exact arguments, `sideEffectDuplicates: { action: 'suspend' }`. A holds in its body; B is asked
// ("… is running right now … it has not finished"). B's stored question is in the 0.18 shape (no twin fields) or the current
// shape. The person approves while A is alive (B is asked again), then A completes, then the person approves again: B is asked
// once more, and this question's warning says A ALREADY COMPLETED.
//
// Before the ruling the chain rule kept the first question's text up to ' ⚠ ' and appended the new note, so a 0.18 chain
// said "is running right now … it has not finished" in its head and "ALREADY COMPLETED" under it (measured, v6-text.log).
// The ruling: the chain's head text matches the warning under it. With A the only twin and completed, no question of the
// chain says A is running or has not finished; while A runs, no question says it completed.
// The current shape is held to the same rule: its chain head ("was started earlier … has not finished — it may have run")
// stays the same under an ALREADY COMPLETED warning too (measured on 532ff6c2), which the verifier did not list.
// Scopes `run` and `thread`. Stores: in-memory and SQLite always; Postgres with GNL_PG_URL; MySQL with GNL_MYSQL_URL.
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import { durableTool } from '../src/durable-tool.js';
import { InMemoryStorage, type Storage } from '../src/index.js';
import { SqliteStorage } from '../src/sqlite-storage.js';
import { PostgresStorage } from '../src/postgres-storage.js';
import { MysqlStorage } from '../src/mysql-storage.js';
import type { DurableCtx } from '../src/journal.js';
import { scopeOf } from '../src/store-scope.js';
import { engineOf } from '../src/store/port.js';
import type { SqlEngine } from '../src/store/sql-dialect/dialect.js';
import { payloadOf, payloadText } from '../src/store/values.js';


beforeAll(() => { vi.spyOn(console, 'warn').mockImplementation(() => {}); });
const ends: Array<() => Promise<unknown>> = [];
afterAll(async () => { for (const e of ends.reverse()) await e(); });
const STORES: Array<[string, () => Promise<Storage>]> = [
  ['in-memory', async () => new InMemoryStorage()],
  ['sqlite', async () => new SqliteStorage(':memory:')],
];
if (process.env.GNL_PG_URL) STORES.push(['pg', async () => { const s = new PostgresStorage({ connectionString: process.env.GNL_PG_URL! }); ends.push(() => s.close()); return s; }]);
if (process.env.GNL_MYSQL_URL) STORES.push(['mysql', async () => { const s = new MysqlStorage({ connectionString: process.env.GNL_MYSQL_URL! }); ends.push(() => s.close()); return s; }]);
const unique = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const gate = () => { let open!: () => void; const p = new Promise<void>((r) => { open = r; }); return { p, open }; };
/**
 * The 0.18 question shape: a question 0.18 wrote names no twin (no `twin` / `twinCall` / `twinCalls`). Today a question's sentinel
 * is the suspended call row's `result`; the test rewrites it to that shape through the store's engine (SQL stores; the
 * key-value rewrite of the question's record is gone with the journal's `get`/`put`).
 */
async function toOldQuestionShape(journal: object, runId: string): Promise<void> {
  const s = await scopeOf(journal, 'to-old-question-shape');
  const e = engineOf(s.store) as SqlEngine;
  if (e.family !== 'sql') throw new Error('this test rewrites the stored question: SQL stores only');
  const d = e.dialect;
  const org = s.at.orgId ?? '';
  const rows = (await e.query(`SELECT call_id, ${d.jsonRead('result')} FROM ${d.table('tool_calls')} WHERE org_id = $1 AND run_id = $2 AND state = 'suspended'`, [org, runId])).rows;
  let rewritten = 0;
  for (const r of rows) {
    const sentinel: any = payloadOf(d.readText(r.result));
    const sus = sentinel?.__gnl_suspend;
    if (!sus) continue;
    delete sus.twin; delete sus.twinCall; delete sus.twinCalls;
    await e.query(`UPDATE ${d.table('tool_calls')} SET result = $1 WHERE org_id = $2 AND call_id = $3`, [payloadText(sentinel), org, r.call_id]);
    rewritten++;
  }
  if (!rewritten) throw new Error(`setup: run ${runId} holds no suspended question to rewrite`);
}
const SHAPES: Record<string, (journal: object, runId: string) => Promise<void>> = {
  '0.18': toOldQuestionShape,
  current: async () => {},
};
const SAYS_RUNNING = /running right now|has not finished/i;
const SAYS_COMPLETED = /completed/i;

for (const [name, make] of STORES) describe(`K12-39 D2: a chain's head says what its warning says (${name})`, () => {
  for (const scope of ['thread', 'run'] as const) for (const shape of Object.keys(SHAPES)) {
    const cell = shape === '0.18' ? 'K12-39 D2' : 'K12-39 D2 (the same rule, current shape)';
    it(`${cell}: scope '${scope}', ${shape} question: approved while A runs, then after A completed — no question contradicts A's state`, async () => {
      const storage = await make();
      const log: string[] = [];
      const inBodyA = gate(); const finishA = gate();
      const tool = { sideEffect: true, execute: async (_: unknown, o: any) => { log.push(o.toolCallId); if (o.toolCallId === 'a1') { inBodyA.open(); await finishA.p; } return { paid: log.length }; } };
      const runA = `rA-${unique()}`; const runB = scope === 'run' ? runA : `rB-${unique()}`;
      const ctxOf = (runId: string, approvals?: Record<string, boolean>) => ({
        journal: storage.runs, runId, threadId: `t-${runA}`, channel: 'chat',
        limits: { sideEffectDuplicates: scope === 'run' ? { action: 'suspend' } : { action: 'suspend', scope: 'thread' } },
        approvals, identity: { kind: 'user', id: 'u1', runId },
      }) as unknown as DurableCtx;
      const pay = (ctx: DurableCtx, toolCallId: string) => durableTool(tool as any, ctx, 'pay').execute!({ orderId: 'O-1', amount: 5 }, { toolCallId } as any) as Promise<any>;
      const a = pay(ctxOf(runA), 'a1');
      await inBodyA.p;
      const q = await pay(ctxOf(runB), 'a2');
      expect(q?.__gnl_suspend?.kind, `setup: B is asked a duplicate question: ${JSON.stringify(q)}`).toBe('duplicate');
      await SHAPES[shape]!(storage.runs, runB);
      const asked: Array<{ aState: 'running' | 'completed'; text: string }> = [{ aState: 'running', text: String(q.__gnl_suspend.reason) }];
      // While A runs: approve once (B is asked again: A is alive).
      let r = await pay(ctxOf(runB, { [q.__gnl_suspend.toolCallId]: true }), 'a2');
      if (r?.__gnl_suspend) asked.push({ aState: 'running', text: String(r.__gnl_suspend.reason) });
      finishA.open(); await a;
      for (let i = 0; i < 5 && r?.__gnl_suspend; i++) {
        r = await pay(ctxOf(runB, { [r.__gnl_suspend.toolCallId]: true }), 'a2');
        if (r?.__gnl_suspend) asked.push({ aState: 'completed', text: String(r.__gnl_suspend.reason) });
      }
      const t = asked.map((x, i) => `#${i + 1} (A ${x.aState}): ${x.text}`).join('\n');
      expect(asked.some((x) => x.aState === 'completed'), `setup: B was asked after A completed:\n${t}`).toBe(true);
      for (const x of asked) {
        if (x.aState === 'completed') {
          expect(x.text, `D2: a question asked after A completed says A is still running:\n${t}`).not.toMatch(SAYS_RUNNING);
          expect(x.text, `a question asked after A completed says so:\n${t}`).toMatch(SAYS_COMPLETED);
        } else expect(x.text, `a question asked while A runs says A completed:\n${t}`).not.toMatch(SAYS_COMPLETED);
      }
      expect(log.filter((x) => x === 'a2').length, `B runs once in the end:\n${t}`).toBe(1);
    });
  }
}, 120_000);
