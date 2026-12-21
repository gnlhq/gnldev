// K-12 K12-38 (Y1 of the fifth verification) at every door: the client (`GnlClient.resume` -> `POST /agents/:name/run {runId,
// approvals}`), REST `POST /agents/:name/resume`, `gnl resume`'s core (`resumeRunCore`) and the direct call (`gnl.run` with
// `approvals`).
//
// THE APPROVAL OF A FRESH DUPLICATE QUESTION READS ITS TWIN AGAIN. The default policy (`suspend`), a side-effecting tool without
// `confirm`. The twin runs B's work and is held in its body in THIS process (known alive, K12-13):
//   A   B's exact arguments, this conversation;
//   X   B's declared business identity ('ORDER 42'), another conversation and channel (the cross-channel identity layer).
// B is asked "has not finished" (the fresh duplicate question, K12-37). Then:
//   alive      the approval arrives while the twin runs → B does not run beside it; asked again, "is running right now", under a
//              new identity (K12-10). The twin completes; the person approves every question at the same door: B runs exactly
//              once, on a question that said the work completed (A7).
//   completed  the twin completes before the approval → B does not run on it; asked again with the completed warning (A7,
//              K12-1); that approval runs B once.
// Before the fix (0b727505) B runs on the first approval at every door.
//
// Without the semantic layer and with it. SQLite always; Postgres with GNL_PG_URL; MySQL with GNL_MYSQL_URL. Real processes at
// the direct door: packages/durable/test/a-fresh-duplicate-questions-approval-reads-its-twin-again.test.ts.
import { describe, it, expect, afterAll } from 'vitest';
import { z } from 'zod';
import { gnlTool, createGnl, user } from '@gnldev/durable';
import { SqliteStorage } from '@gnldev/durable/sqlite';
import { PostgresStorage } from '@gnldev/durable/postgres';
import { MysqlStorage } from '@gnldev/durable/mysql';
import * as Durable from '@gnldev/durable';
import { createRestApi } from '../src/index.js';
import { GnlClient } from '../../client/src/index.js';
import { resumeRunCore } from '../../cli/src/commands/resume.js';
import { createMockModel, toolCallResult, finalTextResult, countToolResults } from '../../durable/test/mock.js';
import { KINDS, skipKind, orderWorld, runOrderCleanups } from '../../durable/test/semantic-in-doubt/order-harness.js';

afterAll(runOrderCleanups, 120_000);
const T = { timeout: 240_000 };
const MAX_APPROVALS = 5;
const THREAD = 'th-k1238-doors';
const USER = 'u-k1238-doors';
const UNFINISHED = /not (yet )?finished/i;
const RUNNING_NOW = /is running right now/i;
const COMPLETED = /ALREADY COMPLETED|already succeeded|already completed/i;
const embed = async (texts: string[]): Promise<number[][]> => texts.map(() => new Array(32).fill(0).map((_, i) => (i === 0 ? 1 : 0)));
const LIMITS_OF = {
  'suspend-nosem': { sideEffectDuplicates: { action: 'suspend', scope: 'thread' } },
  suspend: { sideEffectDuplicates: { action: 'suspend', scope: 'thread', semantic: { embed, embedModelId: 'fake-embed', rules: true } } },
} as const;
const REF_OF: Record<string, string> = { A: 'order 42', X: 'ORDER 42', B: 'order 42' };
const userText = (prompt: any[]): string => String(((prompt ?? []).filter((m: any) => m.role === 'user').at(-1)?.content ?? []).map((c: any) => c.text ?? '').join(''));
const brief = (b: any) => JSON.stringify({ status: b?.status, text: b?.text, interrupts: (b?.interrupts ?? []).map((i: any) => ({ id: i.toolCallId, reason: String(i.reason ?? '').slice(0, 160) })) });
const qOf = (r: any) => r?.interrupts?.[0];
type Door = 'client' | 'rest-resume' | 'gnl-resume' | 'direct';

for (const kind of KINDS) for (const policy of ['suspend-nosem', 'suspend'] as const) {
  describe.skipIf(skipKind(kind))(`K12-38 Y1 at every door: a fresh duplicate question's approval reads its twin again (${kind}, ${policy})`, () => {
    for (const door of ['client', 'rest-resume', 'gnl-resume', 'direct'] as Door[]) for (const twin of ['A', 'X'] as const) for (const end of ['alive', 'completed'] as const) {
      it(`${door}: ${twin === 'A' ? "A (B's exact arguments)" : 'X (B\'s identity, another channel)'} ${end} when B's approval arrives — B does not run on it; asked again; runs once after the person was told`, T, async () => {
        const w = await orderWorld(kind);
        const storage: any = kind === 'sqlite' ? new SqliteStorage(w.db) : kind === 'pg' ? new PostgresStorage({ connectionString: w.db }) : new MysqlStorage({ connectionString: w.db });
        storage.pool?.on?.('error', () => {});
        const ran: string[] = [];
        let entered!: () => void; const inBody = new Promise<void>((r) => { entered = r; });
        let release!: () => void; const released = new Promise<void>((r) => { release = r; });
        const pay = gnlTool({
          description: 'Charges an order.', inputSchema: z.object({ ref: z.string(), amount: z.number() }),
          execute: async (_i: any, o: any) => { ran.push(String(o?.toolCallId)); if (ran.length === 1) { entered(); await released; } return { paid: true }; },
        } as any, { sideEffect: true, semanticIdentity: { keys: ['ref'], amountFields: ['amount'] } } as any);
        const model = createMockModel(async ({ prompt }: any) => {
          const who = userText(prompt);
          return countToolResults(prompt) === 0 ? toolCallResult('pay', `call-${who}`, { ref: REF_OF[who] ?? who, amount: 50 }) : finalTextResult('paid');
        });
        const agents = { a: { model, tools: { pay }, maxSteps: 6 } };
        const LIMITS = LIMITS_OF[policy];
        const api: any = createRestApi({ storage, agents } as any, { allowOpenAccess: true, protectionsBanner: false, limits: LIMITS } as any);
        const client = new GnlClient({ baseUrl: 'http://x', fetch: ((url: any, init: any) => api(new Request(url, init))) as any });
        const config: any = { storage, limits: LIMITS, agents };
        const gnl: any = createGnl(config);
        const approve = async (approvals: Record<string, boolean>): Promise<any> => {
          if (door === 'client') return client.resume('a', 'B', approvals, { threadId: THREAD, resourceId: USER } as any);
          if (door === 'rest-resume') return (await api(new Request('http://x/agents/a/resume', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ runId: 'B', approvals, resourceId: USER }) }))).json();
          if (door === 'gnl-resume') return resumeRunCore(config, Durable as any, 'B', 'a', { approvals });
          return gnl.run('a', { runId: 'B', prompt: '', threadId: THREAD, resourceId: USER, caller: user(USER), approvals });
        };
        const bRuns = () => ran.filter((id) => id.startsWith('call-B')).length;
        const trail: string[] = [];
        try {
          const twinDone = twin === 'A'
            ? client.run('a', { runId: 'A', prompt: 'A', threadId: THREAD, resourceId: USER } as any)
            : gnl.run('a', { runId: 'X', prompt: 'X', threadId: 'th-k1238-doors-other', resourceId: USER, caller: user(USER), channel: 'batch' });
          await inBody;
          const b1 = await client.run('a', { runId: 'B', prompt: 'B', threadId: THREAD, resourceId: USER } as any);
          trail.push(`b1 ${brief(b1)}`);
          expect(qOf(b1)?.reason, `setup: B is asked "has not finished": ${brief(b1)}`).toMatch(new RegExp(`${UNFINISHED.source}|${RUNNING_NOW.source}`, 'i'));
          if (end === 'completed') { release(); await twinDone; trail.push(`${twin} completed ran=${ran.join(',')}`); }
          const r2 = await approve({ [qOf(b1).toolCallId]: true });
          trail.push(`approve ${qOf(b1).toolCallId} -> ${brief(r2)} ran=${ran.join(',')}`);
          const bOnFirst = bRuns();
          if (end === 'alive') { release(); await twinDone; trail.push(`${twin} completed ran=${ran.join(',')}`); }
          expect(bOnFirst, `${end === 'alive' ? 'K12-10' : 'A7/K12-1'}: B ran on an approval while ${twin} was ${end}:\n${trail.join('\n')}`).toBe(0);
          expect(qOf(r2)?.toolCallId, `B is asked again:\n${trail.join('\n')}`).toBeTruthy();
          expect(qOf(r2).toolCallId, `K12-2: under a new identity:\n${trail.join('\n')}`).not.toBe(qOf(b1).toolCallId);
          expect(qOf(r2).reason, `the re-ask says what ${twin} was when the approval arrived (${end}):\n${trail.join('\n')}`).toMatch(end === 'alive' ? RUNNING_NOW : COMPLETED);
          let cur = r2; let ranOn: any;
          for (let i = 0; i < MAX_APPROVALS && qOf(cur) && bRuns() === 0; i++) {
            const asked = qOf(cur);
            const next = await approve({ [asked.toolCallId]: true });
            trail.push(`approve ${asked.toolCallId} -> ${brief(next)} ran=${ran.join(',')}`);
            if (bRuns() > 0) ranOn = asked;
            else expect(qOf(next)?.toolCallId, `a re-ask has a new identity:\n${trail.join('\n')}`).not.toBe(asked.toolCallId);
            cur = next;
          }
          console.log(`[K12-38 doors ${kind} ${policy} ${door} ${twin} ${end}]\n${trail.join('\n')}`);
          expect(bRuns(), `B runs exactly once in the end:\n${trail.join('\n')}`).toBe(1);
          expect(String(ranOn?.reason ?? ''), `A7: the question whose approval ran B told the person ${twin} completed:\n${trail.join('\n')}`).toMatch(COMPLETED);
        } finally { release(); try { await storage.close?.(); } catch { /* best effort */ } }
      });
    }
  });
}
