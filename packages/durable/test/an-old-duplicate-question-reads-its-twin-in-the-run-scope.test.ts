// K-12 K12-39 O2 (after k12-dogrulama-6.md): A 0.18 `duplicate` QUESTION UNDER THE DEFAULT `scope: 'run'` READS ITS TWIN AGAIN.
//
// The shape: `sideEffectDuplicates: { action: 'suspend' }` with the default scope (`run`). One run makes two identical calls:
// A (a1) holds in its body, B (a2) loses the claim to A and is asked (`kind: 'duplicate'`). The stored question is rewritten
// to the 0.18 shape (no `twin`, `twinCall` or `twinCalls`: what 0.18's claim site wrote). A completes. Then B is approved.
//
// Before the ruling the approval re-read only the CONVERSATION marker; the twin's marker is run-scoped, the 0.18 question
// lists nothing, and the claim passes over the completed marker: B ran without the person being told A had completed. The
// ruling: a 0.18 `duplicate` question under `scope: 'run'` re-reads the run-scoped marker too. So B's first approval does not
// run it; B is asked again, the new question names A as completed and says so, and the approval of THAT question runs B once.
//
// Guards: the same under `scope: 'thread'` (measured right), and the current shape under both scopes; A alive at the approval
// (B re-asked, then runs once after A completes, on a question that says completed).
// Stores: in-memory and SQLite always; Postgres with GNL_PG_URL; MySQL with GNL_MYSQL_URL.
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

/** The 0.18 question shape: what 0.18's claim site wrote (no twin fields at all). */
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
const SHAPES: Record<string, (journal: object, runId: string) => Promise<void>> = { '0.18': toOldQuestionShape, current: async () => {} };
const listOf = (sus: any) => JSON.stringify((sus?.twinCalls ?? []).map((c: any) => [c.toolCallId, c.state]));

for (const [name, make] of STORES) describe(`K12-39 O2: a 0.18 duplicate question reads its twin again under the run scope (${name})`, () => {
  for (const scope of ['run', 'thread'] as const) for (const shape of Object.keys(SHAPES)) for (const when of ['completed', 'alive'] as const) {
    const cell = scope === 'run' && shape === '0.18' && when === 'completed' ? 'K12-39 O2' : 'guard';
    it(`${cell}: scope '${scope}', ${shape} question, A ${when} at the approval — B is told A completed before it runs`, async () => {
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
      const listBefore = listOf(q.__gnl_suspend);
      await SHAPES[shape]!(storage.runs, runB);
      const trail = [`B asked ${q.__gnl_suspend.toolCallId} (stored as ${shape}: list was ${listBefore}) "${String(q.__gnl_suspend.reason).slice(0, 140)}"`];
      if (when === 'completed') { finishA.open(); await a; trail.push('A completed'); }
      let r = await pay(ctxOf(runB, { [q.__gnl_suspend.toolCallId]: true }), 'a2');
      const bFirst = log.filter((x) => x === 'a2').length;
      const say = (x: any) => (x?.__gnl_suspend ? `asked ${x.__gnl_suspend.toolCallId} list=${listOf(x.__gnl_suspend)} "${String(x.__gnl_suspend.reason)}"` : `ran ${JSON.stringify(x)}`);
      trail.push(`approve -> ${say(r)} log=${log}`);
      if (when === 'alive') { finishA.open(); await a; trail.push('A completed'); }
      let ranOn = '';
      for (let i = 0; i < 5 && r?.__gnl_suspend; i++) {
        const reason = String(r.__gnl_suspend.reason);
        r = await pay(ctxOf(runB, { [r.__gnl_suspend.toolCallId]: true }), 'a2');
        trail.push(`approve -> ${say(r)} log=${log}`);
        if (!r?.__gnl_suspend) ranOn = reason;
      }
      const t = trail.join('\n');
      expect(bFirst, `B ran on its first approval, the person never told A ${when === 'completed' ? 'completed' : 'is running'}:\n${t}`).toBe(0);
      expect(log.filter((x) => x === 'a2').length, `B runs exactly once in the end:\n${t}`).toBe(1);
      expect(ranOn, `the question B ran on says A completed:\n${t}`).toMatch(/completed/i);
    });
  }
}, 120_000);
