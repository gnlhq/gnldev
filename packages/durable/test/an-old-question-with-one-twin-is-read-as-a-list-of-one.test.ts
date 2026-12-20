// K-12 K12-34, compatibility: a question written before the list — one `twinCall`, no `twinCalls` — is read as a list of one and
// behaves as before.
//
// The question is written by the engine, then rewritten in the store to the old shape: `twinCalls` (if the build writes it) is
// removed and `twinCall` keeps only the fields the old shape had (no per-twin state). Then:
//   (a) the twin it named is unchanged (completed): the approval stands, B runs once, no re-ask;
//   (b) a twin it did not name appeared since (P2, completed): one re-ask naming it, and that question's approval runs B once
//       (the old twin is in the list of one, so the chain does not return to it);
//   (c) the twin it named was in flight (alive in its body, this process) and completed since: a worsening — re-asked with the
//       duplicate warning, and that question's approval runs B once.
// Under the confirm question and under the semantic gate's own question; in-process; in-memory, SQLite, Postgres (GNL_PG_URL).
import { describe, it, expect } from 'vitest';
import { z } from 'zod';
import { stepCountIs } from 'ai';
import { runDurable, resumeRun, user, gnlTool } from '../src/index.js';
import { createMockModel, countToolResults, toolCallResult, finalTextResult } from './mock.js';
import { inProcessStore, type InProc } from './semantic-in-doubt/in-process-store.js';
import { PG } from './semantic-in-doubt/harness.js';
import { scopeOf } from '../src/store-scope.js';
import { engineOf } from '../src/store/port.js';
import type { SqlEngine } from '../src/store/sql-dialect/dialect.js';
import { payloadOf, payloadText } from '../src/store/values.js';

const embed = async (texts: string[]): Promise<number[][]> => texts.map(() => new Array(32).fill(0).map((_, i) => (i === 0 ? 1 : 0)));
const limits = { sideEffectDuplicates: { action: 'suspend', scope: 'thread', semantic: { embed, embedModelId: 'fake-embed', rules: true } } };
const brief = (r: any) => JSON.stringify({ text: r?.text, q: (r?.interrupts ?? []).map((i: any) => [i.toolCallId, String(i.reason).slice(0, 160)]) });
const COMPLETED = /ALREADY COMPLETED|already succeeded/i;
const UNFINISHED_OR_RUNNING = /not (yet )?finished|running right now/i;
/** The fields a `twinCall` had before the list (K12-28): no per-twin state. */
const OLD_TWIN_CALL_FIELDS = ['runId', 'toolCallId', 'key', 'match', 'priorCanonical', 'amountsDiffer', 'priorHash'];

/**
 * Rewrite every suspended question of run `runId` to the old shape: one `twinCall`, no `twinCalls`. Returns how many.
 * A question's sentinel is the suspended call row's `result` today; it is rewritten through the store's engine (SQL stores).
 */
async function toOldShape(journal: any, runId: string): Promise<number> {
  const s = await scopeOf(journal, 'to-old-shape');
  const e = engineOf(s.store) as SqlEngine;
  if (e.family !== 'sql') throw new Error('this test rewrites the stored question: SQL stores only');
  const d = e.dialect;
  const org = s.at.orgId ?? '';
  let n = 0;
  for (const r of (await e.query(`SELECT call_id, result FROM ${d.table('tool_calls')} WHERE org_id = $1 AND run_id = $2 AND state = 'suspended'`, [org, runId])).rows) {
    const sentinel: any = payloadOf(d.readText(r.result));
    const sus = sentinel?.__gnl_suspend;
    if (!sus) continue;
    const { twinCalls, twinCall, ...rest } = sus;
    const one = twinCall ?? (Array.isArray(twinCalls) ? twinCalls[twinCalls.length - 1] : undefined);
    if (!one) continue;
    const old: any = {};
    for (const f of OLD_TWIN_CALL_FIELDS) if (one[f] !== undefined) old[f] = one[f];
    await e.query(`UPDATE ${d.table('tool_calls')} SET result = $1 WHERE org_id = $2 AND call_id = $3`, [payloadText({ ...sentinel, __gnl_suspend: { ...rest, twinCall: old } }), org, r.call_id]);
    n++;
  }
  return n;
}

for (const kind of ['memory', 'sqlite', 'pg'] as InProc[]) {
  describe.skipIf(kind === 'pg' && !PG)(`an old question with one twin is read as a list of one (${kind})`, () => {
    for (const confirm of [true, false]) {
      const asker = confirm ? 'confirm question' : "semantic gate's own question";
      for (const cell of ['a-unchanged', 'b-new-twin', 'c-worsened'] as const) {
        it(`K12-34 compat, ${asker}, ${cell}`, { timeout: 120_000 }, async () => {
          const store = await inProcessStore(kind, 'k12t5o');
          const journal = store.journal;
          const ran: string[] = [];
          let holdNext = false; let entered!: () => void; let release!: () => void;
          const inBody = new Promise<void>((r) => { entered = r; }); const released = new Promise<void>((r) => { release = r; });
          const pay = gnlTool({
            description: 'pay', inputSchema: z.object({ ref: z.string(), amount: z.number() }),
            execute: async ({ ref }: any) => { ran.push(ref); if (holdNext) { holdNext = false; entered(); await released; } return { paid: true }; },
          } as any, { sideEffect: true, semanticIdentity: { keys: ['ref'], amountFields: ['amount'] }, ...(confirm ? { confirm: true } : {}) } as any);
          const model = (runId: string, ref: string) => createMockModel(async ({ prompt }: any) => countToolResults(prompt) === 0 ? toolCallResult('pay', `call-${runId}`, { ref, amount: 50 }) : finalTextResult('paid'));
          const start = (runId: string, ref: string) => runDurable({ journal, model: model(runId, ref), tools: { pay }, limits, runId, prompt: 'pay', threadId: 'th-t5o', resourceId: 'u-t5o', caller: user('u-t5o'), stopWhen: stepCountIs(6) } as any);
          const resume = (runId: string, ref: string, approvals: Record<string, boolean>) => resumeRun(runId, { journal, model: model(runId, ref), tools: { pay }, limits, approvals, caller: user('u-t5o'), stopWhen: stepCountIs(6) } as any);
          const runToEnd = async (runId: string, ref: string) => {
            let r: any = await start(runId, ref);
            for (let i = 0; i < 3 && r?.interrupts?.length; i++) r = await resume(runId, ref, { [r.interrupts[0].toolCallId]: true });
            return r;
          };
          const bRan = () => ran.filter((x) => x === 'order 42').length;
          let p1: Promise<any> = Promise.resolve();
          try {
            if (cell === 'c-worsened') {
              // P1 held in its body, in this process (known alive): B's question names it in flight.
              holdNext = true;
              p1 = (async () => { const r: any = await start('P1', 'Order 0042'); return r?.interrupts?.length ? resume('P1', 'Order 0042', { [r.interrupts[0].toolCallId]: true }) : r; })();
              await Promise.race([inBody, p1.then((r) => { throw new Error(`setup: P1 ended before its body held: ${brief(r)}`); })]);
            } else {
              const r = await runToEnd('P1', 'Order 0042');
              expect(r?.text, `setup: P1 completed: ${brief(r)}`).toBe('paid');
            }
            const b1: any = await start('B', 'order 42');
            const trail: string[] = [`B ${brief(b1)}`];
            expect(b1?.interrupts?.[0]?.reason, `setup: B is asked, naming P1: ${brief(b1)}`).toMatch(cell === 'c-worsened' ? UNFINISHED_OR_RUNNING : COMPLETED);
            expect(await toOldShape(journal, 'B'), 'setup: B\'s question rewritten to the old one-twin shape').toBe(1);
            if (cell === 'b-new-twin') {
              const r = await runToEnd('P2', 'ORDER 0042 ');
              expect(r?.text, `setup: P2 completed: ${brief(r)}`).toBe('paid');
            }
            if (cell === 'c-worsened') { release(); const r = await p1; expect(r?.text, `setup: P1 completed: ${brief(r)}`).toBe('paid'); }
            const b2: any = await resume('B', 'order 42', { [b1.interrupts[0].toolCallId]: true });
            trail.push(brief(b2));
            if (cell === 'a-unchanged') {
              expect(bRan(), `the twin it named is unchanged: the approval stands and B runs once:\n${trail.join('\n')}`).toBe(1);
              expect(b2?.interrupts ?? [], `no re-ask:\n${trail.join('\n')}`).toEqual([]);
              return;
            }
            expect(bRan(), `B ran on an approval of an old question that no longer describes the situation (${cell}):\n${trail.join('\n')}`).toBe(0);
            expect(b2?.interrupts?.[0]?.toolCallId, `B is asked again under a new identity:\n${trail.join('\n')}`).toBeTruthy();
            expect(b2.interrupts[0].toolCallId).not.toBe(b1.interrupts[0].toolCallId);
            expect(b2.interrupts[0].reason, `the re-ask carries the duplicate warning:\n${trail.join('\n')}`).toMatch(COMPLETED);
            const b3: any = await resume('B', 'order 42', { [b2.interrupts[0].toolCallId]: true });
            trail.push(brief(b3));
            expect(bRan(), `the re-ask's approval runs B exactly once (no return to the twin of the old question):\n${trail.join('\n')}`).toBe(1);
            expect(b3?.interrupts ?? [], `no further question:\n${trail.join('\n')}`).toEqual([]);
          } finally { release(); await p1.catch(() => {}); await store.close(); }
        });
      }
    }
  });
}
