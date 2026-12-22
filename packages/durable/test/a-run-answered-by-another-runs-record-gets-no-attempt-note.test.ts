// Ruling X3 (K-1, round 6, from the fourth verification D3): the attempt note ("succeeded on attempt N", ruling V1)
// speaks only of attempts THIS run's own call made. A call answered by ANOTHER run's record (here: the thread window,
// `idempotencyWindow: 'thread'`) gets no attempt note; what it gets there is what the replay-disclosure policy already
// says, unchanged and not silenced by the note's code. The note is the same on the first telling and on every
// continuation (the run that made the attempts: sibling cells, expected GREEN).
//
// In-process on InMemoryJournal: the claim is about what one run's model steps are told, not about a process boundary.
//
// Scenario: run A calls `ok` (idempotent, window 'thread'), whose body throws on its first execution and succeeds on
// the second (the record says attempts: 2). Run B, same thread, asks for the same work: A's record answers it (B's body
// never runs). B's model call that follows must carry no attempt note; B's continuation after an approval (a sibling
// `ask` call that needs one) must carry none either.
//
// MEASURED (the replay-disclosure note on the same scenario with attempts: 1, so it exists on `main` @ 7cfef901 too;
// main and this tip give identical counts): policy default says nothing, on the first telling and on the continuation;
// policy 'explain' says "NOT produced by this request" on the FIRST telling and nothing on the continuation after an
// approval (the record reads as the run's own by then). The cells below pin exactly that (POLICY) and that A's attempt
// count changes none of it.
//
// PROPOSED SURFACE: none.
import { describe, it, expect, vi, beforeAll } from 'vitest';
import { stepCountIs } from 'ai';
import { InMemoryJournal, runDurable } from '../src/index.js';
import { createMockModel, countToolResults, finalTextResult } from './mock.js';

beforeAll(() => { vi.spyOn(console, 'warn').mockImplementation(() => {}); });

const usage = { inputTokens: 1, outputTokens: 1 };
const calls = (...cs: Array<[string, string, unknown]>) => ({
  content: cs.map(([toolName, toolCallId, args]) => ({ type: 'tool-call', toolCallId, toolName, input: JSON.stringify(args) })),
  finishReason: 'tool-calls', usage, warnings: [],
});
const systemOf = (prompt: any[]) => (prompt ?? []).filter((m: any) => m.role === 'system').map((m: any) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content))).join('\n');
/** The attempt note's own sentence (Q6 V1): "... succeeded on attempt N ...". */
const attemptLines = (prompts: any[][]) => prompts.map(systemOf).filter((s) => /attempt/i.test(s));
/** The replay-disclosure note's own sentence (run.ts withReplayDisclosure). */
const disclosed = (prompts: any[][]) => prompts.map(systemOf).filter((s) => /NOT produced by this request/.test(s)).length;

type Policy = 'default' | 'explain';
interface Told { aPrompts: any[][]; bFirst: any[][]; bCont: any[][]; bodies: number; bInterrupts: number | undefined; bText: string | undefined }

/** A (the call that makes `aFails + 1` attempts), then B in the same thread: B asks for the same work, optionally next to an approval. */
async function aThenB(o: { aFails: number; policy: Policy; withApproval: boolean }): Promise<Told> {
  const journal = new InMemoryJournal();
  let bodies = 0;
  const ok = {
    description: 'order', idempotent: true, sideEffect: true, idempotency: 'args' as const, idempotencyWindow: 'thread' as const,
    execute: async (args: unknown) => { bodies += 1; if (bodies <= o.aFails) throw new Error(`transient ${bodies}`); return { ok: true, order: args }; },
  };
  const ask = { description: 'ask', sideEffect: true, confirm: true, execute: async () => ({ asked: true }) };
  const tools = { ok, ask };
  const disclosure = o.policy === 'explain' ? { replayDisclosure: 'explain' as const } : {};
  const aPrompts: any[][] = [];
  await runDurable({ runId: 'A', journal, threadId: 'th', prompt: 'x', stopWhen: stepCountIs(5), tools, ...disclosure,
    model: createMockModel(async ({ prompt }: any) => { aPrompts.push(prompt); return countToolResults(prompt) === 0 ? calls(['ok', 'a1', { sku: 1 }]) : finalTextResult('done'); }) } as any);
  const bodiesAfterA = bodies;
  const bPrompts: any[][] = [];
  const modelB = () => createMockModel(async ({ prompt }: any) => {
    bPrompts.push(prompt);
    if (countToolResults(prompt) > 0) return finalTextResult('done');
    return o.withApproval ? calls(['ok', 'b1', { sku: 1 }], ['ask', 'b2', {}]) : calls(['ok', 'b1', { sku: 1 }]);
  });
  const r1: any = await runDurable({ runId: 'B', journal, threadId: 'th', prompt: 'x', stopWhen: stepCountIs(5), tools, ...disclosure, model: modelB() } as any);
  const bFirst = bPrompts.splice(0);
  let r2: any;
  if (o.withApproval) r2 = await runDurable({ runId: 'B', journal, threadId: 'th', prompt: 'x', stopWhen: stepCountIs(5), tools, ...disclosure, model: modelB(), approvals: { b2: true } } as any);
  const bCont = bPrompts.splice(0);
  expect(bodies, 'setup: B never ran the body (A\'s record answered it)').toBe(bodiesAfterA);
  return { aPrompts, bFirst, bCont, bodies, bInterrupts: r1.interrupts?.length, bText: (r2 ?? r1).text };
}

const T = { timeout: 60_000 };
const table: string[] = [];

describe('X3 · the attempt note speaks only of attempts this run\'s own call made', () => {
  it('B answered by A\'s record (A took 2 attempts), no approval: B\'s model call after the result carries no attempt note', T, async () => {
    const t = await aThenB({ aFails: 1, policy: 'default', withApproval: false });
    expect(attemptLines(t.bFirst), 'no attempt note for a call another run answered').toEqual([]);
    expect(t.bText, 'B completes').toBe('done');
  });

  it('B answered by A\'s record, then continued after an approval: no attempt note on ANY of B\'s model calls, first run or continuation', T, async () => {
    const t = await aThenB({ aFails: 1, policy: 'default', withApproval: true });
    expect(t.bInterrupts, 'setup: B waits on the approval of its sibling call').toBe(1);
    expect(attemptLines(t.bCont), `the continuation tells nothing of another run's attempts: ${JSON.stringify(attemptLines(t.bCont))}`).toEqual([]);
    expect(attemptLines(t.bFirst), 'nor does the first run').toEqual([]);
  });

  it('the same under replayDisclosure \'explain\': no attempt note, on the first telling and on the continuation', T, async () => {
    const first = await aThenB({ aFails: 1, policy: 'explain', withApproval: false });
    const cont = await aThenB({ aFails: 1, policy: 'explain', withApproval: true });
    expect(attemptLines(first.bFirst), 'first telling').toEqual([]);
    expect(attemptLines(cont.bCont), `continuation: ${JSON.stringify(attemptLines(cont.bCont))}`).toEqual([]);
  });

  // POLICY: what the replay-disclosure note says about the same situation is what the tip said before Q6 (the same
  // scenario with attempts: 1). A's attempt count changes nothing about it; the note's code neither adds to it nor
  // silences it.
  for (const policy of ['default', 'explain'] as const) {
    for (const withApproval of [false, true]) {
      it(`replay-disclosure under policy '${policy}', ${withApproval ? 'on the continuation after an approval' : 'on the first telling'}: A's attempt count (2) changes nothing against the same scenario with 1`, T, async () => {
        const one = await aThenB({ aFails: 0, policy, withApproval });
        const two = await aThenB({ aFails: 1, policy, withApproval });
        const pick = (t: Told) => disclosed(withApproval ? t.bCont : t.bFirst);
        table.push(`policy=${policy.padEnd(7)} ${withApproval ? 'continuation' : 'first-telling'} disclosure-notes(attempts=1)=${pick(one)} (attempts=2)=${pick(two)}`);
        expect(pick(two), 'the disclosure note is the same whether A took 1 attempt or 2').toBe(pick(one));
        expect(pick(one), `pinned: what the replay-disclosure policy says today (see the [x3-table] log)`).toBe(POLICY[`${policy}/${withApproval ? 'continuation' : 'first'}`]);
      });
    }
  }

  it('SIBLING · the run that made the attempts has its note identically on the first telling and on a continuation after an approval', T, async () => {
    const run = async (withApproval: boolean) => {
      const journal = new InMemoryJournal();
      let bodies = 0;
      const ok = { description: 'order', idempotent: true, sideEffect: true, execute: async () => { bodies += 1; if (bodies === 1) throw new Error('transient'); return { ok: true }; } };
      const ask = { description: 'ask', sideEffect: true, confirm: true, execute: async () => ({ asked: true }) };
      const prompts: any[][] = [];
      const model = () => createMockModel(async ({ prompt }: any) => { prompts.push(prompt); return countToolResults(prompt) > 0 ? finalTextResult('done') : withApproval ? calls(['ok', 'a1', {}], ['ask', 'a2', {}]) : calls(['ok', 'a1', {}]); });
      const base = { runId: `own-${withApproval}`, journal, prompt: 'x', stopWhen: stepCountIs(5), tools: { ok, ask } };
      await runDurable({ ...base, model: model() } as any);
      if (withApproval) { prompts.splice(0); await runDurable({ ...base, model: model(), approvals: { a2: true } } as any); }
      return { notes: attemptLines(prompts), bodies };
    };
    const first = await run(false);
    const cont = await run(true);
    expect(first.notes, 'the first telling carries the note').toHaveLength(1);
    expect(first.notes[0], 'and it names attempt 2').toMatch(/attempt[^]{0,80}\b2\b|\b2\b[^]{0,40}attempt/i);
    expect(cont.notes, 'the continuation carries it too').toHaveLength(1);
    expect(cont.notes[0], 'the same sentence').toBe(first.notes[0]);
    expect(cont.bodies, 'the continuation ran nothing again').toBe(2);
  });

  it('[table] replay-disclosure notes per policy, as measured', () => { console.log(`[x3-table]\n${table.join('\n')}`); });
});

/** MEASURED: filled from the [x3-table] log (tip and main agree for attempts: 1). */
const POLICY: Record<string, number> = { 'default/first': 0, 'default/continuation': 0, 'explain/first': 1, 'explain/continuation': 0 };
