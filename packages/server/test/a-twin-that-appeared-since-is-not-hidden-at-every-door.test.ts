// K-12 round 4 (K12-28, K12-15) at every door: the client (`GnlClient.resume` → `POST /agents/:name/run {runId, approvals}`),
// REST `POST /agents/:name/resume`, `gnl resume`'s core (`resumeRunCore`) and the direct call (`gnl.run` with `approvals`).
//
// A question that named twin A does not hide twin C that appeared since:
//   1. A ('Order 0042', a `confirm` tool) is approved and dies in its body in another process: its outcome is open.
//   2. B ('order 42', other words) is asked; the question names A (has not finished).
//   3. C ('order 0042', A's business identity) is asked, approved over the dead A, and runs: alive in its body here, or completed.
//   4. B's approval arrives at the door. B must NOT run; it is asked again under a new identity, naming C.
//
// SQLite always; Postgres with GNL_PG_URL. (MySQL: the direct door, real processes, in
// packages/durable/test/a-twin-that-appeared-since-is-not-hidden-by-the-twin-asked-about.test.ts.)
import { describe, it, expect, afterAll } from 'vitest';
import { z } from 'zod';
import { gnlTool, createGnl, user } from '@gnldev/durable';
import { SqliteStorage } from '@gnldev/durable/sqlite';
import { PostgresStorage } from '@gnldev/durable/postgres';
import * as Durable from '@gnldev/durable';
import { createRestApi } from '../src/index.js';
import { GnlClient } from '../../client/src/index.js';
import { resumeRunCore } from '../../cli/src/commands/resume.js';
import { createMockModel, toolCallResult, finalTextResult, countToolResults } from '../../durable/test/mock.js';
import { freshWorld, runCleanups, startHeld, endHeld, effects as workerEffects, PG, THREAD, USER, B_REF, type World } from '../../durable/test/semantic-in-doubt/harness.js';

afterAll(runCleanups, 120_000);
const T = { timeout: 240_000 };
const UNFINISHED = /not (yet )?finished/i;
const RUNNING_NOW = /is running right now/i;
const COMPLETED = /ALREADY COMPLETED|already succeeded/i;
const C_REF = 'order 0042';
const embed = async (texts: string[]): Promise<number[][]> => texts.map(() => new Array(32).fill(0).map((_, i) => (i === 0 ? 1 : 0)));
const LIMITS = { sideEffectDuplicates: { action: 'suspend', scope: 'thread', semantic: { embed, embedModelId: 'fake-embed', rules: true } } };
const userText = (prompt: any[]): string => String(((prompt ?? []).filter((m: any) => m.role === 'user').at(-1)?.content ?? []).map((c: any) => c.text ?? '').join(''));
const brief = (b: any) => JSON.stringify({ status: b?.status, text: b?.text, interrupts: (b?.interrupts ?? []).map((i: any) => ({ id: i.toolCallId, reason: String(i.reason ?? '').slice(0, 160) })) });
const qOf = (r: any) => r?.interrupts?.[0];

type Door = 'client' | 'rest-resume' | 'gnl-resume' | 'direct';
function doorWorld(dw: World) {
  const storage: any = dw.kind === 'sqlite' ? new SqliteStorage(dw.db) : new PostgresStorage({ connectionString: dw.db });
  storage.pool?.on?.('error', () => {});
  const st = { ran: [] as string[] };
  let entered!: () => void; let inBody = new Promise<void>((r) => { entered = r; });
  let release!: () => void; let released = new Promise<void>((r) => { release = r; });
  let hold = false;
  const pay = gnlTool({
    description: 'Charges an order.', inputSchema: z.object({ ref: z.string(), amount: z.number() }),
    execute: async (i: any) => { st.ran.push(i.ref); if (hold) { hold = false; entered(); await released; } return { paid: true }; },
  } as any, { sideEffect: true, confirm: true, semanticIdentity: { keys: ['ref'], amountFields: ['amount'] } } as any);
  const model = createMockModel(async ({ prompt }: any) => (countToolResults(prompt) === 0 ? toolCallResult('pay', `call-${userText(prompt)}`, { ref: userText(prompt), amount: 50 }) : finalTextResult('paid')));
  const agents = { a: { model, tools: { pay }, maxSteps: 6 } };
  const api: any = createRestApi({ storage, agents } as any, { allowOpenAccess: true, protectionsBanner: false, limits: LIMITS } as any);
  const client = new GnlClient({ baseUrl: 'http://x', fetch: ((url: any, init: any) => api(new Request(url, init))) as any });
  const config: any = { storage, limits: LIMITS, agents };
  const gnl: any = createGnl(config);
  const start = async (runId: string, ref: string) => client.run('a', { runId, prompt: ref, threadId: THREAD, resourceId: USER } as any);
  const approve = async (door: Door, runId: string, approvals: Record<string, boolean>) => {
    if (door === 'client') return client.resume('a', runId, approvals, { threadId: THREAD, resourceId: USER } as any);
    if (door === 'rest-resume') return (await api(new Request('http://x/agents/a/resume', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ runId, approvals, resourceId: USER }) }))).json();
    if (door === 'gnl-resume') return (await resumeRunCore(config, Durable as any, runId, 'a', { approvals })) as any;
    return gnl.run('a', { runId, prompt: '', threadId: THREAD, resourceId: USER, caller: user(USER), approvals });
  };
  const arm = () => { hold = true; inBody = new Promise<void>((r) => { entered = r; }); released = new Promise<void>((r) => { release = r; }); };
  return { st, start, approve, arm, until: () => inBody, release: () => release(), close: async () => { try { await storage.close?.(); } catch { /* best effort */ } } };
}

for (const kind of ['sqlite', 'pg'] as const) {
  describe.skipIf(kind === 'pg' && !PG)(`a twin that appeared since is not hidden by the twin the question named — every door (${kind})`, () => {
    for (const door of ['client', 'rest-resume', 'gnl-resume', 'direct'] as Door[]) {
      for (const cEnd of ['alive', 'completed'] as const) {
        it(`K12-28 at ${door}: B's question named A (dead); C approved since and ${cEnd}; B's approval does not run B — asked again, naming C`, T, async () => {
          const dw = freshWorld(kind);
          const w = doorWorld(dw);
          try {
            const held = await startHeld(dw, { runId: 'A', confirm: true });
            await endHeld(held, 'dead');
            expect(workerEffects(dw), 'setup: A\'s effect landed before it died').toBe(1);
            const b1 = await w.start('B', B_REF);
            expect(qOf(b1)?.reason, `setup: B's question names A, unfinished: ${brief(b1)}`).toMatch(UNFINISHED);
            const c1 = await w.start('C', C_REF);
            expect(qOf(c1)?.toolCallId, `setup: C is asked: ${brief(c1)}`).toBeTruthy();
            w.arm();
            const cDone = w.approve(door, 'C', { [qOf(c1).toolCallId]: true });
            await Promise.race([w.until(), cDone.then((r: any) => { throw new Error(`setup: C's approval did not run C: ${brief(r)}`); })]);
            if (cEnd === 'completed') { w.release(); await cDone; }
            const r = await w.approve(door, 'B', { [qOf(b1).toolCallId]: true });
            const ran = [...w.st.ran];
            if (cEnd === 'alive') { w.release(); await cDone; }
            expect(ran, `B ran on an approval of a question about A, though C appeared since and is ${cEnd}: ${brief(r)}`).toEqual([C_REF]);
            const q = qOf(r);
            expect(q, `B is asked again: ${brief(r)}`).toBeTruthy();
            expect(q.toolCallId, `a new identity: ${brief(r)}`).not.toBe(qOf(b1).toolCallId);
            expect(q.reason, `the new question names C (${cEnd}): ${brief(r)}`).toMatch(cEnd === 'alive' ? RUNNING_NOW : COMPLETED);
          } finally { await w.close(); }
        });
      }
    }
  });
}
