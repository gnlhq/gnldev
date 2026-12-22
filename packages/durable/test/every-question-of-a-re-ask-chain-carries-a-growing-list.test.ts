// K-12 K12-35, the guard on the list itself: EVERY QUESTION OF A RE-ASK CHAIN CARRIES A LIST THAT ONLY GROWS. The list
// (`twinCalls`) is the only source of "what the person has seen" (K12-35). This file does not look at the answers a turn
// returns: it records EVERY suspended question the engine writes for call B, as it is written to the store (each
// `askPerson` of B's call that the store takes), and checks the sequence:
//   - every question carries a non-empty list (`twinCalls`);
//   - a question with a new identity carries every twin of the question before it (a superset), and adds a twin or records a
//     listed twin's worsening (in flight -> completed); nothing else is a reason to write it;
//   - an identity, once replaced by a newer question, is never written again (K12-2: an old approval can never answer it).
// Before the fix, under `suspend`, the claim path wrote a `kind: 'duplicate'` question with no list under B's FIRST identity
// after the chain had moved on; under `block` it wrote no question at all and refused the call.
//
// The twins are made by real processes (dead ones by SIGKILL in their body: fixtures/k12-order-worker.ts); B's chain runs in
// this process on the same store, so its writes can be recorded. SQLite always; Postgres with GNL_PG_URL; MySQL with GNL_MYSQL_URL.
import { describe, it, expect, afterAll } from 'vitest';
import { z } from 'zod';
import { stepCountIs } from 'ai';
import { runDurable, resumeRun, user, gnlTool, storeLiveness, livenessFor } from '../src/index.js';
import { scopeOf } from '../src/store-scope.js';
import { SqliteStorage } from '../src/sqlite-storage.js';
import { PostgresStorage } from '../src/postgres-storage.js';
import { MysqlStorage } from '../src/mysql-storage.js';
import { createMockModel, countToolResults, toolCallResult, finalTextResult } from './mock.js';
import { KINDS, skipKind, orderWorld, oturn, ranOf, qidOf, briefR, effectRuns, runOrderCleanups, type OWorld } from './semantic-in-doubt/order-harness.js';

afterAll(runOrderCleanups, 120_000);
const T = { timeout: 600_000 };
const base = { threadId: 'th-k1235g', resourceId: 'u-k1235g', confirm: true };
const MAX_APPROVALS = 5;
const embed = async (texts: string[]): Promise<number[][]> => texts.map(() => new Array(32).fill(0).map((_, i) => (i === 0 ? 1 : 0)));
type Policy = 'block' | 'suspend-nosem' | 'semantic';
const limitsOf = (p: Policy) => p === 'block' ? { sideEffectDuplicates: { action: 'block', scope: 'thread' } }
  : p === 'suspend-nosem' ? { sideEffectDuplicates: { action: 'suspend', scope: 'thread' } }
  : { sideEffectDuplicates: { action: 'suspend', scope: 'thread', semantic: { embed, embedModelId: 'fake-embed', rules: true } } };

async function killedTwin(w: OWorld, runId: string, ref: string, o: Record<string, unknown> = {}) {
  let r: any = await oturn(w, { ...base, ...o, runId, ref, body: 'ok' });
  for (let i = 0; i < 6 && qidOf(r); i++) r = await oturn(w, { ...base, ...o, runId, ref, body: 'die-after-effect', start: false, approvals: { [qidOf(r)!]: true } });
  expect(r.signal, `setup: ${runId} died in its body: ${briefR(r)}`).toBe('SIGKILL');
}
async function completedTwin(w: OWorld, runId: string, ref: string, o: Record<string, unknown> = {}) {
  let r: any = await oturn(w, { ...base, ...o, runId, ref, body: 'ok' });
  for (let i = 0; i < 6 && qidOf(r); i++) r = await oturn(w, { ...base, ...o, runId, ref, body: 'ok', start: false, approvals: { [qidOf(r)!]: true } });
  expect(ranOf(r), `setup: ${runId} completed: ${briefR(r)}`).toBe(true);
}

interface Written { toolCallId: string; kind?: string; list?: Array<{ id: string; state: string }> }
/**
 * Records every suspended question written for run `runId`'s tool calls, in write order, as the store's `askPerson` takes it
 * (the row's sentinel: `{ __gnl_suspend: { toolCallId, kind, twinCalls, … } }`); an ask the store answered `asked` is a write.
 */
async function recordQuestions(journal: any, runId: string): Promise<Written[]> {
  const out: Written[] = [];
  const { store } = await scopeOf(journal, 'recordQuestions');
  const ops = store.toolCalls as unknown as Record<string, (...a: any[]) => Promise<any>>;
  const real = ops.askPerson!.bind(ops);
  ops.askPerson = async (input: any) => {
    const r = await real(input);
    const sus = input?.sentinel?.__gnl_suspend;
    if (input?.runId === runId && sus && r?.outcome === 'asked') {
      out.push({
        toolCallId: String(sus.toolCallId), ...(sus.kind ? { kind: String(sus.kind) } : {}),
        ...(Array.isArray(sus.twinCalls) ? { list: sus.twinCalls.map((c: any) => ({ id: `${c.runId ?? ''}/${c.toolCallId}`, state: String(c.state) })) } : {}),
      });
    }
    return r;
  };
  return out;
}

const show = (q: Written) => `${q.toolCallId} kind=${q.kind ?? '-'} list=${q.list ? `[${q.list.map((t) => `${t.id}:${t.state}`).join(' ')}]` : '(none)'}`;

const CELLS: Array<{ name: string; policy: Policy; channel?: string; setup(w: OWorld): Promise<void> }> = [
  { name: "`block`, no semantic layer: X completed in another channel, A (B's exact arguments) dead", policy: 'block', channel: 'chat',
    setup: async (w) => { await completedTwin(w, 'X', 'ORDER 42', { policy: 'block', threadId: 'th-other', channel: 'batch' }); await killedTwin(w, 'A', 'order 42', { policy: 'block', channel: 'chat' }); } },
  { name: "`suspend`: A (B's exact arguments) dead, C (paraphrase) completed", policy: 'semantic',
    setup: async (w) => { await killedTwin(w, 'A', 'order 42'); await completedTwin(w, 'C', 'order 0042'); } },
  { name: "`suspend`: X (B's identity, another channel) dead, C completed in this conversation", policy: 'semantic', channel: 'chat',
    setup: async (w) => { await killedTwin(w, 'X', 'ORDER 42', { threadId: 'th-other', channel: 'batch' }); await completedTwin(w, 'C', 'Order 0042', { channel: 'chat' }); } },
  { name: "`suspend` without the semantic layer: X completed in another channel, A (B's exact arguments) dead", policy: 'suspend-nosem', channel: 'chat',
    setup: async (w) => { await completedTwin(w, 'X', 'ORDER 42', { policy: 'suspend-nosem', threadId: 'th-other', channel: 'batch' }); await killedTwin(w, 'A', 'order 42', { policy: 'suspend-nosem', channel: 'chat' }); } },
];

for (const kind of KINDS) {
  describe.skipIf(skipKind(kind))(`every question of a re-ask chain carries a growing list (${kind})`, () => {
    for (const cell of CELLS) {
      it(`K12-35 ${cell.name}: every question written for B carries the list of the one before it, plus what it names`, T, async () => {
        const w = await orderWorld(kind);
        await cell.setup(w);
        const s: any = w.kind === 'sqlite' ? new SqliteStorage(w.db) : w.kind === 'pg' ? new PostgresStorage({ connectionString: w.db }) : new MysqlStorage({ connectionString: w.db });
        s.pool?.on?.('error', () => {});
        try {
          const journal = s.runs;
          if (!livenessFor(journal)) await storeLiveness(journal, { own: () => s.processLiveness?.() });
          const written = await recordQuestions(journal, 'B');
          let ran = 0;
          const pay = gnlTool({ description: 'Charges an order.', inputSchema: z.object({ ref: z.string(), amount: z.number() }), execute: async () => { ran++; return { paid: true }; } } as any,
            { sideEffect: true, semanticIdentity: { keys: ['ref'], amountFields: ['amount'] }, confirm: true } as any);
          const model = createMockModel(async ({ prompt }: any) => countToolResults(prompt) === 0 ? toolCallResult('pay', 'call-B', { ref: 'order 42', amount: 50 }) : finalTextResult('paid'));
          const common = { journal, model, tools: { pay }, limits: limitsOf(cell.policy), caller: user(base.resourceId), stopWhen: stepCountIs(6), ...(cell.channel ? { channel: cell.channel } : {}) };
          const turn = async (approvals?: Record<string, boolean>) => {
            try {
              return approvals ? await resumeRun('B', { ...common, approvals } as any) : await runDurable({ ...common, runId: 'B', prompt: 'pay', threadId: base.threadId, resourceId: base.resourceId } as any);
            } catch (e: any) { return { error: `${e?.name}: ${String(e?.message).slice(0, 200)}` }; }
          };
          let r: any = await turn();
          const trail: string[] = [`B -> ${JSON.stringify(r?.interrupts?.map((i: any) => i.toolCallId) ?? r)}`];
          for (let i = 0; i < MAX_APPROVALS && r?.interrupts?.length; i++) {
            r = await turn({ [r.interrupts[0].toolCallId]: true });
            trail.push(`approve -> ${r?.text === 'paid' ? 'ran' : JSON.stringify(r?.interrupts?.map((x: any) => x.toolCallId) ?? r)}`);
          }
          const log = `${trail.join('\n')}\nwritten:\n${written.map(show).join('\n')}`;
          console.log(`[${kind}] ${cell.name}\n${log}`);
          expect(written.length, `B was asked at least once:\n${log}`).toBeGreaterThan(0);
          for (const q of written) expect(q.list?.length ?? 0, `a question was written without the list (${q.toolCallId}):\n${log}`).toBeGreaterThan(0);
          // The questions in write order, consecutive writes of one identity folded (the same question written again).
          const chain: Written[] = [];
          for (const q of written) {
            const last = chain[chain.length - 1];
            if (last && last.toolCallId === q.toolCallId) { chain[chain.length - 1] = q; continue; }
            expect(chain.map((c) => c.toolCallId), `an identity already replaced by a newer question is written again (K12-2):\n${log}`).not.toContain(q.toolCallId);
            chain.push(q);
          }
          for (let i = 1; i < chain.length; i++) {
            const prev = chain[i - 1]!.list ?? []; const cur = chain[i]!.list ?? [];
            for (const t of prev) expect(cur.map((c) => c.id), `question ${chain[i]!.toolCallId} lost twin ${t.id} that ${chain[i - 1]!.toolCallId} listed:\n${log}`).toContain(t.id);
            const grew = cur.some((t) => !prev.some((p) => p.id === t.id));
            const worsened = cur.some((t) => t.state === 'completed' && prev.some((p) => p.id === t.id && p.state !== 'completed'));
            expect(grew || worsened, `question ${chain[i]!.toolCallId} adds no twin and records no worsening:\n${log}`).toBe(true);
          }
          expect(r?.text, `B ran after the person approved every question:\n${log}`).toBe('paid');
          expect(ran, 'B ran once').toBe(1);
          expect(effectRuns(w).filter((x) => x === 'B'), 'no process landed B').toEqual([]);
        } finally { try { await s.close?.(); } catch { /* best effort */ } }
      });
    }
  });
}
