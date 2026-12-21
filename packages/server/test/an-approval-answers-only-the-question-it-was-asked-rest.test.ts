// K-12 round 3 (K12-15, K12-17) at the REST door: `POST /agents/:name/resume {runId, approvals}` answers the question AS IT WAS
// ASKED, and only that question.
//
// A `confirm` tool's call B is asked (`/run`) while NO twin exists. Then the same work starts in another run — in other words (the
// semantic layer on) or byte for byte — and it is alive in its body, completed, or dead (SIGKILLed in its body) when the client
// sends B's approval to `/resume`. B must not run on it: the response is a new question (a new identity) that names the twin.
// K12-17: the client's wire shape (`{ <providerCallId>: true }`) re-sent after the re-ask never lets B run.
//
// In-memory, SQLite, Postgres (GNL_PG_URL); the dead cell (a process of its own to kill) on SQLite and Postgres.
import { describe, it, expect, afterAll } from 'vitest';
import { z } from 'zod';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { InMemoryStorage, gnlTool } from '@gnldev/durable';
import { SqliteStorage } from '@gnldev/durable/sqlite';
import { PostgresStorage } from '@gnldev/durable/postgres';
import { createRestApi } from '../src/index.js';
import { createMockModel, toolCallResult, finalTextResult, countToolResults } from '../../durable/test/mock.js';
import { freshWorld, runCleanups, startHeld, endHeld, effects as workerEffects, THREAD, USER, A_REF, B_REF, type World } from '../../durable/test/semantic-in-doubt/harness.js';
import { createDatabaseSync, dropDatabaseSync } from '../../../test/support/pg-admin.js';
import { call } from './call.js';

const PG_URL = process.env.GNL_PG_URL;
const cleanups: Array<() => void> = [];
afterAll(async () => { for (const c of cleanups.splice(0)) { try { c(); } catch { /* best effort */ } } await runCleanups(); }, 120_000);

const COMPLETED = /ALREADY COMPLETED|already succeeded/i;
const RUNNING_NOW = /is running right now/i;
const RUNNING_NOW_EARLIER = /running right now\s+earlier/i;
const UNFINISHED = /not (yet )?finished/i;
const embed = async (texts: string[]): Promise<number[][]> => texts.map(() => new Array(32).fill(0).map((_, i) => (i === 0 ? 1 : 0)));
const userText = (prompt: any[]): string => String(((prompt ?? []).filter((m: any) => m.role === 'user').at(-1)?.content ?? []).map((c: any) => c.text ?? '').join(''));
const post = (api: any, path: string, body: unknown) => call(api, path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
const brief = (b: any) => JSON.stringify({ status: b?.status, text: b?.text, interrupts: (b?.interrupts ?? []).map((i: any) => ({ id: i.toolCallId, needs: i.needs, reason: i.reason })) });

function storageOf(kind: 'memory' | 'sqlite' | 'pg', dead?: World): any {
  if (dead) return kind === 'sqlite' ? new SqliteStorage(dead.db) : new PostgresStorage({ connectionString: dead.db });
  if (kind === 'memory') return new InMemoryStorage();
  if (kind === 'sqlite') { const dir = mkdtempSync(join(tmpdir(), 'gnl-k12r3-rest-')); cleanups.push(() => rmSync(dir, { recursive: true, force: true })); return new SqliteStorage(join(dir, 'gnl.db')); }
  const name = `k12r3_rest_${process.pid}_${Date.now().toString(36)}`; const url = createDatabaseSync(name); cleanups.push(() => dropDatabaseSync(name));
  return new PostgresStorage({ connectionString: url });
}

function world(kind: 'memory' | 'sqlite' | 'pg', dead?: World) {
  const st = { n: 0 };
  let entered!: () => void; const inBody = new Promise<void>((r) => { entered = r; });
  let release!: () => void; const released = new Promise<void>((r) => { release = r; });
  let holdFirst = true; let hold = false;
  const pay = gnlTool({
    description: 'Charges an order.', inputSchema: z.object({ ref: z.string(), amount: z.number() }),
    execute: async () => { st.n++; if (hold && holdFirst) { holdFirst = false; entered(); await released; } return { paid: true }; },
  } as any, { sideEffect: true, confirm: true, semanticIdentity: { keys: ['ref'], amountFields: ['amount'] } } as any);
  const model = createMockModel(async ({ prompt }: any) => (countToolResults(prompt) === 0 ? toolCallResult('pay', `call-${userText(prompt)}`, { ref: userText(prompt), amount: 50 }) : finalTextResult('paid')));
  const api: any = createRestApi(
    { storage: storageOf(kind, dead), agents: { a: { model, tools: { pay }, maxSteps: 6 } } } as any,
    { allowOpenAccess: true, protectionsBanner: false, limits: { sideEffectDuplicates: { action: 'suspend', scope: 'thread', semantic: { embed, embedModelId: 'fake-embed', rules: true } } } } as any,
  );
  const run = async (runId: string, ref: string) => (await post(api, '/agents/a/run', { runId, prompt: ref, threadId: THREAD, resourceId: USER })).json();
  const resume = async (runId: string, approvals: Record<string, boolean>) => (await post(api, '/agents/a/resume', { runId, approvals, resourceId: USER })).json();
  return { st, api, run, resume, arm: () => { hold = true; }, until: () => inBody, release: () => release() };
}

type Same = 'other words' | 'identical';
const T = { timeout: 180_000 };

for (const kind of ['memory', 'sqlite', 'pg'] as const) {
  describe.skipIf(kind === 'pg' && !PG_URL)(`REST /resume answers only the question it was asked (${kind})`, () => {
    for (const same of ['other words', 'identical'] as Same[]) {
      const bRef = same === 'identical' ? A_REF : B_REF;
      for (const end of ['alive', 'completed', 'dead'] as const) {
        if (end === 'dead' && kind === 'memory') continue;
        it(`K12-15: B asked with no twin; A (${same}) is ${end}; B's approval at /resume does not run B — a new question names A`, T, async () => {
          const dead = end === 'dead' ? freshWorld(kind as 'sqlite' | 'pg') : undefined;
          const w = world(kind, dead);
          const b1 = await w.run('B', bRef);
          expect(b1.interrupts?.[0]?.needs, `setup: B's first question: ${brief(b1)}`).toBe('confirm');
          expect(b1.interrupts[0].reason, `setup: no twin exists yet: ${brief(b1)}`).not.toMatch(/not (yet )?finished|ALREADY COMPLETED|already succeeded|running right now/i);
          let others = 0;
          let finishAlive: (() => Promise<void>) | undefined;
          if (dead) {
            const held = await startHeld(dead, { runId: 'A', confirm: true });
            await endHeld(held, 'dead');
            others = workerEffects(dead);
          } else {
            const a1 = await w.run('A', A_REF);
            expect(a1.interrupts?.[0]?.needs, `setup: A's own question: ${brief(a1)}`).toBe('confirm');
            w.arm();
            const aDone = w.resume('A', { [a1.interrupts[0].toolCallId]: true });
            await Promise.race([w.until(), aDone.then(() => { throw new Error('setup: A ended without reaching its body'); })]);
            if (end === 'completed') { w.release(); await aDone; } else finishAlive = async () => { w.release(); await aDone; };
          }
          const before = w.st.n + others;
          const r = await w.resume('B', { [b1.interrupts[0].toolCallId]: true });
          const during = w.st.n + (dead ? workerEffects(dead) : 0);
          await finishAlive?.();
          expect(during, `the client's approval of a question that named no twin ran B beside a twin that is ${end}: ${brief(r)}`).toBe(before);
          expect(before, 'A\'s effect landed once, B has not run').toBe(1);
          const q = r.interrupts?.[0];
          expect(q, `B is asked again: ${brief(r)}`).toBeTruthy();
          expect(q.toolCallId, `the new question carries a new identity: ${brief(r)}`).not.toBe(b1.interrupts[0].toolCallId);
          if (end === 'alive') {
            expect(q.reason, `names the twin: it is running right now: ${brief(r)}`).toMatch(RUNNING_NOW);
            expect(q.reason, 'K12-21: no "earlier"').not.toMatch(RUNNING_NOW_EARLIER);
          } else if (end === 'dead') expect(q.reason, `names the twin: it has not finished: ${brief(r)}`).toMatch(UNFINISHED);
          else expect(q.reason, `names the twin: it completed: ${brief(r)}`).toMatch(COMPLETED);
        });
      }
    }

    it('K12-17: the client sends {providerCallId: true} after the twin completed, and the same map again — B never runs; the new question\'s own identity answers it', T, async () => {
      const w = world(kind);
      const b1 = await w.run('B', B_REF);
      const a1 = await w.run('A', A_REF);
      w.arm();
      const aDone = w.resume('A', { [a1.interrupts[0].toolCallId]: true });
      await Promise.race([w.until(), aDone.then(() => { throw new Error('setup: A ended without reaching its body'); })]);
      w.release(); await aDone;
      const wire = { [`call-${B_REF}`]: true };
      const first = await w.resume('B', wire);
      expect(w.st.n, `the provider-id approval ran B after the twin completed: ${brief(first)}`).toBe(1);
      expect(first.interrupts?.[0]?.toolCallId, `a new identity: ${brief(first)}`).not.toBe(b1.interrupts[0].toolCallId);
      for (const approvals of [wire, wire, { ...wire, [b1.interrupts[0].toolCallId]: true }]) {
        const again = await w.resume('B', approvals);
        expect(w.st.n, `an approval of an earlier question answered the new one — B ran: ${brief(again)}`).toBe(1);
        expect(again.interrupts?.length, `the question stays open: ${brief(again)}`).toBe(1);
      }
      const last = await w.resume('B', { [first.interrupts[0].toolCallId]: true });
      expect(last.text, `the new question's own identity answers it: ${brief(last)}`).toBe('paid');
      expect(w.st.n, 'A and B, one payment each').toBe(2);
    });
  });
}
