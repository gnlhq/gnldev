// K-12, A7 through the terminal's own approval path (K12-6): `gnl resume <runId> --agent <name> --approve <id>`
// (resumeRunCore, the command's core; the operator is staff). `gnl pending` itself offers only "Leave it waiting" /
// "Reject it" for an approval, so the approval is given here.
//
// A `confirm` tool's twin B was asked while A was still running; A completed; the operator approves B's question with
// `gnl resume --approve`: B must not run on that approval — the run is suspended on a new question that carries the
// duplicate warning. Control: B asked after A completed and approved by the same path runs once.
// In-memory, SQLite, and Postgres (GNL_PG_URL).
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
import { resumeRunCore } from '../src/commands/resume.js';
import { PG_URL, dbNameOf } from './as-support.js';

const cleanups: Array<() => void> = [];
afterAll(() => { for (const c of cleanups.splice(0)) { try { c(); } catch { /* best effort */ } } });

const A_REF = 'Order 0042'; const B_REF = 'order 42';
const WARNING = /ALREADY COMPLETED/;
const embed = async (texts: string[]): Promise<number[][]> => texts.map(() => new Array(32).fill(0).map((_, i) => (i === 0 ? 1 : 0)));

function storageOf(kind: 'memory' | 'sqlite' | 'pg'): any {
  if (kind === 'memory') return new InMemoryStorage();
  if (kind === 'sqlite') { const dir = mkdtempSync(join(tmpdir(), 'gnl-k12-resume-')); cleanups.push(() => rmSync(dir, { recursive: true, force: true })); return new SqliteStorage(join(dir, 'gnl.db')); }
  const name = dbNameOf('k12r'); const url = createDatabaseSync(name); cleanups.push(() => dropDatabaseSync(name));
  return new PostgresStorage({ connectionString: url });
}
const userText = (prompt: any[]): string => String(((prompt ?? []).filter((m: any) => m.role === 'user').at(-1)?.content ?? []).map((c: any) => c.text ?? '').join(''));

function world(kind: 'memory' | 'sqlite' | 'pg') {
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
    storage: storageOf(kind),
    limits: { sideEffectDuplicates: { action: 'suspend', scope: 'thread', semantic: { embed, embedModelId: 'fake-embed', rules: true } } },
    agents: { a: { model, tools: { pay }, maxSteps: 6 } },
  };
  const gnl: any = createGnl(config);
  const run = (runId: string, ref: string, approvals?: Record<string, boolean>) =>
    gnl.run('a', { runId, prompt: ref, threadId: 'th-k12', resourceId: 'u-k12', caller: user('u-k12'), ...(approvals ? { approvals } : {}) });
  return { st, config, run, arm: () => { hold = true; }, until: () => inBody, release: () => release() };
}
const brief = (r: any) => JSON.stringify({ status: r?.status, text: r?.text, interrupts: (r?.interrupts ?? []).map((i: any) => ({ id: i.toolCallId, needs: i.needs, reason: i.reason })) });

for (const kind of ['memory', 'sqlite', 'pg'] as const) {
  describe.skipIf(kind === 'pg' && !PG_URL)(`A7 through gnl resume --approve (${kind})`, () => {
    it('the twin completed after B was asked: the operator\'s approval does not run B; the run asks again with the duplicate warning', { timeout: 120_000 }, async () => {
      const w = world(kind);
      const a1 = await w.run('A', A_REF);
      expect(a1.interrupts?.[0]?.needs, `setup: A's own confirm question: ${brief(a1)}`).toBe('confirm');
      w.arm();
      const aDone = w.run('A', A_REF, { [a1.interrupts[0].toolCallId]: true });
      await Promise.race([w.until(), aDone.then(() => { throw new Error('setup: A ended without reaching its body'); })]);
      const b1 = await w.run('B', B_REF);
      expect(b1.interrupts?.[0]?.needs, `setup: B's first question: ${brief(b1)}`).toBe('confirm');
      w.release(); await aDone;
      expect(w.st.n, 'setup: A ran once').toBe(1);
      const r = await resumeRunCore(w.config, Durable, 'B', 'a', { approvals: { [b1.interrupts[0].toolCallId]: true } });
      expect(w.st.n, `gnl resume --approve of a question that no longer describes the situation ran a second payment: ${brief(r)}`).toBe(1);
      expect(r.status, brief(r)).toBe('suspended');
      expect(r.interrupts[0]?.reason ?? '', `the new question carries the duplicate warning: ${brief(r)}`).toMatch(WARNING);
    });

    it('control: B asked after A completed, approved by gnl resume --approve, runs once', { timeout: 120_000 }, async () => {
      const w = world(kind);
      const a1 = await w.run('A', A_REF);
      await w.run('A', A_REF, { [a1.interrupts[0].toolCallId]: true });
      const b1 = await w.run('B', B_REF);
      expect(b1.interrupts?.[0]?.reason ?? '', `setup: ${brief(b1)}`).toMatch(WARNING);
      const r = await resumeRunCore(w.config, Durable, 'B', 'a', { approvals: { [b1.interrupts[0].toolCallId]: true } });
      expect(r.status, brief(r)).toBe('completed');
      expect(w.st.n, 'A and B, one payment each').toBe(2);
    });
  });
}
