// K-12 K12-34 (Y1 of the third verification) at every door: the client (`GnlClient.resume` -> `POST /agents/:name/run {runId,
// approvals}`), REST `POST /agents/:name/resume`, `gnl resume`'s core (`resumeRunCore`) and the direct call (`gnl.run` with
// `approvals`).
//
// A QUESTION CARRIES EVERY TWIN IT HAS SHOWN. K12-28's door scenario, continued past the first re-ask:
//   1. A ('Order 0042', a `confirm` tool) is approved and dies in its body in another process: its outcome is open.
//   2. B ('order 42', other words) is asked; the question names A (has not finished).
//   3. C ('order 0042', A's business identity) is approved over the dead A and runs here: it completes; or it is alive in its body
//      when B's first approval arrives and completes after.
//   4. The person approves every question B is shown, at the same door. B runs exactly once, after one re-ask for C (not named
//      by the first question) plus one if C worsened (in flight -> completed) since it was named. Before the fix the approvals
//      went A -> C -> A -> ... without end and B never ran.
//
// SQLite always; Postgres with GNL_PG_URL. The direct door with real processes on SQLite/Postgres/MySQL:
// packages/durable/test/a-question-carries-every-twin-it-has-shown.test.ts.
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

const MAX_APPROVALS = 6;

for (const kind of ['sqlite', 'pg'] as const) {
  describe.skipIf(kind === 'pg' && !PG)(`a question carries every twin it has shown — every door (${kind})`, () => {
    for (const door of ['client', 'rest-resume', 'gnl-resume', 'direct'] as Door[]) {
      for (const { cEnd, firstWords, bound } of [
        { cEnd: 'completed', firstWords: COMPLETED, bound: 1 },
        { cEnd: 'alive-then-completed', firstWords: RUNNING_NOW, bound: 2 },
      ] as const) {
        it(`K12-34 at ${door}: two twins (A dead; C ${cEnd}); the person approves every question B is shown — B runs exactly once, after at most ${bound} re-ask(s)`, T, async () => {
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
            const bRan = () => w.st.ran.filter((x) => x === B_REF).length;
            const trail: string[] = [`b1 ${brief(b1)}`];
            const r1 = await w.approve(door, 'B', { [qOf(b1).toolCallId]: true });
            trail.push(`approve ${qOf(b1).toolCallId} -> ${brief(r1)}`);
            expect(bRan(), `B ran on an approval of a question about A, though C is there:\n${trail.join('\n')}`).toBe(0);
            expect(qOf(r1), `B is asked again: ${brief(r1)}`).toBeTruthy();
            expect(qOf(r1).toolCallId, 'a new identity').not.toBe(qOf(b1).toolCallId);
            expect(qOf(r1).reason, `the new question names C (${cEnd}): ${brief(r1)}`).toMatch(firstWords);
            if (cEnd === 'alive-then-completed') { w.release(); await cDone; }
            const seen = new Set<string>([qOf(b1).toolCallId, qOf(r1).toolCallId]);
            let r: any = r1; let reasks = 1;
            for (let i = 0; i < MAX_APPROVALS; i++) {
              const q = qOf(r).toolCallId;
              r = await w.approve(door, 'B', { [q]: true });
              trail.push(`approve ${q} -> ${brief(r)}`);
              if (bRan() > 0) break;
              expect(qOf(r), `an approval of B's question neither ran B nor asked a new question:\n${trail.join('\n')}`).toBeTruthy();
              expect(seen.has(qOf(r).toolCallId), `the re-asked question has a new identity:\n${trail.join('\n')}`).toBe(false);
              if (cEnd === 'alive-then-completed' && reasks === 1) {
                expect(qOf(r).reason, `C was named in flight and completed since: re-asked with the duplicate warning:\n${trail.join('\n')}`).toMatch(COMPLETED);
              }
              seen.add(qOf(r).toolCallId); reasks++;
            }
            expect(bRan(), `B never ran though the person approved every question (${MAX_APPROVALS + 1} approvals at ${door}):\n${trail.join('\n')}`).toBe(1);
            expect(reasks, `the re-ask chain is bounded (one per twin not named before, one per worsening):\n${trail.join('\n')}`).toBeLessThanOrEqual(bound);
            expect(w.st.ran, 'C ran once here, B once').toEqual([C_REF, B_REF]);
          } finally { await w.close(); }
        });
      }
    }
  });
}
