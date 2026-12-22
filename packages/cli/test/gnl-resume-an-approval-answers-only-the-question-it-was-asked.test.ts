// K-12 round 3 (K12-15, K12-17): `gnl resume <runId> --agent <name> --approve <id>` (resumeRunCore, the command's core; the
// operator is staff) answers the question AS IT WAS ASKED, and only that question.
//
// A `confirm` tool's call B is asked while NO twin exists (a plain confirmation). Then the same work starts in another run — in
// other words (the semantic layer is on) or byte for byte — and it is alive in its body, completed, or dead (SIGKILLed in its
// body) when the operator approves B. B must not run on that approval: the run stays suspended on a NEW question (a new
// identity) that names the twin. Through `gnl resume` the engine runs with the limits the config freezes; the gate must be run
// again there as everywhere (the first verification measured B running, 2 payments, in the completed and the alive cells).
// K12-17: the approval keyed by the provider's call id (the wire shape of a client) and sent again after the re-ask never lets B run.
//
// In-memory, SQLite, Postgres (GNL_PG_URL). The dead cell needs a process of its own to kill: SQLite and Postgres only.
import { describe, it, expect, afterAll } from 'vitest';
import { z } from 'zod';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as Durable from '@gnldev/durable';
import { InMemoryStorage, createGnl, gnlTool, user } from '@gnldev/durable';
import { SqliteStorage } from '@gnldev/durable/sqlite';
import { PostgresStorage } from '@gnldev/durable/postgres';
import { createDatabaseSync, dropDatabaseSync } from '../../../test/support/pg-admin.js';
import { createMockModel, toolCallResult, finalTextResult, countToolResults } from '../../durable/test/mock.js';
import { freshWorld, runCleanups, startHeld, endHeld, effects as workerEffects, THREAD, USER, A_REF, B_REF, type World } from '../../durable/test/semantic-in-doubt/harness.js';
import { resumeRunCore } from '../src/commands/resume.js';
import { PG_URL, dbNameOf } from './as-support.js';

const cleanups: Array<() => void> = [];
afterAll(async () => { for (const c of cleanups.splice(0)) { try { c(); } catch { /* best effort */ } } await runCleanups(); }, 120_000);

const COMPLETED = /ALREADY COMPLETED|already succeeded/i;
const RUNNING_NOW = /is running right now/i;
const RUNNING_NOW_EARLIER = /running right now\s+earlier/i;
const UNFINISHED = /not (yet )?finished/i;
const embed = async (texts: string[]): Promise<number[][]> => texts.map(() => new Array(32).fill(0).map((_, i) => (i === 0 ? 1 : 0)));
const userText = (prompt: any[]): string => String(((prompt ?? []).filter((m: any) => m.role === 'user').at(-1)?.content ?? []).map((c: any) => c.text ?? '').join(''));
const brief = (r: any) => JSON.stringify({ status: r?.status, text: r?.text, interrupts: (r?.interrupts ?? []).map((i: any) => ({ id: i.toolCallId, needs: i.needs, reason: i.reason })) });

function storageOf(kind: 'memory' | 'sqlite' | 'pg', dead?: World): any {
  if (dead) return kind === 'sqlite' ? new SqliteStorage(dead.db) : new PostgresStorage({ connectionString: dead.db });
  if (kind === 'memory') return new InMemoryStorage();
  if (kind === 'sqlite') { const dir = mkdtempSync(join(tmpdir(), 'gnl-k12r3-resume-')); cleanups.push(() => rmSync(dir, { recursive: true, force: true })); return new SqliteStorage(join(dir, 'gnl.db')); }
  const name = dbNameOf('k12r3'); const url = createDatabaseSync(name); cleanups.push(() => dropDatabaseSync(name));
  return new PostgresStorage({ connectionString: url });
}

/** The agent config `gnl resume` is given: the semantic layer on, a confirm `pay` tool whose FIRST body can be held. */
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
  const config: any = {
    storage: storageOf(kind, dead),
    limits: { sideEffectDuplicates: { action: 'suspend', scope: 'thread', semantic: { embed, embedModelId: 'fake-embed', rules: true } } },
    agents: { a: { model, tools: { pay }, maxSteps: 6 } },
  };
  const gnl: any = createGnl(config);
  const run = (runId: string, ref: string, approvals?: Record<string, boolean>) =>
    gnl.run('a', { runId, prompt: ref, threadId: THREAD, resourceId: USER, caller: user(USER), ...(approvals ? { approvals } : {}) });
  return { st, config, run, arm: () => { hold = true; }, until: () => inBody, release: () => release() };
}

type Same = 'other words' | 'identical';
const T = { timeout: 180_000 };

for (const kind of ['memory', 'sqlite', 'pg'] as const) {
  describe.skipIf(kind === 'pg' && !PG_URL)(`gnl resume --approve answers only the question it was asked (${kind})`, () => {
    for (const same of ['other words', 'identical'] as Same[]) {
      const bRef = same === 'identical' ? A_REF : B_REF;
      for (const end of ['alive', 'completed', 'dead'] as const) {
        if (end === 'dead' && kind === 'memory') continue;
        it(`K12-15: B asked with no twin; A (${same}) is ${end}; the operator's approval does not run B — the run asks again, naming A`, T, async () => {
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
            const aDone = w.run('A', A_REF, { [a1.interrupts[0].toolCallId]: true });
            await Promise.race([w.until(), aDone.then(() => { throw new Error('setup: A ended without reaching its body'); })]);
            if (end === 'completed') { w.release(); await aDone; } else finishAlive = async () => { w.release(); await aDone; };
          }
          const before = w.st.n + others;
          const r = await resumeRunCore(w.config, Durable, 'B', 'a', { approvals: { [b1.interrupts[0].toolCallId]: true } });
          const during = w.st.n + (dead ? workerEffects(dead) : 0);
          await finishAlive?.();
          expect(during, `gnl resume --approve of a question that named no twin ran B beside a twin that is ${end}: ${brief(r)}`).toBe(before);
          expect(before, 'A\'s effect landed once, B has not run').toBe(1);
          expect(r.status, brief(r)).toBe('suspended');
          const q = r.interrupts[0];
          expect(q?.toolCallId, `the new question carries a new identity: ${brief(r)}`).not.toBe(b1.interrupts[0].toolCallId);
          if (end === 'alive') {
            expect(q?.reason ?? '', `names the twin: it is running right now: ${brief(r)}`).toMatch(RUNNING_NOW);
            expect(q?.reason ?? '', 'K12-21: no "earlier"').not.toMatch(RUNNING_NOW_EARLIER);
          } else if (end === 'dead') {
            expect(q?.reason ?? '', `names the twin: it has not finished: ${brief(r)}`).toMatch(UNFINISHED);
          } else {
            expect(q?.reason ?? '', `names the twin: it completed: ${brief(r)}`).toMatch(COMPLETED);
          }
        });
      }
    }

    it('K12-17: the operator approves with the provider\'s call id after the twin completed; the same answer again never runs B', T, async () => {
      const w = world(kind);
      const b1 = await w.run('B', B_REF);
      const a1 = await w.run('A', A_REF);
      w.arm();
      const aDone = w.run('A', A_REF, { [a1.interrupts[0].toolCallId]: true });
      await Promise.race([w.until(), aDone.then(() => { throw new Error('setup: A ended without reaching its body'); })]);
      w.release(); await aDone;
      const wire = { [`call-${B_REF}`]: true };
      const first = await resumeRunCore(w.config, Durable, 'B', 'a', { approvals: wire });
      expect(w.st.n, `the provider-id approval ran B after the twin completed: ${brief(first)}`).toBe(1);
      expect(first.status, brief(first)).toBe('suspended');
      expect(first.interrupts[0]?.toolCallId, `a new identity: ${brief(first)}`).not.toBe(b1.interrupts[0].toolCallId);
      for (const approvals of [wire, wire, { ...wire, [b1.interrupts[0].toolCallId]: true }]) {
        const again = await resumeRunCore(w.config, Durable, 'B', 'a', { approvals });
        expect(w.st.n, `an approval of an earlier question answered the new one — B ran: ${brief(again)}`).toBe(1);
        expect(again.status, brief(again)).toBe('suspended');
      }
      const last = await resumeRunCore(w.config, Durable, 'B', 'a', { approvals: { [first.interrupts[0].toolCallId]: true } });
      expect(last.status, `the new question's own identity answers it: ${brief(last)}`).toBe('completed');
      expect(w.st.n, 'A and B, one payment each').toBe(2);
    });
  });
}
